/**
 * Feature 350 (`FR-R10-08` `S02` — `H32`) — Real `Try now` dispatch seam for
 * `allowUnverifiedTrial: true` candidate slots.
 *
 * Routes `ControlCommandEnvelope` (`action.kind === 'try-now'`) through the single
 * authoritative `CandidateBlockExecutor.stepCandidateBlock` → `ControlAttemptAdmissionService`
 * (`prepareAttempt` + atomic `commitAttempt` including `commandReceipt` and generation advance)
 * → `ConnectedWorkflowRun` pre-dispatch CAS → `dispatchPhase` → `bindAttemptQueueItem` →
 * post-dispatch CAS → `wakeWorkflowQueue` pipeline.
 *
 * Never spawns outside `ControlAttemptAdmissionService`, rolls back unspawned `pending-dispatch`
 * attempts on pre-enqueue rejection, cancels orphaned queue items on post-dispatch CAS loss,
 * and integrates cleanly with Crash Points 3/4/5 recovery and `commandId` idempotent replay.
 *
 * Zero `vscode` imports (docs/hard-rules.md rule 13).
 */

import {
  createDefaultExecutionFence,
  type ControlAdmissionPort,
  type ExecutionFence
} from '../../contracts/control-ledger';
import {
  CONTROL_COMMAND_VERSION,
  type ControlCommandAcknowledgement,
  type ControlCommandRefusalReason
} from '../../contracts/sidebar-ipc/workflow-run';
import type { WorkflowLeafTarget } from '../../contracts/workflow-leaf-target';
import {
  clearInvocationControlMarkers,
  recordNodeAttempt,
  resolveBoundQueueId,
  upsertInvocationFrame,
  type ConnectedWorkflowRun,
  type InvocationInputEnvelope,
  type NodeAttemptRecord,
  type WorkflowInvocationFrame
} from '../../state/connected-workflow-run';
import type { PhaseHandoffCoordinator } from '../phase-context/phase-handoff-coordinator';
import {
  createClosureAwareCandidateCostEstimator,
  type AttemptCostEstimator
} from './attempt-cost-estimator';
import type { CandidateCostEstimateFn } from './control-command-legality';
import { resolveNodeInputBindings } from './binding-resolver';
import { buildCandidateMemberSpecs } from './candidate-block-coordinator';
import type {
  CandidateSpecResolver,
  PhaseAttemptDispatchInput,
  PhaseAttemptDispatchResult,
  TryNowDispatcher,
  TryNowDispatchRequest
} from './candidate-block-types';
import type { CandidateBlockExecutor } from './candidate-block-executor';
import { createNodeAttemptRecord } from './connected-run-factory';
import type { ConnectedRunWriter } from './connected-run-writer';
export type { TryNowDispatcher, TryNowDispatchRequest };
import { lookupRecord, type ControlLedgerStore } from './control-ledger-store';
import { buildAttemptHandoffDelivery } from './phase-handoff-execution-bridge';
import {
  collectAncestorInvocationIds,
  isTerminalInvocationStatus
} from './workflow-control-transition-table';

export interface CreateTryNowDispatcherDeps {
  readonly connectedRuns: ConnectedRunWriter & {
    get(connectedRunId: string): ConnectedWorkflowRun | null;
  };
  readonly ledgerStore: ControlLedgerStore;
  readonly candidateBlockExecutor: CandidateBlockExecutor;
  readonly controlAdmission: ControlAdmissionPort;
  readonly dispatchPhase: (
    input: PhaseAttemptDispatchInput
  ) => Promise<PhaseAttemptDispatchResult>;
  readonly resolveExecutionFence?:
    | ((run: ConnectedWorkflowRun, queueId: string) => ExecutionFence)
    | undefined;
  readonly resolveCandidateSpec?: CandidateSpecResolver | undefined;
  readonly readLiveHostCapMicrousd?: (() => number | undefined) | undefined;
  readonly phaseHandoffCoordinator?: PhaseHandoffCoordinator | undefined;
  readonly cancelOrphanedQueueItem?:
    | ((target: WorkflowLeafTarget) => Promise<void> | void)
    | undefined;
  readonly wakeWorkflowQueue?: ((queueId: string) => void) | undefined;
}

function unpauseFrameAndAncestors(
  run: ConnectedWorkflowRun,
  frame: WorkflowInvocationFrame
): { readonly run: ConnectedWorkflowRun; readonly frame: WorkflowInvocationFrame } {
  const activeFrame: WorkflowInvocationFrame = {
    ...frame,
    status: 'in-flight',
    controlMarkers: clearInvocationControlMarkers(frame.controlMarkers)
  };
  let nextRun = upsertInvocationFrame(run, activeFrame);
  for (const ancId of collectAncestorInvocationIds(nextRun, frame.invocationId)) {
    const anc = nextRun.invocations?.[ancId];
    if (anc === undefined || isTerminalInvocationStatus(anc.status)) continue;
    nextRun = upsertInvocationFrame(nextRun, {
      ...anc,
      status: 'in-flight',
      controlMarkers: clearInvocationControlMarkers(anc.controlMarkers)
    });
  }
  return { run: nextRun, frame: activeFrame };
}

function mapStepFailureToRefusalReason(
  code: string | undefined,
  pauseCause: string | undefined
): ControlCommandRefusalReason {
  if (code === 'stale-execution-fence') return 'stale-generation';
  if (pauseCause === 'spend-limit-reached' || code === 'strict-usd-budget-exceeded') {
    return 'spend-limit-reached';
  }
  if (pauseCause === 'spend-unverifiable' || pauseCause === 'spend-bound-exceeded') {
    return 'spend-unverifiable';
  }
  if (pauseCause === 'monitoring-window-expired' || pauseCause === 'clock-trust-lost') {
    return 'monitoring-expired';
  }
  if (pauseCause === 'not-before') return 'not-before';
  if (pauseCause === 'credit-top-up-required') return 'candidate-ineligible';
  return 'candidate-ineligible';
}

export function createTryNowDispatcher(
  deps: CreateTryNowDispatcherDeps
): TryNowDispatcher {
  return async (req: TryNowDispatchRequest): Promise<ControlCommandAcknowledgement> => {
    const currentGen = req.frame.frameGeneration ?? req.root.fence.rootGeneration;
    const refuse = (reason: ControlCommandRefusalReason): ControlCommandAcknowledgement => {
      const latestRoot = deps.ledgerStore.getRoot(req.envelope.rootRunId) ?? req.root;
      const latestFrame =
        lookupRecord(latestRoot.framesByKey, req.frame.frameKey) ?? req.frame;
      const projection = req.buildProjection(latestRoot, latestFrame);
      return Object.freeze({
        version: CONTROL_COMMAND_VERSION,
        commandId: req.envelope.commandId,
        outcome: 'refused',
        generation: latestFrame.frameGeneration ?? latestRoot.fence.rootGeneration,
        reason,
        ...(projection !== undefined ? { projection } : {})
      });
    };

    const run = deps.connectedRuns.get(req.root.connectedRunId);
    if (run === null || run === undefined) {
      return refuse('unknown-target');
    }
    const runFrame = run.invocations?.[req.envelope.invocationId];
    const closure = run.frozenClosure;
    if (runFrame === undefined || closure === undefined) {
      return refuse('unknown-target');
    }
    if (isTerminalInvocationStatus(runFrame.status)) {
      return refuse('illegal-state');
    }
    if (!Object.hasOwn(closure.workflowsById, runFrame.workflowId)) {
      return refuse('illegal-state');
    }
    const workflow = closure.workflowsById[runFrame.workflowId];
    if (workflow.control?.kind !== 'candidate-block') {
      return refuse('illegal-state');
    }

    const boundQueueId = resolveBoundQueueId(run);
    const baseFence =
      deps.resolveExecutionFence?.(run, boundQueueId) ??
      createDefaultExecutionFence(run.connectedRunId, boundQueueId);
    const fence: ExecutionFence = Object.freeze({
      ...baseFence,
      rootGeneration: req.root.fence.rootGeneration
    });

    const { byId } = buildCandidateMemberSpecs({
      run,
      workflow,
      control: workflow.control,
      resolveCandidateSpec: deps.resolveCandidateSpec
    });

    const liveHostCapMicrousd = deps.readLiveHostCapMicrousd?.();
    const stepped = await deps.candidateBlockExecutor.stepCandidateBlock({
      rootRunId: req.envelope.rootRunId,
      frameKey: req.frame.frameKey,
      fence,
      candidateSpecsById: byId,
      hostEpoch: req.hostEpoch,
      ...(liveHostCapMicrousd !== undefined ? { liveHostCapMicrousd } : {}),
      forcedTrialCandidateId: req.candidateId,
      bypassReadinessForUnverifiedTrial: true,
      expectedFrameGeneration: currentGen,
      nextFrameGeneration: req.nextGeneration,
      tryNowCommandReceipt: req.commandReceipt
    });

    if (!stepped.ok || stepped.action.kind !== 'dispatch-candidate' || stepped.attempt === undefined) {
      const pauseCause =
        stepped.action.kind === 'pause-intervention' ||
        stepped.action.kind === 'pause-monitoring-expired'
          ? stepped.action.pauseCause
          : undefined;
      return refuse(mapStepFailureToRefusalReason(stepped.code, pauseCause));
    }

    const committedAttempt = stepped.attempt;
    const committedRoot = stepped.root ?? deps.ledgerStore.getRoot(req.envelope.rootRunId) ?? req.root;
    const postCommitFence = committedRoot.fence;
    const selectedSlot = stepped.action.candidate;
    const node = workflow.nodes.find((n) => n.nodeId === selectedSlot.nodeId);
    const phase = node?.phaseId !== undefined ? closure.phasesById[node.phaseId] : undefined;

    const rollbackAndRefuse = async (
      reason: ControlCommandRefusalReason
    ): Promise<ControlCommandAcknowledgement> => {
      await deps.controlAdmission.rollbackUnspawnedAttempt?.({
        ledgerRunId: req.envelope.rootRunId,
        attemptId: committedAttempt.attemptId,
        fence: postCommitFence
      });
      return refuse(reason);
    };

    if (node === undefined || phase === undefined) {
      return rollbackAndRefuse('unknown-target');
    }

    const resolvedInputs = resolveNodeInputBindings({
      workflow,
      frame: runFrame,
      targetNodeId: node.nodeId
    });
    if (!resolvedInputs.ok) {
      return rollbackAndRefuse('illegal-state');
    }

    const attemptIndex = committedAttempt.attemptIndex;
    const inputEnvelope: InvocationInputEnvelope = Object.freeze({
      envelopeId: `${runFrame.invocationId}:${node.nodeId}:attempt-${attemptIndex}:env`,
      invocationId: runFrame.invocationId,
      targetNodeId: node.nodeId,
      source: 'binding',
      inputsByPort: resolvedInputs.resolvedByPort,
      localInputs: Object.freeze([]),
      outputTargetOverrides: Object.freeze([]),
      acceptedAt: req.nowWallMs
    });

    const unpaused = unpauseFrameAndAncestors(run, runFrame);
    const pendingAttempt = createNodeAttemptRecord({
      frame: unpaused.frame,
      nodeId: node.nodeId,
      nodeKind: 'phase',
      targetDefinitionId: phase.phaseId,
      inputEnvelope,
      startedAt: req.nowWallMs,
      attemptId: committedAttempt.attemptId,
      attemptIndex,
      status: 'pending-dispatch'
    });

    const frameWithPending = recordNodeAttempt(
      {
        ...unpaused.frame,
        activeNodeId: node.nodeId,
        status: 'in-flight'
      },
      pendingAttempt
    );
    const preDispatchRun = upsertInvocationFrame(unpaused.run, frameWithPending);

    const deliveryRes = await buildAttemptHandoffDelivery({
      coordinator: deps.phaseHandoffCoordinator,
      run: preDispatchRun,
      frame: frameWithPending,
      nodeId: node.nodeId,
      phase,
      pendingAttempt
    });
    if (!deliveryRes.ok) {
      return rollbackAndRefuse('illegal-state');
    }

    const preWritten = await deps.connectedRuns.compareAndSetConnectedRun(
      preDispatchRun,
      run.revision
    );
    if (preWritten.outcome === 'stale') {
      return rollbackAndRefuse('stale-generation');
    }

    const dispatched = await deps.dispatchPhase({
      run: preWritten.run,
      frame: frameWithPending,
      node,
      phase,
      workflowId: workflow.workflowId,
      candidateId: selectedSlot.candidateId,
      boundInputs: resolvedInputs.resolvedByPort,
      inputEnvelope,
      nodePath: pendingAttempt.nodePath,
      attemptId: pendingAttempt.attemptId,
      attemptIndex: pendingAttempt.attemptIndex,
      queueId: boundQueueId,
      startedAt: req.nowWallMs,
      fence: postCommitFence,
      ...(deliveryRes.delivery !== undefined ? { phaseHandoff: deliveryRes.delivery } : {})
    });

    if (dispatched.outcome === 'rejected') {
      await deps.controlAdmission.rollbackUnspawnedAttempt?.({
        ledgerRunId: req.envelope.rootRunId,
        attemptId: committedAttempt.attemptId,
        fence: postCommitFence
      });
      const failedAttempt: NodeAttemptRecord = Object.freeze({
        ...pendingAttempt,
        status: 'failed',
        completedAt: req.nowWallMs,
        failureCode: dispatched.reason,
        ...(dispatched.detail !== undefined ? { failureMessage: dispatched.detail } : {})
      });
      const revertedRun = upsertInvocationFrame(
        preWritten.run,
        recordNodeAttempt(runFrame, failedAttempt)
      );
      await deps.connectedRuns.compareAndSetConnectedRun(revertedRun, preWritten.run.revision);
      return refuse(
        dispatched.reason === 'rejected-foreign-lock' ? 'stale-generation' : 'illegal-state'
      );
    }

    await deps.controlAdmission.bindAttemptQueueItem?.({
      ledgerRunId: req.envelope.rootRunId,
      attemptId: pendingAttempt.attemptId,
      queueItemId: dispatched.queueItemId,
      fence: postCommitFence
    });

    const inFlightAttempt: NodeAttemptRecord = Object.freeze({
      ...pendingAttempt,
      status: 'pending',
      enqueuedAt: pendingAttempt.enqueuedAt ?? req.nowWallMs,
      queueItemId: dispatched.queueItemId
    });
    const boundRun = upsertInvocationFrame(
      preWritten.run,
      recordNodeAttempt(frameWithPending, inFlightAttempt)
    );
    const written = await deps.connectedRuns.compareAndSetConnectedRun(
      boundRun,
      preWritten.run.revision
    );
    if (written.outcome === 'stale') {
      await deps.cancelOrphanedQueueItem?.({
        queueId: boundQueueId,
        taskId: dispatched.queueItemId
      });
      return refuse('stale-generation');
    }

    deps.wakeWorkflowQueue?.(boundQueueId);

    const finalRoot = deps.ledgerStore.getRoot(req.envelope.rootRunId) ?? committedRoot;
    const finalFrame =
      lookupRecord(finalRoot.framesByKey, req.frame.frameKey) ?? stepped.frame ?? req.frame;
    const finalProjection = req.buildProjection(finalRoot, finalFrame);
    return Object.freeze({
      version: CONTROL_COMMAND_VERSION,
      commandId: req.envelope.commandId,
      outcome: 'accepted',
      generation: req.nextGeneration,
      ...(finalProjection !== undefined ? { projection: finalProjection } : {})
    });
  };
}

/**
 * Convenience builder used by `WorkflowControlService.executeCommandLocked` when
 * redirecting legacy `retry-phase` onto a candidate block while already holding
 * the shared per-queue lock (`alreadySerializedOnQueue: true`).
 */
export function buildLockedTryNowRuntimeHooks(deps: {
  readonly connectedRuns: CreateTryNowDispatcherDeps['connectedRuns'];
  readonly ledgerStore?: ControlLedgerStore | undefined;
  readonly candidateBlockExecutor?: CandidateBlockExecutor | undefined;
  readonly controlAdmission?: ControlAdmissionPort | undefined;
  readonly dispatchPhase: CreateTryNowDispatcherDeps['dispatchPhase'];
  readonly resolveExecutionFence?: CreateTryNowDispatcherDeps['resolveExecutionFence'];
  readonly resolveCandidateSpec?: CandidateSpecResolver | undefined;
  readonly attemptCostEstimator?: AttemptCostEstimator | undefined;
  readonly readLiveHostCapMicrousd?: (() => number | undefined) | undefined;
  readonly phaseHandoffCoordinator?: PhaseHandoffCoordinator | undefined;
  readonly cancelOrphanedQueueItem?: CreateTryNowDispatcherDeps['cancelOrphanedQueueItem'];
  readonly wakeWorkflowQueue?: CreateTryNowDispatcherDeps['wakeWorkflowQueue'];
}): {
  readonly alreadySerializedOnQueue: true;
  readonly onDispatchTryNow?: TryNowDispatcher;
  readonly estimateCandidateCost?: CandidateCostEstimateFn;
} {
  const estimateCandidateCost =
    deps.attemptCostEstimator !== undefined
      ? createClosureAwareCandidateCostEstimator(deps.attemptCostEstimator, (id) =>
          deps.connectedRuns.get(id)
        )
      : undefined;
  if (
    deps.ledgerStore === undefined ||
    deps.candidateBlockExecutor === undefined ||
    deps.controlAdmission === undefined
  ) {
    return {
      alreadySerializedOnQueue: true,
      ...(estimateCandidateCost !== undefined ? { estimateCandidateCost } : {})
    };
  }
  return {
    alreadySerializedOnQueue: true,
    ...(estimateCandidateCost !== undefined ? { estimateCandidateCost } : {}),
    onDispatchTryNow: createTryNowDispatcher({
      connectedRuns: deps.connectedRuns,
      ledgerStore: deps.ledgerStore,
      candidateBlockExecutor: deps.candidateBlockExecutor,
      controlAdmission: deps.controlAdmission,
      dispatchPhase: deps.dispatchPhase,
      resolveExecutionFence: deps.resolveExecutionFence,
      resolveCandidateSpec: deps.resolveCandidateSpec,
      readLiveHostCapMicrousd: deps.readLiveHostCapMicrousd,
      phaseHandoffCoordinator: deps.phaseHandoffCoordinator,
      cancelOrphanedQueueItem: deps.cancelOrphanedQueueItem,
      wakeWorkflowQueue: deps.wakeWorkflowQueue
    })
  };
}
