/**
 * FR-R9-03 — Shared public result/hook types and internal collaborator context
 * extracted from `src/queue/queue-manager.ts` so the facade and every collaborator
 * stay strictly below 800 raw lines.
 */

import type { SanitizedLogger } from '../lib/logger';
import type { RunPatch, WorkflowRun } from '../state/workflow-run';
import { QueueMutationRejected, type WorkspaceStateStore } from '../state/workspace-state';
import type { CompletionProvenance, FeatureRequest, FeatureRequestStatus } from './feature-request';
import type { QueuePauseSource } from './queue-registry';
import { TASK_TRANSITION_REJECTION_REASONS } from './task-transition-decision';

export interface MutationResult {
  ok: boolean;
  reason?: string;
}

/**
 * Code-review fix (2026-09-03) — `finish`/`pause`/`retry` each catch
 * `QueueMutationRejected` to convert an *ineligible transition* (decided by
 * `decideTaskTransition`) into their own `{ ok: false, reason }` result.
 * `store.updateQueue`'s own commit-fence check (`checkCommitFence`) throws the
 * SAME error class for an unrelated reason — a stale or unverifiable
 * ownership fence — and that failure must keep propagating exactly as it did
 * before FR-R3-153, so an existing caller's own try/catch (which logs it)
 * still sees it instead of a silently-discarded `{ ok: false }`. The imported
 * set is the closed vocabulary `decideTaskTransition` itself can produce;
 * anything else (including every commit-fence reason) is re-thrown.
 *
 * FR-R3-161 (T057/T062) — a hand-written `Set` of those literals stood here
 * and carried `'queue-mismatch'`, a reason nothing could produce. Both the
 * stale member and the second enumeration that let it go stale are gone: the
 * set is now derived from the union in `task-transition-decision.ts`, so this
 * file cannot fall behind a reason the classifier gains.
 */
export function isTaskTransitionRejection(err: unknown): err is QueueMutationRejected {
  return err instanceof QueueMutationRejected && TASK_TRANSITION_REJECTION_REASONS.has(err.reason);
}

export interface ClearResult {
  removed: number;
}

// FR-R3-150 (T1621) — widens `ClearResult` with the `ok`/`reason` shape the
// rest of this file already uses for a refusable mutation (`MutationResult`,
// `setQueuePausedState`'s registry check); `ok`/`reason` are additive, so
// every existing `.removed`-only reader stays correct unchanged. Named for
// both `clearByStatus` siblings (renamed from `ClearCompletedResult`).
export interface ClearByStatusResult extends ClearResult {
  readonly ok: boolean;
  readonly reason?: 'unknown-queue-id';
}

// Feature 063 (FR-005 / data-model §CleanAllResetOperation) — result of
// `QueueManager.clearAll()`. The handler passes this through to the
// audit writer (verbatim) and uses it to decide which toast (if any)
// to surface to the operator.
export interface CleanAllResult {
  readonly removed: {
    readonly pending: number;
    readonly completed: number;
    readonly failed: number;
    readonly canceled: number;
  };
  readonly inflightAborted: boolean;
  readonly runnerAcked: boolean;
  readonly pauseCleared: boolean;
  // Pre-clear pause source on the canonical queue; null if not paused.
  readonly pauseSource: 'operator' | 'cascade' | 'retry-cap' | null;
  readonly activeRunCleared: boolean;
  readonly watchdogCleared: boolean;
  // FR-R3-150 (T1619c) — `true` when at least one queue carried an armed
  // scheduled start that this reset disarmed. On the result for the same
  // reason `ClearQueueResult.scheduleCleared` is: FR-009 wants the recorded
  // history to state what the action affected, and a disarmed timer is
  // otherwise only inferable from a start that never came.
  readonly scheduleCleared: boolean;
  // `true` when ALL pre-state fields were already empty — the handler
  // uses this to skip emitting an audit event for the no-op case
  // (contracts/cmd-clear-all.md §Idempotency).
  readonly wasNoop: boolean;
}

// Feature 063 — optional runner-ack callback. The handler injects a
// closure that wraps `WorkflowController.cancelActive()` plus a
// `runDriver.running`-poll race against a 2s timer. `null` when no
// in-flight task existed (we never have to wait on the runner).
export type CleanAllRunnerAckProbe = () => Promise<boolean>;

// FR-R3-150 (T1619, LC-Q-01/LC-Q-05) — queue-scoped Clean All. `clearAll()`
// above resets every queue; `clearQueue()` below resets exactly one,
// addressed by `queueId`. It is *not* implemented by filtering the
// workspace-wide write (a queue-scoped reset is never derived that way —
// see `clearQueue()`'s own header comment).
//
// Code-review finding — research.md D2's "compose `clearAll()` over this" is
// closed as will-not-implement (tasks.md T1619b, 2026-09-03). What the two
// methods genuinely share is the per-queue field write and the no-op
// predicate, and those are extracted to `queue-reset-settle.ts`, whose header
// records why the methods themselves stay separate.
//
// A discriminated union rather than a result with optional fields, on the
// same precedent as `QueueDeletionImpact` above: a refusal has no impact to
// report, and a cleared queue has no reason.
export type ClearQueueResult =
  | { readonly outcome: 'refused'; readonly reason: 'unknown-queue-id' }
  | {
      readonly outcome: 'cleared';
      readonly queueId: string;
      readonly wasNoop: boolean;
      readonly removed: {
        readonly pending: number;
        readonly completed: number;
        readonly failed: number;
        readonly canceled: number;
      };
      readonly inflightAborted: boolean;
      readonly runnerAcked: boolean;
      readonly pauseCleared: boolean;
      readonly pauseSource: QueuePauseSource;
      readonly activeRunCleared: boolean;
      readonly scheduleCleared: boolean;
      readonly lifecycle: 'active-empty';
    };

export interface QueueMutationDetail extends MutationResult {
  queueId?: string;
  taskId?: string;
  priorStatus?: FeatureRequestStatus;
  runId?: string | null;
  /**
   * FR-R4-F16 (contract P2) — `removeTask` only: the removed row's own value, `null` when it held
   * none, passed on as stored so the audit projection alone decides what reaches disk.
   */
  completionProvenance?: CompletionProvenance | null;
  taskCount?: number;
  /**
   * Feature 092 (T083, FR-016a) — how many connected-run aggregates a queue
   * deletion terminated. Separate from `taskCount` because they count different
   * things: a queue may hold pending Tasks and no aggregate, or an aggregate
   * sitting between nodes and no Tasks at all.
   */
  connectedRunCount?: number;
  disposition?: 'move' | 'cancel';
  fromName?: string;
  toName?: string;
  /**
   * Feature 034 — additive optional field populated by
   * `WorkflowController.deleteTask` after the session-cleanup helper
   * resolves. `true` iff BOTH the session-root directory removal and
   * the raw transcript file removal succeeded (or the targets were
   * already absent — `force: true` converts ENOENT to success). `false`
   * when cleanup was skipped (runId === null) OR at least one sub-op
   * raised a caught error. The optionality on the interface
   * accommodates existing test fixtures that build a partial result;
   * production code paths always populate it on `ok: true`.
   */
  sessionCleaned?: boolean;
  /**
   * Feature FR-R3-005 (T327) — present only when the cleanup was refused
   * because containment could not be proven, which is a different operator
   * action from a cleanup that ran and failed. Bounded and path-free.
   */
  sessionCleanupRefusal?: 'not-contained' | 'resolve-failed';
}

/**
 * Feature 092 (T031, US1) — what `CMD_DELETE_QUEUE` needs to know before it
 * either refuses or asks the operator to confirm.
 *
 * A discriminated union rather than a result with optional fields: a refusal
 * has no impact to report, and a deletable queue has no reason.
 */
export type QueueDeletionImpact =
  | { readonly outcome: 'refused'; readonly reason: string }
  | {
      readonly outcome: 'deletable';
      readonly queueId: string;
      readonly pendingTaskCount: number;
      readonly boundConnectedRunIds: readonly string[];
    };

// BUG-001 (FR-022): idempotent rejection reasons → DEBUG, not WARN.
// Feature 195 (T036) — 'failure-policy-unchanged' joins this set for the
// same reason: the operator asked for the state the queue is already in.
export const IDEMPOTENT_REJECT_REASONS: ReadonlySet<string> = new Set([
  'not-paused',
  'already-paused',
  'failure-policy-unchanged'
]);

/**
 * Feature 092 (T050, FR-025) — how many Tasks one queue may run at once.
 *
 * Deliberately not operator-configurable and deliberately not the workspace
 * ceiling. `markInFlight`'s `inFlightId` refusal already encodes this number
 * structurally (one slot, one id); the constant names it so the drain's step 3
 * and that refusal are visibly the same bound rather than two agreeing
 * accidents.
 */
export const PER_QUEUE_CAPACITY = 1;

/**
 * Feature 065 — minimal hook that the QueueManager's pause/resume paths
 * use to cancel an outstanding scheduled-start timer when the queue
 * leaves `idle-pending` via an operator pause (FR-019). Kept structural
 * so unit tests can satisfy it without importing the coordinator.
 *
 * Feature 092 (T059, FR-030) — widened from the single `'pause-cancel'`
 * literal to the two reasons this file actually passes: a pause still
 * cancels with `'pause-cancel'`, and a deletion disarms with
 * `'operator-cancel'`. The reason vocabulary is owned by
 * `SchedulerCancelReason` in `../services/scheduled-start-coordinator`;
 * this is a deliberate narrowing of it, not a fork, so the hook stays
 * structural and a coordinator that accepts the full vocabulary remains
 * assignable to it.
 */
export interface ScheduledStartCancelHook {
  cancel(queueId: string, reason: 'pause-cancel' | 'operator-cancel'): Promise<void> | void;
}

/**
 * Feature 065 — minimal hook for emitting `scheduled-start-canceled`,
 * `idle-pending-entered`, `idle-pending-exited` from the pause/resume
 * writer when a lifecycle transition occurs. Kept structural so unit
 * tests can supply a vi.fn().
 */
export interface LifecycleAuditHook {
  append(entry: {
    runId: string;
    phase: string;
    iteration: number;
    eventType: string;
    outcome: 'info' | 'success';
    payload: Record<string, unknown>;
  }): Promise<unknown>;
}

// Code-review finding (reuse) — the one fold both `clearAll()` and
// `clearQueue()` need: how many of a set of Tasks are in each terminal-or-
// pending status. Shared so the four-branch chain (and any status the two
// resets grow to need) is written once. `clearAll()` calls this once per
// queue over a workspace-wide loop; `clearQueue()` calls it once over a
// single queue's own `requests`.
export function countRemovedByStatus(requests: readonly FeatureRequest[]): {
  pending: number;
  completed: number;
  failed: number;
  canceled: number;
} {
  const removed = { pending: 0, completed: 0, failed: 0, canceled: 0 };
  for (const r of requests) {
    if (r.status === 'pending') removed.pending++;
    else if (r.status === 'completed') removed.completed++;
    else if (r.status === 'failed') removed.failed++;
    else if (r.status === 'canceled') removed.canceled++;
  }
  return removed;
}

/** Internal port shared between `QueueManager` facade and its `src/queue/` collaborators. */
export interface QueueManagerContext {
  readonly store: WorkspaceStateStore;
  readonly logger: SanitizedLogger | null;
  readonly lifecycleAuditHook: LifecycleAuditHook | null;
  getRetryCap(): number;
  getScheduledStartCancelHook(): ScheduledStartCancelHook | null;
  list(queueId?: string): FeatureRequest[];
  listAll(): FeatureRequest[];
  hasInFlight(queueId?: string): boolean;
  inFlightCount(queueId?: string): number;
  findById(id: string): FeatureRequest | null;
  queueIdForTask(taskId: string): string;
  queueIdForExistingTask(taskId: string): string | null;
  setQueuePausedState(
    paused: boolean,
    queueId?: string,
    pausedReason?: string | null,
    pauseSource?: Exclude<QueuePauseSource, null>,
    resumePrompt?: string
  ): Promise<QueueMutationDetail>;
  clearRunSnapshots(queueIds: readonly string[]): Promise<void>;
  patchMatchingRun(
    queueId: string,
    runId: string,
    label: 'queue-pause' | 'queue-resume',
    patch: (current: WorkflowRun) => RunPatch
  ): Promise<void>;
  appendLifecycleAudit(
    eventType: 'scheduled-start-canceled' | 'idle-pending-entered' | 'idle-pending-exited',
    payload: Record<string, unknown>
  ): Promise<void>;
  logMutation(
    op: string,
    fields: Record<string, unknown>,
    fn: () => Promise<QueueMutationDetail>
  ): Promise<QueueMutationDetail>;
  registryErrorReason(err: unknown): string;
  taskErrorReason(err: unknown): string;
}
