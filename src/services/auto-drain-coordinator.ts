// Feature 013 — Wave 7 (US7 / T099): auto-drain orchestration extracted
// from `WorkflowController`. Called from the `finally` block of
// `driveRun()`. Decides whether the next queued feature should be
// promoted to in-flight when a run terminates.
//
// Feature 092 (T051–T053, T066, US2) made the decision per queue. Three things
// changed and each is load-bearing:
//
//   - `drainIfIdle` is addressed: it takes a `queueId` and consults *that*
//     queue's state, capacity, pending head and execution lease. The gate chain
//     is the seven ordered steps of
//     contracts/concurrent-drain-and-leases.md §1.
//   - The exclusion step moved from the workspace lock to the per-queue
//     execution lease. Losing it means "another window is already draining this
//     queue", not "this window is no longer primary" — window primacy stays
//     with `WorkspaceLockManager`, whose semantics and diff are untouched
//     because it feeds `WorkflowSnapshot.isPrimary` and every mutating IPC gate.
//   - `drainAll()` sweeps the registry, and it does so from a round-robin
//     cursor so a saturated ceiling does not let position 0 win every sweep.

import { DEFAULT_QUEUE_ID } from '../contracts/queue-identity';
import { errorMessage } from '../lib/errors';
import type { FeatureRequest } from '../queue/feature-request';
import type { QueueManager } from '../queue/queue-manager';
import {
  hasHeldQueueClaim,
  releaseLeaseLogged,
  type ClaimLostReason,
  type ClaimTenure
} from '../state/execution-lease';
import type { ReleaseOutcome } from '../state/ownership-registry';
import type { OwnershipClaim, WorkspaceStateStore } from '../state/workspace-state';
import { isTerminalRunStatus, type WorkflowRun } from '../state/workflow-run';
import {
  hasStartedActiveRootWorkflowOnQueue,
  type ActiveWorkflowBlockReason,
  type PendingQueuePick,
  type ResumableOccupantRef
} from '../state/active-workflow-queue-priority';
import type { RunAdmission, ResumeAdmission, ResumeOptions } from './run-admission';
import type { UnattendedWakeup } from './unattended-eligibility';
import type { UnattendedAdmitOutcome } from './unattended-admission';
import type { SanitizedLogger } from '../lib/logger';
import { effectiveQueueFailurePolicy, type QueueFailurePolicy } from '../contracts/queue-failure-policy';
import { evaluateQueueHalt } from '../queue/queue-halt-policy';

/**
 * The slice of `ExecutionLeaseManager` the drain needs. Structural on purpose:
 * the coordinator never reclaims, heartbeats or enumerates leases, and a
 * narrower port keeps that visible.
 */
export interface ExecutionLeasePort {
  tryAcquire(queueId: string): Promise<{ acquired: boolean; ownerId: string }>;
  /**
   * FR-R4-F01 (FR-033, C7) — the manager answers with what the release came to; doubles that
   * return nothing stay valid. The drain's sites go through `releaseLeaseLogged`.
   */
  release(queueId: string): Promise<ReleaseOutcome | void> | ReleaseOutcome | void;
  /**
   * Feature FR-R3-003 (T301) — the point-of-effect check on the fencing token
   * step 6 was granted, read from the arbitrated record rather than the mirror.
   *
   * Optional so the doubles that predate the feature keep working; when it is
   * absent the drain admits on step 6's outcome alone, which is what it did
   * before. When it is present and answers `false`, the queue is given back and
   * nothing starts — a claim that cannot be proved at the moment of effect is not
   * a claim, and on a shared working tree the cost of admitting anyway is two
   * windows' Runs in one tree.
   */
  hasLease?(queueId: string): Promise<boolean>;
  /** Whether another window's fresh entry names this queue. Optional on the same terms. */
  isForeignLeaseHeld?(queueId: string): boolean;
  /**
   * FR-R3-077 (T1038) — this window's claim on `queueId`, for the commit points
   * that now require one.
   *
   * **Required**, unlike `hasLease` above. That one is optional because a double
   * that omits it degrades to the pre-feature admission rule; this one decides
   * whether every Run commit in the window carries a fence, and a double that
   * silently omitted it would turn the whole mechanism off for whatever composed
   * it. The item's rule is that a caller which cannot produce a claim is a
   * recorded finding rather than a default, and an optional member here would be
   * the default.
   */
  claimFor(queueId: string): OwnershipClaim | null;
  /**
   * FR-R4-F01 (decision TA1) — whether `claimFor`'s claim is held or lost. Optional
   * on the `hasLease` precedent above: a double without it is read as before, and
   * the controller can bind and subscribe without a cast.
   */
  tenureOf?(queueId: string): ClaimTenure;
  /** FR-R4-F01 (contract C2 G8) — the store reports a `fence-superseded` refusal here. */
  markLost?(queueId: string, reason: 'superseded'): void;
  /**
   * FR-R4-F01 (contract C1 G2) — told once per transition of a queue into lost.
   * The controller subscribes to stop that queue's driver and no other.
   */
  onClaimLost?(listener: (queueId: string, reason: ClaimLostReason) => void): {
    dispose(): void;
  };
}

/**
 * Feature 092 (T066) — the audit surface, narrowed to the single event this
 * coordinator emits. Naming the literal rather than reusing the general
 * `LifecycleAuditHook` keeps the port from becoming a second general-purpose
 * writer: nothing else can be appended through it.
 */
export interface OverlapAuditPort {
  append(entry: {
    runId: string;
    phase: string;
    iteration: number;
    eventType: 'runs-overlapped';
    outcome: 'info';
    payload: Record<string, unknown>;
  }): Promise<unknown>;
}

/**
 * Feature 187 (T003, FR-010) — where a step-7 throw is reported, narrowed to
 * that one subject on the same terms as `OverlapAuditPort` above.
 *
 * **No read side, deliberately.** The coordinator writes what it just did and
 * cannot ask what it wrote, cannot enumerate queues through this, and cannot
 * reach queue state with it. That last one is the point: step 1 of `drainQueue`
 * is the single site that decides whether an `idle-pending` queue may start
 * (hard rules 31 and 32), so this module is the *reader* of a hold. A port that
 * could write one would put "may this queue start" and "this queue may not
 * start" in the same object, arriving through the one door nobody thought to
 * gate because it comes from inside the enforcement site.
 */
export interface QueueStartFailurePort {
  recordFailure(
    queueId: string,
    failure:
      | { readonly kind: 'admission'; readonly admission: 'admitNew' | 'admitResume'; readonly message: string }
      | { readonly kind: 'halted'; readonly taskId: string; readonly taskName: string }
      | { readonly kind: 'stranded-run'; readonly runId: string; readonly phase: string }
      | {
          readonly kind: 'workflow-blocked';
          readonly rootRunId: string;
          readonly reason: ActiveWorkflowBlockReason;
          readonly zeroMemberRows: boolean;
        }
  ): void;
  clear(queueId: string): void;
}

/**
 * Feature 195 (T011, FR-001, research.md D4) — the queue failure-policy
 * workspace default, read at the moment step 2a needs it rather than
 * captured at construction.
 *
 * **Required, on the `claimFor` precedent stated on that port above**: a
 * double that silently omitted it would turn the halt gate off for whatever
 * composed this coordinator, and an optional port here would be exactly that
 * default. Every test double must supply one.
 */
export interface QueueFailurePolicyDefaultPort {
  resolve(): QueueFailurePolicy;
}

export interface AutoDrainCoordinatorDeps {
  readonly store: Pick<WorkspaceStateStore, 'getQueue' | 'getQueueRegistry' | 'getRun'> & Partial<Pick<WorkspaceStateStore, 'getConnectedRuns'>>;
  readonly queue: Pick<
    QueueManager,
    | 'peekNextPending'
    | 'hasQueueCapacity'
    | 'hasWorkspaceCapacity'
    | 'hasExecutionCapacity'
    | 'inFlightCount'
  > &
    Partial<Pick<QueueManager, 'peekNextPendingPick'>>;
  readonly executionLease: ExecutionLeasePort;
  /**
   * Feature 093 (T049a) — the drain names the *admission* pair, not `startNew` /
   * `resumeExisting`. Narrowing the port this way is the enforcement: a future
   * edit cannot reintroduce the completion-awaiting call here without widening
   * this type first, which is a visible decision rather than a one-word slip.
   *
   * (T081) `running` left this list with step 4b. The same enforcement now
   * covers the deleted gate: reintroducing "the engine is busy, so wait" means
   * widening this type first. What replaced it is `liveRunCount` — the count
   * step 4 measures the cap against, which is a different question from whether
   * any driver is mid-phase (a paused Run holds its slot and is not running).
   */
  readonly controller: {
    admitNew(
      feature: FeatureRequest,
      featureDir: string | null,
      options?: { pipelineId?: string }
    ): Promise<RunAdmission>;
    admitResume(queueId: string, options?: ResumeOptions): Promise<ResumeAdmission>;
    readonly liveRunCount: number;
    holdsSession(queueId: string): boolean;
  };
  /**
   * Feature 092 (T066) — optional because the overlap record is the only thing
   * it feeds. Absent, the coordinator does no overlap bookkeeping at all, which
   * is what keeps the gate-order unit tests honest: they assert that no
   * collaborator past the failing step was consulted, and an unconditional
   * `inFlightCount()` would make that assertion untrue for reasons unrelated to
   * the gate under test.
   */
  readonly auditWriter?: OverlapAuditPort | null;
  /**
   * Feature 187 (T004) — optional for exactly the reason `auditWriter` above is,
   * and the reason is worth restating because it is the same gate-order property:
   * the unit tests assert that no collaborator past the failing step was
   * consulted, and a required port would be built into every double, making that
   * assertion true for reasons unrelated to the gate under test. Absent, a failed
   * start still logs (FR-011) and reports nothing.
   */
  readonly startFailures?: QueueStartFailurePort | null;
  /** Feature 195 (T011, FR-001) — see `QueueFailurePolicyDefaultPort` above. */
  readonly failurePolicyDefault: QueueFailurePolicyDefaultPort;
  readonly logger?: SanitizedLogger;
}

/** Two or more Runs in flight at the same instant (FR-038). */
const OVERLAP_THRESHOLD = 2;

export class AutoDrainCoordinator {
  private readonly store: AutoDrainCoordinatorDeps['store'];
  private readonly queue: AutoDrainCoordinatorDeps['queue'];
  private readonly executionLease: ExecutionLeasePort;
  private readonly controller: AutoDrainCoordinatorDeps['controller'];
  private readonly auditWriter: OverlapAuditPort | null;
  private readonly startFailures: QueueStartFailurePort | null;
  private readonly failurePolicyDefault: QueueFailurePolicyDefaultPort;
  private readonly logger: SanitizedLogger | null;

  /**
   * Feature 092 (T053, FR-028a) — where the next sweep starts, as the registry
   * `position` of the queue this session promoted most recently, or `null`
   * before any promotion.
   *
   * In memory and per session by design. It is a fairness aid, not state: a
   * reload legitimately restarts at position zero, and persisting it would add
   * a write on the hottest path in the drain to buy nothing an operator could
   * observe.
   */
  private lastPromotedPosition: number | null = null;

  /**
   * Feature 092 (T066, FR-038) — whether an overlap episode is currently open.
   * An overlap is an episode, not a sample: it opens when the workspace's
   * in-flight count first reaches two and closes when it falls back below two,
   * so widening it with a third Run records nothing.
   */
  private overlapEpisodeOpen = false;

  /**
   * Feature 093 (T049) — the sweep guard.
   *
   * `drainAll()` is triggered fire-and-forget from `scheduleAutoDrain()`, once
   * per terminating Run, so with N Runs in flight N sweeps can be asked for at
   * once. Both mutable fields above survive an await inside the loop —
   * `lastPromotedPosition` is written after each promotion and read once per
   * sweep to fix `start`, and `overlapEpisodeOpen` is closed at the top of a
   * sweep and opened inside it. Two interleaved sweeps would therefore move the
   * cursor under each other's fixed `start`, revisiting one queue while skipping
   * another, and would close an episode the other sweep is still inside.
   *
   * So a second sweep does not run concurrently: it records that a sweep was
   * asked for and joins the one in progress, which repeats until no request is
   * outstanding. Coalescing rather than dropping, because the request is a real
   * signal — a Run terminated and freed a slot — and a queue the current sweep
   * has already passed may have become eligible since. Coalescing rather than
   * queueing, because N simultaneous terminations warrant one further round of
   * offers, not N identical ones.
   *
   * This is only correct because step 7 no longer awaits the Run it starts
   * (T049a). Held across a Run's execution, the guard would serialize precisely
   * what this feature exists to parallelize.
   */
  private sweepInFlight: Promise<void> | null = null;
  private sweepRequested = false;

  /**
   * Feature 093 (T049) — the per-queue half of the same guard: which queues have
   * a drain in progress right now.
   *
   * `drainIfIdle(queueId)` is addressed and must stay concurrent with a sweep of
   * the *other* queues, so it does not join `sweepInFlight`. But the two can
   * both be draining the same queue, and every gate between step 1 and step 7 is
   * read before the admission that would close them: two drains of one queue can
   * both see capacity, both peek the same pending head, and both start it. Step
   * 4b masked that while it existed, by refusing every second start for an
   * unrelated reason; T081 deleted it, so this set is now the only thing
   * standing between two drains of one queue and a double start.
   */
  private readonly drainingQueues = new Set<string>();

  /**
   * Feature 195 (T013, FR-003) — which queues step 2a most recently reported
   * halted. See the clearing branch just below step 2a in `drainQueueOnce`
   * for why this exists: it lets that branch clear exactly the report this
   * coordinator wrote, without giving `QueueStartFailurePort` a read side.
   */
  private readonly haltedQueues = new Set<string>();

  /**
   * BUG-004 — which queues step 3 most recently reported as held by a stranded
   * Run. Exactly the `haltedQueues` device above, for exactly its reason: the
   * clearing branch below step 3's occupant check drops the report THIS
   * coordinator wrote and no other, which it cannot ask `QueueStartFailurePort`
   * about (that port has no read side, by design).
   *
   * A successful start also clears the registry, and it cannot clobber a report
   * this set is still tracking: reaching step 7 means passing the occupant
   * check, and the clearing branch sits on that path.
   */
  private readonly strandedQueues = new Set<string>();
  /** 261 BUG-004 — transition-deduped `workflow-blocked` reports written by step 5. */
  private readonly workflowBlockedKeys = new Map<string, string>();

  /**
   * Feature 093 (T049a) — the Runs this coordinator started that have not yet
   * reached a terminal status. See `detach` and `settled` below.
   */
  private readonly detachedDrives = new Set<Promise<unknown>>();

  /** FR-R4-F02 — see `onSweepEnd`. */
  private readonly sweepEndListeners: Array<() => Promise<void>> = [];

  /**
   * Feature 093 (bulk review) — starts this coordinator has committed to but
   * that no capacity reading can see yet.
   *
   * Step 4 reads its counts synchronously; the admission it guards is several
   * awaits away — the lease acquire, then `admitNew`'s factory, `setRun` and
   * `markInFlight` before `sessions.size` grows. For that whole window both
   * readings of the ceiling are stale, and neither is wrong in a way it can
   * detect: the Run genuinely does not exist yet.
   *
   * Within one sweep that is harmless, because the loop awaits each queue's
   * drain before starting the next. `drainIfIdle` is the case that is not: it
   * stays concurrent with a sweep by design, so an operator's Start Queue or a
   * scheduled start can pass step 4 on the strength of a slot a suspended sweep
   * has already spent. Both admit and the cap is exceeded by one.
   *
   * Step 4b hid this while it stood — it refused every second concurrent start
   * outright — so deleting it (T081) is what opened the window rather than what
   * created it. The counter closes it by making the gate count intent as well as
   * fact: incremented synchronously in the same continuation that read the
   * counts, so no drain can observe the pre-increment value, and released in a
   * `finally` so a drain that goes on to start nothing gives the slot back.
   *
   * Only the execution-capacity reading is adjusted. `hasWorkspaceCapacity` is
   * the cross-window count, and a rival window's admissions are bounded by the
   * per-queue execution lease, not by a counter local to this object.
   */
  private reservedStarts = 0;

  /**
   * FR-R3-205 — whether `close()` has run. Set once and never cleared, and
   * this coordinator's own: the stage 2 a reset or a folder change builds
   * afterwards builds a new coordinator, which starts open. Not a lifecycle
   * value and never stored.
   */
  private closed = false;

  constructor(deps: AutoDrainCoordinatorDeps) {
    this.store = deps.store;
    this.queue = deps.queue;
    this.executionLease = deps.executionLease;
    this.controller = deps.controller;
    this.auditWriter = deps.auditWriter ?? null;
    this.startFailures = deps.startFailures ?? null;
    this.failurePolicyDefault = deps.failurePolicyDefault;
    this.logger = deps.logger ?? null;
  }

  /**
   * Drain one queue. Resolves whether or not anything was promoted — every step
   * below is a reason to wait, and none of them is an error.
   */
  public async drainIfIdle(queueId: string = DEFAULT_QUEUE_ID): Promise<void> {
    await this.drainQueue(queueId);
  }

  /**
   * Feature 092 (T052, FR-024) — one sweep of every queue in the registry.
   *
   * Deliberately reads no lifecycle value and applies no lifecycle pre-filter.
   * The `idle-pending` gate lives at step 1 of `drainQueue` and nowhere else; a
   * filter here would be a second enforcement site wearing different clothes,
   * and the two would drift the first time one of them learned a new case.
   * Every queue is visited; each decides for itself.
   */
  public async drainAll(): Promise<void> {
    if (this.sweepInFlight !== null) {
      this.sweepRequested = true;
      await this.sweepInFlight;
      return;
    }
    this.sweepInFlight = this.sweepUntilNoneRequested();
    await this.sweepInFlight;
  }

  /**
   * FR-R3-205 — stop starting work. Stage 2's teardown calls this before it
   * stops any child, so the drain that the stopped Run's terminal funnel then
   * schedules admits nothing and the task waiting for the freed slot stays
   * pending for the next session, instead of being admitted, refused by a
   * closed runner and left failed.
   *
   * Synchronous, idempotent and never throws, so teardown can call it first
   * and unconditionally.
   *
   * The close is this coordinator's own state and not a lifecycle value, so
   * step 1 stays the one site that decides `idle-pending` and step 2a the one
   * that decides a halt. A refusal after it is a wait, like steps 1 to 6:
   * nothing is written and nothing is logged. A start already inside step 7
   * when this runs is left to the closed runner (threat model T26).
   */
  public close(): void {
    this.closed = true;
  }

  /** FR-R4-F06 (S4) — has `close()` been called? The resume guard reads it; it admits nothing itself. */
  public isClosed(): boolean {
    return this.closed;
  }

  /** Sweep, then sweep again for whatever was asked for while we swept. */
  private async sweepUntilNoneRequested(): Promise<void> {
    try {
      do {
        this.sweepRequested = false;
        await this.sweep();
        // FR-R4-F02 — the end listeners await store and lease work, so a request can arrive
        // while they run. They run inside the loop so that the read below, which ends the sweep,
        // comes after them and stays in the same continuation as the clearing in `finally`.
        await this.notifySweepEnd();
      } while (this.sweepRequested);
    } finally {
      // Cleared in the same synchronous continuation that read
      // `sweepRequested === false`. Clearing it from `drainAll`'s own `finally`
      // would put an await between the two, and a request arriving in that
      // window would join a sweep that had already decided not to run again —
      // a dropped trigger, which is the one thing coalescing must not do.
      this.sweepInFlight = null;
    }
  }

  private async sweep(): Promise<void> {
    const entries = [...this.store.getQueueRegistry().entries].sort(
      (a, b) => a.position - b.position
    );
    if (entries.length === 0) return;
    await this.closeOverlapEpisodeIfEnded();
    // Fixed for the whole sweep. Recomputing it per iteration would let a
    // promotion move the cursor mid-sweep and revisit a queue this sweep has
    // already offered work to, while skipping one it has not — the opposite of
    // "exactly once per queue".
    const start = this.sweepStartIndex(entries);
    for (let offset = 0; offset < entries.length; offset += 1) {
      const entry = entries.at((start + offset) % entries.length);
      if (entry === undefined) continue;
      // Round 10 O02 — isolate per-queue drain/lease errors so one failing queue
      // never aborts sibling queues in the same sweep.
      try {
        const promoted = await this.drainQueue(entry.id);
        if (promoted) this.lastPromotedPosition = entry.position;
      } catch (err) {
        this.logger?.warn('auto-drain: queue drain failed; continuing sweep', {
          queueId: entry.id,
          error: errorMessage(err)
        });
      }
    }
  }

  /**
   * The seven ordered steps of contracts/concurrent-drain-and-leases.md §1.
   *
   * The order is load-bearing, not cosmetic. Step 3 ("this queue is busy") and
   * step 4 ("the workspace is at its ceiling") are different limits with
   * different meanings to the operator, and a drain that consulted the ceiling
   * first would attribute the wait to the wrong one.
   *
   * Returns whether a Run was started, which is what moves the round-robin
   * cursor. `drainIfIdle` discards it: its contract is to resolve to `undefined`
   * on every path.
   */
  private async drainQueue(queueId: string): Promise<boolean> {
    // FR-R3-205 — a closed drain starts nothing. Before step 0, so it takes no
    // slot in the per-queue guard and reaches no later step; `drainIfIdle` and
    // every queue of a sweep come through here.
    if (this.closed) return false;
    // Step 0 — Feature 093 (T049): this queue already has a drain deciding for
    // it. A wait of the same shape as every step below: nothing is written,
    // nothing is signalled, and the Task stays pending for the next sweep.
    if (this.drainingQueues.has(queueId)) return false;
    this.drainingQueues.add(queueId);
    try {
      return await this.drainQueueOnce(queueId);
    } finally {
      this.drainingQueues.delete(queueId);
    }
  }

  private async drainQueueOnce(queueId: string): Promise<boolean> {
    // Step 1 — Feature 065 (T010 / FR-003): an `idle-pending` queue MUST NOT
    // auto-promote. The scheduler (or an explicit operator restart via
    // `CMD_START_QUEUE`) owns the transition out of `idle-pending`. This is the
    // single enforcement site.
    const queueState = this.store.getQueue(queueId);
    if (queueState.queueLifecycle === 'idle-pending') return false;
    // Step 2 — paused by the operator or by a system pause. FR-R3-011 — read
    // off the discriminator, the same field step 1 reads. This used to read the
    // legacy `paused` mirror, which the v13 collapse retired to migration input:
    // a record written after the collapse carries no `paused`, so the old read
    // was `undefined` on every queue and this step stopped refusing anything.
    if (queueState.queueLifecycle === 'operator-paused') return false;
    // Step 2a — Feature 195 (T013, FR-002, FR-004, FR-012) — a queue whose
    // effective failure policy is `halt-on-failure` and whose current rows
    // include a failed task starts no further task.
    //
    // Recomputed from `queueState.requests`, the same read step 1 already
    // paid for — no additional store call, no queue-manager call — and
    // nothing about the verdict is written back to `queueState` or to
    // `queueLifecycle` (FR-003): the next attempt asks the same question of
    // whatever rows exist then, which is what makes retrying or removing the
    // failed row clear the halt with no code of its own (FR-009).
    //
    // Sited here, before step 3, for the same reason BUG-003's note gives for
    // ordering waits by what they mean to the operator: a halt is a distinct
    // reason from "busy" or "at the ceiling", and — more load-bearing — this
    // is *before* step 6's `tryAcquire`, so a halted queue's execution lease
    // is never touched (FR-012, AGENTS.md rules 32/33/36/60). The queue that
    // owns the failed task is refused; every other queue's gate chain is
    // unaffected, because each call to this function reads only its own
    // `queueId`'s state.
    const failurePolicy = effectiveQueueFailurePolicy(
      queueState.failurePolicy,
      this.failurePolicyDefault.resolve()
    );
    const haltVerdict = evaluateQueueHalt(failurePolicy, queueState.requests);
    if (haltVerdict !== null) {
      this.workflowBlockedKeys.delete(queueId);
      this.haltedQueues.add(queueId);
      this.startFailures?.recordFailure(queueId, {
        kind: 'halted',
        taskId: haltVerdict.taskId,
        taskName: haltVerdict.taskName
      });
      return false;
    }
    // The halt condition is gone (the failed row was retried, removed, or
    // otherwise stopped blocking). Clear exactly the report this coordinator
    // itself wrote for it — not an admission report from an unrelated attempt
    // — so a queue that has nothing left to start once the halt clears does
    // not keep reporting one anyway (`haltedQueues` is this coordinator's own
    // memory of what it wrote; `QueueStartFailurePort` has no read side by
    // design, see that port's own note, so this is not a second gate on
    // whether to start).
    if (this.haltedQueues.delete(queueId)) {
      this.startFailures?.clear(queueId);
    }
    // Step 3 — this queue is busy. One limit, two readings, on the same terms as
    // step 4 below: neither subsumes the other, so a start needs both.
    //
    // `hasQueueCapacity` counts the queue's in-flight **Task rows**, which is the
    // reading that has always been here. BUG-003 — a Task row leaves that count
    // the moment its Run pauses, while the Run itself keeps the queue's one Run
    // slot, its session and its execution lease. So a paused Run was invisible to
    // every gate in this sequence, and step 7's `admitNew` overwrote its record
    // with the successor's: `setRun(queueId, run)` is a whole-map write and
    // `KEYS.run` holds one Run per queue, so the paused Run was simply gone. No
    // refusal, no audit event, and its Task row stranded at `paused` forever.
    //
    // The second reading asks the Run map directly, which is the authority on
    // whether this queue holds a Run — the Task rows are a projection of it that
    // a pause deliberately removes from the count. Terminal is
    // `isTerminalRunStatus`, the same enumeration `disposeIfEnded` and the
    // execution-lease release read, rather than a locally derived
    // `status !== 'running'` — which would also admit `paused` and reopen exactly
    // this hole.
    //
    // This is a wait of the same shape as every other step: nothing is written,
    // nothing is signalled, the Task stays pending, and the queue drains normally
    // once the operator resumes or cancels the Run that holds it. In particular
    // it sits **before** step 6's `tryAcquire`, so the paused Run's execution
    // lease is never touched — a refusal after the acquire would reach step 7's
    // release path and strip the lease out from under a Run that still owns it.
    //
    // BUG-004 — and this is the one reading in the seven steps that can refuse
    // forever. The paragraph above is why the two readings can disagree at all;
    // when they do because the occupant's Task row was DELETED, no control can
    // reach the Run (every cancel, resume and retry route resolves the row
    // first), so nothing ends it, and no terminal Run re-asks this refusal for
    // this queue. `reportStrandedOccupant` names that case and only that case.
    // It changes no verdict — the `return false` below is the same refusal it
    // always was, on the same reading — so this is not a second gate.
    if (!this.queue.hasQueueCapacity(queueId)) return false;
    const occupant = this.store.getRun(queueId);
    let resumableOccupant: ResumableOccupantRef | null = null;
    if (occupant !== null && !isTerminalRunStatus(occupant.status)) {
      // 192 BUG-001 (FR-009a): admit ONLY the narrow resumable-head case where a paused
      // occupant's own task was returned to `pending` preserving its `runId` (e.g. operator
      // retry of a paused task), read from already-loaded `queueState.requests` without
      // consulting `peekNextPending` before step 5. Every unrelated pending task stays
      // blocked behind the non-terminal occupant (BUG-003).
      const head =
        occupant.status === 'paused' ? this.firstPendingRequest(queueState.requests) : null;
      const resumableHead =
        head !== null && head.id === occupant.featureId && head.runId === occupant.id;
      if (!resumableHead) {
        this.reportStrandedOccupant(queueId, occupant);
        return false;
      }
      resumableOccupant = { featureId: occupant.featureId, runId: occupant.id };
    }
    this.clearStrandedReport(queueId);
    // Step 4 — the workspace is at its concurrency ceiling. A wait, not an
    // error: nothing is written and nothing is signalled, and the next sweep
    // (from a different cursor position) will try again.
    //
    // Feature 093 (T072, FR-014, RS-1) — one gate, two readings of the same
    // operator setting, and a start needs both. `hasExecutionCapacity` measures
    // the Runs this window is actually driving (`sessions.size`), which is what
    // FR-014 says the cap is for and what the pre-feature reading could not see;
    // `hasWorkspaceCapacity` keeps counting persisted in-flight Task rows, which
    // is the workspace-wide reading a second window's Runs also land in. Neither
    // subsumes the other, so dropping either would widen the ceiling somewhere.
    // This stays a single conjunctive predicate at the one existing gate — T074
    // and CLAUDE.md's "no second enforcement site" rule are about *where* the
    // decision is made, and it is made here.
    //
    // `reservedStarts` is added to the driven-Run count so the gate counts the
    // starts already committed to but not yet observable. See the field's own
    // note: without it a concurrent addressed drain spends a slot a suspended
    // sweep has already claimed.
    if (!this.executionSlotFor(queueId)) return false;
    if (!this.queue.hasWorkspaceCapacity()) return false;
    // Feature 093 (T081, FR-011) — step 4b stood here and is gone. It refused a
    // second concurrent start because `KEYS.run` held one `WorkflowRun` and the
    // controller owned one `RunDriver`, so a second `startNew` would have
    // persisted its run over the first one's record. The v10 → v11 migration
    // makes the record per queue and the controller keeps a `RunSession` per
    // queue, so the disagreement between the queue model and the engine that
    // step existed to absorb no longer exists. Nothing above or below it moved:
    // step 4's capacity check is still the one place the concurrency ceiling is
    // enforced, and it now bounds Runs that genuinely execute at once.
    // Step 5 — this queue's pending head, with 261 BUG-004 block observability & occupant alignment.
    const pick: PendingQueuePick =
      this.queue.peekNextPendingPick !== undefined
        ? this.queue.peekNextPendingPick(queueId, resumableOccupant)
        : (() => {
            const req = this.queue.peekNextPending(queueId);
            return req !== null
              ? { kind: 'selected', request: req, activeRootRunId: null }
              : { kind: 'empty' };
          })();
    if (pick.kind === 'blocked-by-active-workflow') {
      if (queueState.requests.some((req) => req.status === 'pending')) {
        const key = `${pick.rootRunId}|${pick.reason}|${pick.zeroMemberRows ? '1' : '0'}`;
        if (this.workflowBlockedKeys.get(queueId) !== key) {
          this.workflowBlockedKeys.set(queueId, key);
          this.logger?.warn(
            `auto-drain: queue ${queueId} blocked by active workflow ${pick.rootRunId} (${pick.reason}, zeroMemberRows=${String(pick.zeroMemberRows)})`
          );
          this.startFailures?.recordFailure(queueId, {
            kind: 'workflow-blocked',
            rootRunId: pick.rootRunId,
            reason: pick.reason,
            zeroMemberRows: pick.zeroMemberRows
          });
        }
      } else {
        this.clearWorkflowBlockedReport(queueId);
      }
      return false;
    }
    this.clearWorkflowBlockedReport(queueId);
    if (pick.kind !== 'selected') return false;
    const next = pick.request;
    // Everything from step 1 to here has been synchronous, so this is the first
    // point at which another drain could interleave — and the last at which this
    // one can still take the slot it was just granted. Reserved here rather than
    // at the gate so a drain that stops at step 5 never holds one.
    this.reservedStarts += 1;
    try {
      return await this.startPendingHead(queueId, next);
    } finally {
      this.reservedStarts -= 1;
    }
  }

  /**
   * FR-R4-F02 (contract U4 G13; hard rule 60) — whether `queueId` may take an execution slot now: it
   * already holds one, or the ceiling has room for one more.
   *
   * THE ONE READER of `hasExecutionCapacity(`. Drain step 4 and an unattended admission both ask
   * here, so the ceiling is decided in one place and stays one conjunctive predicate. A queue whose
   * Run is paused keeps its session and so its slot (FR-014a); counting it again for a resume would
   * refuse the one Run that needs nothing new, and counting a Run with no session as free would take
   * a slot the cap does not have. `reservedStarts` adds the starts committed to and not yet visible.
   */
  private executionSlotFor(queueId: string): boolean {
    return (
      this.controller.holdsSession(queueId) ||
      this.queue.hasExecutionCapacity(this.controller.liveRunCount + this.reservedStarts)
    );
  }

  /**
   * FR-R4-F02 (contract U4 G14) — admit an unattended resume through the one capacity method, and
   * never wait for the Run to finish.
   *
   * `capacity-refused` is a wait and writes nothing, so the caller keeps the wakeup due. A Run that
   * already holds a session needs no new slot, so it reserves none (counting it twice is the defect
   * this feature removes); a Run with none reserves the slot it is about to take, synchronously, in
   * the continuation that read the count, as step 5 does. `hasWorkspaceCapacity()` is not consulted:
   * it counts persisted in-flight Task rows, and a paused Run is not one (research R2).
   */
  public async admitUnattended(
    queueId: string,
    wakeup: UnattendedWakeup
  ): Promise<UnattendedAdmitOutcome> {
    // FR-R4-F06 (FR-022, S4) -- shutdown has begun. The sweep-end listener, the delayed retry and the
    // credit-watchdog restore all arrive here and only the drain checked the flag, so each could resume
    // a Run between `close()` and the runners going down. `ineligible` drops the wakeup: nothing
    // retries it, and a reload rebuilds it from the persisted record.
    if (this.closed) return 'ineligible';
    if (!this.executionSlotFor(queueId)) return 'capacity-refused';
    const needsSlot = !this.controller.holdsSession(queueId);
    if (needsSlot) this.reservedStarts += 1;
    try {
      const resume = await this.controller.admitResume(queueId, { unattended: wakeup });
      if (!resume.resumed) return resume.refusal === 'lease-declined' ? 'lease-declined' : 'ineligible';
      this.startFailures?.clear(queueId);
      this.detach(queueId, resume.completed);
      await this.openOverlapEpisodeIfStarted(queueId);
      return 'admitted';
    } finally {
      if (needsSlot) this.reservedStarts -= 1;
    }
  }

  /**
   * FR-R4-F02 (contract U2 G7) — run `listener` when a drain sweep ends. The admission service
   * retries the wakeups capacity refused here, because a sweep ending is the moment a slot may have
   * freed. A listener's failure is logged and never reaches the sweep's caller.
   */
  public onSweepEnd(listener: () => Promise<void>): void {
    this.sweepEndListeners.push(listener);
  }

  /**
   * FR-R5-F29 (SPEC-07, D7) — re-evaluate eligible queue heads and sweep-end listeners
   * when a shared-quota permit is released or an availability check updates readiness,
   * coalescing through `drainAll()` without bypassing queue order or process capacity.
   */
  public async notifyQuotaCapacityChanged(): Promise<void> {
    if (this.closed) return;
    await this.drainAll();
  }

  private async notifySweepEnd(): Promise<void> {
    for (const listener of this.sweepEndListeners) {
      try {
        await listener();
      } catch (err) {
        this.logger?.warn(`auto-drain: a sweep-end listener failed: ${(err as Error).message}`);
      }
    }
  }

  /**
   * BUG-004 — report step 3's occupant refusal, but only when it is the one
   * that will never be re-asked.
   *
   * A non-terminal occupant is the ORDINARY state of a queue with work in
   * flight, and reporting every one of them would put a failure notice on every
   * busy queue and a refusal on every Start pressed against one — noise that
   * would teach the operator to ignore the surface that matters. What separates
   * the deadlock is that the occupant's Task row is gone: `deleteTask` used to
   * remove the row while leaving a non-terminal Run behind (this bug's Part 1),
   * and the result is a Run that cannot be canceled, resumed or retried, because
   * all three resolve the row first.
   *
   * Whether the report exists changes nothing about whether the queue starts.
   * The refusal is the caller's, unconditional, and identical either way.
   *
   * Gated on the port being wired for the reason its own declaration gives: the
   * gate-order unit tests assert that no collaborator past the failing step was
   * consulted, and a scan that ran without a reader would make that assertion
   * true or false for reasons unrelated to the gate under test.
   */
  private reportStrandedOccupant(queueId: string, occupant: WorkflowRun): void {
    if (this.startFailures === null) return;
    if (this.taskRowExistsAnywhere(occupant.featureId)) {
      // Addressable again — the row was restored or moved back. Drop the report
      // rather than leaving one that now describes a Run the operator can reach.
      this.clearStrandedReport(queueId);
      return;
    }
    this.workflowBlockedKeys.delete(queueId);
    this.strandedQueues.add(queueId);
    this.startFailures.recordFailure(queueId, {
      kind: 'stranded-run',
      runId: occupant.id,
      phase: occupant.currentPhase
    });
  }

  /**
   * Drops the stranded report this coordinator wrote for `queueId`, and only
   * that one. See `strandedQueues` for why the membership check is what makes
   * "only that one" true.
   */
  private clearStrandedReport(queueId: string): void {
    if (!this.strandedQueues.delete(queueId)) return;
    this.startFailures?.clear(queueId);
  }

  private clearWorkflowBlockedReport(queueId: string): void {
    if (!this.workflowBlockedKeys.delete(queueId)) return;
    this.startFailures?.clear(queueId);
  }

  /**
   * Whether any queue in the registry still holds a Task row with this id — the
   * same question `reconcileOrphanedRuns` asks of persisted state at load, asked
   * here of live state.
   *
   * Across ALL queues rather than the Run's own, for the reason that module
   * gives: a Task that moved between queues is still addressable, so the Run
   * naming it is still cancellable and this is not the stranded case.
   */
  private firstPendingRequest(requests: readonly FeatureRequest[]): FeatureRequest | null {
    let best: FeatureRequest | null = null;
    for (const r of requests) {
      if (r.status !== 'pending') continue;
      if (best === null || r.position < best.position) best = r;
    }
    return best;
  }

  private hasNonTerminalOccupant(queueId: string): boolean {
    const occupant = this.store.getRun(queueId);
    return occupant !== null && !isTerminalRunStatus(occupant.status);
  }

  private hasActiveWorkflowOnQueue(queueId: string): boolean {
    return hasStartedActiveRootWorkflowOnQueue(queueId, this.store.getQueue(queueId).requests, this.store.getConnectedRuns?.());
  }

  private taskRowExistsAnywhere(taskId: string): boolean {
    for (const entry of this.store.getQueueRegistry().entries) {
      if (
        this.store
          .getQueue(entry.id)
          .requests.some(
            (request) =>
              request.id === taskId &&
              // 192 BUG-001 (FR-009a): a detached pending row (`runId: null`) cannot
              // address or resume the paused occupant holding the queue, so it must
              // not suppress `'stranded-run'`.
              !(request.status === 'pending' && request.runId === null)
          )
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Steps 6 and 7 — claim the queue's lease and admit its head.
   *
   * Split out so the reservation above has an unmistakable scope: it is held for
   * exactly this call and released on every exit, including the throw the step-7
   * `catch` re-reports as a warning.
   */
  private async startPendingHead(
    queueId: string,
    next: FeatureRequest
  ): Promise<boolean> {
    // Step 6 — claim this queue's execution lease. Losing it means another
    // window is draining this queue right now. Record whether this window
    // already held the claim before acquiring so a refused/failed resume never
    // strips a pre-existing paused Run's lease (192 BUG-001, 092 BUG-003, Hard Rule 4).
    const wasAlreadyHeld = hasHeldQueueClaim(this.executionLease, queueId);
    let acquired: Awaited<ReturnType<ExecutionLeasePort['tryAcquire']>>;
    try {
      acquired = await this.executionLease.tryAcquire(queueId);
    } catch (err) {
      this.logger?.warn('auto-drain: execution lease acquire failed; skipping queue', {
        queueId,
        error: errorMessage(err)
      });
      return false;
    }
    if (!acquired.acquired) return false;
    // Feature FR-R3-003 (T301) — re-check the token between the claim and the
    // start. Step 6 and step 7 are two awaits apart, and the interval is exactly
    // where a stalled window used to be reclaimed and then start anyway.
    if (this.executionLease.hasLease && !(await this.executionLease.hasLease(queueId))) {
      await releaseLeaseLogged(this.executionLease, queueId, this.logger);
      this.logger?.warn(
        `auto-drain: execution lease for queue ${queueId} could not be verified at start; not admitting`
      );
      return false;
    }
    // FR-R3-205 — a close can land during either await above, the claim or the
    // re-check, after the first check passed. Give the lease back and start
    // nothing; this is a wait, so nothing is logged or reported. It sits outside
    // the re-check's `if` so it runs whether or not the port offers one.
    if (this.closed) {
      await releaseLeaseLogged(this.executionLease, queueId, this.logger);
      return false;
    }
    // Step 7 — start. `attempted` is what the failure message names; see the
    // `catch` for why naming it correctly is load-bearing.
    let attempted: 'admitResume' | 'admitNew' = 'admitNew';
    try {
      // If the pending task still carries a runId (preserved by the
      // retry path when the active workspace run matches), try to resume
      // the existing run so the pipeline picks up from the failed phase
      // instead of restarting from scratch.
      if (next.runId) {
        attempted = 'admitResume';
        // Feature 093 (T039) — pattern A: the queue is already the subject of
        // this drain, so the resume names it rather than reaching for whatever
        // Run happened to be persisted.
        const resume = await this.controller.admitResume(queueId);
        if (resume.resumed) {
          // Feature 187 (FR-003) — a start that worked supersedes any report of
          // one that did not. Before `detach`, so an overlap-audit throw cannot
          // leave the queue reporting a failure it has just recovered from; not
          // in a `finally`, which would also run on the throw eleven lines below
          // and erase the report recorded there.
          this.startFailures?.clear(queueId);
          this.detach(queueId, resume.completed);
          await this.openOverlapEpisodeIfStarted(queueId);
          return true;
        }
        // FR-R4-F06 (FR-016, TA3) / 192 BUG-001 (FR-009a) -- a resume refused because the
        // previous backend's tree is still alive, because shutdown has begun, or while a
        // non-terminal occupant still holds the queue is a WAIT. A fresh start would overwrite
        // the queue's Run, so start nothing and release the lease only if step 6 newly claimed it.
        if (
          resume.refusal === 'previous-tree-live' ||
          resume.refusal === 'shutdown-begun' ||
          this.hasNonTerminalOccupant(queueId)
        ) {
          if (!wasAlreadyHeld) {
            await releaseLeaseLogged(this.executionLease, queueId, this.logger);
          }
          return false;
        }
        // Fall through to a fresh start if the run cannot be resumed
        // (e.g. the persisted run no longer matches).
        attempted = 'admitNew';
      }
      // 261 BUG-004 (`FR-009`, `SC-009`): never invoke `admitNew` while a non-terminal
      // occupant still holds `operational_runs` for this queue.
      if (this.hasNonTerminalOccupant(queueId)) {
        if (!wasAlreadyHeld && !this.hasActiveWorkflowOnQueue(queueId)) {
          await releaseLeaseLogged(this.executionLease, queueId, this.logger);
        }
        return false;
      }
      // Feature 093 (T049a) — awaited to admission, not to completion. The Task
      // is in flight by the time this resolves, so the rest of the sweep reads
      // current capacity; the Run itself proceeds alongside it.
      const admission = await this.controller.admitNew(next, null);
      if (admission.refusal !== undefined) {
        if (!wasAlreadyHeld || !this.hasActiveWorkflowOnQueue(queueId)) {
          await releaseLeaseLogged(this.executionLease, queueId, this.logger);
        }
        const message = admission.refusalMessage ?? admission.refusal;
        this.logger?.warn(
          `auto-drain: controller.admitNew refused for queue ${queueId} (${admission.refusal}): ${message}`
        );
        this.startFailures?.recordFailure(queueId, {
          kind: 'admission',
          admission: 'admitNew',
          message
        });
        return false;
      }
      this.startFailures?.clear(queueId);
      this.detach(queueId, admission.completed);
      await this.openOverlapEpisodeIfStarted(queueId);
      return true;
    } catch (err) {
      // Release the lease we acquired — if the admission throws before
      // `RunDriver.drive()` enters its own scope, this queue would stay
      // claimed until STALENESS_THRESHOLD_MS (15s). Never strip a pre-existing
      // held lease while a non-terminal paused occupant still owns the queue.
      if (
        !(
          wasAlreadyHeld &&
          ((attempted === 'admitResume' && this.hasNonTerminalOccupant(queueId)) ||
            this.hasActiveWorkflowOnQueue(queueId))
        )
      ) {
        await releaseLeaseLogged(this.executionLease, queueId, this.logger);
      }
      // FR-R3-089 — name the queue, and the admission that actually failed.
      //
      // This read `controller.startNew failed`, a call the drain has not made
      // since Feature 093 (T049a) narrowed `deps.controller` to the admission
      // pair — the narrowing whose entire purpose is that this module *cannot*
      // reach `startNew`. And `startNew` still exists on the controller, so the
      // message did not read as stale. It read as a lead, and it pointed at a
      // function that was never on this path.
      //
      // It matters more here than a wrong name usually does, because this
      // warning is the *only* trace a failed start leaves. Every other refusal
      // in the seven steps is re-asked by a terminal Run's own sweep; this one
      // cannot be, because no Run started and so none will end. The next sweep
      // within the session comes from some other queue's Run terminating, and
      // there may not be one; the next guaranteed one is at activation. An
      // operator asking why a queue stopped therefore has this line and nothing
      // else, and a sweep visits several queues, so it names which one. It does
      // not name the Task: the description is operator-authored content, on the
      // same terms as FR-038a keeps a queue name out of the audit log.
      this.logger?.warn(
        `auto-drain: controller.${attempted} failed for queue ${queueId}: ${(err as Error).message}`
      );
      // Feature 187 (FR-001, FR-002, FR-011) — and the same failure, reported to
      // whoever does *not* open a log. The line above is the record for a
      // maintainer; this is the record for the operator watching a queue that
      // reads `Active (waiting)` and cannot tell a fault from a turn in the
      // queue. Written here, inside step 7's own `catch`, because that is the
      // only refusal of the seven that is a fault rather than a wait — hoisting
      // it into `drainQueue` would report the other six as failures too.
      //
      // Nothing else happens. No lifecycle is written, no retry is scheduled:
      // the queue stays unheld, so the next trigger re-attempts it exactly as it
      // re-attempts every other refusal (FR-005, FR-006).
      this.startFailures?.recordFailure(queueId, {
        kind: 'admission',
        admission: attempted,
        message: (err as Error).message
      });
      return false;
    }
  }

  /**
   * Feature 093 (T049a) — let an admitted Run proceed without the drain.
   *
   * `completed` resolves at the Run's terminal transition, and the sweep has no
   * further interest in it: the terminal path owns the record write, the lease
   * release and the next sweep's trigger. What the drain must not do is drop the
   * promise on the floor — an unobserved rejection is a process-level warning in
   * the Extension Host, and this one would name a Run the operator can see.
   *
   * It is retained, not merely observed, because "the sweep finished" and "the
   * Runs it started finished" became two different moments the instant the drain
   * stopped awaiting completion. `settled()` below is how the second one is
   * asked for; without the retention there would be nothing left to ask.
   */
  private detach(queueId: string, completed: Promise<void>): void {
    const observed = completed
      .catch((err) =>
        this.logger?.warn(
          `auto-drain: run on queue ${queueId} ended abnormally: ${(err as Error).message}`
        )
      )
      .finally(() => {
        this.detachedDrives.delete(observed);
      });
    this.detachedDrives.add(observed);
  }

  /**
   * Feature 093 (T049a) — resolve once every Run this coordinator has started is
   * over.
   *
   * Deliberately not folded into `drainAll()`: awaiting there is the
   * serialization this feature removes. This is the separate question, for the
   * callers that genuinely have to know — an orderly disposal that must not tear
   * the host down mid-Run, and tests asserting on a Run's terminal state.
   *
   * The loop re-reads the set because a Run may start another sweep as it
   * terminates, and that sweep's Runs are new members. It converges when a pass
   * adds nothing, which is the same fixpoint `drainAll`'s own re-sweep uses.
   */
  public async settled(): Promise<void> {
    while (this.detachedDrives.size > 0) {
      await Promise.allSettled([...this.detachedDrives]);
    }
  }

  /** Where this sweep begins: just past the queue promoted most recently. */
  private sweepStartIndex(entries: readonly { position: number }[]): number {
    if (this.lastPromotedPosition === null) return 0;
    const previous = entries.findIndex((e) => e.position === this.lastPromotedPosition);
    // A `-1` here means the queue we last promoted has since been deleted, and
    // `(-1 + 1) % n` restarts the sweep at the head — the same place a fresh
    // session starts, which is the right answer when the cursor's referent is
    // gone.
    return (previous + 1) % entries.length;
  }

  /**
   * Feature 092 (T066, FR-038) — open an overlap episode if this start is the
   * one that made the workspace concurrent, and record it exactly once.
   */
  private async openOverlapEpisodeIfStarted(queueId: string): Promise<void> {
    if (!this.auditWriter) return;
    if (this.overlapEpisodeOpen) return;
    const inFlight = this.queue.inFlightCount();
    if (inFlight < OVERLAP_THRESHOLD) return;
    this.overlapEpisodeOpen = true;
    await this.appendOverlapAudit(queueId);
  }

  /** The episode ends when the workspace falls back below two Runs in flight. */
  private async closeOverlapEpisodeIfEnded(): Promise<void> {
    if (!this.auditWriter) return;
    if (!this.overlapEpisodeOpen) return;
    if (this.queue.inFlightCount() < OVERLAP_THRESHOLD) this.overlapEpisodeOpen = false;
  }

  /**
   * FR-023a's core payload plus `queueIds`. Identifiers only — FR-038a: a queue
   * name is operator-authored content and never reaches the audit log, and
   * neither does a Task description. Best-effort: a failed append must not
   * unstart a Run that is already executing.
   */
  private async appendOverlapAudit(queueId: string): Promise<void> {
    const queueIds = [...this.store.getQueueRegistry().entries]
      .sort((a, b) => a.position - b.position)
      .map((entry) => entry.id)
      .filter((id) => this.queue.inFlightCount(id) > 0);
    try {
      await this.auditWriter?.append({
        runId: '',
        phase: 'concurrency',
        iteration: 0,
        eventType: 'runs-overlapped',
        outcome: 'info',
        payload: {
          queueId,
          eventType: 'runs-overlapped',
          occurredAt: Date.now(),
          transitionReason: 'concurrent-run-started',
          queueIds
        }
      });
    } catch (err) {
      this.logger?.warn(`overlap audit append failed: ${(err as Error).message}`);
    }
  }
}
