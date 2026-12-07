// QueueManager — the workspace's queues, up to `MAX_QUEUES` (FR-R3-145, T1569).
//
// FR-R9-03 — Thin facade (< 800 raw lines) delegating cohesive responsibilities to:
//   - `queue-manager-types.ts` (shared public result/hook types & internal context)
//   - `queue-registry-operations.ts` (queue CRUD, settings, failure policy, pause/resume)
//   - `queue-task-transitions.ts` (enqueue, markInFlight, finish, attestCompleted, pause, retry)
//   - `queue-task-ordering.ts` (modify, remove, reorder, move)
//   - `queue-clear-operations.ts` (clearCompleted, clearFailed, clearAll, clearQueue)
// Dormant zero-caller `fireDueSchedules` was retired in FR-R9-03 while keeping persisted
// `QueueRegistryEntry.schedule` deserialization compatible in `contracts/queue-registry.ts`.

import { DEFAULT_QUEUE_ID } from '../contracts/queue-identity';
import type { QueueFailurePolicy } from '../contracts/queue-failure-policy';
import type { FrozenRunPlan } from '../contracts/run-request';
import type { SanitizedLogger } from '../lib/logger';
import {
  selectNextPendingForQueue,
  type PendingQueuePick,
  type ResumableOccupantRef
} from '../state/active-workflow-queue-priority';
import type { PendingInsertPlacement } from '../state/pending-insert-placement';
import { allowedSameStatusFor } from '../state/run-transition-decision';
import type { RunPatch, WorkflowRun } from '../state/workflow-run';
import {
  isRunRaceRefusal,
  QueueMutationRejected,
  StorageWriteQuarantinedError,
  type QueueDeletionView,
  type WorkspaceStateStore
} from '../state/workspace-state';
import type {
  FeatureRequest,
  FeatureRequestFailure,
  FeatureRequestPauseCause,
  FeatureRequestRerun,
  TerminalRequestStatus,
  WorkflowOccurrenceIdentity
} from './feature-request';
import { findQueue, QueueRegistryViolation, type QueuePauseSource } from './queue-registry';
import { unexpectedMutationFailureReason } from './unexpected-mutation-failure';
import {
  IDEMPOTENT_REJECT_REASONS,
  PER_QUEUE_CAPACITY,
  type CleanAllResult,
  type CleanAllRunnerAckProbe,
  type ClearByStatusResult,
  type ClearQueueResult,
  type ClearResult,
  type LifecycleAuditHook,
  type MutationResult,
  type QueueDeletionImpact,
  type QueueManagerContext,
  type QueueMutationDetail,
  type ScheduledStartCancelHook
} from './queue-manager-types';
import {
  cascadedPause,
  cascadedResume,
  createQueueOp,
  deleteQueueOp,
  dismissConcurrencyNotice,
  queueDeletionImpact,
  renameQueueOp,
  saveQueueSettings,
  setFailurePolicy,
  setQueuePausedState
} from './queue-registry-operations';
import {
  applyMarkInFlight,
  attestTaskCompleted,
  emitTaskStartedPostCommit,
  enqueueTask,
  finishTask,
  markTaskInFlight,
  pauseTask,
  retryTask
} from './queue-task-transitions';
import {
  modifyTask,
  moveTask,
  moveTaskByDelta,
  removeTask,
  reorderTask,
  reorderTaskInUnifiedQueue
} from './queue-task-ordering';
import {
  clearAll,
  clearCompleted,
  clearFailed,
  clearQueue
} from './queue-clear-operations';

export type {
  CleanAllResult,
  CleanAllRunnerAckProbe,
  ClearByStatusResult,
  ClearQueueResult,
  ClearResult,
  LifecycleAuditHook,
  MutationResult,
  QueueDeletionImpact,
  QueueMutationDetail,
  ScheduledStartCancelHook
};

export class QueueManager {
  private readonly store: WorkspaceStateStore;
  /** Feature 019 — optional debug logger; absent in unit tests. */
  private readonly logger: SanitizedLogger | null;
  // Feature 065 — late-injected optional dependencies used by the
  // pause/resume writer to cancel outstanding schedules and emit the
  // lifecycle audit trail. Both are optional so existing callers and
  // tests that don't touch the pause path are unaffected.
  private scheduledStartCancelHook: ScheduledStartCancelHook | null = null;
  private lifecycleAuditHook: LifecycleAuditHook | null = null;

  constructor(store: WorkspaceStateStore, logger?: SanitizedLogger) {
    this.store = store;
    this.logger = logger ?? null;
  }

  /** Feature 065 — wire the schedule-cancel hook (called from `extension.ts`). */
  public setScheduledStartCancelHook(hook: ScheduledStartCancelHook | null): void {
    this.scheduledStartCancelHook = hook;
  }

  /** Feature 065 — wire the lifecycle audit hook (called from `extension.ts`). */
  public setLifecycleAuditHook(hook: LifecycleAuditHook | null): void {
    this.lifecycleAuditHook = hook;
  }

  /**
   * Feature 092 (T027, FR-007) — one queue's Tasks, addressed by id.
   *
   * The default keeps every pre-feature call site meaning what it meant: the
   * reserved queue is where an un-addressed enqueue lands, so it is also where
   * an un-addressed read looks. `listAll()` is the deliberate opposite and the
   * only way to see across queues.
   */
  public list(queueId: string = DEFAULT_QUEUE_ID): FeatureRequest[] {
    return this.store.getQueue(queueId).requests.slice();
  }

  /** Every queue's Tasks, in queue order then position order. */
  public listAll(): FeatureRequest[] {
    return Object.values(this.store.getQueueStates()).flatMap((queue) =>
      queue.requests.slice().sort((a, b) => a.position - b.position)
    );
  }

  /**
   * Feature 092 (T027, FR-007) — the next pending Task on one queue.
   *
   * Was `registry.entries[0]` under the v6 single-entry invariant. The entry is
   * now looked up by id, because position 0 is no longer a synonym for the
   * reserved queue: FR-002 dropped the positional assertions and `'default'`
   * may legally sit anywhere in the list.
   *
   * The old `r.queueId !== DEFAULT_QUEUE_ID` filter is gone rather than
   * parameterised. Under v10 the map key partitions the Tasks, so a row read
   * out of `getQueue(queueId)` is by construction that queue's; re-filtering on
   * the row's own field would make the projection depend on two authorities
   * that a write is not free to disagree on.
   */
  public peekNextPendingPick(queueId: string, resumableOccupant?: ResumableOccupantRef | null): PendingQueuePick {
    if (!findQueue(this.store.getQueueRegistry(), queueId)) return { kind: 'empty' };
    // FR-R3-011 — pausedness is read from the queue's own record, not from a
    // registry entry that used to carry a copy of it. The registry lookup above
    // stays: it answers a different question — whether the queue exists at all.
    const queue = this.store.getQueue(queueId);
    if (queue.queueLifecycle === 'operator-paused') return { kind: 'empty' };
    return selectNextPendingForQueue(queueId, queue.requests, this.store.getConnectedRuns(), resumableOccupant ? { resumableOccupant } : undefined);
  }
  public peekNextPending(queueId: string = DEFAULT_QUEUE_ID): FeatureRequest | null {
    const pick = this.peekNextPendingPick(queueId);
    return pick.kind === 'selected' ? pick.request : null;
  }

  /**
   * Feature 092 (T027) — in-flight count, per queue or workspace-wide.
   *
   * An omitted `queueId` means *the workspace*, not the reserved queue: this
   * feeds `hasWorkspaceCapacity()`, which compares against a workspace-wide
   * ceiling, and before v10 the single `QueueState` made the two readings
   * identical. Reading only `'default'` here would silently turn a workspace
   * ceiling into a per-queue one the moment a second queue ran.
   */
  public hasInFlight(queueId?: string): boolean {
    return this.inFlightCount(queueId) > 0;
  }

  public inFlightCount(queueId?: string): number {
    const queues =
      queueId === undefined
        ? Object.values(this.store.getQueueStates())
        : [this.store.getQueue(queueId)];
    return queues.reduce(
      (total, queue) => total + queue.requests.filter((r) => r.status === 'in-flight').length,
      0
    );
  }

  /**
   * Feature 092 (T050, FR-025) — *this queue* can take a Task right now.
   *
   * Per-queue capacity stays exactly 1 in-flight Task: this feature makes
   * queues concurrent with each other, not internally parallel. A `false` here
   * means **busy** — the queue is already running something, and no amount of
   * workspace headroom changes that.
   */
  public hasQueueCapacity(queueId: string = DEFAULT_QUEUE_ID): boolean {
    return this.inFlightCount(queueId) < PER_QUEUE_CAPACITY;
  }

  /**
   * Feature 092 (T050, FR-026) — *the workspace* can take another Run.
   *
   * The body is the pre-092 `hasCapacity()` unchanged; only the name narrows to
   * say which of the two capacities it answers. A `false` here means
   * **waiting** — a ready queue lost a race for the last slot and will promote
   * on the next sweep, which is not a refusal and not an error (contract §1
   * step 4).
   */
  public hasWorkspaceCapacity(): boolean {
    return this.inFlightCount() < this.store.getGlobalConcurrencyCap();
  }

  /**
   * Feature 093 (T072, FR-014, RS-1) — the cap as a counting semaphore over
   * **live Runs**, which is what the operator set it to bound.
   *
   * `hasWorkspaceCapacity()` above counts in-flight *Task rows*; FR-014 names
   * that reading and rejects it as the cap's oracle ("not merely the number of
   * accounted slots"). The two agreed while one Run could execute per window
   * and nothing forced them to keep agreeing. The count passed here is
   * `RunSessionRegistry.size` — a session exists from the moment its Run is
   * admitted until the Run reaches a terminal state, so a **paused** Run keeps
   * its slot (FR-014a) with no second rule to state it, and a Run that ended
   * releases its slot without an operator doing anything (FR-016).
   *
   * Takes the count rather than reading it, because the sessions live in the
   * controller and the queue model has no business holding a handle to it.
   * Acquisition only: nothing here revokes a slot, so lowering the cap below
   * the number of live Runs refuses the next start and terminates none of the
   * current ones (FR-017).
   */
  public hasExecutionCapacity(liveRunCount: number): boolean {
    return liveRunCount < this.store.getGlobalConcurrencyCap();
  }

  private get ctx(): QueueManagerContext {
    return {
      store: this.store,
      logger: this.logger,
      lifecycleAuditHook: this.lifecycleAuditHook,
      getScheduledStartCancelHook: () => this.scheduledStartCancelHook,
      list: (queueId) => this.list(queueId),
      listAll: () => this.listAll(),
      hasInFlight: (queueId) => this.hasInFlight(queueId),
      inFlightCount: (queueId) => this.inFlightCount(queueId),
      findById: (id) => this.findById(id),
      queueIdForTask: (taskId) => this.queueIdForTask(taskId),
      queueIdForExistingTask: (taskId) => this.queueIdForExistingTask(taskId),
      setQueuePausedState: (paused, queueId, reason, source, resumePrompt) =>
        this.setQueuePausedState(paused, queueId, reason, source, resumePrompt),
      clearRunSnapshots: (queueIds) => this.clearRunSnapshots(queueIds),
      patchMatchingRun: (queueId, runId, label, patch) =>
        this.patchMatchingRun(queueId, runId, label, patch),
      appendLifecycleAudit: (eventType, payload) => this.appendLifecycleAudit(eventType, payload),
      logMutation: (op, fields, fn) => this.logMutation(op, fields, fn),
      registryErrorReason: (err) => this.registryErrorReason(err),
      taskErrorReason: (err) => this.taskErrorReason(err)
    };
  }

  public enqueue(
    description: string,
    options?: {
      queueId?: string;
      position?: number;
      placement?: PendingInsertPlacement;
      pipelineId?: string;
      rerun?: FeatureRequestRerun;
      runPlan?: FrozenRunPlan;
      workflowOccurrence?: WorkflowOccurrenceIdentity;
    }
  ): Promise<FeatureRequest> {
    return enqueueTask(this.ctx, description, options);
  }


  /**
   * FR-R7-01 — atomically persist a new `WorkflowRun` and mark its Task `in-flight` in one
   * commit, then emit the post-commit dequeue debug log and `task-execution-started` audit event.
   */
  public async admitRun(featureId: string, run: WorkflowRun): Promise<void> {
    const now = Date.now();
    const ownerQueueId = this.queueIdForTask(featureId);
    const movedRequest = await this.store.admitRunAtomically(
      ownerQueueId,
      run,
      (queue) => applyMarkInFlight(queue, featureId, run.id, now),
      this.store.runCommitClaim(ownerQueueId)
    );
    await emitTaskStartedPostCommit(this.ctx, ownerQueueId, featureId, run.id, movedRequest, false);
  }

  public markInFlight(featureId: string, runId: string, isResume: boolean = false): Promise<void> {
    return markTaskInFlight(this.ctx, featureId, runId, isResume);
  }

  public finish(
    featureId: string,
    status: TerminalRequestStatus,
    error?: FeatureRequestFailure | string | null
  ): Promise<MutationResult> {
    return finishTask(this.ctx, featureId, status, error);
  }

  public attestCompleted(featureId: string): Promise<MutationResult> {
    return attestTaskCompleted(this.ctx, featureId);
  }

  public pause(
    featureId: string,
    pauseCause: FeatureRequestPauseCause | null = null,
    preserveInFlightForRestore: boolean = false
  ): Promise<MutationResult> {
    return pauseTask(this.ctx, featureId, pauseCause, preserveInFlightForRestore);
  }

  public setQueuePausedState(
    paused: boolean,
    queueId?: string,
    pausedReason: string | null = null,
    pauseSource: Exclude<QueuePauseSource, null> = 'operator',
    resumePrompt?: string
  ): Promise<QueueMutationDetail> {
    return setQueuePausedState(this.ctx, paused, queueId, pausedReason, pauseSource, resumePrompt);
  }

  public cascadedPause(queueId: string): Promise<QueueMutationDetail> {
    return cascadedPause(this.ctx, queueId);
  }

  public cascadedResume(queueId: string): Promise<QueueMutationDetail> {
    return cascadedResume(this.ctx, queueId);
  }

  public createQueue(name: string): Promise<QueueMutationDetail> {
    return createQueueOp(this.ctx, name);
  }

  public dismissConcurrencyNotice(): Promise<void> {
    return dismissConcurrencyNotice(this.ctx);
  }

  public renameQueue(queueId: string, name: string): Promise<QueueMutationDetail> {
    return renameQueueOp(this.ctx, queueId, name);
  }

  public queueDeletionImpact(queueId: string, view?: QueueDeletionView): QueueDeletionImpact {
    return queueDeletionImpact(this.ctx, queueId, view);
  }

  public deleteQueue(queueId: string): Promise<QueueMutationDetail> {
    return deleteQueueOp(this.ctx, queueId);
  }

  public saveQueueSettings(params: {
    globalConcurrencyCap: number;
    defaultQueueId: string;
  }): Promise<QueueMutationDetail> {
    return saveQueueSettings(this.ctx, params);
  }

  public setFailurePolicy(
    queueId: string,
    policy: QueueFailurePolicy | null
  ): Promise<QueueMutationDetail> {
    return setFailurePolicy(this.ctx, queueId, policy);
  }

  public modifyTask(taskId: string, description: string): Promise<QueueMutationDetail> {
    return modifyTask(this.ctx, taskId, description);
  }

  public removeTask(taskId: string): Promise<QueueMutationDetail> {
    return removeTask(this.ctx, taskId);
  }

  public reorderTask(taskId: string, newPosition: number): Promise<QueueMutationDetail> {
    return reorderTask(this.ctx, taskId, newPosition);
  }

  public reorderTaskInUnifiedQueue(
    taskId: string,
    newPosition: number
  ): ReturnType<typeof reorderTaskInUnifiedQueue> {
    return reorderTaskInUnifiedQueue(this.ctx, taskId, newPosition);
  }

  public moveTask(
    taskId: string,
    targetQueueId: string,
    position?: number | null
  ): Promise<QueueMutationDetail> {
    return moveTask(this.ctx, taskId, targetQueueId, position);
  }

  public retry(featureId: string): Promise<MutationResult> {
    return retryTask(this.ctx, featureId);
  }

  public moveUp(featureId: string): Promise<MutationResult> {
    return moveTaskByDelta(this.ctx, featureId, -1);
  }

  public moveDown(featureId: string): Promise<MutationResult> {
    return moveTaskByDelta(this.ctx, featureId, 1);
  }

  public clearCompleted(queueId: string = DEFAULT_QUEUE_ID): Promise<ClearByStatusResult> {
    return clearCompleted(this.ctx, queueId);
  }

  public clearFailed(queueId: string = DEFAULT_QUEUE_ID): Promise<ClearByStatusResult> {
    return clearFailed(this.ctx, queueId);
  }


  // Feature 063 — atomic queue + run + pause + watchdog reset (FR-005).
  //
  // Callers (the `clear-all-handler`) pass a runner-ack probe that wraps
  // `controller.cancelActive()` + a 2s ack race. They no longer take the
  // workspace lock around this call: 092's T136 and 093's T068b retired the
  // run-scoped primacy acquire/release, and primacy is now the window's for
  // its whole lifetime. The method:
  //   1. Snapshots pre-clear state for the result/audit payload.
  //   2. Fast-paths an empty workspace as a no-op (no writes, no audit).
  //   3. Performs the writes via the canonical single-writers
  //      (`setQueue`, `setQueuePausedState`, `setRun`, `setWatchdog`).
  //   4. Awaits the runner-ack probe (caller-supplied 2s bound, FR-007).
  //   5. Returns the structured `CleanAllResult`.
  //
  // Cross-contamination invariant (FR-006): this method writes to
  // `KEYS.queue`, `KEYS.queueRegistry` (via setQueuePausedState),
  // `KEYS.run`, and `KEYS.watchdog` — and nothing else. The suppression
  // memento, settings, history, audit log, and features list are not
  // touched.
  //
  // Feature 092 (T027, FR-006) — "all" now means every queue. The counts, the
  // in-flight probe and the clear itself iterate the whole map, because a reset
  // that emptied only `'default'` would leave an operator-created queue holding
  // work while reporting the workspace clean. The result shape is unchanged and
  // stays workspace-scoped; the one field that cannot be pluralised without
  // changing the contract is `pauseSource`, which is documented below.

  // Code-review finding (reuse) — the "clear the active run snapshot" write
  // `clearAll()`/`clearQueue()` each issued twice (pre-probe, then the
  // BUG-003 compensating re-clear — see each call site), factored to one.
  private async clearRunSnapshots(queueIds: readonly string[]): Promise<void> {
    for (const queueId of queueIds) {
      await this.store.setRun(queueId, null, this.store.runCommitClaim(queueId));
    }
  }

  public clearAll(probe?: CleanAllRunnerAckProbe | null): Promise<CleanAllResult> {
    return clearAll(this.ctx, probe);
  }

  public clearQueue(
    queueId: string,
    probe?: CleanAllRunnerAckProbe | null
  ): Promise<ClearQueueResult> {
    return clearQueue(this.ctx, queueId, probe);
  }


  /**
   * Feature 092 (T027) — Task ids are workspace-unique, so a lookup by id names
   * a Task and not a queue. `store.getRequest` resolves the owner across every
   * queue; scanning only `'default'` would make a Task on an operator-created
   * queue read as non-existent to every caller of this — including
   * `matchingRunForQueue`, which would then decline to pause its own run.
   */
  public findById(id: string): FeatureRequest | null {
    return this.store.getRequest(id);
  }

  /**
   * Feature 092 (T027, FR-006) — the queue that owns `taskId`.
   *
   * The row's own `queueId` is the answer rather than a scan of the map,
   * because the store writes the two in lockstep: `insertPendingRequest` files
   * the row under the queue it stamps on it, and `movePendingRequest` rewrites
   * both in one write. A Task that has since been removed resolves to the
   * reserved queue, which is where the pre-feature code would have looked and
   * where the ensuing mutation will correctly find nothing.
   *
   * Feature 092 (T132, FR-033a) — public because a terminating Run has to name
   * the queue whose execution lease it is returning, and `WorkflowRun` carries
   * no `queueId` (FR-008 guarantee 3 froze `KEYS.run` as a single Run). Callers
   * on that path MUST check the row exists first: the removed-Task fallback to
   * the reserved queue is safe for a mutation that then finds nothing, but a
   * lease release keyed on a guessed queue would clear a sibling Run's lease,
   * since every Run in one window shares an owner id.
   */
  public queueIdForTask(taskId: string): string {
    return this.store.getRequest(taskId)?.queueId ?? DEFAULT_QUEUE_ID;
  }

  /**
   * FR-R3-010 (T405) — the same question, refusing to guess.
   *
   * The lenient sibling above is right for a caller that has to put a mutation
   * somewhere and will correctly find nothing on a removed Task. It is wrong
   * for a caller recording a fact, which is what history does: a guessed queue
   * files one queue's record under another queue's name, and an operator asking
   * "what has this queue done" is given an answer that is wrong rather than
   * incomplete. `null` says so, and the caller routes to the documented
   * unattributed partition.
   *
   * A row that exists but predates queue stamping still resolves to
   * `DEFAULT_QUEUE_ID` — that is the queue it is on, not a guess about a row
   * nobody can find.
   */
  public queueIdForExistingTask(taskId: string): string | null {
    const request = this.store.getRequest(taskId);
    return request === null ? null : request.queueId ?? DEFAULT_QUEUE_ID;
  }


  /**
   * Feature 065 — emit a `scheduled-start-*` / `idle-pending-*` lifecycle
   * audit event via the late-injected hook. Best-effort; failures are
   * logged but do not abort the pause/resume operation.
   */
  private async appendLifecycleAudit(
    eventType:
      | 'scheduled-start-canceled'
      | 'idle-pending-entered'
      | 'idle-pending-exited',
    payload: Record<string, unknown>
  ): Promise<void> {
    if (!this.lifecycleAuditHook) return;
    try {
      await this.lifecycleAuditHook.append({
        runId: '',
        phase: 'scheduled-start',
        iteration: 0,
        eventType,
        outcome: 'info',
        payload: { ...payload, occurredAt: payload.occurredAt ?? Date.now() }
      });
    } catch (err) {
      this.logger?.warn(
        `lifecycle audit append failed (${eventType}): ${(err as Error).message}`
      );
    }
  }

  /** The cascade's one write: a patch of the queue's Run, and a lost race is not an error. */
  private async patchMatchingRun(
    queueId: string,
    runId: string,
    label: 'queue-pause' | 'queue-resume',
    patch: (current: WorkflowRun) => RunPatch
  ): Promise<void> {
    try {
      await this.store.updateRun(
        queueId,
        { runId, allowedStatuses: allowedSameStatusFor('operator'), label, patch },
        this.store.runCommitClaim(queueId)
      );
    } catch (error) {
      if (!isRunRaceRefusal(error)) throw error;
    }
  }

  /**
   * Feature 019 BUG-001 (FR-021) — paired INFO-on-success / WARN-on-failure
   * instrumentation for every queue-CRUD entry point. The wrapper runs the
   * actual mutation, then emits exactly one runtime-log line based on the
   * resolved `result.ok` flag. Failure path uses the canonical
   * `<op> failed` tag so operators can grep both outcomes via the op
   * prefix. The logger is optional so unit-test call sites that omit it
   * keep working.
   */
  private async logMutation(
    op: string,
    fields: Record<string, unknown>,
    fn: () => Promise<QueueMutationDetail>
  ): Promise<QueueMutationDetail> {
    const result = await fn();
    // FR-023: emit the canonical resolved queueId, never caller-supplied null.
    const callerQueueId = fields.queueId;
    const resolvedQueueId =
      result.queueId ??
      (typeof callerQueueId === 'string' && callerQueueId.length > 0
        ? callerQueueId
        : this.store.getDefaultQueueId());
    const payload = { ...fields, queueId: resolvedQueueId };
    if (result.ok) {
      this.logger?.info(op, payload);
    } else if (result.reason && IDEMPOTENT_REJECT_REASONS.has(result.reason)) {
      this.logger?.debug(`${op} noop`, { ...payload, reason: result.reason, noop: true });
    } else {
      this.logger?.warn(`${op} failed`, { ...payload, reason: result.reason });
    }
    return result;
  }

  private registryErrorReason(err: unknown): string {
    if (err instanceof QueueRegistryViolation) {
      return err.code === 'invalid-queue-name' ? 'invalid-name' : err.code;
    }
    if (err instanceof QueueMutationRejected) {
      return err.reason;
    }
    if (err instanceof StorageWriteQuarantinedError) {
      return err.reason;
    }
    return unexpectedMutationFailureReason(this.logger, err);
  }

  private taskErrorReason(err: unknown): string {
    if (err instanceof QueueMutationRejected) {
      if (err.reason === 'task-not-found') return 'unknown-task-id';
      return err.reason;
    }
    if (err instanceof StorageWriteQuarantinedError) {
      return err.reason;
    }
    if (err instanceof Error && /non-empty|exceeds/i.test(err.message)) {
      return 'invalid-description';
    }
    return unexpectedMutationFailureReason(this.logger, err);
  }
}
