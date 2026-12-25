/**
 * FR-R8-01 (01-05) — Candidate-block crash recovery helper, factored out of
 * `workflow-recovery-service.ts` to keep that module comfortably within its LOC budget.
 * Zero `vscode` imports.
 */

import type { ControlAdmissionPort, ExecutionFence } from '../../contracts/control-ledger';
import type { DecisionFieldValue } from '../../contracts/decision-results';
import type { ResolvedPortValue } from '../../contracts/run-request';
import {
  setRecoveryDisposition,
  upsertInvocationFrame,
  type ConnectedWorkflowRun,
  type RecoveryDispositionRecord,
  type WorkflowInvocationFrame
} from '../../state/connected-workflow-run';
import type { PhaseHandoffCoordinator } from '../phase-context/phase-handoff-coordinator';
import { resolveWorkflowPublicOutputs } from './binding-resolver';
import { findCandidateBlockRecoveryState } from './candidate-block-coordinator';
import type { CandidateBlockExecutor } from './candidate-block-executor';
import { completeChildWorkflowParentReturn } from './child-workflow-completion';
import type { ForEachExecutor } from './foreach-executor';
import { commitRecoveredRunAndReleaseTerminalPins } from './phase-handoff-execution-bridge';
import type { RepeatExecutor } from './repeat-executor';
import {
  buildWorkflowRunControlProjection,
  type WorkflowRunControlProjection
} from './workflow-control-projector';
import type { ConnectedRunWriter } from './connected-run-writer';

export async function tryReconcileCandidateBlockFrames(input: {
  readonly run: ConnectedWorkflowRun;
  readonly rootId: string;
  readonly queueId: string;
  readonly now: number;
  readonly executor: CandidateBlockExecutor;
  readonly connectedRuns: ConnectedRunWriter;
  readonly phaseHandoffCoordinator?: PhaseHandoffCoordinator | undefined;
  readonly controlAdmission?: ControlAdmissionPort | undefined;
  readonly repeatExecutor?: RepeatExecutor | undefined;
  readonly forEachExecutor?: ForEachExecutor | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly resolveRecoveryFence?:
    | ((run: ConnectedWorkflowRun, queueId: string) => ExecutionFence)
    | undefined;
  readonly releaseQueueLease?: ((queueId: string, runId: string) => Promise<void> | void) | undefined;
  readonly completeParent: (args: {
    readonly writer: ConnectedRunWriter;
    readonly run: ConnectedWorkflowRun;
    readonly invocationId: string;
    readonly nodeId: string;
    readonly attemptIndex: number;
    readonly completedAt: number;
    readonly declaredOutputs: Readonly<Record<string, ResolvedPortValue>>;
    readonly decisionResults?: Readonly<Record<string, DecisionFieldValue>> | undefined;
  }) => Promise<unknown>;
  readonly failParent?: (args: {
    readonly writer: ConnectedRunWriter;
    readonly run: ConnectedWorkflowRun;
    readonly invocationId: string;
    readonly nodeId: string;
    readonly attemptIndex: number;
    readonly completedAt: number;
    readonly failureCode: string;
  }) => Promise<unknown>;
  readonly dispatchStep: (args: {
    readonly writer: ConnectedRunWriter;
    readonly run: ConnectedWorkflowRun;
    readonly invocationId: string;
    readonly nodeId: string;
    readonly startedAt: number;
  }) => Promise<unknown>;
}): Promise<{
  readonly runId: string;
  readonly mutated: boolean;
  readonly disposition: RecoveryDispositionRecord;
  readonly run: ConnectedWorkflowRun;
  readonly projection: WorkflowRunControlProjection;
} | null> {
  const { run, rootId, queueId, now, executor } = input;
  for (const cbFrame of Object.values(run.invocations ?? {})) {
    if (cbFrame.status !== 'in-flight') continue;
    const cbWf = run.frozenClosure?.workflowsById[cbFrame.workflowId];
    if (cbWf?.control?.kind !== 'candidate-block') continue;
    const cbState = findCandidateBlockRecoveryState({ executor, run, frame: cbFrame });
    if (cbState.kind === 'none') continue;

    let staged = run;
    const writer: ConnectedRunWriter = {
      async compareAndSetConnectedRun(next) {
        staged = next;
        return { outcome: 'written' as const, run: staged };
      }
    };

    if (cbState.kind === 'return-already-committed') {
      const publicOutputs = resolveWorkflowPublicOutputs({
        workflow: cbWf,
        frame: cbFrame,
        selectedCandidateId: cbState.winningCandidateId
      });
      if (!publicOutputs.ok) {
        const failedFrame: WorkflowInvocationFrame = {
          ...cbFrame,
          activeNodeId: null,
          status: 'failed',
          completedAt: now,
          failureCode: publicOutputs.code
        };
        staged = upsertInvocationFrame(staged, failedFrame);
      } else {
        const completedFrame: WorkflowInvocationFrame = {
          ...cbFrame,
          activeNodeId: null,
          status: 'completed',
          completedAt: now,
          resolvedOutputs: publicOutputs.resolvedByPort
        };
        staged = upsertInvocationFrame(staged, completedFrame);
        await completeChildWorkflowParentReturn<void>(
          {
            repeatExecutor: input.repeatExecutor,
            forEachExecutor: input.forEachExecutor,
            phaseHandoffCoordinator: input.phaseHandoffCoordinator,
            workspaceRoot: input.workspaceRoot,
            resolveExecutionFence: input.resolveRecoveryFence,
            settleParent: async (args) => {
              staged = args.run;
              await input.completeParent({
                writer,
                run: staged,
                invocationId: args.parentInvocationId,
                nodeId: args.parentNodeId,
                attemptIndex: args.parentAttemptIndex,
                completedAt: now,
                declaredOutputs: args.outputs,
                decisionResults: args.decisionResults
              });
            },
            dispatchNext: async (args) => {
              staged = args.run;
              await input.dispatchStep({
                writer,
                run: staged,
                invocationId: args.invocationId,
                nodeId: args.entryNodeId,
                startedAt: now
              });
            },
            persistPaused: async (args) => {
              staged = args.run;
            },
            failParentFrame: async (args) => {
              staged = args.run;
              if (input.failParent !== undefined) {
                await input.failParent({
                  writer,
                  run: staged,
                  invocationId: args.parentFrame.invocationId,
                  nodeId: args.parentNodeId,
                  attemptIndex: args.parentAttemptIndex,
                  completedAt: now,
                  failureCode: args.failureCode
                });
              }
            }
          },
          {
            run: staged,
            completedChildFrame: completedFrame,
            childWorkflow: cbWf,
            childOutputs: completedFrame.resolvedOutputs,
            completedAt: now,
            explicitDecisionResults: cbState.decisionResults
          }
        );
      }
    } else {
      await input.dispatchStep({
        writer,
        run: staged,
        invocationId: cbFrame.invocationId,
        nodeId: cbWf.startNodeIds[0] ?? cbFrame.entryNodeId,
        startedAt: now
      });
    }

    const disposition: RecoveryDispositionRecord = Object.freeze({
      status:
        cbState.kind === 'return-already-committed'
          ? 'settled-from-evidence'
          : 'pending-dispatch-recovered',
      invocationId: cbFrame.invocationId,
      nodeId: cbFrame.activeNodeId,
      reconciledAt: now,
      reasonCode:
        cbState.kind === 'return-already-committed'
          ? 'candidate-block-return-reconciled'
          : 'candidate-block-step-reconciled'
    });
    const withDisposition = setRecoveryDisposition({ ...staged, revision: run.revision }, disposition);
    const finalRun = await commitRecoveredRunAndReleaseTerminalPins(
      input.connectedRuns,
      input.phaseHandoffCoordinator,
      withDisposition,
      run.revision
    );
    const settledRoot = finalRun.invocations?.[rootId];
    if (
      settledRoot !== undefined &&
      (settledRoot.status === 'completed' ||
        settledRoot.status === 'failed' ||
        settledRoot.status === 'canceled') &&
      finalRun.controlState !== undefined
    ) {
      await input.controlAdmission?.markRootTerminal?.({
        ledgerRunId: finalRun.controlState.ledgerRunId,
        connectedRunId: finalRun.connectedRunId,
        status: settledRoot.status,
        completedAt: now
      });
      await input.releaseQueueLease?.(queueId, finalRun.connectedRunId);
    }
    return {
      runId: finalRun.connectedRunId,
      mutated: true,
      disposition,
      run: finalRun,
      projection: buildWorkflowRunControlProjection(finalRun)
    };
  }
  return null;
}
