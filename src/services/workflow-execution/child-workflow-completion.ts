/**
 * Round 10 H23 — Shared child-workflow completion helper unifying Repeat,
 * ForEach, and plain-parent return handling across normal child completion
 * (`connected-run-coordinator.ts`), live candidate-block completion
 * (`candidate-block-coordinator.ts`), and candidate-block crash recovery
 * (`candidate-block-recovery.ts`).
 *
 * Preserves `verifyRepeatExitAllowed`, `explicitDecisionResults`, and
 * `resolveExecutionFence` across all three callers.
 *
 * Zero `vscode` imports (docs/hard-rules.md rule 13).
 */

import type { ExecutionFence } from '../../contracts/control-ledger';
import type { DecisionFieldValue } from '../../contracts/decision-results';
import type { ResolvedPortValue } from '../../contracts/run-request';
import type { WorkflowDefinition } from '../../contracts/workflow-definitions';
import {
  attemptsForNode,
  resolveBoundQueueId,
  upsertInvocationFrame,
  type ConnectedWorkflowRun,
  type WorkflowInvocationFrame
} from '../../state/connected-workflow-run';
import type { PhaseHandoffCoordinator } from '../phase-context/phase-handoff-coordinator';
import {
  handleForEachChildSettlement,
  type ForEachExecutor
} from './foreach-executor';
import { readCandidateRefPort } from './phase-handoff-execution-bridge';
import {
  handleRepeatChildCompletion,
  type RepeatExecutor
} from './repeat-executor';

export interface ChildWorkflowCompletionHooks<TResult> {
  readonly repeatExecutor?: RepeatExecutor | undefined;
  readonly forEachExecutor?: ForEachExecutor | undefined;
  readonly phaseHandoffCoordinator?: PhaseHandoffCoordinator | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly resolveExecutionFence?:
    | ((run: ConnectedWorkflowRun, queueId: string) => ExecutionFence)
    | undefined;
  readonly settleParent: (args: {
    readonly run: ConnectedWorkflowRun;
    readonly parentInvocationId: string;
    readonly parentNodeId: string;
    readonly parentAttemptIndex: number;
    readonly outputs: Readonly<Record<string, ResolvedPortValue>>;
    readonly decisionResults?: Readonly<Record<string, DecisionFieldValue>> | undefined;
  }) => Promise<TResult>;
  readonly dispatchNext: (args: {
    readonly run: ConnectedWorkflowRun;
    readonly invocationId: string;
    readonly entryNodeId: string;
  }) => Promise<TResult>;
  readonly persistPaused: (args: {
    readonly run: ConnectedWorkflowRun;
    readonly parentInvocationId: string;
    readonly pauseCause: string;
  }) => Promise<TResult>;
  readonly failParentFrame: (args: {
    readonly run: ConnectedWorkflowRun;
    readonly parentFrame: WorkflowInvocationFrame;
    readonly parentNodeId: string;
    readonly parentAttemptIndex: number;
    readonly failureCode: string;
    readonly detail?: string | undefined;
  }) => Promise<TResult>;
}

export interface CompleteChildWorkflowParentInput {
  readonly run: ConnectedWorkflowRun;
  readonly completedChildFrame: WorkflowInvocationFrame;
  readonly childWorkflow: WorkflowDefinition;
  readonly childOutputs: Readonly<Record<string, ResolvedPortValue>>;
  readonly completedAt: number;
  readonly explicitDecisionResults?: Readonly<Record<string, DecisionFieldValue>> | undefined;
}

/**
 * Resolves a completed child workflow's return into its parent frame, handling
 * `repeat`, `for-each`, and plain child calls identically. Returns `{ handled: false }`
 * when the frame is a root frame or has no matching parent attempt.
 */
export async function completeChildWorkflowParentReturn<TResult>(
  hooks: ChildWorkflowCompletionHooks<TResult>,
  input: CompleteChildWorkflowParentInput
): Promise<{ readonly handled: true; readonly result: TResult } | { readonly handled: false }> {
  const { run, completedChildFrame, childWorkflow, childOutputs, completedAt } = input;
  if (
    completedChildFrame.parentInvocationId === null ||
    completedChildFrame.parentCallNodeId === null
  ) {
    return { handled: false };
  }

  const parentFrame = run.invocations?.[completedChildFrame.parentInvocationId];
  const parentWorkflow =
    parentFrame !== undefined
      ? run.frozenClosure?.workflowsById[parentFrame.workflowId]
      : undefined;
  const parentNode = parentWorkflow?.nodes.find(
    (n) => n.nodeId === completedChildFrame.parentCallNodeId
  );
  const parentNodeAttempts = attemptsForNode(parentFrame, completedChildFrame.parentCallNodeId);
  const parentAttempt = parentNodeAttempts.find(
    (a) => a.childInvocationId === completedChildFrame.invocationId
  );
  if (parentFrame === undefined || parentAttempt === undefined) {
    return { handled: false };
  }

  if (parentWorkflow !== undefined && parentNode?.control?.kind === 'repeat') {
    const boundQueueId = resolveBoundQueueId(run);
    const fence = hooks.resolveExecutionFence?.(run, boundQueueId);
    const repeatRes = await handleRepeatChildCompletion({
      run,
      parentFrame,
      parentWorkflow,
      parentNode,
      parentAttempt,
      completedChildFrame,
      childWorkflow,
      childOutputs,
      completedAt,
      explicitDecisionResults: input.explicitDecisionResults,
      repeatExecutor: hooks.repeatExecutor,
      fence
    });
    if (repeatRes.kind === 'accepted') {
      const currentCandidateRef = readCandidateRefPort(childOutputs);
      const repeatCheck = hooks.phaseHandoffCoordinator?.verifyRepeatExitAllowed({
        runId: run.connectedRunId,
        repeatNodeId: parentNode.nodeId,
        ...(currentCandidateRef !== undefined ? { currentCandidateRef } : {})
      });
      if (repeatCheck !== undefined && !repeatCheck.ok) {
        return {
          handled: true,
          result: await hooks.failParentFrame({
            run: upsertInvocationFrame(repeatRes.run, parentFrame),
            parentFrame,
            parentNodeId: parentAttempt.nodeId,
            parentAttemptIndex: parentAttempt.attemptIndex,
            failureCode: repeatCheck.failure,
            detail: repeatCheck.detail
          })
        };
      }
      return {
        handled: true,
        result: await hooks.settleParent({
          run: repeatRes.run,
          parentInvocationId: parentFrame.invocationId,
          parentNodeId: parentAttempt.nodeId,
          parentAttemptIndex: parentAttempt.attemptIndex,
          outputs: repeatRes.exportedOutputs
        })
      };
    }
    if (repeatRes.kind === 'advance') {
      return {
        handled: true,
        result: await hooks.dispatchNext({
          run: repeatRes.run,
          invocationId: repeatRes.nextChildInvocationId,
          entryNodeId: repeatRes.childEntryNodeId
        })
      };
    }
    if (repeatRes.kind === 'paused') {
      return {
        handled: true,
        result: await hooks.persistPaused({
          run: repeatRes.run,
          parentInvocationId: parentFrame.invocationId,
          pauseCause: repeatRes.pauseCause
        })
      };
    }
    return {
      handled: true,
      result: await hooks.failParentFrame({
        run: repeatRes.run,
        parentFrame: repeatRes.settledParentFrame,
        parentNodeId: parentAttempt.nodeId,
        parentAttemptIndex: parentAttempt.attemptIndex,
        failureCode: repeatRes.failureCode,
        detail: repeatRes.detail
      })
    };
  }

  if (parentWorkflow !== undefined && parentNode?.control?.kind === 'for-each') {
    const feRes = await handleForEachChildSettlement({
      run,
      parentFrame,
      parentWorkflow,
      parentNode,
      childFrame: completedChildFrame,
      childStatus: 'completed',
      completedAt,
      forEachExecutor: hooks.forEachExecutor,
      workspaceRoot: hooks.workspaceRoot
    });
    if (feRes.action === 'completed') {
      return {
        handled: true,
        result: await hooks.settleParent({
          run: feRes.nextRun,
          parentInvocationId: parentFrame.invocationId,
          parentNodeId: parentNode.nodeId,
          parentAttemptIndex: feRes.parentAttempt.attemptIndex,
          outputs: feRes.declaredOutputs
        })
      };
    }
    if (feRes.action === 'advance-item') {
      return {
        handled: true,
        result: await hooks.dispatchNext({
          run: feRes.nextRun,
          invocationId: feRes.childInvocationId,
          entryNodeId: feRes.childEntryNodeId
        })
      };
    }
    if (feRes.action === 'paused') {
      return {
        handled: true,
        result: await hooks.persistPaused({
          run: feRes.nextRun,
          parentInvocationId: parentFrame.invocationId,
          pauseCause: feRes.pauseCause
        })
      };
    }
    if (feRes.action === 'failed') {
      return {
        handled: true,
        result: await hooks.failParentFrame({
          run: feRes.nextRun,
          parentFrame: feRes.settledParentFrame,
          parentNodeId: parentNode.nodeId,
          parentAttemptIndex: parentAttempt.attemptIndex,
          failureCode: feRes.failureCode
        })
      };
    }
  }

  return {
    handled: true,
    result: await hooks.settleParent({
      run,
      parentInvocationId: parentFrame.invocationId,
      parentNodeId: parentAttempt.nodeId,
      parentAttemptIndex: parentAttempt.attemptIndex,
      outputs: childOutputs,
      decisionResults: input.explicitDecisionResults
    })
  };
}
