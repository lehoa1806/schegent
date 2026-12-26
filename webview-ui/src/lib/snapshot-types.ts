// FR-R7-05 — All host-mirrored snapshot types and `SCHEMA_VERSION` are
// generated from `scripts/contracts/snapshot-descriptors.mjs` into
// `./generated/snapshot-mirror.ts` (zero `repo/src/` imports) and re-exported
// here so all webview consumers keep importing from `./snapshot-types`.
import {
  SCHEMA_VERSION,
  type BackendPingFailureCause,
  type BackendPingState,
  type CatalogVersionRef,
  type EvidenceHealthProjection,
  type GeneralSettings,
  type GeneralSettingsProjection,
  type HistoryEntry,
  type InFlightRunProjection,
  type PhaseCatalogProjection,
  type PipelineCatalogProjection,
  type QueueItem,
  type QueueProjection,
  type QueueRuntime,
  type RunOriginRef,
  type TransportDropCounts,
  type WorkflowCatalogProjection,
  type WorkflowSnapshot
} from './generated/snapshot-mirror.js';

export { SCHEMA_VERSION };
export type {
  BackendPingFailureCause,
  BackendPingState,
  CatalogVersionRef,
  EvidenceHealthProjection,
  GeneralSettings,
  GeneralSettingsProjection,
  HistoryEntry,
  InFlightRunProjection,
  PhaseCatalogProjection,
  PipelineCatalogProjection,
  QueueItem,
  QueueProjection,
  QueueRuntime,
  RunOriginRef,
  TransportDropCounts,
  WorkflowCatalogProjection,
  WorkflowSnapshot
};

// Re-export base host-contract aliases and webview-local catalog/editor shapes
// from `./snapshot-base-types.js` so `generated/snapshot-mirror.ts` imports
// one-way from `./snapshot-base-types.js` with zero type-import cycle.
export type {
  ActiveFeatureSummary,
  ActivePipelineSummary,
  AuditCategory,
  AuditTailEntry,
  BackendGrantEntryProblems,
  BackendGrantState,
  BackendPosture,
  BackendRunnerKind,
  BuilderLifecycle,
  BuilderVersionEntry,
  CapabilityNotice,
  ChangedCollectionField,
  ChangedField,
  ChangedFieldSummary,
  ChangedScalarField,
  CliMonitorState,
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
  CreditPollingProjection,
  DebugLogEntry,
  DefinitionState,
  DegradedPhaseEntry,
  DelayedRetryCauseProjection,
  DelayedRetryState,
  EffectiveLimit,
  EffectiveLimitsProjection,
  Effort,
  EvidenceContinuationPolicy,
  EvidenceOverallStatus,
  EvidenceSinkHealthProjection,
  EvidenceSinkStatus,
  FreshnessState,
  LaunchProjection,
  LaunchSection,
  Launchable,
  LaunchableNodeSummary,
  LaunchableOutputPort,
  LaunchablePort,
  LimitOrigin,
  LiveActivity,
  MonitorStatus,
  PhaseBinding,
  PhaseCatalogSourceRecord,
  PhaseDefinition,
  PhaseInputBinding,
  PhaseName,
  PhaseOutputBinding,
  PhaseResultState,
  PhaseSourceStatus,
  PhaseState,
  PhaseTile,
  PipelineCatalogMutation,
  PipelineCatalogSourceRecord,
  PipelineDefinition,
  PipelineExecutionDefaults,
  PipelineInputPort,
  PipelineInputPortType,
  PipelineOutputPort,
  PipelineOutputPortType,
  PipelineSourceStatus,
  PortablePhaseDefinition,
  PortablePipelineDefinition,
  PortableWorkflowDefinition,
  QueueItemStatus,
  QueueLifecycle,
  QueueSettingsProjection,
  QueueSummary,
  RetryCapOutcome,
  RunLivenessProjection,
  RunOutputRecord,
  RunProgressProjection,
  RuntimeLogLevel,
  ScheduledStartSource,
  SessionArtifactsProjection,
  SettingScope,
  StreamPressureProjection,
  SubProgress,
  TaskPhaseProgressProjection,
  TelemetrySnapshot,
  TelemetryStatus,
  WorkflowBinding,
  WorkflowCatalogFieldErrorProjection,
  WorkflowCatalogMutation,
  WorkflowCatalogPortProjection,
  WorkflowCatalogSourceProjection,
  WorkflowCondition,
  WorkflowConditionLiteral,
  WorkflowConditionOperand,
  WorkflowConditionOperator,
  WorkflowConnection,
  WorkflowControlAction,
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
  WorkflowSourceStatus,
  WorkflowStatus
} from './snapshot-base-types.js';

import type {
  DelayedRetryState,
  EvidenceSinkHealthProjection,
  LiveActivity,
  QueueSettingsProjection,
  SessionArtifactsProjection,
  StreamPressureProjection
} from './snapshot-base-types.js';
import { DEFAULT_GLOBAL_CONCURRENCY_CAP } from '../../../src/contracts/queue-bounds.js';
import { DEFAULT_QUEUE_ID } from '../../../src/contracts/queue-identity.js';
import {
  BACKEND_CLI_DEFAULTS,
  DEFAULT_BACKEND
} from './generated/backend-kinds.js';
export {
  TERMINAL_WORKFLOW_STATUSES,
  isTerminalWorkflowStatus
} from '../../../src/contracts/snapshot-projections.js';
export {
  CONTROL_ACTION_KINDS,
  CONTROL_COMMAND_REFUSAL_REASONS,
  CONTROL_COMMAND_VERSION
} from '../../../src/contracts/sidebar-ipc/workflow-run.js';
export {
  isTypedLeafTest,
  MAX_IN_VALUES,
  TYPED_CONDITION_OPERATORS,
  TYPED_CONDITION_VERSION,
  type DecisionFieldType,
  type DecisionFieldValue,
  type TypedCondition,
  type TypedConditionTest,
  type TypedLeaf,
  type TypedOperand,
  type TypedOperator
} from '../../../src/contracts/decision-results.js';
export {
  CANDIDATE_AVAILABILITY_POLICIES,
  DEFAULT_CANDIDATE_ATTEMPTS,
  DEFAULT_CANDIDATE_AVAILABILITY_POLICY,
  DEFAULT_CANDIDATE_BLOCK_DISPATCHES,
  DEFAULT_FOR_EACH_MAX_ITEMS,
  DEFAULT_FOR_EACH_ON_ITEM_ERROR,
  DEFAULT_MONITORING_WINDOW_MS,
  DEFAULT_REPEAT_ON_EXHAUSTED,
  FOR_EACH_COLLECTION_SOURCES,
  FOR_EACH_ON_ITEM_ERROR_POLICIES,
  MAX_CANDIDATE_ATTEMPTS,
  MAX_CANDIDATE_BLOCK_DISPATCHES,
  MAX_CANDIDATES_PER_BLOCK,
  MAX_FOR_EACH_MAX_ITEMS,
  MAX_MONITORING_WINDOW_MS,
  MAX_REPEAT_CARRY_MAPPINGS,
  MAX_REPEAT_ITERATIONS,
  MIN_CANDIDATE_ATTEMPTS,
  MIN_CANDIDATE_BLOCK_DISPATCHES,
  MIN_CANDIDATES_PER_BLOCK,
  MIN_FOR_EACH_MAX_ITEMS,
  MIN_MONITORING_WINDOW_MS,
  MIN_REPEAT_ITERATIONS,
  REPEAT_ON_EXHAUSTED_POLICIES,
  type CandidateAvailabilityPolicy,
  type CandidateBlockControl,
  type CandidateBudgetControl,
  type CandidateSpec,
  type CandidateRetryPolicy,
  type ForEachCollectionSource,
  type ForEachControl,
  type ForEachItemErrorPolicy,
  type RepeatCarryMapping,
  type RepeatControl,
  type RepeatExhaustedPolicy,
  type WorkflowDecisionResults,
  type WorkflowNodeControl
} from '../../../src/contracts/workflow-controls.js';
export {
  describeBranchDisposition,
  describeExitReason,
  EXECUTION_BRANCH_DISPOSITIONS,
  EXECUTION_DECISION_CAP_OUTCOMES,
  EXECUTION_DECISION_EXIT_REASONS,
  EXECUTION_DECISION_OBSERVATION_VERSION,
  formatConditionSummary,
  formatPhaseRetrySummary,
  type ExecutionBranchDisposition,
  type ExecutionDecisionBranchRecord,
  type ExecutionDecisionCapOutcome,
  type ExecutionDecisionExitReason,
  type ExecutionDecisionObservation,
  type ExecutionDecisionSettingSources
} from '../../../src/contracts/execution-decision-observation.js';
export { PHASE_EFFORT_LEVELS as EFFORT_LEVELS } from '../../../src/contracts/process-definitions.js';

/**
 * Session-input port types (FR-012). `pipeline-output` is the declared type an
 * input port uses when an earlier Phase's output feeds it rather than the
 * operator at session start.
 */
export const PIPELINE_INPUT_PORT_TYPES = [
  'text',
  'source',
  'source-list',
  'local-file',
  'local-folder',
  'web-url',
  'pipeline-output',
  'repository-context'
] as const;

/** Declared artifact types a Pipeline produces (FR-013). */
export const PIPELINE_OUTPUT_PORT_TYPES = [
  'markdown',
  'file',
  'file-set',
  'structured-data',
  'run-request',
  'external-reference'
] as const;

/** Collection selection rules; `exactlyOne` fails at run time on any size but one. */
export const WORKFLOW_SELECTION_RULES = ['first', 'last', 'exactlyOne'] as const;

/**
 * Closed comparison operator set. Adding a member is a contract change, not a
 * configuration change — there is no operator registry and no way for an
 * authored definition to introduce one.
 */
export const WORKFLOW_CONDITION_OPERATORS = [
  'equals',
  'notEquals',
  'in',
  'exists',
  'greaterThan',
  'greaterThanOrEqual',
  'lessThan',
  'lessThanOrEqual'
] as const;

/** Terminal run statuses a `node-status` operand may be compared against. */
export const WORKFLOW_NODE_TERMINAL_STATUSES = ['completed', 'failed', 'canceled'] as const;

export const IDLE_DELAYED_RETRY: DelayedRetryState = Object.freeze({
  pendingRetryAt: null,
  pendingRetryCause: null,
  delayedRetryCount: 0
});

/**
 * FR-R3-145 (T1572) — what the webview shows before the host sends a snapshot,
 * and what it falls back to when an older host bundle omits `queueSettings`.
 *
 * Derived from the same two contract constants the host derives from, imported
 * rather than restated. `history-rerun.ts:27` already value-imports
 * `DEFAULT_QUEUE_ID` from the same leaf, so this is the established edge and not
 * a new one. The alternative — two literals here — is how
 * `IDLE_GENERAL_SETTINGS.invocationIdleTimeoutSeconds` came to say 1800 for the
 * width of a release while every other surface said 5400.
 */
export const IDLE_QUEUE_SETTINGS: QueueSettingsProjection = Object.freeze({
  globalConcurrencyCap: DEFAULT_GLOBAL_CONCURRENCY_CAP,
  defaultQueueId: DEFAULT_QUEUE_ID
});

export const IDLE_GENERAL_SETTINGS: GeneralSettings = Object.freeze({
  ...BACKEND_CLI_DEFAULTS,
  loggingVerbose: false,
  loopMaxIterations: 10,
  // FR-R3-051 (M-06) — 5400, matching the manifest, the host fallback and the
  // host idle snapshot. This surface alone said 1800, so the sidebar showed a
  // timeout no install has until the host sent real settings.
  invocationIdleTimeoutSeconds: 5400,
  invocationMaxDurationSeconds: 21600,
  watchdogPollIntervalMinutes: 30,
  auditRotationSizeMB: 5,
  auditRotationMaxAgeDays: 30,
  // Feature 056 Track 3 (FR-013) — host default, package contribution
  // default and this idle snapshot must agree, so a fresh workspace shows
  // a consistent value before the first projection lands.
  // Feature 098 (T048, FR-033/FR-033a) — and the value they agree on is
  // unset. It named the built-in `speckit-new-feature` Pipeline, which no
  // installation has any more. The type stays `string`: the empty string is
  // how "no default" is spelled across the boundary, not a missing field.
  defaultWorkflowId: '',
  fatalSignatures: Object.freeze([]) as readonly string[],
  claudeAutoCompactPctOverride: undefined,
  runtimeLogLevel: 'INFO',
  runtimeLogFilePath: '',
  retryMaxAttempts: 5,
  runtimeLogMaxBytes: 5 * 1024 * 1024,
  runtimeLogMaxGenerations: 3,
  sessionRetentionMaxAgeDays: 30,
  rawTranscriptMode: 'errors-only',
  transportCaptureMode: 'inherit',
  retryForceContinueOnCap: false,
  sessionRetentionMaxBytes: 512 * 1024 * 1024,
  // FR-R3-143 (T021) — manifest defaults, matching the host idle snapshot.
  cliInheritEnvironment: true,
  cliEnvironmentMode: 'allowlist',
  cliEnvironmentAllowlist: Object.freeze([]) as readonly string[],
  backendProbeTimeoutSeconds: 5,
  uiConfirmationsEnable: true,
  multiRootSuppressWarning: false,
  // FR-R3-144 (T007) — manifest defaults again. `DEFAULT_BACKEND` is imported
  // for the same reason `DEFAULT_QUEUE_ID` above is: a literal `'claude'` here
  // is the copy that keeps saying claude after the default moves.
  backendRunner: DEFAULT_BACKEND,
  spendMaxUsdPerRun: null,
  spendMaxTokensPerRun: null,
  // Feature 195 (T008) — manifest default, matching the host idle snapshot.
  queueHaltOnTaskFailure: 'halt-on-failure',
  scopes: Object.freeze({
    cliPath: 'default',
    loggingVerbose: 'default',
    loopMaxIterations: 'default',
    invocationIdleTimeoutSeconds: 'default',
    invocationMaxDurationSeconds: 'default',
    watchdogPollIntervalMinutes: 'default',
    auditRotationSizeMB: 'default',
    auditRotationMaxAgeDays: 'default',
    defaultWorkflowId: 'default',
    fatalSignatures: 'default',
    claudeAutoCompactPctOverride: 'default',
    runtimeLogLevel: 'default',
    runtimeLogFilePath: 'default',
    retryMaxAttempts: 'default',
    codexPath: 'default',
    agyPath: 'default',
    runtimeLogMaxBytes: 'default',
    runtimeLogMaxGenerations: 'default',
    sessionRetentionMaxAgeDays: 'default',
    sessionRetentionMaxBytes: 'default',
    rawTranscriptMode: 'default',
    transportCaptureMode: 'default',
    retryForceContinueOnCap: 'default',
    cliInheritEnvironment: 'default',
    cliEnvironmentMode: 'default',
    cliEnvironmentAllowlist: 'default',
    backendProbeTimeoutSeconds: 'default',
    uiConfirmationsEnable: 'default',
    multiRootSuppressWarning: 'default',
    backendRunner: 'default',
    spendMaxUsdPerRun: 'default',
    spendMaxTokensPerRun: 'default',
    queueHaltOnTaskFailure: 'default'
  })
});

const HEALTHY_REQUIRED_EVIDENCE: EvidenceSinkHealthProjection = Object.freeze({
  status: 'healthy',
  continuationPolicy: 'fail-closed',
  failureCount: 0,
  lastFailureAt: null,
  cause: null
});

const HEALTHY_OPTIONAL_EVIDENCE: EvidenceSinkHealthProjection = Object.freeze({
  ...HEALTHY_REQUIRED_EVIDENCE,
  continuationPolicy: 'continue-degraded'
});

export const IDLE_EVIDENCE_HEALTH: EvidenceHealthProjection = Object.freeze({
  overall: 'healthy',
  audit: HEALTHY_REQUIRED_EVIDENCE,
  rawTranscript: HEALTHY_OPTIONAL_EVIDENCE,
  runtimeLog: HEALTHY_OPTIONAL_EVIDENCE,
  metricsRollup: HEALTHY_OPTIONAL_EVIDENCE,
  historyPointer: HEALTHY_OPTIONAL_EVIDENCE,
  auditCheckpoint: HEALTHY_OPTIONAL_EVIDENCE,
  transport: HEALTHY_OPTIONAL_EVIDENCE,
  verboseDiagnostics: HEALTHY_OPTIONAL_EVIDENCE
});

export const IDLE_STREAM_PRESSURE: StreamPressureProjection = Object.freeze({
  liveBuffers: 0,
  retainedBytes: 0,
  ceilingBytes: 0,
  machineMemoryBytes: 0
});

export const IDLE_SESSION_ARTIFACTS: SessionArtifactsProjection = Object.freeze({
  artifactCount: 0,
  totalBytes: 0,
  lastSweepAt: null,
  lastSweepFailures: 0
});

export const IDLE_LIVE_ACTIVITY: LiveActivity = Object.freeze({
  summary: null,
  category: null,
  lastEventAt: null,
  freshness: 'idle',
  staleSeconds: null
});

// Feature 098 (FR-008) — the mirror of the host's `isRecursivePhase` stood here
// and no webview module ever called it: the sub-progress bar arrives already
// projected on the snapshot, so this side never had to decide whether a Phase
// loops. It is gone on both sides — the host's copy because a Phase loops by its
// `retryCondition` rather than by its id, and this one because it was dead.

