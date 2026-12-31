/**
 * FR-R9-03 — Task enqueue and lifecycle transition operations (`enqueue`, `markInFlight`,
 * `finish`, `attestCompleted`, `pause`, `retry`) extracted from `src/queue/queue-manager.ts`.
 */

import { randomUUID } from 'crypto';
import { DEFAULT_QUEUE_ID } from '../contracts/queue-identity';
import type { FrozenSkillSnapshot } from '../contracts/frozen-skills';
import type { FrozenRunPlan } from '../contracts/run-request';
import type { PendingInsertPlacement } from '../state/pending-insert-placement';
import { workflowAttemptEndedForQueueItem } from '../state/connected-workflow-run';
import { QueueMutationRejected } from '../state/workspace-state';
import {
  validateDescription,
  type CompletionProvenance,
  type FeatureRequest,
  type FeatureRequestFailure,
  type FeatureRequestPauseCause,
  type FeatureRequestRerun,
  type FeatureRequestStatus,
  type QueueState,
  type TerminalRequestStatus,
  type WorkflowOccurrenceIdentity
} from './feature-request';
import { withRefreshedLifecycle } from './queue-lifecycle-refresh';
import {
  isTaskTransitionRejection,
  type MutationResult,
  type QueueManagerContext
} from './queue-manager-types';
import { decideTaskTransition } from './task-transition-decision';
import { terminalCapture, withoutTerminalCapture } from './terminal-capture';


import { errorMessage } from '../lib/errors';

export async function enqueueTask(
  ctx: QueueManagerContext,
  description: string,
  options: {
    pipelineId?: string;
    rerun?: FeatureRequestRerun;
    queueId?: string;
    position?: number;
    placement?: PendingInsertPlacement;
    // Feature 087 (T042, US3, FR-030) — a composed run arrives with its
    // Pipeline already frozen at validation. The manager carries the plan
    // through verbatim; it never inspects or re-expands it.
    runPlan?: FrozenRunPlan;
    frozenSkills?: readonly FrozenSkillSnapshot[];
    frozenSkillsDigest?: string;
    // FR-R5-F08 — occurrence identity for workflow-dispatched Phase attempts.
    workflowOccurrence?: WorkflowOccurrenceIdentity;
  } = {}
): Promise<FeatureRequest> {
  const validated = validateDescription(description);
  const targetQueueId = options.queueId ?? ctx.store.getDefaultQueueId();
  if (options.workflowOccurrence !== undefined) {
    const occ = options.workflowOccurrence;
    const existing = ctx.store
      .getQueue(targetQueueId)
      .requests.find(
        (r) =>
          r.status !== 'canceled' &&
          r.workflowOccurrence !== undefined &&
          r.workflowOccurrence.rootRunId === occ.rootRunId &&
          r.workflowOccurrence.invocationId === occ.invocationId &&
          r.workflowOccurrence.attemptId === occ.attemptId
      );
    if (existing !== undefined) {
      return existing;
    }
  }
  const now = Date.now();
  const request: FeatureRequest = {
    id: randomUUID(),
    description: validated,
    enqueuedAt: now,
    createdAt: now,
    startedAt: null,
    updatedAt: now,
    completedAt: null,
    status: 'pending',
    queueId: targetQueueId,
    position: options.position ?? 0,
    pauseCause: null,
    runId: null,
    retryCount: 0,
    lastError: null,
    pausedReason: null,
    ...(options.pipelineId ? { pipelineId: options.pipelineId } : {}),
    ...(options.rerun ? { rerun: options.rerun } : {}),
    // Written only when supplied, so an item enqueued by any pre-existing
    // path serializes exactly as it did before this feature (T034).
    ...(options.runPlan ? { runPlan: options.runPlan } : {}),
    ...(options.frozenSkills !== undefined ? { frozenSkills: options.frozenSkills } : {}),
    ...(options.frozenSkillsDigest !== undefined
      ? { frozenSkillsDigest: options.frozenSkillsDigest }
      : {}),
    ...(options.workflowOccurrence ? { workflowOccurrence: options.workflowOccurrence } : {})
  };
  const inserted = await ctx.store.insertPendingRequest(request, {
    ...(options.queueId !== undefined ? { queueId: options.queueId } : {}),
    ...(options.position !== undefined ? { position: options.position } : {}),
    ...(options.placement !== undefined ? { placement: options.placement } : {})
  });
  // Feature 019 — DEBUG instrumentation point. Emitted AFTER the
  // store mutation so `sizeAfter` reflects the post-enqueue count.
  ctx.logger?.debug('queue-manager.enqueue', {
    taskId: inserted.id,
    queueId: inserted.queueId,
    sizeAfter: ctx.store.getQueue(inserted.queueId ?? DEFAULT_QUEUE_ID).requests.length
  });
  return inserted;
}


export function applyMarkInFlight(
  queue: QueueState,
  featureId: string,
  runId: string,
  now: number
): { readonly queue: QueueState; readonly result: FeatureRequest | undefined } {
  const current = queue.requests.find((r) => r.id === featureId);
  const decision = decideTaskTransition({
    operation: 'mark-in-flight',
    currentStatus: current?.status,
    queueAlreadyHasDifferentInFlight: queue.inFlightId !== null && queue.inFlightId !== featureId
  });
  if (!decision.eligible) {
    // Thrown, not returned — a value returned from this mutator is always
    // committed (with a bumped `updatedAt`) by `store.updateQueue` / `admitRunAtomically`, so
    // the only way to leave the task row, queue ownership, and
    // timestamps completely unchanged on refusal (spec FR-004) is to
    // never reach that commit at all.
    throw new QueueMutationRejected(
      decision.reason,
      `Cannot mark ${featureId} in-flight: ${decision.reason}`
    );
  }
  const requests = queue.requests.map((r) =>
    r.id === featureId
      ? {
          ...r,
          status: 'in-flight' as FeatureRequestStatus,
          runId,
          startedAt: r.startedAt ?? now,
          updatedAt: now
        }
      : r
  );
  return {
    queue: withRefreshedLifecycle({ ...queue, requests, inFlightId: featureId }),
    result: requests.find((request) => request.id === featureId)
  };
}


export async function markTaskInFlight(ctx: QueueManagerContext, featureId: string, runId: string, isResume: boolean = false): Promise<void> {
  const now = Date.now();
  // FR-R3-153 (T1636/T1637) — strict resolution (research.md R2): a missing
  // task falls back to Default only as "some queue to open" for the
  // mutator's own not-found check below, never as a guessed owner. A found
  // row is opened at its own queue, so the mutator's `queue.requests.find`
  // is the true, race-safe answer to "does this queue own it."
  const ownerQueueId = ctx.queueIdForTask(featureId);
  const movedRequest = await ctx.store.updateQueue(
    (queue) => applyMarkInFlight(queue, featureId, runId, now),
    ownerQueueId,
    ctx.store.runCommitClaim(ownerQueueId)
  );
  await emitTaskStartedPostCommit(ctx, ownerQueueId, featureId, runId, movedRequest, isResume);
}


export async function emitTaskStartedPostCommit(
  ctx: QueueManagerContext,
  ownerQueueId: string,
  featureId: string,
  runId: string,
  movedRequest: FeatureRequest | undefined,
  isResume: boolean
): Promise<void> {
  // Feature 019 — DEBUG instrumentation. `markInFlight` / `admitRun` is the
  // effective "dequeue" — a pending task transitions to in-flight.
  // `sizeAfter` reflects the pending count after the transition.
  const updatedQueue = ctx.store.getQueue(ownerQueueId);
  const pendingAfter = updatedQueue.requests.filter((r) => r.status === 'pending').length;
  ctx.logger?.debug('queue-manager.dequeue', {
    taskId: featureId,
    queueId: movedRequest?.queueId ?? null,
    sizeAfter: pendingAfter
  });

  // Feature 072 — emit task-execution-started after admission / markInFlight succeeds
  if (ctx.lifecycleAuditHook) {
    try {
      // Feature 093 (T022) — the queue is already resolved above as the one
      // this transition addressed, so the Run is read from it rather than
      // ambiently. The `id === runId` guard stays: the queue answers *which*
      // Run, and the id answers whether it is the one this call started.
      const currentRun = ctx.store.getRun(ownerQueueId);
      const pipelineId = (currentRun?.id === runId ? currentRun?.pipeline?.id : '') ?? '';
      await ctx.lifecycleAuditHook.append({
        runId,
        phase: 'queue-manager',
        iteration: 0,
        eventType: 'task-execution-started',
        outcome: 'info',
        payload: {
          taskId: featureId,
          runId,
          // Feature 092 (T064, FR-039) — the fallback is the queue this
          // transition addressed, not the empty string. A Task whose own
          // `queueId` is unset is a pre-v10 row, and the queue it is in is
          // still known here; emitting `''` would leave the one event that
          // says a Run started unable to say where, which is exactly the
          // fixed value FR-039 replaces.
          queueId: movedRequest?.queueId ?? ownerQueueId,
          pipelineId,
          isResume
        }
      });
    } catch (err) {
      ctx.logger?.warn(`task-execution-started audit emission failed: ${errorMessage(err)}`);
    }
  }
}


/**
 * FR-R3-153 (code-review fix, 2026-09-03) — `finish` and `pause` share this
 * exact wrapper: run a mutator through `store.updateQueue`, and translate
 * a `decideTaskTransition` refusal (thrown as `QueueMutationRejected`, so
 * a refused write never reaches the commit that would bump `updatedAt` —
 * spec FR-004) back into the `{ ok: false, reason }` shape both methods
 * return. `retry` does NOT use this: its catch remaps `task-not-found` to
 * its own pre-existing `'not-found'`/`'illegal-state'` vocabulary, a
 * translation this shared helper would have to special-case for one
 * caller — not extracted here for that reason.
 */
async function runTaskTransitionMutation(
  ctx: QueueManagerContext,
  ownerQueueId: string,
  mutator: (queue: QueueState) => { readonly queue: QueueState; readonly result: MutationResult }
): Promise<MutationResult> {
  try {
    return await ctx.store.updateQueue<MutationResult>(
      mutator,
      ownerQueueId,
      ctx.store.runCommitClaim(ownerQueueId)
    );
  } catch (err) {
    if (isTaskTransitionRejection(err)) return { ok: false, reason: err.reason };
    throw err;
  }
}


export async function finishTask(
  ctx: QueueManagerContext,
  featureId: string,
  status: TerminalRequestStatus,
  lastError: FeatureRequestFailure | string | null = null
): Promise<MutationResult> {
  const now = Date.now();
  const ownerQueueId = ctx.queueIdForTask(featureId);
  // FR-R3-158 (T018) / FR-R3-157 (T035, C3.5) — looked up by Task, on `retry()`'s
  // pattern, so a task finishing beside a running sibling cannot be handed the
  // sibling's Run. One lookup for every captured field: see `terminal-capture.ts`.
  const captured = terminalCapture(ctx.store.findRunByTask(featureId)?.run ?? null);
  return runTaskTransitionMutation(ctx, ownerQueueId, (queue) => {
    const current = queue.requests.find((r) => r.id === featureId);
    const decision = decideTaskTransition({
      operation: 'finish',
      currentStatus: current?.status,
      targetStatus: status,
      queueAlreadyHasDifferentInFlight: false
    });
    if (!decision.eligible) {
      throw new QueueMutationRejected(decision.reason, `Cannot finish ${featureId}: ${decision.reason}`);
    }
    return {
      queue: withRefreshedLifecycle({
        ...queue,
        requests: queue.requests.map((r) =>
          r.id === featureId
            ? {
                ...r,
                status,
                completedAt: now,
                updatedAt: now,
                lastError: status === 'failed' ? lastError ?? null : r.lastError, // retry keeps old text as history (FR-R5-F19, FR-006)
                ...captured
              }
            : r
        ),
        inFlightId: queue.inFlightId === featureId ? null : queue.inFlightId
      }),
      result: { ok: true }
    };
  });
}


/**
 * FR-025 (feature 195, T063, BUG-001) — 2026-09-08. The third way out of a
 * halted queue: record that a failed task's work completed, without
 * re-running it and without discarding its row.
 *
 * It exists for the case the other two cannot serve — a task whose phase
 * committed an irreversible side effect and was *then* recorded `failed`.
 * `retry` would repeat the side effect; `removeTask` would destroy the
 * record that the work happened.
 *
 * **A separate method rather than a flag on `finish`, deliberately.** FR-025
 * requires the operator to assert the outcome explicitly and forbids the
 * system inferring it. `finish` is the generic terminal-write path every
 * failure handler in the product already calls; an `operatorAttested` option
 * on it would put the attestation one argument away from every one of those
 * call sites. Here there is exactly one caller that can attest, and it is
 * reached only from the operator's own command.
 *
 * The halt then ends with nothing added: `completed` is already outside the
 * blocking set, so `evaluateQueueHalt` simply stops naming this row on the
 * next pass (FR-003 — the halt was never stored, so there is nothing to
 * clear). No new lifecycle value, no acknowledgement field, no audit event.
 *
 * Fields are preserved, not refreshed. `completedAt` keeps the moment the
 * task actually terminated and `lastError` keeps the failure it terminated
 * with: both are truthful evidence that this row failed and was later
 * attested, and overwriting either to match the attestation would erase the
 * history FR-026 exists to make readable. `inFlightId` is not touched
 * because edge 4 admits only from `failed`, and `finish` cleared the pointer
 * when it wrote that status — a clear here could never fire.
 */
export async function attestTaskCompleted(ctx: QueueManagerContext, featureId: string): Promise<MutationResult> {
  const now = Date.now();
  const ownerQueueId = ctx.queueIdForTask(featureId);
  return runTaskTransitionMutation(ctx, ownerQueueId, (queue) => {
    const current = queue.requests.find((r) => r.id === featureId);
    const decision = decideTaskTransition({
      operation: 'finish',
      currentStatus: current?.status,
      targetStatus: 'completed',
      queueAlreadyHasDifferentInFlight: false,
      operatorAttestedCompletion: true
    });
    if (!decision.eligible) {
      throw new QueueMutationRejected(
        decision.reason,
        `Cannot attest ${featureId} completed: ${decision.reason}`
      );
    }
    return {
      queue: withRefreshedLifecycle({
        ...queue,
        requests: queue.requests.map((r) =>
          r.id === featureId
            ? {
                ...r,
                status: 'completed' as FeatureRequestStatus,
                // T065 (FR-026, SC-017) — written in the same `updateQueue`
                // call as the status it qualifies, so the pair cannot be
                // split. This is the only site that writes it: the marker
                // means "the operator asserted this", and this method is the
                // only route by which an operator can.
                completionProvenance: 'operator-attested' as CompletionProvenance,
                updatedAt: now
              }
            : r
        )
      }),
      result: { ok: true }
    };
  });
}


/**
 * Mark a task `paused`. When `preserveInFlightForRestore === true` AND
 * the task is the queue's current `inFlightId`, the inFlight pointer is
 * NOT cleared so the queue-projector (T069) can route the paused row
 * back to the inFlight bucket — preserving the active-feature binding
 * for the Activity Feed across a system-armed scheduled restore
 * (BUG-006 / FR-026). Default behavior (operator pause) clears
 * `inFlightId` exactly as before.
 */
export async function pauseTask(
  ctx: QueueManagerContext,
  featureId: string,
  pauseCause: FeatureRequestPauseCause | null = null,
  preserveInFlightForRestore: boolean = false
): Promise<MutationResult> {
  const now = Date.now();
  const ownerQueueId = ctx.queueIdForTask(featureId);
  return runTaskTransitionMutation(ctx, ownerQueueId, (queue) => {
    const idx = queue.requests.findIndex((r) => r.id === featureId);
    const current = idx === -1 ? undefined : queue.requests[idx];
    const decision = decideTaskTransition({
      operation: 'pause',
      currentStatus: current?.status,
      queueAlreadyHasDifferentInFlight: false
    });
    if (!decision.eligible) {
      throw new QueueMutationRejected(decision.reason, `Cannot pause ${featureId}: ${decision.reason}`);
    }
    const requests = queue.requests.map((r, i) =>
      i === idx
        ? {
            ...r,
            status: 'paused' as FeatureRequestStatus,
            pauseCause,
            updatedAt: now
          }
        : r
    );
    const inFlightId =
      queue.inFlightId === featureId && !preserveInFlightForRestore ? null : queue.inFlightId;
    return { queue: withRefreshedLifecycle({ ...queue, requests, inFlightId }), result: { ok: true } };
  });
}


export async function retryTask(ctx: QueueManagerContext, featureId: string): Promise<MutationResult> {
  // Retried from the Workflow run, which is what would read the result.
  if (Object.values(ctx.store.getConnectedRuns()).some((run) => workflowAttemptEndedForQueueItem(run, featureId))) {
    return { ok: false, reason: 'workflow-attempt-ended' };
  }
  // Check whether the task's run context is still the active workspace
  // run. If so, preserve runId and startedAt so the auto-drain
  // coordinator can resume the failed phase instead of restarting the
  // entire pipeline from scratch.
  // Feature 093 (T022) — pattern B. `retry` already names the Task, so the
  // Run it compares against is the one executing that Task, not whichever
  // Run the workspace happened to hold.
  const activeRun = ctx.store.findRunByTask(featureId)?.run ?? null;
  const ownerQueueId = ctx.queueIdForTask(featureId);
  try {
    return await ctx.store.updateQueue<MutationResult>((queue) => {
      const idx = queue.requests.findIndex((r) => r.id === featureId);
      const target = idx === -1 ? undefined : queue.requests[idx];
      // FR-R3-153 (T1636/T1637) — routed through the shared classifier.
      // Ineligible is thrown, not returned (spec FR-004 — a refused
      // transition must leave timestamps completely unchanged, and
      // `store.updateQueue` unconditionally bumps `updatedAt` on any
      // returned value); the catch below translates it back to this
      // method's own pre-existing `'not-found'`/`'illegal-state'`
      // vocabulary so every current caller (queue-ops.ts's message
      // lookup, this file's own tests) keeps working unchanged
      // (research.md/T010 — "preserving each caller's existing
      // {ok, reason} return shape").
      //
      const decision = decideTaskTransition({
        operation: 'return-to-pending',
        currentStatus: target?.status,
        queueAlreadyHasDifferentInFlight: false
      });
      // Checked as two separate guards (rather than one `||`-joined
      // condition with a ternary picking the reason) so each narrows on its
      // own: `target === undefined` narrows `target` for the rest of this
      // callback, and `!decision.eligible` narrows `decision` to the
      // `{ eligible: false, reason }` arm so `decision.reason` is a real
      // read, not a guess. `decideTaskTransition` already refuses with
      // `'task-not-found'` on every path where `target` is undefined
      // (currentStatus undefined is its first check, ahead of every edge),
      // so the two throws below never disagree with each other.
      if (target === undefined) {
        throw new QueueMutationRejected('task-not-found', `Cannot retry ${featureId}`);
      }
      if (!decision.eligible) {
        throw new QueueMutationRejected(decision.reason, `Cannot retry ${featureId}`);
      }
      const canResume =
        (target.status === 'failed' || target.status === 'paused') &&
        target.runId !== null &&
        activeRun !== null &&
        activeRun.id === target.runId &&
        (activeRun.status === 'failed' || activeRun.status === 'paused');
      // FR-R3-158 (T031, FR-009b) / FR-R3-157 (T036, FR-013, C3.8) — everything
      // captured off the previous attempt's Run is dropped at the moment the
      // retry is requested; `terminal-capture.ts` says why it is removed, not zeroed.
      const retained = withoutTerminalCapture(target);
      const updated: FeatureRequest = {
        ...retained,
        status: 'pending',
        retryCount: target.retryCount + 1,
        // FR-R5-F19 (FR-006): the failure this retry came from stays on the row. Every surface names it
        // "Previous failure" unless the row is failed again, so it is never read as the row's present state.
        pausedReason: null, pauseCause: null,
        completedAt: null,
        startedAt: canResume ? target.startedAt : null,
        updatedAt: Date.now(),
        runId: canResume ? target.runId : null
      };
      const without = queue.requests.filter((_, i) => i !== idx);
      const inFlightIdx = without.findIndex((r) => r.status === 'in-flight');
      const insertAt = inFlightIdx === -1 ? 0 : inFlightIdx + 1;
      const reordered = [...without.slice(0, insertAt), updated, ...without.slice(insertAt)];
      const repositioned = reordered.map((r, i) => ({ ...r, position: i }));
      return {
        queue: withRefreshedLifecycle({ ...queue, requests: repositioned }),
        result: { ok: true }
      };
    }, ownerQueueId, ctx.store.runCommitClaim(ownerQueueId));
  } catch (err) {
    if (isTaskTransitionRejection(err)) {
      return { ok: false, reason: err.reason === 'task-not-found' ? 'not-found' : 'illegal-state' };
    }
    throw err;
  }
}
