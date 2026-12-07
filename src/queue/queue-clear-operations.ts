/**
 * FR-R9-03 — Queue clear/reset operations (`clearCompleted`, `clearFailed`, `clearAll`,
 * `clearQueue`) extracted from `src/queue/queue-manager.ts`.
 */

import { DEFAULT_QUEUE_ID } from '../contracts/queue-identity';
import { errorMessage } from '../lib/errors';
import type { FeatureRequestStatus } from './feature-request';
import { findQueue } from './queue-registry';
import { hasResettableQueueState, queueResetFields } from './queue-reset-settle';
import {
  countRemovedByStatus,
  type CleanAllResult,
  type CleanAllRunnerAckProbe,
  type ClearByStatusResult,
  type ClearQueueResult,
  type ClearResult,
  type QueueManagerContext
} from './queue-manager-types';


// Code-review finding (iteration 4) — `clearCompleted` and `clearFailed`
// each hand-copied this same three-line guard. Both delegate their
// removal to the shared `clearByStatus`; this is the shared refusal ahead
// of it, so a future third `clearByStatus` sibling (or a change to the
// refusal shape) has one call site to edit instead of two.
function refuseIfUnknownQueue(ctx: QueueManagerContext, queueId: string): ClearByStatusResult | null {
  if (findQueue(ctx.store.getQueueRegistry(), queueId)) return null;
  return { ok: false, reason: 'unknown-queue-id', removed: 0 };
}


// FR-R3-150 (T1621) — refuses an unknown queue id rather than silently
// returning `{ removed: 0 }` (which `getQueue()`'s born-empty fallback
// would otherwise make indistinguishable from "known queue, nothing to
// clear"). The default parameter itself is unchanged and remains valid for
// the separate `schegent.clearCompleted` palette route (`queue-ops.ts`),
// which is not gated by this check — it is a trusted internal caller
// naming Default explicitly, not a queue id arriving over IPC (FR-011).
export async function clearCompleted(ctx: QueueManagerContext, queueId: string): Promise<ClearByStatusResult> {
  const refusal = refuseIfUnknownQueue(ctx, queueId);
  if (refusal !== null) return refusal;
  const { removed } = await clearByStatus(ctx, 'completed', queueId);
  return { ok: true, removed };
}


// `clearCompleted`'s sibling gets the same refusal.
export async function clearFailed(ctx: QueueManagerContext, queueId: string): Promise<ClearByStatusResult> {
  const refusal = refuseIfUnknownQueue(ctx, queueId);
  if (refusal !== null) return refusal;
  const { removed } = await clearByStatus(ctx, 'failed', queueId);
  return { ok: true, removed };
}


export async function clearAll(ctx: QueueManagerContext, probe?: CleanAllRunnerAckProbe | null): Promise<CleanAllResult> {
  const queuesBefore = ctx.store.getQueueStates();
  const queueIdsBefore = Object.keys(queuesBefore);
  // Feature 093 (T022) — pattern D. `clearAll` is workspace-scoped, so "the
  // active run" is every queue's, and the ids are captured before the clear
  // because step 3 below has to name each queue it clears.
  const runQueueIdsBefore = Object.keys(ctx.store.getRunMap());
  const watchdogBefore = ctx.store.getWatchdog();

  const removed = countRemovedByStatus(
    Object.values(queuesBefore).flatMap((queue) => queue.requests)
  );

  const inflightBefore = Object.values(queuesBefore).some(
    (queue) =>
      queue.inFlightId !== null || queue.requests.some((r) => r.status === 'in-flight')
  );
  // Filtered over `Object.entries` rather than over `queueIdsBefore` with a
  // `queuesBefore[id]` read in the predicate: `getQueueStates()` returns a
  // `Record<string, QueueState>`, so an index by a key that is not there is
  // `undefined` at runtime and a crash on the property access. Every
  // key-and-state pair this method needs is carried from one iteration
  // instead, which is also what `tests/lint/compiler-strictness-ratchet.test.ts`
  // asks for under `noUncheckedIndexedAccess`.
  const pausedEntriesBefore = Object.entries(queuesBefore).filter(
    ([, queue]) => queue.queueLifecycle === 'operator-paused'
  );
  const pausedQueueIdsBefore = pausedEntriesBefore.map(([id]) => id);
  const pauseBefore = pausedQueueIdsBefore.length > 0;
  // Feature 092 — `CleanAllResult.pauseSource` is one nullable field and N
  // queues may each carry their own, so it reports the reserved queue's
  // source when that queue was paused and otherwise the first paused entry's.
  // On a single-queue workspace — every workspace before this feature — the
  // two branches coincide and the reported value is byte-identical to what
  // the pre-feature reader produced.
  // FR-R3-011 — the source is read off the paused queue's own record. The
  // selection rule is unchanged: the reserved queue's source when that queue
  // was paused, otherwise the first paused queue's.
  const pauseSourceEntry =
    pausedEntriesBefore.find(([id]) => id === DEFAULT_QUEUE_ID) ?? pausedEntriesBefore[0];
  const pauseSourceBefore: CleanAllResult['pauseSource'] =
    pauseSourceEntry !== undefined
      ? (pauseSourceEntry[1].pauseSource as CleanAllResult['pauseSource']) ?? null
      : null;
  const activeRunBefore = runQueueIdsBefore.length > 0;
  const watchdogActiveBefore =
    watchdogBefore.paused === true ||
    watchdogBefore.pausedSince !== null ||
    watchdogBefore.nextPollAt !== null ||
    watchdogBefore.cause !== null;
  // FR-R3-150 (T1619c, LC-Q-05) — a list and not a flag because step 0 has to
  // name each queue whose timer it disarms; timers are keyed by queue id.
  const scheduledQueueIdsBefore = Object.entries(queuesBefore)
    .filter(([, queue]) => queue.scheduledStartAt !== null)
    .map(([id]) => id);
  const scheduleBefore = scheduledQueueIdsBefore.length > 0;

  // LC-Q-05 — the per-queue half of this gate is the shared predicate, so the
  // two resets cannot disagree about what "already clean" means. The Run and
  // the watchdog are not queue-record fields, so they stay named here.
  const wasNoop =
    Object.values(queuesBefore).every((queue) => !hasResettableQueueState(queue)) &&
    !activeRunBefore &&
    !watchdogActiveBefore;

  if (wasNoop) {
    return {
      removed,
      inflightAborted: false,
      runnerAcked: false,
      pauseCleared: false,
      pauseSource: null,
      activeRunCleared: false,
      watchdogCleared: false,
      scheduleCleared: false,
      wasNoop: true
    };
  }

  // 0. Disarm every armed timer before persisting the clear — the ordering
  //    `setQueuePausedState`'s pause branch and `clearQueue` both use, so no
  //    window exists where a timer is still armed against fields that already
  //    read as cleared. Unconditional on the armed schedule, not gated on
  //    `operator-paused`: that gate was this method's LC-Q-05 bug.
  for (const queueId of scheduledQueueIdsBefore) {
    const cancelHook = ctx.getScheduledStartCancelHook();
    if (!cancelHook) break;
    try {
      await cancelHook.cancel(queueId, 'operator-cancel');
    } catch (err) {
      ctx.logger?.warn(`scheduled-start cancel on clear-all failed: ${errorMessage(err)}`);
    }
  }

  // 1. Clear queue items (also drops `inFlightId`), on every queue, and
  //    settle the lifecycle and schedule fields with them (T1619c, LC-Q-05).
  //    `defer-pause-release` is what leaves step 2 below the owner of an
  //    `operator-paused` queue's release; see `queue-reset-settle.ts`.
  for (const queueId of queueIdsBefore) {
    await ctx.store.updateQueue(
      (queue) => ({
        queue: { ...queue, ...queueResetFields(queue, Date.now(), 'defer-pause-release') },
        result: undefined
      }),
      queueId,
      ctx.store.runCommitClaim(queueId)
    );
  }

  // 2. Clear pause state via the canonical single-writer, which after
  //    FR-R3-011 writes one field pair on one record. There is no longer a
  //    registry half to keep in lock-step — the registry's pause view is
  //    derived on read — so this loop is the whole of the clear, and
  //    `schegent.queues.registry` is untouched by `clearAll`.
  for (const queueId of pausedQueueIdsBefore) {
    await ctx.setQueuePausedState(false, queueId, null, 'operator');
  }

  // 3. Clear the active run snapshot — one per queue that held one.
  await ctx.clearRunSnapshots(runQueueIdsBefore);

  // 4. Reset watchdog backoff fields. Preserve `pollIntervalMs` (config)
  //    and `lastStatusOk` (observability scalar) — only the active-pause
  //    fields are cleared.
  if (watchdogActiveBefore) {
    await ctx.store.setWatchdog({
      paused: false,
      pausedSince: null,
      nextPollAt: null,
      pollIntervalMs: watchdogBefore.pollIntervalMs,
      lastStatusOk: watchdogBefore.lastStatusOk,
      lastPollOutcome: null,
      cause: null
    });
  }

  // 5. Bounded runner-ack race (FR-007). Skip when no in-flight task
  //    existed — `runnerAcked` defaults to `false` and the result
  //    flag is interpreted by the handler in the "no-op" sense.
  let runnerAcked = false;
  if (inflightBefore && probe) {
    try {
      runnerAcked = await probe();
    } catch {
      runnerAcked = false;
    }
  }

  // 6. BUG-003 compensating clear: the probe's `controller.cancelActive()`
  //    triggers the RunDriver's abort branch, which calls
  //    `persistTransition(run, { ...run, status: 'canceled' })`. That write
  //    lands AFTER step 3's `setRun(null)` and repopulates the store with a
  //    canceled-status run — the Phase Progression panel then renders the
  //    cleared run as still-active. Re-clear after the probe completes to
  //    reassert FR-005's "active workflow-run snapshot cleared" invariant.
  //    Idempotent; safe when no run was present.
  //
  //    Feature 093 (T022) — the same queue ids as step 3, not a re-read of the
  //    map: a queue whose Run the probe re-persisted is one that held a Run
  //    before the clear, and re-reading would additionally clear a Run started
  //    on some *other* queue while the probe was awaited — work `clearAll`
  //    never saw and has no mandate over.
  await ctx.clearRunSnapshots(runQueueIdsBefore);

  return {
    removed,
    inflightAborted: inflightBefore,
    runnerAcked,
    pauseCleared: pauseBefore,
    pauseSource: pauseSourceBefore,
    activeRunCleared: activeRunBefore,
    watchdogCleared: watchdogActiveBefore,
    scheduleCleared: scheduleBefore,
    wasNoop: false
  };
}


// FR-R3-150 (T1619) — the queue-scoped reset. Unlike `clearAll()` above,
// this never iterates `getQueueStates()` — every read and write below is
// keyed to the single addressed `queueId`, so a sibling queue's tasks,
// run, pause, schedule, timer, and execution claim are never read, let
// alone written (FR-006, LC-Q-01). Workspace-wide watchdog state (the one
// surface `clearAll()` also resets) is out of scope here by design
// (FR-007) — it is not a per-queue field.
//
// Closes LC-Q-05 for the addressed queue, in one memento write and not two:
// the field rule and the no-op predicate are `queue-reset-settle.ts`, which
// says why they are shared with `clearAll()` and why the two methods are
// still separate.
export async function clearQueue(
  ctx: QueueManagerContext,
  queueId: string,
  probe?: CleanAllRunnerAckProbe | null
): Promise<ClearQueueResult> {
  if (!findQueue(ctx.store.getQueueRegistry(), queueId)) {
    return { outcome: 'refused', reason: 'unknown-queue-id' };
  }

  const before = ctx.store.getQueue(queueId);
  const removed = countRemovedByStatus(before.requests);
  const inflightBefore =
    before.inFlightId !== null || before.requests.some((r) => r.status === 'in-flight');
  const pauseBefore = before.queueLifecycle === 'operator-paused';
  const activeRunBefore = ctx.store.getRun(queueId) !== null;
  const scheduleBefore = before.scheduledStartAt !== null;

  // The Run is not a queue-record field, so it is named alongside the shared
  // predicate rather than inside it (FR-008/SC-004).
  const wasNoop = !hasResettableQueueState(before) && !activeRunBefore;

  if (wasNoop) {
    return {
      outcome: 'cleared',
      queueId,
      wasNoop: true,
      removed,
      inflightAborted: false,
      runnerAcked: false,
      pauseCleared: false,
      pauseSource: null,
      activeRunCleared: false,
      scheduleCleared: false,
      lifecycle: 'active-empty'
    };
  }

  // Disarm the timer before persisting the clear — the same ordering
  // `setQueuePausedState`'s pause branch already uses (cancel the external
  // hook first, then write the fields it fed), so no window exists where
  // the timer is still armed against fields that already read as cleared.
  // Unconditional on `scheduleBefore`, not gated on `operator-paused` —
  // that gate was `clearAll()`'s LC-Q-05 bug.
  const cancelHook = ctx.getScheduledStartCancelHook();
  if (scheduleBefore && cancelHook) {
    try {
      await cancelHook.cancel(queueId, 'operator-cancel');
    } catch (err) {
      ctx.logger?.warn(`scheduled-start cancel on clear-queue failed: ${errorMessage(err)}`);
    }
  }

  await ctx.store.updateQueue(
    (queue) => ({
      queue: { ...queue, ...queueResetFields(queue, Date.now(), 'release-pause') },
      result: undefined
    }),
    queueId,
    ctx.store.runCommitClaim(queueId)
  );

  if (activeRunBefore) {
    await ctx.clearRunSnapshots([queueId]);
  }

  let runnerAcked = false;
  if (inflightBefore && probe) {
    try {
      runnerAcked = await probe();
    } catch {
      runnerAcked = false;
    }
  }

  // BUG-003 compensating re-clear (mirrors `clearAll()`'s step 6, via the
  // shared `clearRunSnapshots`): the probe's `cancelActive()` can
  // repopulate `run` with a canceled-status snapshot, landing after this
  // method's own clear above.
  if (activeRunBefore) {
    await ctx.clearRunSnapshots([queueId]);
  }

  return {
    outcome: 'cleared',
    queueId,
    wasNoop: false,
    removed,
    inflightAborted: inflightBefore,
    runnerAcked,
    pauseCleared: pauseBefore,
    pauseSource: pauseBefore ? before.pauseSource : null,
    activeRunCleared: activeRunBefore,
    scheduleCleared: scheduleBefore,
    lifecycle: 'active-empty'
  };
}


async function clearByStatus(
  ctx: QueueManagerContext,
  status: FeatureRequestStatus,
  queueId: string
): Promise<ClearResult> {
  const removed = await ctx.store.updateQueue((queue) => {
    const before = queue.requests.length;
    const filtered = queue.requests.filter(
      (r) => r.status !== status || r.id === queue.inFlightId
    );
    return {
      queue: filtered.length === before
        ? queue
        : { ...queue, requests: filtered.map((r, i) => ({ ...r, position: i })) },
      result: before - filtered.length
    };
  }, queueId,
    ctx.store.runCommitClaim(queueId)
  );
  if (removed === 0) return { removed: 0 };
  // BUG-001 escape hatch: when the operator clears completed/failed items
  // and no in-flight task remains, also release any lingering pause so a
  // stale `retry-cap-exhausted` pause whose originating run is gone does
  // not strand future tasks. Skipped while a task is in flight to avoid
  // disturbing an active phase's pause state.
  //
  // Feature 092 (T027) — scoped to the cleared queue. The escape hatch
  // releases *this* queue's pause because *this* queue's work was cleared;
  // a sibling's in-flight Task is not a reason to keep it stranded, and a
  // sibling's pause is not this call's to release.
  //
  // FR-R3-011 — the pause is read off `queueLifecycle`. Reading the retired
  // `paused` mirror made the escape hatch a no-op on every record written
  // after the v13 collapse, which is precisely the stranding it exists to
  // undo.
  if (
    !ctx.hasInFlight(queueId)
    && ctx.store.getQueue(queueId).queueLifecycle === 'operator-paused'
  ) {
    await ctx.setQueuePausedState(false, queueId, null, 'operator');
  }
  return { removed };
}
