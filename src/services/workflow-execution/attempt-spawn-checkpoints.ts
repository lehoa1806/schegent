/**
 * FR-R8-01 (01-09) — Production wiring of `recordSpawnIntent` (immediately
 * before child CLI process spawn) and `recordAttemptStarted` (immediately after
 * spawn acknowledgement with child PID and `queueItemId`) for workflow-owned
 * Phase attempts.
 *
 * Zero `vscode` imports.
 */

import type { PhaseDef } from '../../config/pipeline-config';
import type { ExecutionFence } from '../../contracts/control-ledger';
import type { QueueManager } from '../../queue/queue-manager';
import { registerRunSpawnHooks, type PrePromptRefusalFact } from '../../runner/spawn-env';
import {
  recordNodeAttempt,
  upsertInvocationFrame,
  type NodeAttemptRecord
} from '../../state/connected-workflow-run';
import type { WorkflowRun } from '../../state/workflow-run';
import type { WorkspaceStateStore } from '../../state/workspace-state';
import { terminalRefusalReasonOf } from '../terminal-transition-refusal';
import {
  getRegisteredProductionWorkflowComposition
} from './production-workflow-composition';

export class AttemptSpawnFenceError extends Error {
  public readonly code: string;
  public readonly postSpawn: boolean;

  public constructor(code: string, message: string, postSpawn = false) {
    super(message);
    this.name = 'AttemptSpawnFenceError';
    this.code = code;
    this.postSpawn = postSpawn;
  }
}

export interface AttemptSpawnCheckpointContext {
  readonly store: Pick<WorkspaceStateStore, 'getConnectedRun'> | object;
  readonly queue: Pick<QueueManager, 'findById'>;
  readonly run: Pick<WorkflowRun, 'id' | 'featureId'>;
  readonly activePhaseDef?: Pick<PhaseDef, 'sideEffects'> | undefined;
  readonly onPrePromptRefused?: (fact: PrePromptRefusalFact) => void;
}

export function isAttemptSpawnFenceLoss(error: unknown): boolean {
  return error instanceof AttemptSpawnFenceError && error.code === 'stale-execution-fence';
}

export function handleAttemptSpawnFenceLoss(
  error: unknown,
  store: Partial<Pick<WorkspaceStateStore, 'markRunClaimLost'>>,
  queue: Pick<QueueManager, 'queueIdForTask'>,
  run: Pick<WorkflowRun, 'featureId'>,
  logger: { warn(msg: string): void }
): boolean {
  if (!isAttemptSpawnFenceLoss(error)) return false;
  const queueId = queue.queueIdForTask(run.featureId);
  store.markRunClaimLost?.(queueId, 'superseded');
  logger.warn(
    `run-driver: workflow spawn fence lost on queue '${queueId}'; abandoning local drive without mutating shared state`
  );
  return true;
}

export async function withAttemptSpawnCheckpoints<T>(
  ctx: AttemptSpawnCheckpointContext,
  fn: () => Promise<T>
): Promise<T> {
  const feature = ctx.queue.findById(ctx.run.featureId);
  const occurrence = feature?.workflowOccurrence;
  if (occurrence === undefined) {
    return fn();
  }
  const composition = getRegisteredProductionWorkflowComposition(ctx.store);
  if (composition === undefined) {
    throw new AttemptSpawnFenceError(
      'stale-execution-fence',
      'Production workflow composition is unregistered; refusing unfenced child spawn.'
    );
  }
  const connectedRun =
    'getConnectedRun' in ctx.store && typeof ctx.store.getConnectedRun === 'function'
      ? ctx.store.getConnectedRun(occurrence.rootRunId)
      : null;
  const ledgerRunId = connectedRun?.controlState?.ledgerRunId ?? occurrence.rootRunId;
  const checkLiveOrStale = async (
    fence: ExecutionFence,
    queueId: string,
    fallbackCode: string,
    fallbackMessage: string,
    postSpawn = false
  ): Promise<AttemptSpawnFenceError> => {
    const liveOk = await composition.verifyLiveFence(fence, { rootRunId: ledgerRunId, queueId });
    if (!liveOk) {
      return new AttemptSpawnFenceError(
        'stale-execution-fence',
        `Live execution fence lost while checking workflow attempt '${occurrence.attemptId}'.`,
        postSpawn
      );
    }
    return new AttemptSpawnFenceError(fallbackCode, fallbackMessage, postSpawn);
  };

  const rootRecord = composition.ledgerStore.getRoot(ledgerRunId);
  if (rootRecord === null || rootRecord.connectedRunId !== occurrence.rootRunId) {
    const canCommit =
      'canCommitConnectedRun' in ctx.store && typeof ctx.store.canCommitConnectedRun === 'function'
        ? await (ctx.store as Pick<WorkspaceStateStore, 'canCommitConnectedRun'>).canCommitConnectedRun()
        : true;
    throw new AttemptSpawnFenceError(
      canCommit ? 'control-root-not-found' : 'stale-execution-fence',
      canCommit
        ? `Control root '${ledgerRunId}' is missing or unbound before process spawn.`
        : `Workspace primacy lost before spawning workflow attempt '${occurrence.attemptId}'.`
    );
  }
  const initialLiveOk = await composition.verifyLiveFence(rootRecord.fence, {
    rootRunId: ledgerRunId,
    queueId: rootRecord.queueId
  });
  if (!initialLiveOk) {
    throw new AttemptSpawnFenceError(
      'stale-execution-fence',
      `Live execution fence failed verification before entering phase execution for '${occurrence.attemptId}'.`
    );
  }
  if (rootRecord.linkState !== 'active' || rootRecord.status !== 'in-flight') {
    throw new AttemptSpawnFenceError(
      'control-root-not-active',
      `Control root '${ledgerRunId}' is not active (${rootRecord.linkState}/${rootRecord.status}) before phase execution.`
    );
  }
  const initialAttempt = Object.hasOwn(rootRecord.attemptsById, occurrence.attemptId)
    ? rootRecord.attemptsById[occurrence.attemptId]
    : undefined;
  if (initialAttempt === undefined) {
    throw new AttemptSpawnFenceError(
      'attempt-not-found',
      `Control attempt '${occurrence.attemptId}' is missing before phase execution.`
    );
  }
  if (
    initialAttempt.stage !== 'pending-dispatch' &&
    initialAttempt.stage !== 'spawn-intent' &&
    initialAttempt.stage !== 'started'
  ) {
    throw new AttemptSpawnFenceError(
      'invalid-attempt-stage',
      `Control attempt '${occurrence.attemptId}' is in non-spawnable stage '${initialAttempt.stage}'.`
    );
  }

  const resolveCurrentFence = (): ExecutionFence => {
    const latestRoot = composition.ledgerStore.getRoot(ledgerRunId);
    if (latestRoot !== null && latestRoot.connectedRunId === occurrence.rootRunId) {
      return latestRoot.fence;
    }
    return rootRecord.fence;
  };
  const hasSideEffects = ctx.activePhaseDef?.sideEffects !== 'none';

  const unregister = registerRunSpawnHooks(ctx.run.id, {
    onBeforeSpawn: async (hookCtx) => {
      const latestRoot = composition.ledgerStore.getRoot(ledgerRunId);
      if (latestRoot === null || latestRoot.connectedRunId !== occurrence.rootRunId) {
        throw await checkLiveOrStale(
          rootRecord.fence,
          rootRecord.queueId,
          'control-root-not-found',
          `Control root '${ledgerRunId}' is missing or unbound before process spawn.`
        );
      }
      if (latestRoot.linkState !== 'active' || latestRoot.status !== 'in-flight') {
        throw await checkLiveOrStale(
          latestRoot.fence,
          latestRoot.queueId,
          'control-root-not-active',
          `Control root '${ledgerRunId}' is not active (${latestRoot.linkState}/${latestRoot.status}) before process spawn.`
        );
      }
      const attempt = Object.hasOwn(latestRoot.attemptsById, occurrence.attemptId)
        ? latestRoot.attemptsById[occurrence.attemptId]
        : undefined;
      if (attempt === undefined) {
        throw await checkLiveOrStale(
          latestRoot.fence,
          latestRoot.queueId,
          'attempt-not-found',
          `Control attempt '${occurrence.attemptId}' is missing before process spawn.`
        );
      }
      if (
        attempt.stage !== 'pending-dispatch' &&
        attempt.stage !== 'spawn-intent' &&
        attempt.stage !== 'started'
      ) {
        throw await checkLiveOrStale(
          latestRoot.fence,
          latestRoot.queueId,
          'invalid-attempt-stage',
          `Control attempt '${occurrence.attemptId}' is in non-spawnable stage '${attempt.stage}'.`
        );
      }
      // Helper invocations (compaction, native review) verify live execution fence without
      // advancing the main attempt from `pending-dispatch` to `spawn-intent`.
      if (hookCtx?.helperInvocation === true) {
        const helperLiveOk = await composition.verifyLiveFence(latestRoot.fence, {
          rootRunId: ledgerRunId,
          queueId: latestRoot.queueId
        });
        if (!helperLiveOk) {
          throw new AttemptSpawnFenceError(
            'stale-execution-fence',
            `Live execution fence failed verification before helper spawn for '${occurrence.attemptId}'.`
          );
        }
        return;
      }
      if (attempt.stage === 'pending-dispatch') {
        const res = await composition.controlAdmission.recordSpawnIntent({
          ledgerRunId,
          attemptId: occurrence.attemptId,
          fence: resolveCurrentFence(),
          queueItemId: ctx.run.featureId,
          hasSideEffects
        });
        if (!res.ok) {
          if (res.code === 'stale-execution-fence') {
            throw new AttemptSpawnFenceError(res.code, res.message);
          }
          throw await checkLiveOrStale(latestRoot.fence, latestRoot.queueId, res.code, res.message);
        }
        return;
      }
      const liveOk = await composition.verifyLiveFence(latestRoot.fence, {
        rootRunId: ledgerRunId,
        queueId: latestRoot.queueId
      });
      if (!liveOk) {
        throw new AttemptSpawnFenceError(
          'stale-execution-fence',
          `Live execution fence failed verification before resumed turn spawn for '${occurrence.attemptId}'.`
        );
      }
    },
    onAfterSpawn: async (pid) => {
      const latestRoot = composition.ledgerStore.getRoot(ledgerRunId);
      if (latestRoot === null || latestRoot.connectedRunId !== occurrence.rootRunId) {
        throw await checkLiveOrStale(
          rootRecord.fence,
          rootRecord.queueId,
          'control-root-not-found',
          `Control root '${ledgerRunId}' disappeared before spawn acknowledgement.`,
          true
        );
      }
      if (latestRoot.linkState !== 'active' || latestRoot.status !== 'in-flight') {
        throw await checkLiveOrStale(
          latestRoot.fence,
          latestRoot.queueId,
          'control-root-not-active',
          `Control root '${ledgerRunId}' is not active (${latestRoot.linkState}/${latestRoot.status}) before spawn acknowledgement.`,
          true
        );
      }
      const attempt = Object.hasOwn(latestRoot.attemptsById, occurrence.attemptId)
        ? latestRoot.attemptsById[occurrence.attemptId]
        : undefined;
      if (attempt === undefined) {
        throw await checkLiveOrStale(
          latestRoot.fence,
          latestRoot.queueId,
          'attempt-not-found',
          `Control attempt '${occurrence.attemptId}' disappeared before spawn acknowledgement.`,
          true
        );
      }
      if (
        attempt.stage !== 'pending-dispatch' &&
        attempt.stage !== 'spawn-intent' &&
        attempt.stage !== 'started'
      ) {
        throw await checkLiveOrStale(
          latestRoot.fence,
          latestRoot.queueId,
          'invalid-attempt-stage',
          `Control attempt '${occurrence.attemptId}' transitioned to '${attempt.stage}' before spawn acknowledgement.`,
          true
        );
      }
      const res = await composition.controlAdmission.recordAttemptStarted({
        ledgerRunId,
        attemptId: occurrence.attemptId,
        fence: resolveCurrentFence(),
        queueItemId: ctx.run.featureId,
        ...(pid !== undefined ? { pid } : {})
      });
      if (!res.ok) {
        if (res.code === 'stale-execution-fence') {
          throw new AttemptSpawnFenceError(res.code, res.message, true);
        }
        throw await checkLiveOrStale(latestRoot.fence, latestRoot.queueId, res.code, res.message, true);
      }
    },
    ...(ctx.onPrePromptRefused !== undefined ? { onPrePromptRefused: ctx.onPrePromptRefused } : {})
  });

  await markAttemptExecutingOnStart(ctx.store, occurrence, Date.now());
  try {
    return await fn();
  } finally {
    unregister();
  }
}

async function markAttemptExecutingOnStart(
  store: object,
  occurrence: { readonly rootRunId: string; readonly invocationId: string; readonly attemptId: string },
  now: number
): Promise<void> {
  if (!('getConnectedRun' in store) || !('compareAndSetConnectedRun' in store)) return;
  const typed = store as Pick<WorkspaceStateStore, 'getConnectedRun' | 'compareAndSetConnectedRun'>;
  for (let tries = 0; tries < 3; tries += 1) {
    const current = typed.getConnectedRun(occurrence.rootRunId);
    const frame = current?.invocations?.[occurrence.invocationId];
    if (current === null || frame === undefined || frame.status !== 'in-flight') return;
    let found: NodeAttemptRecord | undefined;
    for (const list of Object.values(frame.attemptsByNodeId)) {
      found = list.find((a) => a.attemptId === occurrence.attemptId);
      if (found !== undefined) break;
    }
    if (found === undefined || found.status !== 'pending') return;
    const updated: NodeAttemptRecord = Object.freeze({
      ...found,
      status: 'in-flight',
      enqueuedAt: found.enqueuedAt ?? found.startedAt,
      startedAt: now
    });
    const res = await typed.compareAndSetConnectedRun(
      upsertInvocationFrame(current, recordNodeAttempt(frame, updated)),
      current.revision
    );
    if (res.outcome === 'written') return;
  }
}

function resolveAttemptControlBinding(
  store: Pick<WorkspaceStateStore, 'getConnectedRun'> | object,
  queue: Pick<QueueManager, 'findById'>,
  featureId: string
) {
  const occurrence = queue.findById(featureId)?.workflowOccurrence;
  if (occurrence === undefined) return null;
  const composition = getRegisteredProductionWorkflowComposition(store);
  if (composition === undefined) return null;
  const connectedRun =
    'getConnectedRun' in store && typeof store.getConnectedRun === 'function'
      ? store.getConnectedRun(occurrence.rootRunId)
      : null;
  const ledgerRunId = connectedRun?.controlState?.ledgerRunId ?? occurrence.rootRunId;
  const rootRecord = composition.ledgerStore.getRoot(ledgerRunId);
  if (rootRecord === null || rootRecord.connectedRunId !== occurrence.rootRunId) return null;
  return { composition, ledgerRunId, attemptId: occurrence.attemptId, rootRecord };
}

/**
 * 333 BUG-001 — resets a workflow control attempt back to `pending-dispatch` when `RunDriver`
 * pauses on delayed retry after a verified pre-prompt refusal with confirmed `group-gone` teardown.
 */
export async function reconcileDelayedRetryPrePromptRefusal(
  ctx: {
    readonly store: Pick<WorkspaceStateStore, 'getConnectedRun'> | object;
    readonly queue: Pick<QueueManager, 'findById'>;
    readonly run: Pick<WorkflowRun, 'featureId' | 'status' | 'pendingRetryAt'>;
  },
  fact: PrePromptRefusalFact | null
): Promise<void> {
  if (
    fact === null ||
    !fact.processGone ||
    ctx.run.status !== 'paused' ||
    ctx.run.pendingRetryAt === null
  ) {
    return;
  }
  const bound = resolveAttemptControlBinding(ctx.store, ctx.queue, ctx.run.featureId);
  if (bound === null) return;
  const res = await bound.composition.controlAdmission.resetPrePromptAttemptToPendingDispatch({
    ledgerRunId: bound.ledgerRunId,
    attemptId: bound.attemptId,
    fence: bound.rootRecord.fence
  });
  if (!res.ok && res.code === 'stale-execution-fence') {
    throw new AttemptSpawnFenceError(res.code, res.message);
  }
}

/**
 * 333 BUG-001 — settles a workflow control attempt via `recordAttemptStartupFailure` when a
 * verified pre-prompt refusal terminates the Run before any prompt was dispatched.
 */
export async function settleTerminalPrePromptStartupFailure(
  ctx: {
    readonly store: Pick<WorkspaceStateStore, 'getConnectedRun'> | object;
    readonly queue: Pick<QueueManager, 'findById'>;
    readonly run: Pick<WorkflowRun, 'featureId'>;
  },
  fact: PrePromptRefusalFact | null
): Promise<void> {
  if (fact === null || !fact.processGone) return;
  const bound = resolveAttemptControlBinding(ctx.store, ctx.queue, ctx.run.featureId);
  if (bound === null) return;
  const existing = Object.hasOwn(bound.rootRecord.attemptsById, bound.attemptId)
    ? bound.rootRecord.attemptsById[bound.attemptId]
    : undefined;
  if (existing === undefined || existing.stage === 'settled') return;
  const res = await bound.composition.controlAdmission.recordAttemptStartupFailure({
    ledgerRunId: bound.ledgerRunId,
    attemptId: bound.attemptId,
    fence: bound.rootRecord.fence,
    failureCode: fact.reasonCode
  });
  if (!res.ok && res.code === 'stale-execution-fence') {
    throw new AttemptSpawnFenceError(res.code, res.message);
  }
}

export async function runDelayedRetryWithPrePromptReconcile(
  ctx: {
    readonly store: Pick<WorkspaceStateStore, 'getConnectedRun'> | object;
    readonly queue: Pick<QueueManager, 'findById'>;
  },
  fact: PrePromptRefusalFact | null,
  invokeRetry: () => Promise<WorkflowRun>
): Promise<WorkflowRun> {
  const nextRun = await invokeRetry();
  await reconcileDelayedRetryPrePromptRefusal({ ...ctx, run: nextRun }, fact);
  return nextRun;
}

export function wrapTerminalSettlerForStartupFailure<
  TArgs extends { readonly run: WorkflowRun; readonly terminalStatus: 'completed' | 'failed' },
  TResult
>(
  ctx: {
    readonly store: Pick<WorkspaceStateStore, 'getConnectedRun'> | object;
    readonly queue: Pick<QueueManager, 'findById'>;
  },
  getFact: () => PrePromptRefusalFact | null,
  base: (args: TArgs) => Promise<TResult>
): (args: TArgs) => Promise<TResult> {
  return async (args) => {
    if (
      args.terminalStatus === 'failed' &&
      args.run.status === 'failed' &&
      terminalRefusalReasonOf(args.run) === null
    ) {
      await settleTerminalPrePromptStartupFailure({ ...ctx, run: args.run }, getFact());
    }
    return base(args);
  };
}
