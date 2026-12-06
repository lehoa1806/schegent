// Feature 088 (T026) — what happens when a child Pipeline Run stops.
//
// One event, one reaction: the node's outgoing connections are evaluated and the
// resulting `RoutingDecision` is appended to the connected run (FR-020, FR-030).
// Nothing is started. The selector offers, the operator chooses, and the gap
// between the two is the whole point of a *manual* continuation (FR-032, FR-040).
//
// The failure requirements need no code here, and that is the interesting part:
//
//   * FR-050 — a failed or canceled child cannot alter a completed node's
//     recorded outputs, because the aggregate holds no outputs to alter. Outputs
//     live on the child runs, which this path reads and never writes.
//   * FR-051 — the connected run has no status field to mark failed. A child
//     failure appends a decision like any other terminal outcome and leaves the
//     run readable, with whatever action set its decisions imply.
//   * FR-052 — a terminal status is routable because `failed` and `canceled` are
//     members of the same closed status set `completed` is, and the evaluator
//     compares them field-wise without caring which. There is no success branch
//     in this module.
//
// No `vscode` import and no I/O of its own: child facts and the write path
// arrive as ports.

import { DEFAULT_BACKEND } from '../../contracts/backend-kinds';
import type { PhaseDefinition } from '../../contracts/process-definitions';
import type {
  ControlAdmissionPort,
  ExecutionFence
} from '../../contracts/control-ledger';
import type { DecisionFieldValue } from '../../contracts/decision-results';
import type { WorkflowLeafTarget } from '../../contracts/workflow-leaf-target';
import type { FrozenPhaseHandoffDelivery, ResolvedPortValue } from '../../contracts/run-request';
import type {
  WorkflowDefinition,
  WorkflowNode,
  WorkflowNodeTerminalStatus
} from '../../contracts/workflow-definitions';
import type {
  ConnectedWorkflowRun,
  InvocationInputEnvelope,
  NodeAttemptRecord,
  PendingHandoffRecord,
  WorkflowInvocationFrame
} from '../../state/connected-workflow-run';
import {
  attemptsForNode,
  clearInvocationControlMarkers,
  recordNodeAttempt,
  resolveBoundQueueId,
  setPendingHandoff,
  upsertInvocationFrame
} from '../../state/connected-workflow-run';
import type { ConnectedRunWriter } from './workflow-launcher';
import {
  resolveNodeInputBindings,
  resolveWorkflowPublicOutputs
} from './binding-resolver';
import type { CandidateBlockExecutor } from './candidate-block-executor';
import {
  orchestrateCandidateBlockDispatch,
  orchestrateCandidateBlockSettlement,
  type CandidateSettlementExtras,
  type CandidateSpecResolver
} from './candidate-block-coordinator';
import { buildInvocationConditionContext } from './condition-context';
import {
  createChildWorkflowInvocationFrame,
  createNodeAttemptRecord
} from './connected-run-factory';
import {
  buildRoutingDecisionObservation,
  selectNextTransition
} from './next-node-selector';
import {
  handleRepeatChildCompletion,
  resolveFrozenRepeatControl,
  settleFailedOrCanceledRepeatChild,
  type RepeatExecutor
} from './repeat-executor';
import {
  buildForEachDeclaredOutputs,
  buildOrderedResultIndex,
  extractCollectionPayloadFromParentFrame,
  handleForEachChildSettlement,
  prepareForEachItemFrames,
  readAndValidateForEachCollection,
  resolveFrozenForEachControl,
  type ForEachExecutor
} from './foreach-executor';
import { lookupRecord } from './control-ledger-store';
import type { PhaseHandoffCoordinator } from '../phase-context/phase-handoff-coordinator';
import {
  buildAttemptHandoffDelivery,
  readCandidateRefPort,
  releaseTerminalHandoffPinsIfConfirmed,
  settleAndPrepareTransitionHandoff
} from './phase-handoff-execution-bridge';

export {
  recordChildTerminal,
  type ChildRunFacts,
  type ChildRunFactsReader,
  type ChildTerminalInput,
  type ChildTerminalResult,
  type ConnectedRunCoordinatorDeps
} from './legacy-child-terminal';

// ---------------------------------------------------------------------------
// FR-R5-F02 (T021) — Composable Workflow call/return & node dispatch
// ---------------------------------------------------------------------------

export interface PhaseAttemptDispatchInput {
  readonly run: ConnectedWorkflowRun;
  readonly frame: WorkflowInvocationFrame;
  readonly node: WorkflowNode;
  readonly phase: PhaseDefinition;
  readonly workflowId?: string;
  readonly candidateId?: string;
  readonly boundInputs: Readonly<Record<string, ResolvedPortValue>>;
  readonly inputEnvelope?: InvocationInputEnvelope;
  readonly nodePath?: string;
  readonly attemptId: string;
  readonly attemptIndex: number;
  readonly queueId: string;
  readonly startedAt: number;
  readonly fence?: ExecutionFence;
  readonly phaseHandoff?: FrozenPhaseHandoffDelivery;
}

export type PhaseAttemptDispatchResult =
  | { readonly outcome: 'dispatched'; readonly queueItemId: string }
  | { readonly outcome: 'rejected'; readonly reason: string; readonly detail?: string };

export interface ComposableWorkflowCoordinatorDeps {
  readonly connectedRuns: ConnectedRunWriter;
  readonly dispatchPhase: (
    input: PhaseAttemptDispatchInput
  ) => Promise<PhaseAttemptDispatchResult>;
  readonly controlAdmission?: ControlAdmissionPort;
  readonly repeatExecutor?: RepeatExecutor;
  readonly forEachExecutor?: ForEachExecutor;
  readonly candidateBlockExecutor?: CandidateBlockExecutor;
  readonly resolveCandidateSpec?: CandidateSpecResolver;
  readonly phaseHandoffCoordinator?: PhaseHandoffCoordinator;
  /**
   * FR-R7-14 (14-08) — When `true` (e.g. staging writers in `WorkflowControlService`),
   * defer terminal handoff pin release to the outer real CAS commit.
   */
  readonly deferTerminalPinRelease?: boolean;
  readonly workspaceRoot?: string;
  readonly resolveExecutionFence?: (
    run: ConnectedWorkflowRun,
    queueId: string
  ) => ExecutionFence;
  readonly cancelOrphanedQueueItem?: (
    target: WorkflowLeafTarget
  ) => Promise<void> | void;
}

export type ComposableWorkflowStepResult =
  | {
      readonly outcome: 'phase-dispatched';
      readonly run: ConnectedWorkflowRun;
      readonly invocationId: string;
      readonly nodeId: string;
      readonly attemptId: string;
      readonly queueItemId: string;
    }
  | {
      readonly outcome: 'waiting-for-handoff';
      readonly run: ConnectedWorkflowRun;
      readonly invocationId: string;
      readonly fromNodeId: string;
      readonly toNodeId: string;
    }
  | {
      readonly outcome: 'workflow-paused';
      readonly run: ConnectedWorkflowRun;
      readonly invocationId: string;
      readonly pauseCause: string;
    }
  | {
      readonly outcome: 'workflow-completed';
      readonly run: ConnectedWorkflowRun;
      readonly outputs: Readonly<Record<string, ResolvedPortValue>>;
    }
  | {
      readonly outcome: 'workflow-failed';
      readonly run: ConnectedWorkflowRun;
      readonly invocationId: string;
      readonly failureCode: string;
      readonly detail?: string;
    }
  | {
      readonly outcome: 'workflow-canceled';
      readonly run: ConnectedWorkflowRun;
      readonly invocationId: string;
    }
  | {
      readonly outcome: 'rejected-stale';
      readonly current: ConnectedWorkflowRun | null;
      readonly reason?: 'stale-fence';
    };

function latestInputEnvelopeForTarget(
  run: ConnectedWorkflowRun,
  invocationId: string,
  targetNodeId: string
): InvocationInputEnvelope | undefined {
  const envelopes = run.inputEnvelopes;
  if (envelopes === undefined || envelopes.length === 0) return undefined;
  for (let i = envelopes.length - 1; i >= 0; i--) {
    const env = envelopes[i];
    if (
      env !== undefined &&
      env.invocationId === invocationId &&
      env.targetNodeId === targetNodeId
    ) {
      return env;
    }
  }
  return undefined;
}

async function persistRunStep(
  writer: ConnectedRunWriter,
  next: ConnectedWorkflowRun,
  expectedRevision: number,
  buildResult: (persisted: ConnectedWorkflowRun) => ComposableWorkflowStepResult,
  onCommitted?: (persisted: ConnectedWorkflowRun) => void
): Promise<ComposableWorkflowStepResult> {
  const written = await writer.compareAndSetConnectedRun(next, expectedRevision);
  if (written.outcome === 'stale') {
    return { outcome: 'rejected-stale', current: written.current };
  }
  onCommitted?.(written.run);
  return buildResult(written.run);
}

function terminalPinCommitCallback(
  deps: ComposableWorkflowCoordinatorDeps
): ((persisted: ConnectedWorkflowRun) => void) | undefined {
  if (deps.deferTerminalPinRelease === true || deps.phaseHandoffCoordinator === undefined) {
    return undefined;
  }
  return (persisted) => releaseTerminalHandoffPinsIfConfirmed(deps.phaseHandoffCoordinator, persisted);
}

/**
 * Dispatch a target node (`phase` or nested `workflow`) inside an active
 * `WorkflowInvocationFrame` (FR-008, FR-009, FR-011, FR-012, FR-017).
 *
 * When the target node is a `workflow` node, this pushes a child
 * `WorkflowInvocationFrame` and enters `childWorkflow.startNodeIds[0]`
 * within the root run's bound `queueId` without acquiring a second slot.
 */
export async function dispatchComposableNode(
  deps: ComposableWorkflowCoordinatorDeps,
  input: {
    readonly run: ConnectedWorkflowRun;
    readonly invocationId: string;
    readonly nodeId: string;
    readonly startedAt: number;
  }
): Promise<ComposableWorkflowStepResult> {
  return dispatchNodeInternal(
    deps,
    input.run,
    input.run.revision,
    input.invocationId,
    input.nodeId,
    input.startedAt
  );
}

async function dispatchNodeInternal(
  deps: ComposableWorkflowCoordinatorDeps,
  run: ConnectedWorkflowRun,
  expectedRevision: number,
  invocationId: string,
  nodeId: string,
  startedAt: number
): Promise<ComposableWorkflowStepResult> {
  const closure = run.frozenClosure;
  const frame = run.invocations?.[invocationId];
  if (closure === undefined || frame === undefined) {
    return {
      outcome: 'workflow-failed',
      run,
      invocationId,
      failureCode: 'workflow-closure-invalid',
      detail: `Missing frozen closure or invocation frame '${invocationId}'.`
    };
  }
  const workflow: WorkflowDefinition | undefined = closure.workflowsById[frame.workflowId];
  const node = workflow?.nodes.find((candidate) => candidate.nodeId === nodeId);
  if (workflow === undefined || node === undefined) {
    return failFrameAndPropagate(
      deps,
      run,
      expectedRevision,
      frame,
      startedAt,
      'invalid-entry-node',
      `Node '${nodeId}' not found in frozen workflow '${frame.workflowId}'.`
    );
  }
  if (workflow.control !== undefined) {
    const controlVersion: number = workflow.control.version;
    if (controlVersion !== 1 || workflow.control.kind !== 'candidate-block') {
      const code =
        controlVersion !== 1 ? 'unsupported-control-version' : 'unsupported-control-execution';
      return failFrameAndPropagate(
        deps, run, expectedRevision, frame, startedAt, code,
        `Workflow '${frame.workflowId}' control '${workflow.control.kind}' execution is not supported on this path.`
      );
    }
    if (deps.candidateBlockExecutor === undefined && (deps.controlAdmission !== undefined || workflow.connections.length === 0)) {
      return failFrameAndPropagate(deps, run, expectedRevision, frame, startedAt, 'missing-collaborator', `Workflow '${frame.workflowId}' requires candidateBlockExecutor.`);
    }
    if (deps.candidateBlockExecutor !== undefined) {
      return orchestrateCandidateBlockDispatch<ComposableWorkflowStepResult>(
        {
          executor: deps.candidateBlockExecutor, connectedRuns: deps.connectedRuns, dispatchPhase: deps.dispatchPhase,
          phaseHandoffCoordinator: deps.phaseHandoffCoordinator, resolveExecutionFence: deps.resolveExecutionFence,
          resolveCandidateSpec: deps.resolveCandidateSpec, cancelOrphanedQueueItem: deps.cancelOrphanedQueueItem,
          onStale: (current, reason) => (reason !== undefined ? { outcome: 'rejected-stale', current, reason } : { outcome: 'rejected-stale', current }),
          onPaused: (pausedRun, invId, pauseCause) => ({ outcome: 'workflow-paused', run: pausedRun, invocationId: invId, pauseCause }),
          onPhaseDispatched: (dispatched) => ({ outcome: 'phase-dispatched', ...dispatched }),
          persistRunStep: (next, rev, build) => persistRunStep(deps.connectedRuns, next, rev, build),
          failFrameAndPropagate: (r, rev, f, at, code, detail) => failFrameAndPropagate(deps, r, rev, f, at, code, detail)
        },
        { run, expectedRevision, frame, workflow, control: workflow.control, nodeId, startedAt, handoffEnvelope: latestInputEnvelopeForTarget(run, invocationId, nodeId) }
      );
    }
  }
  const nodeKind = node.kind ?? (node.phaseId !== undefined ? 'phase' : 'workflow');
  if (node.control !== undefined) {
    const nodeControlVersion: number = node.control.version;
    const nodeControlKind: string = node.control.kind;
    const isSupportedNodeControl =
      nodeControlVersion === 1 &&
      nodeKind === 'workflow' &&
      (nodeControlKind === 'repeat' || nodeControlKind === 'for-each');
    if (!isSupportedNodeControl) {
      const code =
        nodeControlVersion !== 1 ? 'unsupported-control-version' : 'unsupported-control-execution';
      return failFrameAndPropagate(
        deps, run, expectedRevision, frame, startedAt, code,
        `Node '${nodeId}' control '${node.control.kind}' execution is not supported on this path.`
      );
    }
  }
  const handoffEnvelope = latestInputEnvelopeForTarget(run, invocationId, nodeId);

  const rawTargetPorts =
    nodeKind === 'phase'
      ? undefined
      : closure.workflowsById[node.workflowId ?? '']?.inputs;
  const forEachItemPortId =
    node.control?.kind === 'for-each' ? node.control.itemInputPortId : undefined;
  const targetPorts =
    rawTargetPorts !== undefined && forEachItemPortId !== undefined
      ? rawTargetPorts.filter((p) => p.portId !== forEachItemPortId)
      : rawTargetPorts;

  const resolved = resolveNodeInputBindings({
    workflow,
    frame,
    targetNodeId: nodeId,
    ...(targetPorts !== undefined ? { targetInputPorts: targetPorts } : {}),
    ...(handoffEnvelope !== undefined
      ? { overrideInputsByPort: handoffEnvelope.inputsByPort }
      : {})
  });
  if (!resolved.ok) {
    return failFrameAndPropagate(
      deps,
      run,
      expectedRevision,
      frame,
      startedAt,
      resolved.code,
      resolved.message
    );
  }

  const boundInputs = resolved.resolvedByPort;
  const existingAttempts = attemptsForNode(frame, nodeId);
  const nextAttemptIndex = existingAttempts.length + 1;
  const inputEnvelope: InvocationInputEnvelope =
    handoffEnvelope ??
    Object.freeze({
      envelopeId: `${invocationId}:${nodeId}:attempt-${nextAttemptIndex}:env`,
      invocationId,
      targetNodeId: nodeId,
      source: 'binding',
      inputsByPort: boundInputs,
      localInputs: Object.freeze([]),
      outputTargetOverrides: Object.freeze([]),
      acceptedAt: startedAt
    });

  if (nodeKind === 'phase') {
    const phaseId = node.phaseId ?? '';
    const phase = closure.phasesById[phaseId];
    if (phase === undefined) {
      return failFrameAndPropagate(
        deps,
        run,
        expectedRevision,
        frame,
        startedAt,
        'workflow-closure-invalid',
        `Phase '${phaseId}' missing from frozen closure.`
      );
    }

    const pendingAttempt = createNodeAttemptRecord({
      frame,
      nodeId,
      nodeKind: 'phase',
      targetDefinitionId: phaseId,
      inputEnvelope,
      startedAt,
      status: 'pending-dispatch'
    });
    const boundQueueId = resolveBoundQueueId(run);
    const controlLink = run.controlState;
    let committedFence: ExecutionFence | undefined;
    if (controlLink !== undefined && deps.controlAdmission !== undefined) {
      const fence: ExecutionFence =
        deps.resolveExecutionFence?.(run, boundQueueId) ?? {
          primacyClaim: `primacy:${run.connectedRunId}`,
          queueClaim: `queue:${boundQueueId}`,
          rootGeneration: 1
        };
      const prepared = await deps.controlAdmission.prepareAttempt({
        ledgerRunId: controlLink.ledgerRunId,
        connectedRunId: run.connectedRunId,
        queueId: boundQueueId,
        frameKey: frame.invocationId,
        frameKind: frame.parentInvocationId === null ? 'root-workflow' : 'child-workflow',
        workflowId: frame.workflowId,
        invocationId: frame.invocationId,
        nodeId,
        attemptId: pendingAttempt.attemptId,
        attemptIndex: pendingAttempt.attemptIndex,
        backend: phase.runner ?? DEFAULT_BACKEND,
        hasSideEffects: phase.sideEffects !== 'none',
        fence
      });
      if (!prepared.ok) {
        if (prepared.code === 'stale-execution-fence') {
          return { outcome: 'rejected-stale', current: run, reason: 'stale-fence' };
        }
        return failFrameAndPropagate(
          deps,
          run,
          expectedRevision,
          frame,
          startedAt,
          prepared.code,
          prepared.message
        );
      }
      const committed = await deps.controlAdmission.commitAttempt(prepared.token);
      if (!committed.ok) {
        if (committed.code === 'stale-execution-fence') {
          return { outcome: 'rejected-stale', current: run, reason: 'stale-fence' };
        }
        return failFrameAndPropagate(
          deps,
          run,
          expectedRevision,
          frame,
          startedAt,
          committed.code,
          committed.message
        );
      }
      committedFence = fence;
    }

    const deliveryRes = await buildAttemptHandoffDelivery({
      coordinator: deps.phaseHandoffCoordinator,
      run, frame, nodeId, phase, pendingAttempt
    });
    if (!deliveryRes.ok) {
      return failFrameAndPropagate(
        deps, run, expectedRevision, frame, startedAt, deliveryRes.failureCode, deliveryRes.detail
      );
    }
    const phaseHandoff = deliveryRes.delivery;

    const frameWithPending = recordNodeAttempt(frame, pendingAttempt);
    const preDispatchRun = upsertInvocationFrame(run, frameWithPending);
    const preWritten = await deps.connectedRuns.compareAndSetConnectedRun(
      preDispatchRun,
      expectedRevision
    );
    if (preWritten.outcome === 'stale') {
      return { outcome: 'rejected-stale', current: preWritten.current };
    }

    const dispatched = await deps.dispatchPhase({
      run: preWritten.run,
      frame: frameWithPending,
      node,
      phase,
      boundInputs,
      inputEnvelope,
      nodePath: pendingAttempt.nodePath,
      attemptId: pendingAttempt.attemptId,
      attemptIndex: pendingAttempt.attemptIndex,
      queueId: boundQueueId,
      startedAt,
      ...(committedFence !== undefined ? { fence: committedFence } : {}),
      ...(phaseHandoff !== undefined ? { phaseHandoff } : {})
    });
    if (dispatched.outcome === 'rejected') {
      if (dispatched.reason === 'rejected-foreign-lock') {
        return { outcome: 'rejected-stale', current: preWritten.run, reason: 'stale-fence' };
      }
      const failedAttempt: NodeAttemptRecord = Object.freeze({
        ...pendingAttempt,
        status: 'failed',
        completedAt: startedAt,
        failureCode: dispatched.reason,
        ...(dispatched.detail !== undefined ? { failureMessage: dispatched.detail } : {})
      });
      const frameWithFailed = recordNodeAttempt(frameWithPending, failedAttempt);
      return failFrameAndPropagate(
        deps,
        preWritten.run,
        preWritten.run.revision,
        frameWithFailed,
        startedAt,
        dispatched.reason,
        dispatched.detail
      );
    }

    if (run.controlState && committedFence) await deps.controlAdmission?.bindAttemptQueueItem?.({ ledgerRunId: run.controlState.ledgerRunId, attemptId: pendingAttempt.attemptId, queueItemId: dispatched.queueItemId, fence: committedFence });
    const attempt: NodeAttemptRecord = Object.freeze({ ...pendingAttempt, status: 'pending', enqueuedAt: pendingAttempt.enqueuedAt ?? startedAt, queueItemId: dispatched.queueItemId });
    const updatedFrame = recordNodeAttempt(frameWithPending, attempt);
    const nextRun = upsertInvocationFrame(preWritten.run, updatedFrame);
    const written = await deps.connectedRuns.compareAndSetConnectedRun(
      nextRun,
      preWritten.run.revision
    );
    if (written.outcome === 'written') {
      return {
        outcome: 'phase-dispatched',
        run: written.run,
        invocationId,
        nodeId,
        attemptId: attempt.attemptId,
        queueItemId: dispatched.queueItemId
      };
    }

    // FR-R5-F08 — a concurrent mutation advanced `revision` while `dispatchPhase`
    // was awaiting. If the invocation is still active or paused and holds our
    // `pending-dispatch` attempt, bind `queueItemId` onto the latest record so
    // the enqueued item is never orphaned. If the invocation is now terminal or
    // gone, cancel the newly enqueued orphan queue item immediately.
    const latestRun = written.current;
    const latestFrame = latestRun?.invocations?.[invocationId];
    if (
      latestRun !== null &&
      latestFrame !== undefined &&
      (latestFrame.status === 'in-flight' || latestFrame.status === 'paused')
    ) {
      const latestAttempts = attemptsForNode(latestFrame, nodeId);
      const matchingPending = latestAttempts.find((a) => a.attemptId === pendingAttempt.attemptId);
      if (matchingPending !== undefined) {
        const reboundAttempt: NodeAttemptRecord = Object.freeze({
          ...matchingPending,
          status: latestFrame.status === 'paused' ? 'paused' : 'pending',
          enqueuedAt: matchingPending.enqueuedAt ?? startedAt,
          queueItemId: dispatched.queueItemId
        });
        const reboundFrame = recordNodeAttempt(latestFrame, reboundAttempt);
        const reboundRun = upsertInvocationFrame(latestRun, reboundFrame);
        const retried = await deps.connectedRuns.compareAndSetConnectedRun(
          reboundRun,
          latestRun.revision
        );
        if (retried.outcome === 'written') {
          return {
            outcome: 'phase-dispatched',
            run: retried.run,
            invocationId,
            nodeId,
            attemptId: attempt.attemptId,
            queueItemId: dispatched.queueItemId
          };
        }
      }
    }

    await deps.cancelOrphanedQueueItem?.({ queueId: boundQueueId, taskId: dispatched.queueItemId });
    return { outcome: 'rejected-stale', current: written.current };
  }

  // Child workflow node call (`nodeKind === 'workflow'`):
  if (node.control?.kind === 'for-each') {
    const resolvedForEach = resolveFrozenForEachControl(run, workflow, node, frame);
    if (!resolvedForEach.ok) {
      return failFrameAndPropagate(
        deps, run, expectedRevision, frame, startedAt, resolvedForEach.code, resolvedForEach.message
      );
    }
    const payloadSource = extractCollectionPayloadFromParentFrame({
      parentFrame: frame,
      control: resolvedForEach.control
    });
    const collectionRead = await readAndValidateForEachCollection({
      control: resolvedForEach.control,
      ...payloadSource,
      ...(deps.workspaceRoot !== undefined ? { workspaceRoot: deps.workspaceRoot } : {}),
      enclosingWorkflow: workflow,
      childWorkflow: resolvedForEach.childWorkflow,
      nodeId,
      invocationId: frame.invocationId
    });
    if (!collectionRead.ok) {
      return failFrameAndPropagate(
        deps, run, expectedRevision, frame, startedAt, collectionRead.code, collectionRead.message
      );
    }
    if (collectionRead.collection.itemCount === 0) {
      if (deps.forEachExecutor !== undefined) {
        const initEmpty = await deps.forEachExecutor.initializeForEachFrame({
          rootRunId: run.controlState?.ledgerRunId ?? run.connectedRunId,
          parentInvocationId: frame.invocationId,
          parentWorkflowId: workflow.workflowId,
          nodeId,
          control: resolvedForEach.control,
          collection: collectionRead.collection,
          workspaceRoot: deps.workspaceRoot
        });
        if (!initEmpty.ok) {
          return failFrameAndPropagate(
            deps, run, expectedRevision, frame, startedAt, initEmpty.code, initEmpty.message
          );
        }
      }
      const emptyIdx = await buildOrderedResultIndex({
        collectionRef: collectionRead.collection.collectionRef,
        collectionSha256: collectionRead.collection.collectionSha256,
        slots: [],
        workspaceRoot: deps.workspaceRoot
      });
      if (!emptyIdx.ok) {
        return failFrameAndPropagate(
          deps, run, expectedRevision, frame, startedAt, emptyIdx.code, emptyIdx.message
        );
      }
      const emptyAttempt = createNodeAttemptRecord({
        frame,
        nodeId,
        nodeKind: 'workflow',
        targetDefinitionId: resolvedForEach.childWorkflow.workflowId,
        inputEnvelope,
        startedAt
      });
      const frameWithEmptyAttempt = recordNodeAttempt(frame, emptyAttempt);
      const runWithEmptyAttempt = upsertInvocationFrame(run, frameWithEmptyAttempt);
      const declaredOutputs = buildForEachDeclaredOutputs({
        parentWorkflow: workflow,
        nodeId,
        resultIndexJson: emptyIdx.resultIndexJson,
        ...(emptyIdx.artifactRelativePath !== undefined
          ? { artifactRelativePath: emptyIdx.artifactRelativePath }
          : {})
      });
      return settleAttemptInternal(
        deps,
        runWithEmptyAttempt,
        expectedRevision,
        frame.invocationId,
        nodeId,
        emptyAttempt.attemptIndex,
        'completed',
        startedAt,
        declaredOutputs
      );
    }

    const firstItem = collectionRead.collection.items.at(0);
    const preparedFirst = prepareForEachItemFrames({
      run,
      parentFrame: frame,
      node,
      childWorkflow: resolvedForEach.childWorkflow,
      itemIndex: 0,
      itemInputPortId: resolvedForEach.control.itemInputPortId,
      itemCanonicalJson: firstItem?.canonicalJson ?? '{}',
      baseInputsByPort: boundInputs,
      startedAt
    });
    if (preparedFirst === null) {
      return failFrameAndPropagate(
        deps, run, expectedRevision, frame, startedAt, 'invalid-entry-node',
        `Child workflow '${resolvedForEach.childWorkflow.workflowId}' has no valid entry node.`
      );
    }
    if (deps.forEachExecutor !== undefined) {
      const initRes = await deps.forEachExecutor.initializeForEachFrame({
        rootRunId: run.controlState?.ledgerRunId ?? run.connectedRunId,
        parentInvocationId: frame.invocationId,
        parentWorkflowId: workflow.workflowId,
        nodeId,
        control: resolvedForEach.control,
        collection: collectionRead.collection,
        firstChildInvocationId: preparedFirst.childFrame.invocationId,
        workspaceRoot: deps.workspaceRoot
      });
      if (!initRes.ok) {
        return failFrameAndPropagate(
          deps, run, expectedRevision, frame, startedAt, initRes.code, initRes.message
        );
      }
    }
    return dispatchNodeInternal(
      deps,
      preparedFirst.nextRun,
      expectedRevision,
      preparedFirst.childFrame.invocationId,
      preparedFirst.childEntryNodeId,
      startedAt
    );
  }

  // Always enters child workflow at `startNodeIds[0]` (FR-002).
  const childWorkflowId = node.workflowId ?? '';
  const childWorkflow = closure.workflowsById[childWorkflowId];
  const childEntryNodeId = childWorkflow?.startNodeIds[0];
  if (childWorkflow === undefined || childEntryNodeId === undefined) {
    return failFrameAndPropagate(
      deps, run, expectedRevision, frame, startedAt, 'invalid-entry-node',
      `Child workflow '${childWorkflowId}' has no valid entry node.`
    );
  }
  const parentAttemptId = `${invocationId}:${nodeId}:attempt-${nextAttemptIndex}`;
  const childFrame = createChildWorkflowInvocationFrame({
    parentFrame: frame, callNodeId: nodeId, parentAttemptId, childWorkflow, boundInputs, startedAt
  });
  if (node.control?.kind === 'repeat') {
    const resolvedRepeat = resolveFrozenRepeatControl(run, workflow, node);
    if (!resolvedRepeat.ok) {
      return failFrameAndPropagate(
        deps, run, expectedRevision, frame, startedAt, resolvedRepeat.code, resolvedRepeat.message
      );
    }
    if (deps.repeatExecutor !== undefined) {
      const boundQueueId = resolveBoundQueueId(run);
      const fence = deps.resolveExecutionFence?.(run, boundQueueId) ?? {
        primacyClaim: `primacy:${run.connectedRunId}`, queueClaim: `queue:${boundQueueId}`, rootGeneration: 1
      };
      await deps.repeatExecutor.initializeRepeatFrame({
        rootRunId: run.controlState?.ledgerRunId ?? run.connectedRunId, parentInvocationId: frame.invocationId,
        workflowId: workflow.workflowId, nodeId, control: resolvedRepeat.control,
        initialChildInvocationId: childFrame.invocationId, initialBoundInputs: boundInputs, fence
      });
    }
  }
  const parentAttempt = createNodeAttemptRecord({
    frame, nodeId, nodeKind: 'workflow', targetDefinitionId: childWorkflow.workflowId,
    inputEnvelope, startedAt, childInvocationId: childFrame.invocationId
  });
  const updatedParentFrame = recordNodeAttempt(frame, parentAttempt);
  let nextRun = upsertInvocationFrame(run, updatedParentFrame);
  nextRun = upsertInvocationFrame(nextRun, childFrame);
  return dispatchNodeInternal(
    deps, nextRun, expectedRevision, childFrame.invocationId, childEntryNodeId, startedAt
  );
}

/**
 * Record terminal completion of an in-flight node attempt and advance the
 * composable Workflow along its priority-ordered outgoing connections,
 * returning from child `WorkflowInvocationFrame`s on `{ kind: 'return' }` or
 * terminal sink nodes (FR-004, FR-005, FR-010, FR-013, FR-014, FR-015).
 */
export async function completeComposableNodeAttempt(
  deps: ComposableWorkflowCoordinatorDeps,
  input: {
    readonly run: ConnectedWorkflowRun;
    readonly invocationId: string;
    readonly nodeId: string;
    readonly attemptIndex?: number;
    readonly status: WorkflowNodeTerminalStatus;
    readonly completedAt: number;
    readonly declaredOutputs?: Readonly<Record<string, ResolvedPortValue>>;
    readonly decisionResults?: Readonly<Record<string, DecisionFieldValue>>;
    readonly verdict?: 'pass' | 'fail' | null;
    readonly failureCode?: string;
    readonly candidateExtras?: CandidateSettlementExtras;
  }
): Promise<ComposableWorkflowStepResult> {
  return settleAttemptInternal(
    deps, input.run, input.run.revision, input.invocationId, input.nodeId,
    input.attemptIndex, input.status, input.completedAt, input.declaredOutputs,
    input.verdict, input.failureCode, input.decisionResults, input.candidateExtras
  );
}

async function settleAttemptInternal(
  deps: ComposableWorkflowCoordinatorDeps,
  run: ConnectedWorkflowRun,
  expectedRevision: number,
  invocationId: string,
  nodeId: string,
  attemptIndex: number | undefined,
  status: WorkflowNodeTerminalStatus,
  completedAt: number,
  declaredOutputs?: Readonly<Record<string, ResolvedPortValue>>,
  verdict?: 'pass' | 'fail' | null,
  failureCode?: string,
  decisionResults?: Readonly<Record<string, DecisionFieldValue>>,
  candidateExtras?: CandidateSettlementExtras
): Promise<ComposableWorkflowStepResult> {
  const closure = run.frozenClosure;
  const frame = run.invocations?.[invocationId];
  if (closure === undefined || frame === undefined) {
    return {
      outcome: 'workflow-failed',
      run,
      invocationId,
      failureCode: 'workflow-closure-invalid'
    };
  }
  const workflow = closure.workflowsById[frame.workflowId];
  if (workflow === undefined) {
    return {
      outcome: 'workflow-failed',
      run,
      invocationId,
      failureCode: 'workflow-closure-invalid'
    };
  }

  const nodeAttempts = attemptsForNode(frame, nodeId);
  const existingAttempt =
    attemptIndex === undefined
      ? nodeAttempts[nodeAttempts.length - 1]
      : nodeAttempts.find((a) => a.attemptIndex === attemptIndex) ??
        nodeAttempts[attemptIndex];
  if (existingAttempt === undefined) {
    return {
      outcome: 'workflow-failed',
      run,
      invocationId,
      failureCode: 'unhandled-node-failure',
      detail: `Attempt '${nodeId}#${String(attemptIndex ?? 'latest')}' not found in invocation '${invocationId}'.`
    };
  }

  const settledAttempt: NodeAttemptRecord = Object.freeze({
    ...existingAttempt,
    status,
    completedAt,
    ...(declaredOutputs !== undefined
      ? { declaredOutputs: Object.freeze({ ...declaredOutputs }) }
      : {}),
    ...(decisionResults !== undefined
      ? { decisionResults: Object.freeze({ ...decisionResults }) }
      : {}),
    ...(verdict !== undefined ? { verdict } : {}),
    ...(failureCode !== undefined ? { failureCode } : {})
  });
  const frameWithAttempt = recordNodeAttempt(frame, settledAttempt);

  if (workflow.control?.kind === 'candidate-block') {
    if (deps.candidateBlockExecutor === undefined && (deps.controlAdmission !== undefined || workflow.connections.length === 0)) {
      return failFrameAndPropagate(deps, run, expectedRevision, frameWithAttempt, completedAt, 'missing-collaborator', `Workflow '${frame.workflowId}' requires candidateBlockExecutor.`);
    }
    if (deps.candidateBlockExecutor !== undefined) {
      return orchestrateCandidateBlockSettlement<ComposableWorkflowStepResult>(
        {
          executor: deps.candidateBlockExecutor, resolveExecutionFence: deps.resolveExecutionFence, resolveCandidateSpec: deps.resolveCandidateSpec,
          onCompleted: (r, outputs) => ({ outcome: 'workflow-completed', run: r, outputs }),
          onPaused: (r, invId, pauseCause) => ({ outcome: 'workflow-paused', run: r, invocationId: invId, pauseCause }),
          persistRunStep: (next, rev, build, releasePins) =>
            persistRunStep(deps.connectedRuns, next, rev, build, releasePins ? terminalPinCommitCallback(deps) : undefined),
          cancelFrameAndPropagate: (r, rev, f, at) => cancelFrameAndPropagate(deps, r, rev, f, at),
          failFrameAndPropagate: (r, rev, f, at, code, detail) => failFrameAndPropagate(deps, r, rev, f, at, code, detail),
          dispatchNext: (r, rev, invId, entry, at) => dispatchNodeInternal(deps, r, rev, invId, entry, at),
          settleParent: (r, rev, pInv, pNode, pIdx, at, outputs, decs) =>
            settleAttemptInternal(deps, r, rev, pInv, pNode, pIdx, 'completed', at, outputs, undefined, undefined, decs),
          markRootCompleted: (r, at) => notifyRootControlTerminal(deps, r, 'completed', at),
          onStale: (r, reason) => ({ outcome: 'rejected-stale', current: r, reason })
        },
        { run, expectedRevision, frame: frameWithAttempt, workflow, control: workflow.control, nodeId, settledAttempt, status, completedAt, declaredOutputs, decisionResults, verdict, failureCode, extras: candidateExtras }
      );
    }
  }

  if (
    run.controlState !== undefined &&
    deps.controlAdmission?.settleAttempt !== undefined
  ) {
    const boundQueueId = resolveBoundQueueId(run);
    const fence: ExecutionFence =
      deps.resolveExecutionFence?.(run, boundQueueId) ?? {
        primacyClaim: `primacy:${run.connectedRunId}`,
        queueClaim: `queue:${boundQueueId}`,
        rootGeneration: 1
      };
    const ledgerSettled = await deps.controlAdmission.settleAttempt({
      ledgerRunId: run.controlState.ledgerRunId,
      attemptId: existingAttempt.attemptId,
      fence,
      terminalStatus: status,
      ...(failureCode !== undefined ? { failureCode } : {}),
      ...(decisionResults !== undefined ? { decisionResults } : {})
    });
    if (
      typeof ledgerSettled === 'object' &&
      ledgerSettled !== null &&
      'ok' in ledgerSettled &&
      (ledgerSettled as { ok?: unknown }).ok === false &&
      (ledgerSettled as { code?: unknown }).code === 'stale-execution-fence'
    ) {
      return { outcome: 'rejected-stale', current: run, reason: 'stale-fence' };
    }
  }

  const context = buildInvocationConditionContext(frameWithAttempt, settledAttempt);
  const transition = selectNextTransition({
    graph: workflow,
    nodeId,
    attemptIndex: settledAttempt.attemptIndex,
    decidedAt: completedAt,
    attemptStatus: status,
    context
  });
  const routingObservation = buildRoutingDecisionObservation(
    {
      runId: run.connectedRunId,
      decisionId: `${invocationId}:${nodeId}:attempt-${settledAttempt.attemptIndex}:${completedAt}`,
      attemptId: settledAttempt.attemptId,
      graph: workflow,
      nodeId,
      attemptIndex: settledAttempt.attemptIndex,
      decidedAt: completedAt,
      attemptStatus: status,
      context,
      selectSingleWinner: true
    },
    transition.decision
  );

  const updatedFrame: WorkflowInvocationFrame = {
    ...frameWithAttempt,
    decisions: Object.freeze([...frameWithAttempt.decisions, transition.decision])
  };
  let nextRun = upsertInvocationFrame(run, updatedFrame, routingObservation);

  const isNodeTransition = transition.outcome === 'transition' && transition.target.kind === 'node';
  const handoffStep = await settleAndPrepareTransitionHandoff({
    coordinator: deps.phaseHandoffCoordinator,
    run: nextRun, frame: updatedFrame, workflow, settledAttempt,
    connectionIndex: isNodeTransition ? transition.connectionIndex : null,
    targetNodeId: isNodeTransition ? transition.target.nodeId : null
  });
  if (!handoffStep.ok) {
    return failFrameAndPropagate(
      deps, nextRun, expectedRevision, updatedFrame, completedAt, handoffStep.failureCode, handoffStep.detail
    );
  }
  const preparedHandoffId = handoffStep.handoffId;
  const preparedHandoffRevision = handoffStep.handoffRevision;
  const preparedWaitingApproval = handoffStep.waitingApproval;

  if (
    transition.outcome === 'unhandled-node-failure' ||
    transition.outcome === 'no-eligible-transition' ||
    transition.outcome === 'unresolved-condition'
  ) {
    if (status === 'canceled' && transition.outcome === 'unhandled-node-failure') {
      return cancelFrameAndPropagate(
        deps,
        nextRun,
        expectedRevision,
        updatedFrame,
        completedAt
      );
    }
    return failFrameAndPropagate(
      deps,
      nextRun,
      expectedRevision,
      updatedFrame,
      completedAt,
      transition.outcome
    );
  }

  if (
    transition.outcome === 'terminal-sink' ||
    (transition.outcome === 'transition' && transition.target.kind === 'return')
  ) {
    const publicOutputs = resolveWorkflowPublicOutputs({
      workflow,
      frame: updatedFrame
    });
    if (!publicOutputs.ok) {
      return failFrameAndPropagate(
        deps,
        nextRun,
        expectedRevision,
        updatedFrame,
        completedAt,
        publicOutputs.code,
        publicOutputs.message
      );
    }

    const completedFrame: WorkflowInvocationFrame = {
      ...updatedFrame,
      activeNodeId: null,
      status: 'completed',
      completedAt,
      resolvedOutputs: publicOutputs.resolvedByPort
    };
    nextRun = upsertInvocationFrame(nextRun, completedFrame);

    if (
      completedFrame.parentInvocationId !== null &&
      completedFrame.parentCallNodeId !== null
    ) {
      const parentFrame = nextRun.invocations?.[completedFrame.parentInvocationId];
      const parentWorkflow = parentFrame !== undefined
        ? closure.workflowsById[parentFrame.workflowId]
        : undefined;
      const parentNode = parentWorkflow?.nodes.find(
        (n) => n.nodeId === completedFrame.parentCallNodeId
      );
      const parentNodeAttempts = attemptsForNode(parentFrame, completedFrame.parentCallNodeId);
      const parentAttempt = parentNodeAttempts.find(
        (a) => a.childInvocationId === completedFrame.invocationId
      );
      if (parentFrame !== undefined && parentAttempt !== undefined) {
        if (parentWorkflow !== undefined && parentNode?.control?.kind === 'repeat') {
          const boundQueueId = resolveBoundQueueId(nextRun);
          const fence = deps.resolveExecutionFence?.(nextRun, boundQueueId);
          const repeatRes = await handleRepeatChildCompletion({
            run: nextRun, parentFrame, parentWorkflow, parentNode, parentAttempt,
            completedChildFrame: completedFrame, childWorkflow: workflow,
            childOutputs: publicOutputs.resolvedByPort, completedAt,
            explicitDecisionResults: decisionResults, repeatExecutor: deps.repeatExecutor, fence
          });
          if (repeatRes.kind === 'accepted') {
            const currentCandidateRef = readCandidateRefPort(publicOutputs.resolvedByPort);
            const repeatCheck = deps.phaseHandoffCoordinator?.verifyRepeatExitAllowed({
              runId: nextRun.connectedRunId,
              repeatNodeId: parentNode.nodeId,
              ...(currentCandidateRef !== undefined ? { currentCandidateRef } : {})
            });
            if (repeatCheck !== undefined && !repeatCheck.ok) {
              return failFrameAndPropagate(
                deps, upsertInvocationFrame(repeatRes.run, parentFrame),
                expectedRevision, parentFrame, completedAt, repeatCheck.failure, repeatCheck.detail
              );
            }
            return settleAttemptInternal(
              deps, repeatRes.run, expectedRevision, parentFrame.invocationId,
              parentAttempt.nodeId, parentAttempt.attemptIndex, 'completed',
              completedAt, repeatRes.exportedOutputs
            );
          }
          if (repeatRes.kind === 'advance') {
            return dispatchNodeInternal(
              deps, repeatRes.run, expectedRevision, repeatRes.nextChildInvocationId,
              repeatRes.childEntryNodeId, completedAt
            );
          }
          if (repeatRes.kind === 'paused') {
            return persistRunStep(deps.connectedRuns, repeatRes.run, expectedRevision, (persisted) => ({
              outcome: 'workflow-paused', run: persisted,
              invocationId: parentFrame.invocationId, pauseCause: repeatRes.pauseCause
            }));
          }
          return failFrameAndPropagate(
            deps, repeatRes.run, expectedRevision, repeatRes.settledParentFrame,
            completedAt, repeatRes.failureCode, repeatRes.detail
          );
        }
        if (parentWorkflow !== undefined && parentNode?.control?.kind === 'for-each') {
          const feRes = await handleForEachChildSettlement({
            run: nextRun,
            parentFrame,
            parentWorkflow,
            parentNode,
            childFrame: completedFrame,
            childStatus: 'completed',
            completedAt,
            forEachExecutor: deps.forEachExecutor,
            workspaceRoot: deps.workspaceRoot
          });
          if (feRes.action === 'completed') {
            return settleAttemptInternal(
              deps, feRes.nextRun, expectedRevision, parentFrame.invocationId,
              parentNode.nodeId, feRes.parentAttempt.attemptIndex, 'completed',
              completedAt, feRes.declaredOutputs
            );
          }
          if (feRes.action === 'advance-item') {
            return dispatchNodeInternal(
              deps, feRes.nextRun, expectedRevision, feRes.childInvocationId,
              feRes.childEntryNodeId, completedAt
            );
          }
          if (feRes.action === 'paused') {
            return persistRunStep(deps.connectedRuns, feRes.nextRun, expectedRevision, (persisted) => ({
              outcome: 'workflow-paused', run: persisted,
              invocationId: parentFrame.invocationId, pauseCause: feRes.pauseCause
            }));
          }
          if (feRes.action === 'failed') {
            return failFrameAndPropagate(
              deps, feRes.nextRun, expectedRevision, feRes.settledParentFrame,
              completedAt, feRes.failureCode
            );
          }
        }
        return settleAttemptInternal(
          deps, nextRun, expectedRevision, parentFrame.invocationId,
          parentAttempt.nodeId, parentAttempt.attemptIndex, 'completed',
          completedAt, publicOutputs.resolvedByPort
        );
      }
    }

    const res = await persistRunStep(
      deps.connectedRuns,
      nextRun,
      expectedRevision,
      (persisted) => ({
        outcome: 'workflow-completed',
        run: persisted,
        outputs: publicOutputs.resolvedByPort
      }),
      terminalPinCommitCallback(deps)
    );
    if (res.outcome === 'workflow-completed') {
      await notifyRootControlTerminal(deps, res.run, 'completed', completedAt);
    }
    return res;
  }

  // `transition.outcome === 'transition'` with `transition.target.kind === 'node'`
  if (transition.target.kind !== 'node') {
    throw new Error('Unreachable: return target handled above');
  }
  const targetNodeId = transition.target.nodeId;
  if (transition.handoff === 'manual' || preparedWaitingApproval) {
    const targetNode = workflow.nodes.find((n) => n.nodeId === targetNodeId);
    const targetKind =
      targetNode?.kind ?? (targetNode?.phaseId !== undefined ? 'phase' : 'workflow');
    const targetPorts =
      targetKind === 'phase'
        ? undefined
        : lookupRecord(closure.workflowsById, targetNode?.workflowId ?? '')?.inputs;
    const prefilled = resolveNodeInputBindings({
      workflow,
      frame: updatedFrame,
      targetNodeId,
      ...(targetPorts !== undefined ? { targetInputPorts: targetPorts } : {})
    });
    const prefilledInputsByPort = prefilled.ok ? prefilled.resolvedByPort : Object.freeze({});
    const handoffRecord: PendingHandoffRecord = Object.freeze({
      invocationId,
      fromNodeId: nodeId,
      fromAttemptId: settledAttempt.attemptId,
      connectionIndex: transition.connectionIndex,
      target: { kind: 'node' as const, nodeId: targetNodeId },
      prefilledInputsByPort,
      pausedAt: completedAt,
      ...(preparedHandoffId !== undefined ? { phaseHandoffId: preparedHandoffId } : {}),
      ...(preparedHandoffRevision !== undefined ? { phaseHandoffRevision: preparedHandoffRevision } : {})
    });
    nextRun = upsertInvocationFrame(nextRun, {
      ...updatedFrame,
      activeNodeId: targetNodeId,
      status: 'waiting-for-handoff',
      pendingHandoff: handoffRecord
    });
    nextRun = setPendingHandoff(nextRun, handoffRecord);
    return persistRunStep(deps.connectedRuns, nextRun, expectedRevision, (persisted) => ({
      outcome: 'waiting-for-handoff',
      run: persisted,
      invocationId,
      fromNodeId: nodeId,
      toNodeId: targetNodeId
    }));
  }

  return dispatchNodeInternal(
    deps,
    nextRun,
    expectedRevision,
    invocationId,
    targetNodeId,
    completedAt
  );
}

async function failFrameAndPropagate(
  deps: ComposableWorkflowCoordinatorDeps,
  run: ConnectedWorkflowRun,
  expectedRevision: number,
  frame: WorkflowInvocationFrame,
  completedAt: number,
  failureCode: string,
  detail?: string
): Promise<ComposableWorkflowStepResult> {
  const failedFrame: WorkflowInvocationFrame = {
    ...frame,
    activeNodeId: null,
    status: 'failed',
    completedAt,
    failureCode,
    ...(detail !== undefined ? { failureMessage: detail } : {})
  };
  const nextRun = upsertInvocationFrame(run, failedFrame);

  if (failedFrame.parentInvocationId !== null && failedFrame.parentCallNodeId !== null) {
    const parentFrame = nextRun.invocations?.[failedFrame.parentInvocationId];
    const parentNodeAttempts = attemptsForNode(parentFrame, failedFrame.parentCallNodeId);
    const parentAttempt = parentNodeAttempts.find(
      (a) => a.childInvocationId === failedFrame.invocationId
    );
    if (parentFrame !== undefined && parentAttempt !== undefined) {
      const parentWorkflow =
        run.frozenClosure !== undefined
          ? lookupRecord(run.frozenClosure.workflowsById, parentFrame.workflowId)
          : undefined;
      const parentNode = parentWorkflow?.nodes.find(
        (n) => n.nodeId === failedFrame.parentCallNodeId
      );
      if (parentWorkflow !== undefined && parentNode?.control?.kind === 'for-each') {
        const feRes = await handleForEachChildSettlement({
          run: nextRun,
          parentFrame,
          parentWorkflow,
          parentNode,
          childFrame: failedFrame,
          childStatus: 'failed',
          childFailureCode: failureCode,
          childFailureMessage: detail,
          completedAt,
          forEachExecutor: deps.forEachExecutor,
          workspaceRoot: deps.workspaceRoot
        });
        if (feRes.action === 'completed') {
          return settleAttemptInternal(
            deps, feRes.nextRun, expectedRevision, parentFrame.invocationId,
            parentNode.nodeId, feRes.parentAttempt.attemptIndex, 'completed',
            completedAt, feRes.declaredOutputs
          );
        }
        if (feRes.action === 'advance-item') {
          return dispatchNodeInternal(
            deps, feRes.nextRun, expectedRevision, feRes.childInvocationId,
            feRes.childEntryNodeId, completedAt
          );
        }
        if (feRes.action === 'paused') {
          return persistRunStep(deps.connectedRuns, feRes.nextRun, expectedRevision, (persisted) => ({
            outcome: 'workflow-paused', run: persisted,
            invocationId: parentFrame.invocationId, pauseCause: feRes.pauseCause
          }));
        }
        if (feRes.action === 'failed') {
          return settleAttemptInternal(
            deps, feRes.nextRun, expectedRevision, parentFrame.invocationId,
            parentAttempt.nodeId, parentAttempt.attemptIndex, 'failed',
            completedAt, undefined, undefined, feRes.failureCode
          );
        }
      }
      await settleFailedOrCanceledRepeatChild({
        run: nextRun, parentFrame, childFrame: failedFrame, status: 'failed',
        failureCode, repeatExecutor: deps.repeatExecutor
      });
      return settleAttemptInternal(
        deps, nextRun, expectedRevision, parentFrame.invocationId,
        parentAttempt.nodeId, parentAttempt.attemptIndex, 'failed',
        completedAt, undefined, undefined, failureCode
      );
    }
  }

  const res = await persistRunStep(
    deps.connectedRuns,
    nextRun,
    expectedRevision,
    (persisted) => ({
      outcome: 'workflow-failed',
      run: persisted,
      invocationId: frame.invocationId,
      failureCode,
      ...(detail !== undefined ? { detail } : {})
    }),
    terminalPinCommitCallback(deps)
  );
  if (res.outcome === 'workflow-failed') {
    await notifyRootControlTerminal(deps, res.run, 'failed', completedAt);
  }
  return res;
}

async function notifyRootControlTerminal(
  deps: ComposableWorkflowCoordinatorDeps, run: ConnectedWorkflowRun, status: 'completed' | 'failed' | 'canceled', completedAt: number
): Promise<void> {
  if (run.controlState !== undefined) {
    await deps.controlAdmission?.markRootTerminal?.({ ledgerRunId: run.controlState.ledgerRunId, connectedRunId: run.connectedRunId, status, completedAt });
  }
}

async function cancelFrameAndPropagate(
  deps: ComposableWorkflowCoordinatorDeps,
  run: ConnectedWorkflowRun,
  expectedRevision: number,
  frame: WorkflowInvocationFrame,
  completedAt: number
): Promise<ComposableWorkflowStepResult> {
  const existingMarkers = frame.controlMarkers;
  const canceledFrame: WorkflowInvocationFrame = {
    ...frame,
    activeNodeId: null,
    status: 'canceled',
    completedAt,
    pendingHandoff: null,
    ...(existingMarkers !== undefined
      ? { controlMarkers: clearInvocationControlMarkers(existingMarkers) }
      : {})
  };
  const nextRun = upsertInvocationFrame(run, canceledFrame);

  if (canceledFrame.parentInvocationId !== null && canceledFrame.parentCallNodeId !== null) {
    const parentFrame = nextRun.invocations?.[canceledFrame.parentInvocationId];
    const parentNodeAttempts = attemptsForNode(parentFrame, canceledFrame.parentCallNodeId);
    const parentAttempt = parentNodeAttempts.find(
      (a) => a.childInvocationId === canceledFrame.invocationId
    );
    if (parentFrame !== undefined && parentAttempt !== undefined) {
      const parentWorkflow =
        run.frozenClosure !== undefined
          ? lookupRecord(run.frozenClosure.workflowsById, parentFrame.workflowId)
          : undefined;
      const parentNode = parentWorkflow?.nodes.find(
        (n) => n.nodeId === canceledFrame.parentCallNodeId
      );
      if (parentWorkflow !== undefined && parentNode?.control?.kind === 'for-each') {
        await handleForEachChildSettlement({
          run: nextRun,
          parentFrame,
          parentWorkflow,
          parentNode,
          childFrame: canceledFrame,
          childStatus: 'canceled',
          completedAt,
          forEachExecutor: deps.forEachExecutor,
          workspaceRoot: deps.workspaceRoot
        });
      }
      await settleFailedOrCanceledRepeatChild({
        run: nextRun, parentFrame, childFrame: canceledFrame, status: 'canceled',
        repeatExecutor: deps.repeatExecutor
      });
      return settleAttemptInternal(
        deps, nextRun, expectedRevision, parentFrame.invocationId,
        parentAttempt.nodeId, parentAttempt.attemptIndex, 'canceled', completedAt
      );
    }
  }

  const res = await persistRunStep(
    deps.connectedRuns,
    nextRun,
    expectedRevision,
    (persisted) => ({
      outcome: 'workflow-canceled',
      run: persisted,
      invocationId: frame.invocationId
    }),
    terminalPinCommitCallback(deps)
  );
  if (res.outcome === 'workflow-canceled') {
    await notifyRootControlTerminal(deps, res.run, 'canceled', completedAt);
  }
  return res;
}
