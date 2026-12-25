/**
 * FR-R9-03 — Queue registry CRUD, settings, failure-policy, and operator/cascade
 * pause-resume operations extracted from `src/queue/queue-manager.ts`.
 */

import { randomUUID } from 'crypto';
import type { QueueFailurePolicy } from '../contracts/queue-failure-policy';
import { DEFAULT_QUEUE_ID } from '../contracts/queue-identity';
import type { QueueLifecycle, QueueState } from './feature-request';
import { errorMessage } from '../lib/errors';
import { resolveBoundQueueId } from '../state/connected-workflow-run';
import { resetDelayedRetryIfCapped, type WorkflowRun } from '../state/workflow-run';
import {
  MAX_GLOBAL_CONCURRENCY_CAP,
  type QueueDeletionView
} from '../state/workspace-state';
import {
  createQueue,
  findQueue,
  renameQueue,
  type QueuePauseSource
} from './queue-registry';
import type {
  QueueDeletionImpact,
  QueueManagerContext,
  QueueMutationDetail
} from './queue-manager-types';


// FR-R3-161 (T032, FR-005/FR-012) — 2026-09-04. `cancel(featureId)` stood
// here and is removed, not rewritten. It wrote `canceled` from its own inline
// rule — `status !== 'pending'` refuses — while `finish(id, 'canceled')`
// decides the same edge through `decideTaskTransition` and admits an in-flight
// row: two protocols for one question, disagreeing silently on a status that
// reaches both. Routing it through the classifier instead would have left a
// second cancellation entry point with nothing to distinguish it from the
// first, so it goes on the precedent `removeTask` below already set under
// FR-R3-153 — "so a second, weaker cancellation protocol cannot silently
// reappear here." It had no production caller; every call site was a fixture
// producing a canceled row and each now says `finish(id, 'canceled')`
// (research F5, F17). The one assertion that could not follow pinned this
// method's refusal of an in-flight row — behaviour gone with the method, so
// deliberately removed rather than weakened (T034).

// FR-R3-161 (T043, FR-007/FR-012) — 2026-09-04. `remove(featureId)` stood
// here and is removed. It was the second spelling of "delete a queue row",
// reached only through a fallback branch the wiring makes unreachable
// (research F8), and the weaker spelling on both counts that matter: no
// refreshed lifecycle after the row left, and a `catch { return false }` that
// collapsed "no such task" and "not removable" into one boolean — the exact
// loss `src/ui/sidebar/commands/cmd-remove-queue-item.ts:6-10` records the
// typed path as having been introduced to fix (research F7). `removeTask`
// below answers both; `src/controller/task-deletion.ts` cancels a live Run
// before either runs. Its sole callee `WorkspaceState.removePendingRequest`
// goes too (T044); the reason that primitive raised stays (T045).

// Canonical single-writer for a queue's pause state.
//
// FR-R3-011 — one write to one key. This method used to perform an atomic
// *dual*-write: `QueueRegistryEntry.state` + `pauseSource` in
// `KEYS.queueRegistry`, then `queueLifecycle` + the legacy `paused` mirror in
// `KEYS.queue`. A `Memento` has no multi-key transaction, so "atomic" was
// aspirational — the two writes had a window between them, and a window
// disposed inside it left the pair split. `queueLifecycle` and `pauseSource`
// now live in one entry of one key, so the whole fact moves together and a
// split pair is unrepresentable.
//
// `pauseSource` defaults to 'operator'; pass 'cascade' from `cascadedPause`
// and 'retry-cap' from the retry-handler. On clear, all sources are uniformly
// cleared.
/** Round 10 L107 — derive resumed lifecycle from live queue contents inside the write. */
function deriveResumedLifecycle(
  queue: Pick<QueueState, 'inFlightId' | 'requests'>
): QueueLifecycle {
  if (queue.inFlightId !== null) return 'running';
  return queue.requests.some((r) => r.status === 'pending') ? 'idle-pending' : 'active-empty';
}

export async function setQueuePausedState(
  ctx: QueueManagerContext,
  paused: boolean,
  queueId?: string,
  pausedReason: string | null = null,
  pauseSource: Exclude<QueuePauseSource, null> = 'operator',
  resumePrompt?: string
): Promise<QueueMutationDetail> {
  const op = paused ? 'queue-manager.pause' : 'queue-manager.resume';
  const fields: Record<string, unknown> = paused
    ? { queueId: queueId ?? null, reason: pausedReason, source: pauseSource }
    : { queueId: queueId ?? null, source: pauseSource };
  return ctx.logMutation(op, fields, async () => {
    try {
      const resolvedQueueId = queueId ?? ctx.store.getDefaultQueueId();
      const registry = ctx.store.getQueueRegistry();
      if (!findQueue(registry, resolvedQueueId)) {
        return { ok: false, reason: 'unknown-queue-id' };
      }
      const queue = ctx.store.getQueue(resolvedQueueId);
      const alreadyPaused = queue.queueLifecycle === 'operator-paused';
      // Idempotency: paused-true is a no-op only when the source matches.
      // Distinct sources (cascade → operator, etc.) overwrite attribution
      // so the resume side knows what to clear.
      if (paused && alreadyPaused && queue.pauseSource === pauseSource) {
        return { ok: false, reason: 'already-paused' };
      }
      if (!paused && !alreadyPaused) {
        // FR-R3-011 — the BUG-001 self-heal that stood here is gone with the
        // divergence it healed. It existed because the registry could read
        // `active` while the legacy `QueueState.paused` boolean still read
        // `true`, leaving an operator's Resume a confusing no-op; there is one
        // value now, so a queue that reads not-paused *is* not paused and
        // saying so is the whole answer.
        return { ok: false, reason: 'not-paused' };
      }

      const now = Date.now();
      // Feature 065 (T036/T037) — lifecycle transition + scheduled-start
      // cancellation rules. On pause: if entering from idle-pending with
      // an armed schedule, cancel the in-process timer and clear the
      // persisted scheduledStartAt/Source atomically with the lifecycle
      // change. On resume: derive the new lifecycle from inFlightId and
      // pending.length per FR-019.
      if (paused) {
        const wasIdlePending = queue.queueLifecycle === 'idle-pending';
        const hadSchedule = queue.scheduledStartAt !== null;
        const cancelHook = ctx.getScheduledStartCancelHook();
        if (wasIdlePending && hadSchedule && cancelHook) {
          try {
            await cancelHook.cancel(resolvedQueueId, 'pause-cancel');
          } catch (err) {
            ctx.logger?.warn(
              `scheduled-start cancel on pause failed: ${(err as Error).message}`
            );
          }
        }
        await ctx.store.updateQueue(
          (current) => ({
            queue: {
              ...current,
              queueLifecycle: 'operator-paused',
              pauseSource,
              pausedReason,
              scheduledStartAt: null,
              scheduledStartSource: null
            },
            result: undefined
          }),
          resolvedQueueId,
          ctx.store.runCommitClaim(resolvedQueueId)
        );
        // Note: `scheduled-start-canceled` is emitted by the coordinator's
        // own `cancel()` method (above), not duplicated here. We only emit
        // `idle-pending-exited` AFTER the cancel to preserve the ordering
        // invariant required by FR-019.
        if (wasIdlePending && ctx.lifecycleAuditHook) {
          await ctx.appendLifecycleAudit('idle-pending-exited', {
            queueId: resolvedQueueId,
            exitReason: 'pause',
            transitionReason: 'pause'
          });
        }
      } else {
        // Round 10 L107 — derive next lifecycle from live queue inside the write.
        const nextLifecycle = await ctx.store.updateQueue(
          (current) => {
            const derived = deriveResumedLifecycle(current);
            return {
              queue: {
                ...current,
                queueLifecycle: derived,
                pauseSource: null,
                pausedReason: null,
                scheduledStartAt: null,
                scheduledStartSource: null
              },
              result: derived
            };
          },
          resolvedQueueId,
          ctx.store.runCommitClaim(resolvedQueueId)
        );
        if (
          nextLifecycle === 'idle-pending' &&
          ctx.lifecycleAuditHook
        ) {
          await ctx.appendLifecycleAudit('idle-pending-entered', {
            queueId: resolvedQueueId,
            scheduledStartAt: null,
            scheduledStartSource: null,
            transitionReason: 'resume-from-pause'
          });
        }
      }
      if (paused) {
        await pauseMatchingRunForQueue(ctx, resolvedQueueId, now);
      } else {
        await resumeMatchingRunForQueue(ctx, resolvedQueueId, now, resumePrompt);
      }
      return { ok: true, queueId: resolvedQueueId };
    } catch (err) {
      return { ok: false, reason: ctx.registryErrorReason(err) };
    }
  });
}


/**
 * Feature 028 — cascade-pause a queue because a task inside it hit an
 * active-phase pause. Idempotent and operator-respecting:
 *
 *   - active            → manually-paused (pauseSource: 'cascade')
 *   - cascade-paused    → no-op (already cascade)
 *   - operator-paused   → no-op (operator wins; never demoted to cascade)
 *
 * Returns `{ ok: true }` on every legal path so the caller can blindly
 * invoke this when a phase pause is detected.
 */
export async function cascadedPause(ctx: QueueManagerContext, queueId: string): Promise<QueueMutationDetail> {
  return ctx.logMutation('queue-manager.cascade-pause', { queueId }, async () => {
    try {
      if (!findQueue(ctx.store.getQueueRegistry(), queueId)) {
        return { ok: false, reason: 'unknown-queue-id' };
      }
      // FR-R3-011 — the precedence this method exists to enforce is now read
      // from the queue's own record. It is the same test as before, against
      // one value instead of a registry copy of it: already paused means
      // either already cascade (idempotent) or operator-pause-wins, and both
      // are a no-op.
      if (ctx.store.getQueue(queueId).queueLifecycle === 'operator-paused') {
        return { ok: true, queueId };
      }
      await ctx.store.updateQueue(
        (queue) => ({
          queue: {
            ...queue,
            queueLifecycle: 'operator-paused',
            pauseSource: 'cascade',
            pausedReason: null,
            scheduledStartAt: null,
            scheduledStartSource: null
          },
          result: undefined
        }),
        queueId,
        ctx.store.runCommitClaim(queueId)
      );
      return { ok: true, queueId };
    } catch (err) {
      return { ok: false, reason: ctx.registryErrorReason(err) };
    }
  });
}


/**
 * Feature 028 — clear a cascade-pause that was previously installed by
 * `cascadedPause()`. NO-OP when the queue is operator-paused or already
 * active, so an operator who explicitly paused mid-cascade keeps their
 * pause intact when the phase resumes.
 */
export async function cascadedResume(ctx: QueueManagerContext, queueId: string): Promise<QueueMutationDetail> {
  return ctx.logMutation('queue-manager.cascade-resume', { queueId }, async () => {
    try {
      if (!findQueue(ctx.store.getQueueRegistry(), queueId)) {
        return { ok: false, reason: 'unknown-queue-id' };
      }
      const existing = ctx.store.getQueue(queueId);
      // FR-R3-011 — both halves of the test read one record. An operator pause
      // and an already-active queue are equally a no-op, which is what leaves
      // an operator's pause standing when the phase that cascaded resumes.
      if (
        existing.queueLifecycle !== 'operator-paused'
        || existing.pauseSource !== 'cascade'
      ) {
        return { ok: true, queueId };
      }
      await ctx.store.updateQueue(
        (queue) => ({
          queue: {
            ...queue,
            queueLifecycle: deriveResumedLifecycle(queue),
            pauseSource: null,
            pausedReason: null,
            scheduledStartAt: null,
            scheduledStartSource: null
          },
          result: undefined
        }),
        queueId,
        ctx.store.runCommitClaim(queueId)
      );
      return { ok: true, queueId };
    } catch (err) {
      return { ok: false, reason: ctx.registryErrorReason(err) };
    }
  });
}


/**
 * Feature 092 (T029, US1, FR-012) — create a queue.
 *
 * The registry helper owns the cap, the UUIDv4 id shape and the trimmed
 * case-insensitive name uniqueness rule; the manager only supplies the id
 * and surfaces the refusal code.
 */
export async function createQueueOp(ctx: QueueManagerContext, name: string): Promise<QueueMutationDetail> {
  const queueId = randomUUID();
  return ctx.logMutation('queue-manager.create-queue', { queueId }, async () => {
    try {
      await ctx.store.updateQueueRegistry((registry) => ({
        registry: createQueue(registry, { id: queueId, name, now: Date.now() }),
        result: undefined
      }));
      await armConcurrencyNotice(ctx);
      return { ok: true, queueId };
    } catch (err) {
      return { ok: false, reason: ctx.registryErrorReason(err) };
    }
  });
}


/**
 * Feature 092 (T065, FR-037) — arm the shared-working-tree notice the first
 * time this workspace stops being single-queue.
 *
 * Placed here rather than in `cmd-create-queue.ts` for the same reason the
 * scheduled-start disarm sits in `deleteQueue`: this method is the single
 * site every creation entrance passes through, so a webview-only arm would
 * miss a queue created by any other caller. The task named the webview file;
 * the mechanism it names — a persisted one-time answer — is what moved.
 *
 * The two conditions are not redundant. `entries.length >= 2` is the trigger
 * (a workspace that stopped being single-queue), and `=== null` is what makes
 * it fire ONCE PER WORKSPACE rather than once per crossing: delete back down
 * to one queue and grow again and the persisted answer, whatever it was, is
 * already there. Arming after the registry write is deliberate — a notice for
 * a second queue that failed to be created would be a warning about a
 * concurrency the operator does not have.
 */
async function armConcurrencyNotice(ctx: QueueManagerContext): Promise<void> {
  if (ctx.store.getQueueRegistry().entries.length < 2) return;
  if (ctx.store.getConcurrencyNotice() !== null) return;
  await ctx.store.setConcurrencyNotice('pending');
}


/**
 * Feature 092 (T065, FR-037) — the operator answered the notice.
 *
 * A no-op unless the notice is actually pending. Writing `'dismissed'` over
 * `null` would answer a question this workspace was never asked, and would
 * suppress the notice permanently for the first second queue it later
 * creates; writing it over `'dismissed'` is the idempotent repeat this guard
 * also absorbs.
 */
export async function dismissConcurrencyNotice(ctx: QueueManagerContext): Promise<void> {
  if (ctx.store.getConcurrencyNotice() !== 'pending') return;
  await ctx.store.setConcurrencyNotice('dismissed');
}


/** Feature 092 (T029, US1, FR-013) — rename a queue in place. */
export async function renameQueueOp(ctx: QueueManagerContext, queueId: string, name: string): Promise<QueueMutationDetail> {
  return ctx.logMutation('queue-manager.rename-queue', { queueId }, async () => {
    try {
      const fromName = await ctx.store.updateQueueRegistry(
        (registry) => {
          const existing = findQueue(registry, queueId);
          return {
            registry: renameQueue(registry, { id: queueId, name, now: Date.now() }),
            result: existing?.name
          };
        },
        [queueId]
      );
      // Names are operator-authored, so they stay out of the audit payload
      // (FR-023a); the handler reports the id and the caller-visible result.
      return { ok: true, queueId, ...(fromName !== undefined ? { fromName } : {}), toName: name.trim() };
    } catch (err) {
      return { ok: false, reason: ctx.registryErrorReason(err) };
    }
  });
}


/**
 * Feature 092 (T031, US1) — the impact a deletion would have, or the reason
 * it is refused outright.
 *
 * The order is the contract of contracts/queue-registry-and-migration.md §1,
 * not an implementation detail, and the first match wins: the default queue
 * (FR-004) before an in-flight Task (FR-015) before the confirmation gate
 * (FR-014). A bound connected run that is mid-node holds an in-flight Task,
 * so it is refused at step 2 and never reaches the terminate branch — step 3
 * is only ever reached by an aggregate sitting between nodes.
 *
 * FR-R4-F01 (FR-012, decision D1, data-model §3) — three more refusals follow the
 * in-flight Task, for a queue whose Run is still live: running, waiting to retry, and
 * any other pause (a breakpoint, the spend bound, the operator, or a paused Task row).
 * A Run that is `completed`, `failed` or `canceled` blocks nothing, and a queue holding
 * pending Tasks only has no Run and deletes as before.
 *
 * With no `view` this reads the store, which is the operator's preview. `deleteQueue` hands
 * the SAME function a view read inside the commit link, so the check that decides is the one
 * the operator was shown, evaluated over values no other writer can change in between.
 */
export function queueDeletionImpact(ctx: QueueManagerContext, queueId: string, view?: QueueDeletionView): QueueDeletionImpact {
  if (queueId === DEFAULT_QUEUE_ID) {
    return { outcome: 'refused', reason: 'default-queue-undeletable' };
  }
  if (!findQueue(view?.registry ?? ctx.store.getQueueRegistry(), queueId)) {
    return { outcome: 'refused', reason: 'unknown-queue-id' };
  }
  const requests = view?.requests ?? ctx.store.getRequestsForQueue(queueId);
  if (requests.some((request) => request.status === 'in-flight')) {
    return { outcome: 'refused', reason: 'queue-has-in-flight-task' };
  }
  // Hard rule 57: the queue's own Run, named by the queue.
  const run = view === undefined ? ctx.store.getRun(queueId) : view.run;
  if (run?.status === 'running') {
    return { outcome: 'refused', reason: 'queue-has-running-run' };
  }
  if (run?.status === 'paused' && run.pendingRetryAt !== null) {
    return { outcome: 'refused', reason: 'queue-has-retry-pending-run' };
  }
  if (run?.status === 'paused' || requests.some((request) => request.status === 'paused')) {
    return { outcome: 'refused', reason: 'queue-has-paused-run' };
  }
  // Feature 092 (T083, FR-041/FR-016a) — the aggregates are scanned by their
  // own `queueId`, not derived from the Tasks this queue happens to hold.
  //
  // The two are different questions and only one of them is "is this run
  // bound here". `connectedRunOwning(taskId)` answers the move refusal's
  // question — does some aggregate own this specific Task — and stays the
  // oracle there. Deriving the binding from it instead would name only the
  // aggregates with a child Task still on the queue, which is precisely the
  // set the comment above says never reaches this step: a run sitting between
  // nodes has no live child, so a Task-scan reports it as unaffected and the
  // operator would delete its queue without being told.
  const boundConnectedRunIds = Object.values(ctx.store.getConnectedRuns())
    .filter((connected) => resolveBoundQueueId(connected) === queueId)
    .map((connected) => connected.connectedRunId)
    .sort();
  return {
    outcome: 'deletable',
    queueId,
    pendingTaskCount: requests.filter((request) => request.status === 'pending').length,
    boundConnectedRunIds
  };
}


/**
 * Feature 092 (T029/T031, US1, FR-014 – FR-016) — delete a queue.
 *
 * Re-checks the ordered refusals rather than trusting the caller's earlier
 * impact read: the confirmation is a round trip, and a Task may have gone
 * in-flight in between.
 */
export async function deleteQueueOp(ctx: QueueManagerContext, queueId: string): Promise<QueueMutationDetail> {
  return ctx.logMutation('queue-manager.delete-queue', { queueId }, async () => {
    let impact: QueueDeletionImpact;
    try {
      // FR-R4-F01 (FR-013, contract D3 G1) — the ordered refusals are re-checked INSIDE the
      // commit, not trusted from the caller's earlier read: the confirmation is a round
      // trip, and a Task may have gone in flight or a Run been committed in between. The
      // registry entry and the queue state go in that same link, in the order they always
      // went: the registry first, which owns the position compaction (FR-016) and is the
      // authority on the queue's existence, the execution state second.
      impact = await ctx.store.deleteQueueIfNoLiveRun(
        queueId,
        (view) => queueDeletionImpact(ctx, queueId, view),
        Date.now()
      );
    } catch (err) {
      return { ok: false, reason: ctx.registryErrorReason(err), queueId };
    }
    if (impact.outcome === 'refused') return { ok: false, reason: impact.reason, queueId };
    // The queue is gone. What follows is best effort and can no longer turn the deletion
    // into a refusal (hard rule 10, FR-015): a failure is logged and the result is `ok`.
    //
    // Feature 092 (T083, FR-016a) — terminate every aggregate bound here, and terminate
    // rather than rebind. Rebinding would move a run the operator confirmed the deletion of
    // onto a queue they did not choose, and picking that queue is a decision nothing in this
    // method is entitled to make; the alternative, leaving the record, is the one outcome
    // FR-016a names outright — no aggregate pointing at a queue that no longer exists. The
    // ids come from the impact evaluated inside the link, so exactly the set the operator
    // was shown is the set that is removed.
    let terminated = 0;
    try {
      terminated = await ctx.store.deleteConnectedRuns(impact.boundConnectedRunIds);
    } catch (err) {
      ctx.logger?.warn(
        `queue-manager.delete-queue: connected-run removal failed: ${errorMessage(err)}`
      );
    }
    // Feature 092 (T059, FR-030) — disarm this queue's scheduled start, and only this
    // queue's. The disarm lives here rather than in `cmd-delete-queue.ts` because this method
    // is the single site every deletion entrance passes through; a webview-only disarm would
    // leave an orphan timer behind any other caller. A stray fire finds no `idle-pending`
    // state and supersedes itself.
    const cancelHook = ctx.getScheduledStartCancelHook();
    if (cancelHook) {
      try {
        await cancelHook.cancel(queueId, 'operator-cancel');
      } catch (err) {
        ctx.logger?.warn(
          `queue-manager.delete-queue: scheduled-start disarm failed: ${(err as Error).message}`
        );
      }
    }
    return {
      ok: true,
      queueId,
      taskCount: impact.pendingTaskCount,
      connectedRunCount: terminated
    };
  });
}


export async function saveQueueSettings(ctx: QueueManagerContext, params: {
  globalConcurrencyCap: number;
  defaultQueueId: string;
}): Promise<QueueMutationDetail> {
  // Feature 092 (T057, FR-026/FR-027) — the cap ranges over
  // `[1, MAX_GLOBAL_CONCURRENCY_CAP]`. Feature 056 Track 4 (FR-018..FR-022)
  // pinned it at 1 and said relaxing it required re-validating
  // multi-active-run lock semantics; US2 did exactly that — the workspace
  // lock now carries window primacy only, and mutual exclusion between Runs
  // moved to the per-queue execution lease — so the precondition is met.
  // FR-R3-145 (T1569) corrected the sentence that stood here: it listed five
  // sites sharing the bound, of which three — the package contribution,
  // `SETTINGS_SCHEMA` and `KEY_SPECS` — went with the configuration key,
  // which was on no scheduling path. `setGlobalConcurrencyCap` remains.
  //
  // Feature 094 — the authority for a cap above one is
  // `docs/architecture/local-queue-parallelism-ratification.md`, which
  // narrows one clause of the remote/multi-user expansion gate for the local
  // single-operator shape only. The 092 note above explains the mechanism
  // that made a cap above one representable; it is not the decision to use
  // one. This is one of the three sites that *enforce* the bound, alongside
  // `state/workspace-state.ts` and `contracts/generated/validators/queue-management.ts`.
  if (
    !Number.isInteger(params.globalConcurrencyCap) ||
    params.globalConcurrencyCap < 1 ||
    params.globalConcurrencyCap > MAX_GLOBAL_CONCURRENCY_CAP
  ) {
    return { ok: false, reason: 'invalid-concurrency-cap' };
  }
  if (!findQueue(ctx.store.getQueueRegistry(), params.defaultQueueId)) {
    return { ok: false, reason: 'unknown-queue-id' };
  }
  try {
    await ctx.store.setGlobalConcurrencyCap(params.globalConcurrencyCap);
    await ctx.store.setDefaultQueueId(params.defaultQueueId);
    return { ok: true, queueId: params.defaultQueueId };
  } catch {
    return { ok: false, reason: 'config-write-failed' };
  }
}


/**
 * Feature 195 (T036, FR-018, FR-019) — this queue's own halt-on-failure
 * answer. `policy: null` removes the stored field rather than writing a
 * concrete value: the shape gate data-model.md §2 describes — a record
 * carrying `failurePolicy` has been touched by an operator, one without it
 * has not — is what lets a later change to the workspace default reach
 * exactly the queues that never stated an opinion (FR-018). A request that
 * asks for the queue's current answer (stored or absent, matching `policy`
 * exactly) is refused idempotently rather than written, so a redundant
 * write never bumps `updatedAt` for nothing.
 *
 * No audit event (FR-023, data-model.md §7): the preference this writes is
 * not an outcome any audit consumer classifies.
 */
export async function setFailurePolicy(
  ctx: QueueManagerContext,
  queueId: string,
  policy: QueueFailurePolicy | null
): Promise<QueueMutationDetail> {
  return ctx.logMutation('queue-manager.set-failure-policy', { queueId }, async () => {
    if (!findQueue(ctx.store.getQueueRegistry(), queueId)) {
      return { ok: false, reason: 'unknown-queue-id' };
    }
    try {
      const current = ctx.store.getQueue(queueId);
      if ((current.failurePolicy ?? null) === policy) {
        return { ok: false, reason: 'failure-policy-unchanged', queueId };
      }
      await ctx.store.updateQueue(
        (queue) => {
          if (policy === null) {
            const { failurePolicy: _drop, ...rest } = queue;
            return { queue: rest, result: undefined };
          }
          return { queue: { ...queue, failurePolicy: policy }, result: undefined };
        },
        queueId,
        ctx.store.runCommitClaim(queueId)
      );
      return { ok: true, queueId };
    } catch (err) {
      return { ok: false, reason: ctx.registryErrorReason(err) };
    }
  });
}


async function pauseMatchingRunForQueue(ctx: QueueManagerContext, queueId: string, now: number): Promise<void> {
  // Feature 093 (T022) — pattern A. The queue is a parameter, so the Run is
  // read from it directly instead of reading the one workspace Run and asking
  // afterwards whether it belonged here.
  const run = ctx.store.getRun(queueId);
  const matching = matchingRunForQueue(ctx, run, queueId);
  if (!matching) return;
  if (matching.manualPauseAt !== null) return;
  // FR-R4-F01 (FR-008) — a PATCH of the pause pair on the Run as it is inside the
  // chain, not a whole Run built from the read above. A Run that ended or was
  // replaced since is a race, not a failure: there is nothing left to pause.
  await ctx.patchMatchingRun(queueId, matching.id, 'queue-pause', (current) =>
    current.manualPauseAt !== null
      ? {}
      : { manualPauseAt: now, manualPauseCause: 'queue-paused-mid-run' }
  );
}


async function resumeMatchingRunForQueue(ctx: QueueManagerContext, queueId: string, now: number, resumePrompt?: string): Promise<void> {
  const run = ctx.store.getRun(queueId);
  const matching = matchingRunForQueue(ctx, run, queueId, true);
  if (!matching || matching.manualPauseCause !== 'queue-paused-mid-run') return;
  const keepPaused = ctx.findById(matching.featureId)?.status === 'paused';
  await ctx.patchMatchingRun(queueId, matching.id, 'queue-resume', (current) =>
    current.manualPauseCause !== 'queue-paused-mid-run'
      ? {}
      : {
          status: !keepPaused && current.status === 'paused' ? 'running' : current.status,
          ...(!keepPaused && current.status === 'paused'
            ? resetDelayedRetryIfCapped(current.delayedRetryCount, ctx.getRetryCap())
            : {}),
          manualPauseAt: null, manualPauseCause: null, lastTransitionAt: now, resumePrompt
        }
  );
}


function matchingRunForQueue(ctx: QueueManagerContext, run: WorkflowRun | null, queueId: string, allowPaused = false): WorkflowRun | null {
  if (!run) return null;
  const feature = ctx.findById(run.featureId);
  if (!feature || (feature.queueId ?? DEFAULT_QUEUE_ID) !== queueId) return null;
  if (feature.status !== 'in-flight' && !(allowPaused && feature.status === 'paused')) return null;
  return run;
}
