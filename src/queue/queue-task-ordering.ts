/**
 * FR-R9-03 — Task editing, removal, reordering, arrow move, and cross-queue move
 * operations extracted from `src/queue/queue-manager.ts`.
 */

import { DEFAULT_QUEUE_ID } from '../contracts/queue-identity';
import { connectedRunOwnsQueueItem } from '../state/connected-workflow-run';
import type {
  MutationResult,
  QueueManagerContext,
  QueueMutationDetail
} from './queue-manager-types';


export async function modifyTask(
  ctx: QueueManagerContext,
  taskId: string,
  description: string
): Promise<QueueMutationDetail> {
  try {
    const task = await ctx.store.modifyPendingRequest(taskId, { description });
    return { ok: true, queueId: task.queueId ?? DEFAULT_QUEUE_ID };
  } catch (err) {
    return { ok: false, reason: ctx.taskErrorReason(err) };
  }
}


/**
 * Removes a Task row. Deliberately does not cancel or clean up a Run this
 * task might own — that ordering (cancel → release the execution lease →
 * remove the row) is `task-deletion.ts#deleteTaskWithSessionCleanup`'s job,
 * and it is this method's only production caller.
 *
 * FR-R3-153 (T1640, research.md R6) — this method used to also mark an
 * in-flight task's Run `canceled` in the store directly, as a fallback for
 * callers that bypass `deleteTaskWithSessionCleanup`. That fallback never
 * called `cancelActive` (so nothing told the actual running process to
 * stop) or released the execution lease — worse than doing nothing, since
 * a caller could see `status: 'canceled'` and believe cleanup had
 * happened. `QueueManager` has no access to `cancelActive` or the
 * execution-lease releaser (both live one layer up, in
 * `TaskDeletionDeps`), so this method cannot safely perform that sequence
 * itself; removed rather than rewritten, so a second, weaker cancellation
 * protocol cannot silently reappear here.
 */
export async function removeTask(ctx: QueueManagerContext, taskId: string): Promise<QueueMutationDetail> {
  try {
    const removed = await ctx.store.removeRequest(taskId);
    return {
      ok: true,
      taskId: removed.id,
      queueId: removed.queueId ?? DEFAULT_QUEUE_ID,
      priorStatus: removed.status,
      runId: removed.runId,
      completionProvenance: removed.completionProvenance ?? null
    };
  } catch (err) {
    return { ok: false, reason: ctx.taskErrorReason(err) };
  }
}


export async function reorderTask(ctx: QueueManagerContext, taskId: string, newPosition: number): Promise<QueueMutationDetail> {
  try {
    const task = await ctx.store.reorderPendingRequest(taskId, newPosition);
    return { ok: true, queueId: task.queueId ?? DEFAULT_QUEUE_ID };
  } catch (err) {
    return { ok: false, reason: ctx.taskErrorReason(err) };
  }
}


/**
 * Feature 030 (US2, T031) — unified-queue reorder helper.
 *
 * Wraps `store.reorderPendingRequest` with the canonical
 * `TaskReorderedPayload`-shape result so the message router can emit
 * the `task-reordered` audit event uniformly for both the success
 * branch and every rejection branch (see
 * specs/030-single-task-queue/data-model.md §"Audit Events").
 *
 * Resolution rules:
 *   - taskId not found                 → rejected / 'invalid-position'
 *   - taskId found but not pending     → rejected / 'task-not-pending'
 *   - newPosition out of range         → rejected / 'invalid-position'
 *   - newPosition === current position → rejected / 'no-op'
 *   - otherwise                        → success, newOrder reflects the
 *                                        post-mutation pending ordering
 *
 * Feature 065 BUG-009 T078 (FR-030) — `newPosition` is interpreted as an
 * index into the projector's flattened `orderedItems` array (the same
 * coordinate system the UI emits the drop event in), NOT as a sparse
 * pending-only sub-array index. The writer translates the global index
 * to the underlying pending-array index by counting the non-pending
 * rows preceding `newPosition` in the same pre-mutation snapshot:
 *
 *   translatedPendingIdx = newPosition - countNonPendingBefore(newPosition)
 *
 * `fromPosition` and `toPosition` in the result are the **pending-row
 * positions** (0..pendingCount-1) AFTER translation — matching the
 * `task-reordered` audit payload contract (host-side history readers
 * continue to consume pending-array indices, FR-030 invariant).
 *
 * `fromGlobalPosition` exposes the source row's index in the global
 * `orderedItems` projection for the arrow-move handler's
 * `globalPos + delta` math (it has no audit consumer).
 *
 * The audit emission itself is the caller's responsibility; this
 * function only resolves the disposition + new ordering. The single
 * sanitization point at `appendAudit` → `SanitizedLogger.sanitize`
 * remains the canonical funnel (per CLAUDE.md hard rule).
 */
export async function reorderTaskInUnifiedQueue(
  ctx: QueueManagerContext,
  taskId: string,
  newPosition: number
): Promise<{
  outcome: 'success' | 'rejected';
  cause?: 'task-not-pending' | 'invalid-position' | 'no-op';
  queueId: string;
  fromPosition: number;
  toPosition: number;
  fromGlobalPosition: number;
  newOrder: readonly string[];
}> {
  // Feature 092 (T027, FR-007) — "unified" now means "the queue that owns
  // this Task". Every index below is an index into that one queue's rows, so
  // the global/pending translation is unchanged; what changed is that the
  // coordinate system is per queue rather than per workspace.
  const ownerQueueId = ctx.queueIdForTask(taskId);
  const queue = ctx.store.getQueue(ownerQueueId);
  const sortedAll = queue.requests.slice().sort((a, b) => a.position - b.position);
  const queueOrder = sortedAll.map((r) => r.id);
  const fromGlobalPosition = queueOrder.indexOf(taskId);
  const sortedPending = sortedAll.filter((r) => r.status === 'pending');
  const fromPendingIdx = sortedPending.findIndex((r) => r.id === taskId);
  const target = queue.requests.find((r) => r.id === taskId);

  if (!target) {
    return {
      outcome: 'rejected',
      cause: 'invalid-position',
      queueId: ownerQueueId,
      fromPosition: -1,
      toPosition: newPosition,
      fromGlobalPosition: -1,
      newOrder: queueOrder
    };
  }
  // FR-R3-030 source-eligibility guard: only pending rows can be the drag
  // source. The drag *target* MAY land at any global index (including
  // positions visually occupied by paused or failed rows); only the
  // source-side check enforces this guard.
  if (target.status !== 'pending') {
    return {
      outcome: 'rejected',
      cause: 'task-not-pending',
      queueId: ownerQueueId,
      fromPosition: -1,
      toPosition: newPosition,
      fromGlobalPosition,
      newOrder: queueOrder
    };
  }
  if (
    !Number.isInteger(newPosition) ||
    newPosition < 0 ||
    newPosition >= sortedAll.length
  ) {
    return {
      outcome: 'rejected',
      cause: 'invalid-position',
      queueId: ownerQueueId,
      fromPosition: fromPendingIdx,
      toPosition: newPosition,
      fromGlobalPosition,
      newOrder: queueOrder
    };
  }
  // Translate the global `orderedItems` index to a pending-array index
  // by counting how many non-pending rows precede `newPosition` in the
  // pre-mutation projection snapshot. The translation collapses any
  // global drop target that falls onto (or just past) a non-pending
  // row into the adjacent pending-array slot — non-pending rows are
  // stable anchors under FR-030.
  let nonPendingBefore = 0;
  for (let i = 0; i < newPosition; i++) {
    const candidate = sortedAll.at(i);
    if (candidate !== undefined && candidate.status !== 'pending') nonPendingBefore++;
  }
  const translatedPendingIdx = newPosition - nonPendingBefore;
  if (
    translatedPendingIdx < 0 ||
    translatedPendingIdx >= sortedPending.length
  ) {
    return {
      outcome: 'rejected',
      cause: 'invalid-position',
      queueId: ownerQueueId,
      fromPosition: fromPendingIdx,
      toPosition: translatedPendingIdx,
      fromGlobalPosition,
      newOrder: queueOrder
    };
  }
  if (translatedPendingIdx === fromPendingIdx) {
    return {
      outcome: 'rejected',
      cause: 'no-op',
      queueId: ownerQueueId,
      fromPosition: fromPendingIdx,
      toPosition: translatedPendingIdx,
      fromGlobalPosition,
      newOrder: queueOrder
    };
  }

  try {
    await ctx.store.reorderPendingRequest(taskId, translatedPendingIdx);
    const afterAll = ctx.store
      .getQueue(ownerQueueId)
      .requests.slice()
      .sort((a, b) => a.position - b.position)
      .map((r) => r.id);
    return {
      outcome: 'success',
      queueId: ownerQueueId,
      fromPosition: fromPendingIdx,
      toPosition: translatedPendingIdx,
      fromGlobalPosition,
      newOrder: afterAll
    };
  } catch (err) {
    const reason = ctx.taskErrorReason(err);
    // Round 10 L022 — log the actual store refusal reason so quarantine or
    // fence failures are not silently collapsed into `invalid-position`.
    ctx.logger?.warn('queue-manager.reorder refused by store', {
      taskId,
      queueId: ownerQueueId,
      reason
    });
    const cause =
      reason === 'task-not-in-pending-state'
        ? 'task-not-pending'
        : 'invalid-position';
    return {
      outcome: 'rejected',
      cause,
      queueId: ownerQueueId,
      fromPosition: fromPendingIdx,
      toPosition: translatedPendingIdx,
      fromGlobalPosition,
      newOrder: queueOrder
    };
  }
}


/**
 * Feature 092 (T028, FR-017) — move one pending Task to another queue.
 *
 * The Task's own fields are not this method's business: `movePendingRequest`
 * rewrites `queueId`, `position` and `updatedAt` and carries every other
 * field — description, `runPlan`, `pipelineId`, `rerun`, `retryCount` —
 * through the spread untouched. Preservation is therefore a property of the
 * store's single write, not something re-asserted here.
 *
 * The one refusal this layer owns is FR-017's: a Task that is a child of a
 * connected Workflow run cannot be moved individually, because its queue is
 * fixed by its aggregate's binding (FR-042). Moving it would put a child of a
 * queue-bound aggregate on a queue the aggregate is not bound to, which is
 * FR-042 violated by an operator gesture rather than by a scheduler bug. The
 * check is here rather than in the store because the connected-run aggregate
 * is a peer key, and the store's queue writer has no business reading it.
 */
export async function moveTask(
  ctx: QueueManagerContext,
  taskId: string,
  targetQueueId: string,
  position?: number | null
): Promise<QueueMutationDetail> {
  return ctx.logMutation('queue-manager.move-task', { taskId, queueId: targetQueueId }, async () => {
    if (connectedRunOwning(ctx, taskId) !== null) {
      return { ok: false, reason: 'task-bound-to-connected-run', taskId };
    }
    try {
      const moved = await ctx.store.movePendingRequest(taskId, {
        targetQueueId,
        position: position ?? null
      });
      return {
        ok: true,
        taskId: moved.id,
        queueId: moved.queueId ?? targetQueueId,
        priorStatus: moved.status
      };
    } catch (err) {
      return { ok: false, reason: ctx.taskErrorReason(err), taskId };
    }
  });
}


/**
 * The connected run that enqueued `taskId` as a child, or `null`.
 *
 * A child Run is recorded as a `queueItemId` on the attempt that started it, so
 * membership is a scan of every aggregate's attempts. Returns the identifier
 * only — the caller refuses on presence and never on the aggregate's contents.
 */
function connectedRunOwning(ctx: QueueManagerContext, taskId: string): string | null {
  for (const run of Object.values(ctx.store.getConnectedRuns())) {
    if (connectedRunOwnsQueueItem(run, taskId)) return run.connectedRunId;
  }
  return null;
}


// Feature 065 BUG-009 T078 (FR-030) — arrow-driven move operates in the
// global `orderedItems` index space and routes through the unified
// reorder helper so the writer applies the same global → pending-array
// index translation as the drag path. The source-status guard (only
// pending rows can be moved) is enforced inside the helper.
export async function moveTaskByDelta(ctx: QueueManagerContext, featureId: string, direction: -1 | 1): Promise<MutationResult> {
  const queue = ctx.store.getQueue(ctx.queueIdForTask(featureId));
  const sortedAll = queue.requests.slice().sort((a, b) => a.position - b.position);
  const fromGlobalIdx = sortedAll.findIndex((r) => r.id === featureId);
  if (fromGlobalIdx === -1) return { ok: false, reason: 'not-found' };
  const moving = sortedAll.at(fromGlobalIdx);
  if (moving === undefined) return { ok: false, reason: 'not-found' };
  if (moving.status !== 'pending') {
    return { ok: false, reason: 'illegal-state' };
  }
  const pendingCount = sortedAll.filter((r) => r.status === 'pending').length;
  if (pendingCount < 2) return { ok: false, reason: 'no-peer' };
  const newGlobalIdx = fromGlobalIdx + direction;
  if (newGlobalIdx < 0 || newGlobalIdx >= sortedAll.length) {
    return { ok: false, reason: 'at-edge' };
  }
  const decision = await reorderTaskInUnifiedQueue(ctx, featureId, newGlobalIdx);
  if (decision.outcome === 'success') return { ok: true };
  // The arrow stepped onto a non-pending neighbor whose translation
  // collapses back to the source's current pending-array index. The
  // pre-FR-030 contract surfaces this as the "edge" sentinel rather
  // than a no-op rejection.
  if (decision.cause === 'no-op') return { ok: false, reason: 'at-edge' };
  return { ok: false, reason: decision.cause ?? 'illegal-state' };
}
