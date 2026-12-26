/**
 * Feature 352 (`S04`) — Webview snapshot base re-exports and webview-local
 * catalog/editor type declarations split out of `snapshot-types.ts` so
 * `./generated/snapshot-mirror.ts` imports one-way from this module without
 * forming a type-import cycle with `snapshot-types.ts`.
 *
 * `snapshot-types.ts` re-exports every declaration here unchanged, and
 * `tests/lint/snapshot-mirror-census.test.ts` audits both files identically.
 */

import type {
  DelayedRetryState,
  LiveActivity,
  SessionArtifactsProjection,
  StreamPressureProjection,
  WorkflowCatalogFieldErrorProjection,
  BuilderLifecycle,
  QueueSettingsProjection
} from '../../../src/contracts/snapshot-projections.js';
import type { BackendRunnerKind } from './generated/backend-kinds.js';
import type {
  BackendGrantEntryProblems,
  BackendGrantState,
  BackendPosture
} from '../../../src/contracts/sidebar-ipc/uncontained-grant.js';
import type {
  NativeReviewKind,
  PhaseDefinitionEffort,
  PhaseEvidencePolicy,
  PhaseHostVerification,
  PhaseSideEffects,
  PhaseSourceStatus,
  RetryCapOutcome
} from '../../../src/contracts/process-definitions.js';
import type { PhaseCapability } from '../../../src/contracts/phase-capabilities.js';
import type { ResultContract } from '../../../src/contracts/decision-results.js';
import type {
  PipelineDefinition as PortablePipelineDefinition,
  PipelineInputPortType,
  PipelineOutputPortType,
  PipelineSourceStatus
} from '../../../src/contracts/pipeline-definitions.js';
import type {
  WorkflowDefinition as PortableWorkflowDefinition,
  WorkflowSourceStatus
} from '../../../src/contracts/workflow-definitions.js';
import type {
  ChangedCollectionField,
  ChangedField,
  ChangedFieldSummary,
  ChangedScalarField,
  DebugLogEntry,
  EvidenceContinuationPolicy,
  EvidenceOverallStatus,
  EvidenceSinkHealth as EvidenceSinkHealthProjection,
  EvidenceSinkStatus,
  PipelineDef as PipelineDefinition,
  QueueLifecycle,
  RuntimeLogLevel,
  SettingScope,
  TelemetrySnapshot,
  TelemetryStatus
} from '../../../src/contracts/snapshot-vocabulary.js';

export type {
  BackendGrantEntryProblems,
  BackendGrantState,
  BackendPosture,
  BackendRunnerKind,
  BuilderLifecycle,
  ChangedCollectionField,
  ChangedField,
  ChangedFieldSummary,
  ChangedScalarField,
  DebugLogEntry,
  DelayedRetryState,
  EvidenceContinuationPolicy,
  EvidenceOverallStatus,
  EvidenceSinkHealthProjection,
  EvidenceSinkStatus,
  LiveActivity,
  PipelineDefinition,
  PortablePipelineDefinition,
  PortableWorkflowDefinition,
  QueueLifecycle,
  QueueSettingsProjection,
  RetryCapOutcome,
  RuntimeLogLevel,
  SessionArtifactsProjection,
  SettingScope,
  StreamPressureProjection,
  TelemetrySnapshot,
  TelemetryStatus,
  WorkflowCatalogFieldErrorProjection
};

export type {
  ActiveFeatureSummary,
  ActivePipelineSummary,
  AuditCategory,
  AuditTailEntry,
  BuilderVersionEntry,
  CapabilityNotice,
  CliMonitorState,
  CreditPollingProjection,
  DegradedPhaseEntry,
  DelayedRetryCauseProjection,
  EffectiveLimit,
  EffectiveLimitsProjection,
  FreshnessState,
  LaunchProjection,
  LaunchSection,
  Launchable,
  LaunchableNodeSummary,
  LaunchableOutputPort,
  LaunchablePort,
  LimitOrigin,
  MonitorStatus,
  PhaseResultState,
  PhaseState,
  PhaseTile,
  QueueItemStatus,
  QueueSummary,
  RunLivenessProjection,
  RunProgressProjection,
  SubProgress,
  TaskPhaseProgressProjection,
  WorkflowStatus
} from '../../../src/contracts/snapshot-projections.js';
export type { RunOutputRecord } from '../../../src/contracts/run-results.js';
export type { IpcScheduledStartSource as ScheduledStartSource } from '../../../src/contracts/start-intent-types.js';
export type { PhaseName } from '../../../src/contracts/phase-identity.js';
export type {
  ConnectedForEachNodeProjection,
  ConnectedForEachSlotProjection,
  ConnectedInvocationAttemptProjection,
  ConnectedInvocationProjection,
  ConnectedNodeAction,
  ConnectedNodeProjection,
  ConnectedNodeState,
  ConnectedRepeatCompletedPassProjection,
  ConnectedRepeatNodeProjection,
  ConnectedRunProjection,
  ControlAction,
  ControlActionKind,
  ControlCandidateProjection,
  ControlCommandAcknowledgement,
  ControlCommandEnvelope,
  ControlCommandRefusalReason,
  ControlLegalActionEntry,
  ControlProjection,
  ControlUncertainPermitProjection,
  WorkflowControlAction
} from '../../../src/contracts/sidebar-ipc/workflow-run.js';
export type {
  PhaseSourceStatus
} from '../../../src/contracts/process-definitions.js';
export type { DefinitionState } from '../../../src/contracts/catalog-lifecycle.js';
export type {
  PhaseBinding,
  PhaseInputBinding,
  PhaseOutputBinding,
  PipelineCatalogMutation,
  PipelineInputPort,
  PipelineInputPortType,
  PipelineOutputPort,
  PipelineOutputPortType,
  PipelineSourceStatus
} from '../../../src/contracts/pipeline-definitions.js';
export type {
  WorkflowBinding,
  WorkflowCatalogMutation,
  WorkflowCondition,
  WorkflowConditionLiteral,
  WorkflowConditionOperand,
  WorkflowConditionOperator,
  WorkflowConnection,
  WorkflowHandoffMode,
  WorkflowInputBinding,
  WorkflowInputBindingSource,
  WorkflowInputPort,
  WorkflowNode,
  WorkflowNodeKind,
  WorkflowNodeTerminalStatus,
  WorkflowOutputBinding,
  WorkflowOutputPort,
  WorkflowSelectionRule,
  WorkflowSourceStatus
} from '../../../src/contracts/workflow-definitions.js';

export type Effort = PhaseDefinitionEffort;

export interface PhaseDefinition {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly version?: number;
  readonly instruction?: string;
  readonly skill?: string;
  readonly model?: string;
  readonly effort?: Effort;
  readonly timeoutSeconds?: number;
  readonly loopable?: boolean;
  readonly retryCondition?: string;
  readonly isRequired?: boolean;
  readonly runner?: BackendRunnerKind;
}

export interface PortablePhaseDefinition {
  readonly phaseId: string;
  readonly name: string;
  readonly description?: string;
  readonly version: number;
  readonly instruction?: string;
  readonly skill?: string;
  readonly model?: string;
  readonly effort?: Effort;
  readonly timeoutSeconds?: number;
  readonly loopable?: boolean;
  readonly retryCondition?: string;
  readonly isRequired?: boolean;
  readonly runner?: BackendRunnerKind;
  readonly sideEffects?: PhaseSideEffects;
  readonly evidencePolicy?: PhaseEvidencePolicy;
  readonly hostVerification?: PhaseHostVerification;
  readonly nativeReview?: NativeReviewKind;
  readonly capabilities?: readonly PhaseCapability[];
  readonly resultContract?: ResultContract;
  readonly spendBoundUsd?: number;
  readonly spendBoundTokens?: number;
  readonly forceContinueOnRetryCap?: boolean;
  readonly onRetryCap?: RetryCapOutcome;
}

export interface PhaseCatalogSourceRecord {
  readonly key: string;
  readonly phaseId: string;
  readonly status: PhaseSourceStatus;
  readonly definition: PortablePhaseDefinition | null;
  readonly display: Readonly<Record<string, unknown>>;
  readonly errors: readonly {
    readonly field: string;
    readonly code: string;
    readonly message: string;
  }[];
  readonly modelAvailable?: boolean;
  readonly lifecycle?: BuilderLifecycle;
}

export interface PipelineExecutionDefaults {
  readonly runner?: string;
  readonly model?: string;
  readonly effort?: Effort;
  readonly timeoutSeconds?: number;
}

export interface PipelineCatalogSourceRecord {
  readonly key: string;
  readonly pipelineId: string;
  readonly status: PipelineSourceStatus;
  readonly definition: PortablePipelineDefinition | null;
  readonly display: Readonly<Record<string, unknown>>;
  readonly errors: readonly {
    readonly field: string;
    readonly code: string;
    readonly message: string;
  }[];
  readonly modelAvailable?: boolean;
  readonly consumingWorkflowIds?: readonly string[];
  readonly lifecycle?: BuilderLifecycle;
}

export interface WorkflowCatalogPortProjection {
  readonly nodeId: string;
  readonly portId: string;
  readonly label: string;
  readonly type: PipelineInputPortType | PipelineOutputPortType;
}

export interface WorkflowCatalogSourceProjection {
  readonly key: string;
  readonly workflowId: string;
  readonly status: WorkflowSourceStatus;
  readonly definition: PortableWorkflowDefinition | null;
  readonly display: Readonly<Record<string, unknown>>;
  readonly errors: readonly WorkflowCatalogFieldErrorProjection[];
  readonly derivedInputs: readonly WorkflowCatalogPortProjection[];
  readonly derivedOutputs: readonly WorkflowCatalogPortProjection[];
  readonly lifecycle?: BuilderLifecycle;
}
