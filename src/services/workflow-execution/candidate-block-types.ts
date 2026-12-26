/**
 * Feature 352 (`S04`) — Pure workflow-execution candidate-block and dispatch
 * contract types split out of `candidate-block-coordinator.ts`,
 * `candidate-block-executor.ts`, `connected-run-coordinator.ts`, and
 * `try-now-dispatch.ts` so `src/services/workflow-execution/` forms a strict
 * DAG with zero type-import cycles.
 */

import type { FrozenPhaseQuotaTarget } from '../../contracts/backend-availability';
import type { BackendRunnerKind } from '../../contracts/backend-kinds';
import type {
  ControlCommandReceiptRecord,
  ControlFrame,
  ControlUsageRecord,
  ExecutionFence,
  RootControlState
} from '../../contracts/control-ledger';
import type { DecisionFieldValue } from '../../contracts/decision-results';
import type { PhaseDefinition } from '../../contracts/process-definitions';
import type {
  FrozenPhaseHandoffDelivery,
  ResolvedPortValue
} from '../../contracts/run-request';
import type {
  ControlCommandAcknowledgement,
  ControlCommandEnvelope,
  ControlProjection
} from '../../contracts/sidebar-ipc/workflow-run';
import type { WorkflowDefinition, WorkflowNode } from '../../contracts/workflow-definitions';
import type {
  ConnectedWorkflowRun,
  InvocationInputEnvelope,
  WorkflowInvocationFrame
} from '../../state/connected-workflow-run';
import type { ControlLedgerStore } from './control-ledger-store';

export interface CandidateBudgetPolicyEntry {
  readonly upperBoundMicrousd?: number | undefined;
  readonly upperBoundQuality?: 'verified' | 'estimated' | 'unavailable' | undefined;
  readonly quotaTarget?: FrozenPhaseQuotaTarget | undefined;
  readonly quotaIds?: readonly string[] | undefined;
}

export type CandidateSpecResolver = (input: {
  readonly run: ConnectedWorkflowRun;
  readonly workflow: WorkflowDefinition;
  readonly candidateId: string;
  readonly nodeId: string;
  readonly phase: PhaseDefinition;
}) => CandidateBudgetPolicyEntry | undefined;

export interface CandidateMemberSpec {
  readonly candidateId: string;
  readonly nodeId: string;
  readonly backend: BackendRunnerKind;
  readonly modelId?: string | undefined;
  readonly priority: number;
  readonly authoredOrder: number;
  readonly maxAttempts?: number | undefined;
  readonly quotaTarget?: FrozenPhaseQuotaTarget | undefined;
  readonly quotaIds?: readonly string[] | undefined;
  readonly allowUnverifiedTrial?: boolean | undefined;
  readonly hasSideEffects?: boolean | undefined;
  readonly upperBoundMicrousd?: number | undefined;
  readonly upperBoundQuality?: 'verified' | 'estimated' | 'unavailable' | undefined;
}

export interface SettleCandidateAttemptInput {
  readonly rootRunId: string;
  readonly frameKey: string;
  readonly attemptId: string;
  readonly candidateId: string;
  readonly fence: ExecutionFence;
  readonly outcome:
    | 'succeeded'
    | 'retryable-transient'
    | 'retryable-availability'
    | 'permanent-failure'
    | 'invalid-output'
    | 'uncertain-effect'
    | 'canceled';
  readonly failureCode?: string | undefined;
  readonly failureMessage?: string | undefined;
  readonly retryDelayMs?: number | undefined;
  readonly resetsAtMs?: number | null | undefined;
  readonly topUpRequired?: boolean | undefined;
  readonly validatedOutputs?: Readonly<Record<string, string>> | undefined;
  readonly decisionResults?: Readonly<Record<string, DecisionFieldValue>> | undefined;
  readonly usageRecord?: ControlUsageRecord | undefined;
  readonly quotaTarget?: FrozenPhaseQuotaTarget | undefined;
}

/** Narrow ledger-access port satisfied by `CandidateBlockExecutor`. */
export interface CandidateBlockExecutorLedgerPort {
  getLedgerStore(): Pick<ControlLedgerStore, 'getRoot'>;
}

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

export interface TryNowDispatchRequest {
  readonly envelope: ControlCommandEnvelope;
  readonly root: RootControlState;
  readonly frame: ControlFrame;
  readonly candidateId: string;
  readonly nextGeneration: number;
  readonly commandReceipt: ControlCommandReceiptRecord;
  readonly nowWallMs: number;
  readonly hostEpoch: string;
  readonly buildProjection: (
    root: RootControlState,
    frame: ControlFrame
  ) => ControlProjection | undefined;
}

export type TryNowDispatcher = (
  req: TryNowDispatchRequest
) => Promise<ControlCommandAcknowledgement>;
