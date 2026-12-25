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
import type { WorkflowDefinition, WorkflowNode } from '../../contracts/workflow-definitions';
import {
  attemptsForNode,
  resolveBoundQueueId,
  upsertInvocationFrame,
  type ConnectedWorkflowRun,
  type NodeAttemptRecord,
  type WorkflowInvocationFrame
} from '../../state/connected-workflow-run';
import { lookupRecord } from './control-ledger-store';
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

export interface ParentCallContext {
  readonly parentFrame: WorkflowInvocationFrame;
  readonly parentAttempt: NodeAttemptRecord;
  readonly parentWorkflow: WorkflowDefinition | undefined;
  readonly parentNode: WorkflowNode | undefined;
}

/**
 * Shared parent-frame + calling-attempt lookup for child completion, failure,
 * and cancellation paths (Round 10 L179).
 */
export function lookupParentCallContext(
  run: ConnectedWorkflowRun,
  childFrame: WorkflowInvocationFrame
): ParentCallContext | null {
  if (childFrame.parentInvocationId === null || childFrame.parentCallNodeId === null) {
    return null;
  }
  const parentFrame = run.invocations?.[childFrame.parentInvocationId];
  const parentNodeAttempts = attemptsForNode(parentFrame, childFrame.parentCallNodeId);
  const parentAttempt = parentNodeAttempts.find(
    (a) => a.childInvocationId === childFrame.invocationId
  );
  if (parentFrame === undefined || parentAttempt === undefined) {
    return null;
  }
  const parentWorkflow =
    run.frozenClosure !== undefined
      ? lookupRecord(run.frozenClosure.workflowsById, parentFrame.workflowId)
      : undefined;
  const parentNode = parentWorkflow?.nodes.find(
    (n) => n.nodeId === childFrame.parentCallNodeId
  );
  return { parentFrame, parentAttempt, parentWorkflow, parentNode };
}

export interface ForEachFollowUpHooks<TResult> {
  readonly settleParentCompleted: (args: {
    readonly run: ConnectedWorkflowRun;
    readonly parentInvocationId: string;
    readonly parentNodeId: string;
    readonly parentAttemptIndex: number;
    readonly outputs: Readonly<Record<string, ResolvedPortValue>>;
  }) => Promise<TResult>;
  readonly settleParentFailed: (args: {
    readonly run: ConnectedWorkflowRun;
    readonly parentInvocationId: string;
    readonly parentNodeId: string;
    readonly parentAttemptIndex: number;
    readonly parentFrame: WorkflowInvocationFrame;
    readonly failureCode: string;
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
}

/**
 * Shared ForEach follow-up dispatcher for `completed`, `advance-item`, `paused`,
 * and `failed` actions across both child-completion and child-failure paths
 * (Round 10 L179 & O03).
 */
export async function dispatchForEachFollowUp<TResult>(
  feRes: Awaited<ReturnType<typeof handleForEachChildSettlement>>,
  parentFrame: WorkflowInvocationFrame,
  parentNodeId: string,
  parentAttemptIndex: number,
  hooks: ForEachFollowUpHooks<TResult>
): Promise<{ readonly handled: true; readonly result: TResult } | { readonly handled: false }> {
  if (feRes.action === 'completed') {
    return {
      handled: true,
      result: await hooks.settleParentCompleted({
        run: feRes.nextRun,
        parentInvocationId: parentFrame.invocationId,
        parentNodeId,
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
      result: await hooks.settleParentFailed({
        run: feRes.nextRun,
        parentInvocationId: parentFrame.invocationId,
        parentNodeId,
        parentAttemptIndex,
        parentFrame: feRes.settledParentFrame,
        failureCode: feRes.failureCode
      })
    };
  }
  return { handled: false };
}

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
  /**
   * Round 10 O03 — settles the calling parent node attempt as `'failed'` so
   * `on-failure` connections on the ForEach node are evaluated consistently
   * whether ForEach failed after a completed child or after a failed child.
   */
  readonly settleParentFailed?: (args: {
    readonly run: ConnectedWorkflowRun;
    readonly parentInvocationId: string;
    readonly parentNodeId: string;
    readonly parentAttemptIndex: number;
    readonly failureCode: string;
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
  const parentCtx = lookupParentCallContext(run, completedChildFrame);
  if (parentCtx === null) {
    return { handled: false };
  }
  const { parentFrame, parentAttempt, parentWorkflow, parentNode } = parentCtx;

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
    const followUp = await dispatchForEachFollowUp(
      feRes,
      parentFrame,
      parentNode.nodeId,
      parentAttempt.attemptIndex,
      {
        settleParentCompleted: hooks.settleParent,
        settleParentFailed: (args) =>
          hooks.settleParentFailed !== undefined
            ? hooks.settleParentFailed({
                run: args.run,
                parentInvocationId: args.parentInvocationId,
                parentNodeId: args.parentNodeId,
                parentAttemptIndex: args.parentAttemptIndex,
                failureCode: args.failureCode
              })
            : hooks.failParentFrame({
                run: args.run,
                parentFrame: args.parentFrame,
                parentNodeId: args.parentNodeId,
                parentAttemptIndex: args.parentAttemptIndex,
                failureCode: args.failureCode
              }),
        dispatchNext: hooks.dispatchNext,
        persistPaused: hooks.persistPaused
      }
    );
    if (followUp.handled) return followUp;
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
