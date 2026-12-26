/**
 * Feature 352 (`S04`) — Pure data shapes for `ConnectedWorkflowRun` and its
 * invocation/attempt records split out of `connected-workflow-run.ts` so
 * `connected-run-invariants.ts` can import them without closing a type-import
 * cycle.
 *
 * `src/state/connected-workflow-run.ts` re-exports every declaration verbatim.
 */

import type { ConnectedRunControlLink } from '../contracts/control-ledger';
import type { AttemptOutcomeStatus } from '../contracts/decision-results';
import type { ExecutionDecisionObservation } from '../contracts/execution-decision-observation';
import type {
  FrozenOutputRequest,
  FrozenSupplementalInput,
  FrozenWorkflowClosure,
  ResolvedPortValue
} from '../contracts/run-request';
import type {
  WorkflowDefinition,
  WorkflowNodeKind,
  WorkflowNodeTerminalStatus
} from '../contracts/workflow-definitions';
import type { WorkflowRunPipeline } from '../contracts/workflow-run-types';

export interface ChildRunRef {
  readonly queueItemId: string;
  readonly startedAt: number;
}

export interface ConnectedNodeRecord {
  readonly nodeId: string;
  readonly attempts: readonly ChildRunRef[];
}

export interface OperandResolution {
  readonly source: 'node-output' | 'node-status' | 'node-result' | 'result-field';
  readonly nodeId: string;
  readonly field?: string;
  readonly resolved: boolean;
  readonly compared?: string;
}

export interface ConnectionOutcome {
  readonly index: number;
  readonly matched: boolean;
  readonly isDefault: boolean;
}

export interface RoutingDecision {
  readonly nodeId: string;
  readonly attemptIndex: number;
  readonly decidedAt: number;
  readonly operands: readonly OperandResolution[];
  readonly connections: readonly ConnectionOutcome[];
  readonly defaultApplied: boolean;
  readonly eligible: readonly number[];
}

export type InvocationInputSource = 'launch' | 'binding' | 'manual-continuation';

export interface InvocationInputEnvelope {
  readonly envelopeId: string;
  readonly invocationId: string;
  readonly targetNodeId: string;
  readonly source: InvocationInputSource;
  readonly inputsByPort: Readonly<Record<string, ResolvedPortValue>>;
  readonly localInputs: readonly FrozenSupplementalInput[];
  readonly outputTargetOverrides: readonly FrozenOutputRequest[];
  readonly acceptedAt: number;
}

export type NodeAttemptStatus =
  | 'pending-dispatch'
  | 'pending'
  | 'in-flight'
  | 'paused'
  | WorkflowNodeTerminalStatus;

export type WorkflowPauseCause =
  | 'operator-pause'
  | 'credit-exhausted'
  | 'recovery-uncertain-effect'
  | 'spend-bound-exceeded';

export type WorkflowDelayedRetryCause =
  | 'transient-backoff'
  | 'rate-limit-backoff';

export type WorkflowControlOperation =
  | 'pause'
  | 'resume'
  | 'cancel'
  | 'retry-phase'
  | 'retry-invocation'
  | 'continue-handoff';

export interface InvocationControlMarkers {
  readonly manualPauseAt: number | null;
  readonly manualPauseCause: WorkflowPauseCause | null;
  readonly pendingRetryAt: number | null;
  readonly pendingRetryCause: WorkflowDelayedRetryCause | null;
  readonly delayedRetryCount: number;
  readonly spendUsd: number;
  readonly spendBoundUsd?: number;
  readonly maxPhaseAttempts?: number;
}

export interface NodeAttemptRecord {
  readonly attemptId: string;
  readonly attemptIndex: number;
  readonly rootRunId: string;
  readonly invocationId: string;
  readonly parentInvocationId: string | null;
  readonly nodePath: string;
  readonly nodeId: string;
  readonly nodeKind: WorkflowNodeKind;
  readonly targetDefinitionId: string;
  readonly status: NodeAttemptStatus;
  readonly enqueuedAt?: number;
  readonly startedAt: number;
  readonly completedAt?: number;
  readonly queueItemId?: string;
  readonly childInvocationId?: string;
  readonly inputEnvelope: InvocationInputEnvelope;
  readonly declaredOutputs: Readonly<Record<string, ResolvedPortValue>>;
  readonly decisionResults?: Readonly<Record<string, boolean | number | string>>;
  readonly outcomeStatus?: AttemptOutcomeStatus;
  readonly verdict?: 'pass' | 'fail' | null;
  readonly failureCode?: string;
  readonly failureMessage?: string;
}

export interface PendingHandoffRecord {
  readonly invocationId: string;
  readonly fromNodeId: string;
  readonly fromAttemptId: string;
  readonly connectionIndex: number;
  readonly target:
    | { readonly kind: 'node'; readonly nodeId: string }
    | { readonly kind: 'return' };
  readonly prefilledInputsByPort: Readonly<Record<string, ResolvedPortValue>>;
  readonly pausedAt: number;
  readonly acceptedEnvelope?: InvocationInputEnvelope;
  readonly phaseHandoffId?: string;
  readonly phaseHandoffRevision?: number;
}

export type WorkflowInvocationStatus =
  | 'in-flight'
  | 'waiting-for-handoff'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'canceled';

export interface CommittedCommandReceipt {
  readonly commandId: string;
  readonly operation: WorkflowControlOperation;
  readonly targetInvocationId: string;
  readonly targetNodeId?: string;
  readonly committedRevision: number;
  readonly committedAt: number;
  readonly resultingRunStatus: WorkflowInvocationStatus;
  readonly resultingInvocationStatus: WorkflowInvocationStatus;
  readonly spawnedInvocationId?: string;
  readonly spawnedAttemptId?: string;
}

export type RecoveryDispositionStatus =
  | 'clean-handoff'
  | 'pending-dispatch-recovered'
  | 'settled-from-evidence'
  | 'uncertain-effect-paused'
  | 'orphaned-canceled';

export interface RecoveryDispositionRecord {
  readonly status: RecoveryDispositionStatus;
  readonly invocationId: string;
  readonly nodeId: string | null;
  readonly attemptId?: string;
  readonly reconciledAt: number;
  readonly reasonCode: string;
}

export interface WorkflowInvocationFrame {
  readonly invocationId: string;
  readonly rootRunId: string;
  readonly parentInvocationId: string | null;
  readonly parentCallNodeId: string | null;
  readonly parentAttemptId: string | null;
  readonly workflowId: string;
  readonly depth: number;
  readonly nodePath: string;
  readonly entryNodeId: string;
  readonly activeNodeId: string | null;
  readonly status: WorkflowInvocationStatus;
  readonly boundInputs: Readonly<Record<string, ResolvedPortValue>>;
  readonly resolvedOutputs: Readonly<Record<string, ResolvedPortValue>>;
  readonly attemptsByNodeId: Readonly<Record<string, readonly NodeAttemptRecord[]>>;
  readonly decisions: readonly RoutingDecision[];
  readonly pendingHandoff?: PendingHandoffRecord | null;
  readonly controlMarkers?: InvocationControlMarkers;
  readonly failureCode?: string;
  readonly failureMessage?: string;
  readonly startedAt: number;
  readonly completedAt?: number;
}

export interface ConnectedRunLaunchContext {
  readonly supplemental: readonly FrozenSupplementalInput[];
  readonly outputs: readonly FrozenOutputRequest[];
  readonly instructions?: string;
}

export interface ConnectedWorkflowRun {
  readonly connectedRunId: string;
  readonly workflowId: string;
  readonly graph: WorkflowDefinition;
  readonly pipelines: Readonly<Record<string, WorkflowRunPipeline>>;
  readonly nodes: Readonly<Record<string, ConnectedNodeRecord>>;
  readonly decisions: readonly RoutingDecision[];
  readonly revision: number;
  readonly startedAt: number;
  readonly queueId?: string;
  readonly frozenClosure?: FrozenWorkflowClosure;
  readonly launchContext?: ConnectedRunLaunchContext;
  readonly invocations?: Readonly<Record<string, WorkflowInvocationFrame>>;
  readonly inputEnvelopes?: readonly InvocationInputEnvelope[];
  readonly pendingHandoff?: PendingHandoffRecord | null;
  readonly commandReceipts?: readonly CommittedCommandReceipt[];
  readonly recoveryDisposition?: RecoveryDispositionRecord | null;
  readonly decisionObservations?: readonly ExecutionDecisionObservation[];
  readonly laneId?: string;
  readonly laneRootRef?: string;
  readonly controlState?: ConnectedRunControlLink;
}
