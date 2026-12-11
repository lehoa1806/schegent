import { QueueManager } from '../queue/queue-manager';
import { finishTaskRowIfEligible, terminalCapture } from '../queue/terminal-capture';
import type { SanitizedLogger } from '../lib/logger';
import {
  isTerminalRunStatus,
  type TerminalTransitionIntent,
  type WorkflowRun
} from '../state/workflow-run';
import type { FeatureRequestStatus, TerminalRequestStatus } from '../queue/feature-request';
import { decideTaskTransition } from '../queue/task-transition-decision';
import { STALENESS_THRESHOLD_MS } from '../state/lock';
import { queueResource } from '../state/ownership-registry';
import { type WorkspaceStateStore } from '../state/workspace-state';
import { isTerminalIntentSupersededByTask } from '../state/workspace-state-terminal';
import { terminalJournalWarning } from '../state/terminal-transition-journal';
import type { HistoryRecorder } from './history-recorder';
import {
  isAtomicallyProjectedTerminalRun,
  isOwnershipRefusal
} from './terminal-transition-refusal';
export { isOwnershipRefusal };

export const DEFAULT_PERIODIC_REPLAY_INTERVAL_MS = 60_000;
export const DEFAULT_PERIODIC_REPLAY_MAX_PER_TICK = 8;

export interface PeriodicTerminalReplayOptions {
  readonly intervalMs?: number | undefined;
  readonly maxPerTick?: number | undefined;
  readonly isPrimary: () => boolean | Promise<boolean>;
  readonly selfOwnerId?: string | (() => string | undefined) | undefined;
}

export type AtomicHistoryRecorderPort = Pick<
  HistoryRecorder,
  'record' | 'prepareRecord' | 'discardEvicted'
> &
  Partial<Pick<HistoryRecorder, 'hasHistoryStore' | 'canPrepareForStore'>>;

function supportsAtomicHistory(
  history: Pick<HistoryRecorder, 'record'>,
  store: WorkspaceStateStore
): history is AtomicHistoryRecorderPort {
  if (Object.hasOwn(history, 'record')) return false;
  const candidate = history as Partial<AtomicHistoryRecorderPort>;
  if (
    typeof candidate.prepareRecord !== 'function' ||
    typeof candidate.discardEvicted !== 'function'
  ) {
    return false;
  }
  if (candidate.hasHistoryStore === true && typeof candidate.canPrepareForStore === 'function') {
    return candidate.canPrepareForStore(store);
  }
  return true;
}

/** Why an intent was dropped without writing anything: its Run has moved on, or the table refuses the finish. */
type DropReason = 'resumed' | 'other-run' | 'other-status' | 'refused';

/**
 * FR-R3-009 — the durable cumulative-totals rollup's append hook.
 *
 * Structural, not an import of `metrics/`: the coordinator's job is the terminal
 * transition, and it should not learn what a rollup record contains. The
 * implementation lives in `metrics/terminal-run-rollup-recorder.ts`.
 */
export interface TerminalRollupHook {
  recordTerminalRun(run: WorkflowRun): Promise<void>;
}

/**
 * Durable, idempotent terminal transition journal. The intent is persisted
 * before the terminal run record. FR-R3-196 — `complete` then reads the task row
 * once and resolves the intent to one of five outcomes before it writes anything:
 * the row is gone, in flight for another Run, already in the intent's status, updated
 * since the intent was journalled, or untouched. Only an interrupted transition (the
 * untouched row) writes the Run and the row, and activation replay takes that path to
 * repair a crash at any intermediate step. The intent clears once the projection has
 * landed and history is durable, and is dropped without a write when its Run has
 * moved on.
 *
 * Feature 093 (T048) — one entry per in-flight transition, keyed by run id.
 * With one ambient intent, two Runs finishing at once meant the second `begin()`
 * overwrote the first's entry and the first `complete()` cleared the record for
 * both, so a crash before the second Run's queue/history projection had nothing
 * to replay.
 *
 * Keyed by **run id**, a deviation from the task's `queueId` wording recorded in
 * tasks.md: the key exists to keep two transitions from colliding, and every
 * call site holds the Run while none holds its queue. Resolving one would mean
 * falling back to the reserved queue when the Task row is gone — which is the
 * common case during replay, and would let a stranded entry collide with the
 * default queue's live one, reintroducing the very defect being removed. Run ids
 * are unique across queues, so an entry still names exactly one queue, and the
 * queue-addressed `setRun` below still resolves it from the Task row.
 */
export const LOST_NOTICED_RUNS_MAX = 256;

export class TerminalTransitionCoordinator {
  constructor(
    private readonly store: WorkspaceStateStore,
    private readonly queue: Pick<QueueManager, 'finish'>,
    private readonly history: Pick<HistoryRecorder, 'record'>,
    private readonly logger: SanitizedLogger,
    /**
     * FR-R3-009 — optional so every existing harness that builds a coordinator
     * directly keeps working; a coordinator without it simply writes no rollup,
     * and cumulative totals then fall back to the retained audit corpus.
     */
    private readonly rollup?: TerminalRollupHook
  ) {}

  /**
   * FR-R9-02 — exposes this coordinator's atomic-capable `HistoryRecorder` when the controller
   * itself was wired without a `historyStore`, ensuring live single-batch projection neither drops
   * history nor bypasses a custom/spied `HistoryStore` owned by the coordinator.
   */
  public resolveAtomicHistoryFallback(
    store: WorkspaceStateStore
  ):
    | { readonly kind: 'none' }
    | { readonly kind: 'incompatible' }
    | { readonly kind: 'ready'; readonly recorder: AtomicHistoryRecorderPort } {
    const candidate = this.history as Partial<AtomicHistoryRecorderPort>;
    if (candidate.hasHistoryStore === false) return { kind: 'none' };
    if (supportsAtomicHistory(this.history, store)) {
      return { kind: 'ready', recorder: this.history };
    }
    return { kind: 'incompatible' };
  }

  /** Run id → the `createdAt` of the intent THIS instance wrote; see `abandonRefused`. */
  private readonly writtenHere = new Map<string, number>();
  /** Run ids whose lost-ownership notice has been logged (FR-006: once per Run). */
  private readonly lostNoticed = new Set<string>();

  /**
   * The journalled intent for a Run, or undefined. Read through a `Partial` so the absence is part
   * of the type: the guards that follow are then meaningful both to `npm run lint`, where a bare
   * indexed read is typed present, and to the strictness ratchet, where it is typed possibly absent.
   */
  private journalledIntent(runId: string): TerminalTransitionIntent | undefined {
    const intents: Readonly<Partial<Record<string, TerminalTransitionIntent>>> =
      this.store.getTerminalTransitionIntents();
    return intents[runId];
  }

  /**
   * Journal the intent, and return the `createdAt` it carries: the one it wrote, or
   * the one it kept. `null` for a nonterminal Run, which journals nothing.
   *
   * FR-R4-F01 (decision TA2) — the value is what a refused commit hands back to
   * `abandonRefused`, so that only the intent THIS window wrote can be removed.
   */
  public async begin(run: WorkflowRun, description?: string): Promise<number | null> {
    if (!isTerminalRunStatus(run.status)) return null;
    const existing = this.journalledIntent(run.id);
    if (existing && existing.run.status === run.status) {
      if (existing.description !== undefined || description === undefined) return existing.createdAt;
      // FR-R3-071 — an intent journalled early (the controller's begin carries no
      // description) is upgraded when `complete()` re-begins with one, so a crash
      // after this point replays the operator's text rather than the feature id.
      // FR-R3-196 — the upgrade keeps the first `createdAt`: replay compares the task
      // row's `updatedAt` against it, and a re-stamp would move the clock past a resume.
      await this.store.setTerminalTransitionIntent(run.id, { ...existing, description });
      return existing.createdAt;
    }
    const createdAt = Date.now();
    const taskRow =
      typeof this.store.getRequest === 'function' ? this.store.getRequest(run.featureId) : null;
    const taskRevision = taskRow !== null ? (taskRow.taskRevision ?? 0) : undefined;
    const located =
      (typeof this.store.findRunById === 'function' ? this.store.findRunById(run.id) : null) ??
      (typeof this.store.findRunByTask === 'function'
        ? this.store.findRunByTask(run.featureId)
        : null);
    let writtenAtFence = run.writtenAtFence;
    if (located !== null && typeof this.store.runCommitClaim === 'function') {
      try {
        const claim = this.store.runCommitClaim(located.queueId);
        if ('fence' in claim && typeof claim.fence === 'number') {
          writtenAtFence = claim.fence;
        }
      } catch {
        // Claim already lost; leave `writtenAtFence` at `run.writtenAtFence` so the commit step handles refusal cleanly.
      }
    }
    await this.store.setTerminalTransitionIntent(run.id, {
      schemaVersion: 1,
      run,
      createdAt,
      ...(description !== undefined ? { description } : {}),
      ...(taskRevision !== undefined ? { taskRevision } : {}),
      ...(writtenAtFence !== undefined ? { writtenAtFence } : {})
    });
    this.writtenHere.set(run.id, createdAt);
    return createdAt;
  }

  /**
   * FR-R4-F01 (FR-006, contract C4 G13) — this window's terminal commit was refused
   * because it no longer owns the queue. The outcome stays in memory: nothing is
   * written to Run or Queue state, and the intent this window journalled for it is
   * removed so that no later `replay()` writes it over the winner.
   *
   * Only an intent THIS instance wrote is removed, and only while the journalled
   * `createdAt` is still the one it wrote. The journal is keyed by Run id, which a
   * rival that took the queue over shares, so an intent with another `createdAt` is
   * the winner's, and one this instance merely kept (a crashed predecessor's, say)
   * is not its to clear. The notice is logged once per Run id.
   */
  public async abandonRefused(
    run: WorkflowRun,
    createdAt: number,
    reason: 'ownership-lost' | 'fence-superseded',
    queueId?: string
  ): Promise<void> {
    const mine = this.writtenHere.get(run.id) === createdAt;
    this.writtenHere.delete(run.id);
    if (mine) {
      try {
        await this.store.removeTerminalIntentIfOwn(run.id, createdAt);
      } catch {
        // The intent stays journalled. `replay()` defers while a live rival holds
        // the queue, so a failed removal is reported and not escalated.
        this.logger.warn(
          `terminal-transition: intent for run ${run.id.slice(0, 8)} could not be removed after a lost claim`
        );
      }
    }
    if (this.lostNoticed.has(run.id)) return;
    if (this.lostNoticed.size >= LOST_NOTICED_RUNS_MAX) {
      const oldest = this.lostNoticed.values().next().value;
      if (oldest !== undefined) this.lostNoticed.delete(oldest);
    }
    this.lostNoticed.add(run.id);
    this.logger.warn('terminal-transition: terminal outcome held in memory after a lost claim', {
      queueId: queueId ?? null,
      runId: run.id.slice(0, 8),
      reason,
      outcome: 'held-in-memory'
    });
  }

  /**
   * 239 BUG-003 (FR-006, G13) — withdraw a journalled intent this instance wrote
   * when `updateRun` refused the transition with `stale-run-id` or
   * `run-status-precondition` (e.g., operator cancel already committed).
   */
  public async abandonRaceRefused(run: WorkflowRun, createdAt: number): Promise<void> {
    const mine = this.writtenHere.get(run.id) === createdAt;
    this.writtenHere.delete(run.id);
    if (!mine) return;
    try {
      await this.store.removeTerminalIntentIfOwn(run.id, createdAt);
    } catch {
      this.logger.warn(
        `terminal-transition: intent for run ${run.id.slice(0, 8)} could not be removed after race refusal`
      );
    }
  }

  public async complete(run: WorkflowRun, description: string): Promise<void> {
    if (!isTerminalRunStatus(run.status)) return;
    if (!isAtomicallyProjectedTerminalRun(run)) {
      const createdAt = await this.begin(run, description);
      const canUseAtomic =
        typeof this.store.projectTerminalTransitionAtomically === 'function' &&
        this.queue instanceof QueueManager &&
        !Object.hasOwn(this.queue, 'finish') &&
        supportsAtomicHistory(this.history, this.store);
      if (canUseAtomic) {
        if (!(await this.completeViaAtomicBatch(run, description, createdAt, this.history))) {
          return;
        }
      } else {
        const row = this.store.getRequest(run.featureId);
        const journalled = this.journalledIntent(run.id);
        try {
          if (row === null) {
            await this.projectRowGone(run, description);
          } else if (row.status === 'in-flight' && row.runId !== run.id) {
            await this.drop(run, 'other-run');
          } else if (row.status === run.status) {
            await this.projectLanded(run, description);
          } else if (isTerminalIntentSupersededByTask(row, journalled)) {
            await this.drop(run, row.status === 'in-flight' ? 'resumed' : 'other-status');
          } else if (!(await this.projectInterrupted(run, description, row.status, createdAt))) {
            return;
          }
        } catch (error) {
          this.logger.warn(`terminal-transition: replay remains pending: ${(error as Error).message}`);
        }
      }
    }

    // FR-R3-009 (T390/T391) — one rollup record per terminal run, appended here
    // because both terminal callers and the crash-replay loop funnel through this
    // method; the writer's run-id idempotence keeps a repeat at zero appends.
    //
    // Outside the `try` above deliberately: the queue/history projection is the
    // durable half and owns the journalled intent, and a rollup failure must not
    // leave that intent uncleared. The rollup is a derived summary — best-effort
    // with respect to run progress, reported through evidence health, never a
    // reason a terminal transition does not complete.
    try {
      await this.rollup?.recordTerminalRun(run);
    } catch (error) {
      this.logger.warn(`terminal-transition: metrics rollup append failed: ${(error as Error).message}`);
    }
  }

  /**
   * FR-R9-02 — single-batch recovery/replay projection committing Run + Task + History +
   * intent clearance in one `BEGIN IMMEDIATE` transaction (sidecar description written
   * outside the transaction first). Returns `false` when the Run write was refused so
   * `complete()` returns before the rollup hook.
   */
  private async completeViaAtomicBatch(
    run: WorkflowRun,
    description: string,
    createdAt: number | null,
    history: AtomicHistoryRecorderPort
  ): Promise<boolean> {
    if (!(await this.canCommitAsPrimary())) {
      return false;
    }
    const alreadyHeld = this.store.getHistory().some((entry) => {
      const candidate = entry as { runId?: unknown; terminalStatus?: unknown };
      return candidate.runId === run.id && candidate.terminalStatus === run.status;
    });
    const row = this.store.getRequest(run.featureId);
    const journalled = this.journalledIntent(run.id);
    const willDrop =
      row !== null &&
      ((row.status === 'in-flight' && row.runId !== run.id) ||
        (row.status !== run.status &&
          (isTerminalIntentSupersededByTask(row, journalled) ||
            !decideTaskTransition({
              operation: 'finish',
              currentStatus: row.status,
              targetStatus: run.status as TerminalRequestStatus,
              queueAlreadyHasDifferentInFlight: false
            }).eligible)));
    const prepared =
      alreadyHeld || willDrop
        ? ({ outcome: 'skipped-no-store' } as const)
        : await history.prepareRecord(
            run,
            description,
            run.status as 'completed' | 'failed' | 'canceled'
          );
    if (prepared.outcome === 'failed') {
      this.logger.warn(
        `terminal-transition: replay remains pending: history record failed (${prepared.code})`
      );
    }
    const active = this.store.findRunByTask(run.featureId);
    const taskQueueId =
      this.queue instanceof QueueManager
        ? (this.queue.queueIdForExistingTask(run.featureId) ?? undefined)
        : undefined;
    const activeQueueId =
      active !== null && active.run.id === run.id ? active.queueId : taskQueueId;
    try {
      const res = await this.store.projectTerminalTransitionAtomically({
        mode: 'recovery',
        run,
        resolveRecoveryClaim: (qId) => this.store.runCommitClaim(qId),
        finishTaskRow: finishTaskRowIfEligible,
        captured: terminalCapture(run),
        historyEntry:
          prepared.outcome === 'ready'
            ? { queueId: prepared.queueId, entry: prepared.entry }
            : null,
        clearIntent: prepared.outcome !== 'failed'
      });
      if (res.evictedHistory.length > 0) {
        await history.discardEvicted(res.evictedHistory);
      }
      if (res.outcome === 'dropped' && res.dropReason !== undefined) {
        this.logger.info(
          `terminal-transition: intent for run ${run.id.slice(0, 8)} dropped: ${res.dropReason}`
        );
      } else if (res.outcome === 'projected' && res.rowGone === true) {
        this.logger.info(
          `terminal-transition: intent for run ${run.id.slice(0, 8)} cleared: task row gone`
        );
      }
      return true;
    } catch (error) {
      if (createdAt !== null && isOwnershipRefusal(error)) {
        await this.abandonRefused(run, createdAt, error.reason, activeQueueId);
        return false;
      }
      this.logger.warn(`terminal-transition: replay remains pending: ${(error as Error).message}`);
      return false;
    }
  }

  /** The Run has moved on, or the table refuses the finish: nothing is written and the intent goes. */
  private async drop(run: WorkflowRun, reason: DropReason): Promise<void> {
    await this.store.setTerminalTransitionIntent(run.id, null);
    this.logger.info(`terminal-transition: intent for run ${run.id.slice(0, 8)} dropped: ${reason}`);
  }

  /**
   * The task was removed. There is nothing to project to the queue, and the Run record is never
   * written: without a row nothing can tell a resumed or later-canceled Run from an interrupted one.
   */
  private async projectRowGone(run: WorkflowRun, description: string): Promise<void> {
    if (!(await this.recordHistoryIfAbsent(run, description))) return;
    await this.store.setTerminalTransitionIntent(run.id, null);
    this.logger.info(
      `terminal-transition: intent for run ${run.id.slice(0, 8)} cleared: task row gone`
    );
  }

  /** The row is already in the intent's status: only history can still be missing. */
  private async projectLanded(run: WorkflowRun, description: string): Promise<void> {
    if (await this.recordHistoryIfAbsent(run, description)) {
      await this.store.setTerminalTransitionIntent(run.id, null);
    }
  }

  /**
   * Today's projection for a transition a crash interrupted: the Run, then the row, then history.
   * Returns false when the Run write was refused, which ends `complete` before the rollup append,
   * as it always has.
   */
  private async projectInterrupted(
    run: WorkflowRun,
    description: string,
    rowStatus: FeatureRequestStatus,
    createdAt: number | null
  ): Promise<boolean> {
    // FR-R3-196 — ask the queue's own table before writing anything. A finish it would refuse
    // (`paused → failed`, say) can never land, so the Run is not written for it either.
    const decision = decideTaskTransition({
      operation: 'finish',
      currentStatus: rowStatus,
      targetStatus: run.status as TerminalRequestStatus,
      queueAlreadyHasDifferentInFlight: false
    });
    if (!decision.eligible) {
      await this.drop(run, 'refused');
      return true;
    }
    // Feature 093 (T039) — pattern C-2, and deliberately `findRunByTask` rather
    // than `queueIdForTask`: the latter falls back to the reserved queue when
    // the Task row is gone, which is safe for a mutation that then finds
    // nothing but not for a write, where it would stamp this terminal Run over
    // whatever the default queue holds in flight. Both halves or neither.
    //
    // A replay whose Run record has already been cleared resolves to nothing
    // and writes nothing — the queue and history projection below is the
    // durable half and still runs, which is exactly what replay is for.
    const active = this.store.findRunByTask(run.featureId);
    if (active !== null && active.run.id === run.id) {
      // FR-R3-077 made this commit point fenced, so it can now REFUSE — a lease
      // this window no longer holds, or an ownership record that could not be
      // read. The intent stays journalled either way, which is what the next
      // activation replays; what must NOT happen is the refusal escaping this
      // method. `RunDriver` calls `complete()` from a `finally`, so a throw here
      // skipped the execution-lease release and the auto-drain behind it and
      // left the queue holding a lease forever — a wedge, from a transient read.
      //
      // FR-R4-F01 (FR-006) — the two refusals that mean "this window no longer owns
      // the queue" are the exception to "the intent stays journalled": replaying
      // them is how the loser's outcome reached the winner's Run. They end here.
      try {
        await this.store.setRun(
          active.queueId,
          run,
          this.store.runCommitClaim(active.queueId),
          'recovery'
        );
      } catch (error) {
        if (createdAt !== null && isOwnershipRefusal(error)) {
          await this.abandonRefused(run, createdAt, error.reason, active.queueId);
          return false;
        }
        this.logger.warn(
          `terminal-transition: replay remains pending: ${(error as Error).message}`
        );
        return false;
      }
    }
    // FR-R3-153 (T1638) — `finish` is now typed to `TerminalRequestStatus`
    // itself, so this cast names that shared type instead of repeating an
    // inline literal union. It cannot be dropped outright: `isTerminalRunStatus`
    // is a plain boolean check, not a type predicate, so TypeScript does not
    // narrow `run.status` from `WorkflowRunStatus` on its own — widening that
    // guard's signature is a separate, unrelated file's concern.
    const finished = await this.queue.finish(run.featureId, run.status as TerminalRequestStatus);
    // FR-R3-153 — `finish` refuses a transition outside the closed table by
    // returning `{ ok: false, reason }` rather than throwing, so the caller's
    // `catch` never sees that refusal. The pre-check above admitted this finish, so a refusal
    // here means the row changed in between: the projection can never land, and the intent goes.
    if (finished.ok === false) {
      await this.drop(run, 'refused');
      return true;
    }
    if (await this.recordHistoryIfAbsent(run, description)) {
      await this.store.setTerminalTransitionIntent(run.id, null);
    }
    return true;
  }

  /**
   * FR-R3-196 — true once history is durable for this ending: an entry for the Run id and terminal
   * status is already held in any queue partition, or `record` has just made one. False keeps the
   * intent journalled. The scan is across partitions because a row-less entry is filed under
   * `__unattributed__`, which the store's own per-partition repeat check does not see.
   */
  private async recordHistoryIfAbsent(run: WorkflowRun, description: string): Promise<boolean> {
    const held = this.store.getHistory().some((entry) => {
      const candidate = entry as { runId?: unknown; terminalStatus?: unknown };
      return candidate.runId === run.id && candidate.terminalStatus === run.status;
    });
    if (held) return true;
    const recorded = await this.history.record(
      run,
      description,
      run.status as 'completed' | 'failed' | 'canceled'
    );
    // FR-R3-071 — the intent clears only when history is durable (or a store
    // is deliberately absent). `record` used to swallow its failures, so a
    // failed append still cleared the repair intent and the crash-replay this
    // journal exists for had nothing to replay.
    if (recorded.outcome === 'failed') {
      this.logger.warn(
        `terminal-transition: replay remains pending: history record failed (${recorded.code})`
      );
      return false;
    }
    return true;
  }

  /**
   * FR-R4-F01 — why `intent`'s replay must wait, or `null` when it may run.
   *
   * The queue is the Run's own (`findRunById`, then the Task's Run), never a
   * fallback: a Run whose record is gone names no queue, and with no queue there
   * is no execution record to write over, so nothing waits. Two reads, because
   * `OwnershipRegistry.read` answers `null` for a record it could not read as well
   * as for one that does not exist; `verify` is what reports the unreadable case.
   * A record that cannot be read is treated as a rival: the cost of waiting is one
   * more activation, the cost of guessing wrong is the winner's Run.
   */
  private async deferralReason(
    run: WorkflowRun,
    selfOwnerId: string
  ): Promise<'live-rival' | 'unreadable' | null> {
    const queueWithLookup: Pick<QueueManager, 'finish'> &
      Partial<Pick<QueueManager, 'queueIdForExistingTask'>> = this.queue;
    const queueId =
      this.store.findRunById(run.id)?.queueId ??
      this.store.findRunByTask(run.featureId)?.queueId ??
      (typeof queueWithLookup.queueIdForExistingTask === 'function'
        ? (queueWithLookup.queueIdForExistingTask(run.featureId) ?? undefined)
        : undefined);
    if (queueId === undefined) return null;
    const resource = queueResource(queueId);
    const readable = await this.store.ownership.verify(resource, selfOwnerId, 0);
    if (readable.outcome === 'unavailable') return 'unreadable';
    const holder = (await this.store.ownership.read(resource))?.holder ?? null;
    if (holder === null || holder.ownerId === selfOwnerId) return null;
    return Date.now() - holder.heartbeatAt <= STALENESS_THRESHOLD_MS ? 'live-rival' : null;
  }

  /**
   * Feature 093 (T048) — replay every pending transition, not just one.
   *
   * Sequential, and each entry is isolated by its own `try`: an entry whose
   * projection still cannot complete leaves itself journalled for the next
   * activation, and must not stop the entries behind it from replaying. A single
   * failure aborting the loop would strand transitions for reasons that have
   * nothing to do with them.
   */
  private async canCommitAsPrimary(): Promise<boolean> {
    const storeWithPrimacy: Partial<Pick<WorkspaceStateStore, 'canCommitConnectedRun'>> =
      this.store;
    if (typeof storeWithPrimacy.canCommitConnectedRun === 'function') {
      return storeWithPrimacy.canCommitConnectedRun.call(this.store);
    }
    return true;
  }

  public async replay(
    selfOwnerId?: string,
    maxIntents?: number,
    shouldContinue?: () => boolean | Promise<boolean>
  ): Promise<void> {
    if (!(await this.canCommitAsPrimary())) {
      this.logger.info('terminal-transition: replay skipped because window is not primary');
      return;
    }
    const storeWithInspect: Partial<Pick<WorkspaceStateStore, 'inspectTerminalTransitionJournal'>> =
      this.store;
    const inspection = storeWithInspect.inspectTerminalTransitionJournal?.call(this.store);
    if (inspection !== undefined && inspection.status === 'unreadable-envelope') {
      this.logger.warn(terminalJournalWarning(inspection), {
        reason: inspection.envelopeReason ?? 'corrupt-envelope'
      });
      return;
    }
    if (inspection !== undefined && inspection.status === 'degraded') {
      this.logger.warn(terminalJournalWarning(inspection), {
        preservedCount: inspection.preservedCount,
        preservedRunIds: inspection.preservedRunIds
      });
    }
    const cap =
      maxIntents !== undefined && Number.isFinite(maxIntents) && maxIntents >= 0
        ? Math.floor(maxIntents)
        : Number.POSITIVE_INFINITY;
    const scanCap = Number.isFinite(cap) ? Math.max(cap * 8, 64) : Number.POSITIVE_INFINITY;
    let processed = 0;
    let scanned = 0;
    for (const intent of Object.values(this.store.getTerminalTransitionIntents())) {
      if (processed >= cap || scanned >= scanCap) break;
      if (shouldContinue !== undefined && (await shouldContinue()) !== true) break;
      scanned += 1;
      try {
        // FR-R4-F01 (contract C4 G14) — an intent whose queue a live rival holds is
        // left journalled for the next activation. Replaying it is how a loser's
        // outcome reached the winner's Run. Only a caller that says who it is can
        // be told apart from the rival, so a bare `replay()` is unchanged.
        if (selfOwnerId !== undefined) {
          const deferral = await this.deferralReason(intent.run, selfOwnerId);
          if (deferral !== null) {
            this.logger.info(
              `terminal-transition: replay of run ${intent.run.id.slice(0, 8)} deferred: ${deferral}`
            );
            continue;
          }
        }
        processed += 1;
        // FR-R3-071 — the journalled description is what the interrupted
        // transition was completing with; only a legacy intent (or one written
        // by the controller's early begin) forces the featureId substitution,
        // and the substitution is logged rather than silent.
        if (intent.description === undefined) {
          this.logger.warn(
            `terminal-transition: intent for run ${intent.run.id} carries no description; replaying with featureId`
          );
        }
        await this.complete(intent.run, intent.description ?? intent.run.featureId);
      } catch (error) {
        this.logger.warn(
          `terminal-transition: replay of run ${intent.run.id} failed: ${(error as Error).message}`
        );
      }
    }
  }

  /**
   * FR-R9-02 (FR-008) — bounded periodic replay for primary windows.
   * Strictly gated on `options.isPrimary()` so secondary/read-only windows never replay.
   * Timer is `.unref()`'d so it never keeps the host event loop alive and cleanly stops on `dispose()`.
   */
  public startPeriodicReplay(options: PeriodicTerminalReplayOptions): { dispose(): void } {
    const rawInterval = options.intervalMs ?? DEFAULT_PERIODIC_REPLAY_INTERVAL_MS;
    const intervalMs =
      Number.isFinite(rawInterval) && rawInterval >= 1
        ? Math.floor(rawInterval)
        : DEFAULT_PERIODIC_REPLAY_INTERVAL_MS;
    const rawCap = options.maxPerTick ?? DEFAULT_PERIODIC_REPLAY_MAX_PER_TICK;
    const maxPerTick =
      Number.isFinite(rawCap) && rawCap >= 1
        ? Math.floor(rawCap)
        : DEFAULT_PERIODIC_REPLAY_MAX_PER_TICK;
    let disposed = false;
    let inFlight = false;
    const isDisposed = (): boolean => disposed;
    const timer = setInterval(() => {
      if (isDisposed() || inFlight) return;
      inFlight = true;
      void (async () => {
        try {
          const primary = (await options.isPrimary()) === true;
          if (isDisposed() || !primary) return;
          const ownerId =
            typeof options.selfOwnerId === 'function' ? options.selfOwnerId() : options.selfOwnerId;
          if (typeof options.selfOwnerId === 'function' && ownerId === undefined) return;
          await this.replay(
            ownerId,
            maxPerTick,
            async () => !isDisposed() && (await options.isPrimary()) === true
          );
        } catch (err) {
          this.logger.warn(
            `terminal-transition: periodic replay tick failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      })().finally(() => {
        inFlight = false;
      });
    }, intervalMs);
    timer.unref();
    return {
      dispose(): void {
        disposed = true;
        clearInterval(timer);
      }
    };
  }
}
