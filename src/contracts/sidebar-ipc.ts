// Authoritative sidebar IPC contract; host and webview shims re-export it.
/**
 * FR-R3-110 (FR-103) — renamed from `SCHEMA_VERSION`; clarified by FR-R7-18 (`N07`).
 *
 * `SIDEBAR_IPC_SCHEMA_VERSION` (`3`) is the IPC contract schema version emitted into the
 * generated sidebar IPC schema artifacts (`src/contracts/generated/schemas/sidebar-ipc.schema.json`).
 * Inbound webview → host wire messages may omit `schemaVersion` for backwards compatibility; when
 * an inbound message explicitly supplies `schemaVersion`, `validateInboundMessage` enforces
 * `schemaVersion === SIDEBAR_IPC_SCHEMA_VERSION` and refuses any mismatch with
 * `{ ok: false, code: 'unsupported-ipc-schema-version', reason: 'unsupported-ipc-schema-version' }`.
 *
 * Distinct from the two other constants that previously shared the bare name `SCHEMA_VERSION`:
 * `src/ui/sidebar/snapshot.ts` (`SCHEMA_VERSION = 4`, the `WorkflowSnapshot` body version) and
 * `src/state/workspace-state.ts` (`SCHEMA_VERSION = '1.0.0'`, the legacy string workspace state
 * version). Keeping this constant explicitly named prevents cross-layer import collisions.
 */
export { GENERATED_SIDEBAR_IPC_SCHEMA_VERSION as SIDEBAR_IPC_SCHEMA_VERSION } from './generated/sidebar-ipc-types';
// -- Command literals (webview → host) ---------------------------------------

export const CMD_START = 'CMD_START' as const;
export const CMD_CANCEL = 'CMD_CANCEL' as const;
export const CMD_REMOVE_QUEUE_ITEM = 'CMD_REMOVE_QUEUE_ITEM' as const;
export const CMD_OPEN_AUDIT_LOG = 'CMD_OPEN_AUDIT_LOG' as const;
export const CMD_RETRY_QUEUE_ITEM = 'CMD_RETRY_QUEUE_ITEM' as const;
export const CMD_MOVE_QUEUE_ITEM_UP = 'CMD_MOVE_QUEUE_ITEM_UP' as const;
export const CMD_MOVE_QUEUE_ITEM_DOWN = 'CMD_MOVE_QUEUE_ITEM_DOWN' as const;
export const CMD_CLEAR_COMPLETED = 'CMD_CLEAR_COMPLETED' as const;
export const CMD_PAUSE_QUEUE = 'CMD_PAUSE_QUEUE' as const;
export const CMD_RESUME_QUEUE = 'CMD_RESUME_QUEUE' as const;
export const CMD_OPEN_DASHBOARD = 'CMD_OPEN_DASHBOARD' as const;
export const CMD_RERUN_FROM_HISTORY = 'CMD_RERUN_FROM_HISTORY' as const;
export const CMD_OPEN_HISTORY_ITEM_DETAILS = 'CMD_OPEN_HISTORY_ITEM_DETAILS' as const;
// Feature 011 — the Model Catalog save, the last catalog written through
// configuration. Feature 100 (T509) retired its three siblings — `SAVE_PIPELINES`,
// `SAVE_PHASES`, `SAVE_WORKFLOWS` — with the whole-array layer envelope they
// carried; the six commands below replace them.
export const CMD_SAVE_MODELS = 'CMD_SAVE_MODELS' as const;
// Feature 100 (FR-R3-016) — the per-definition lifecycle. These are what the
// three layer saves above become: one definition, one declared operation. All
// six are mutating and all six are declared `gated` in `COMMAND_AUTHORITY`.
// Only the first name carries a verb the naming-convention lint recognises, so
// the other five entries there are deliberate rather than incidental.
export const CMD_SAVE_DEFINITION_DRAFT = 'CMD_SAVE_DEFINITION_DRAFT' as const;
export const CMD_PUBLISH_DEFINITION = 'CMD_PUBLISH_DEFINITION' as const;
export const CMD_DEACTIVATE_DEFINITION = 'CMD_DEACTIVATE_DEFINITION' as const;
export const CMD_RESTORE_DEFINITION_VERSION = 'CMD_RESTORE_DEFINITION_VERSION' as const;
export const CMD_DISCARD_DEFINITION_DRAFT = 'CMD_DISCARD_DEFINITION_DRAFT' as const;
export const CMD_PUBLISH_PACKAGE = 'CMD_PUBLISH_PACKAGE' as const;
export const CMD_READ_DEFINITION_VERSION = 'CMD_READ_DEFINITION_VERSION' as const;
// Feature 011 — scalar settings save + manual delayed-retry trigger.
export const CMD_SAVE_GENERAL_SETTINGS = 'CMD_SAVE_GENERAL_SETTINGS' as const;
export const CMD_RETRY_PHASE_NOW = 'CMD_RETRY_PHASE_NOW' as const;
// Feature 017 — phase controls, multi-queue CRUD/scheduling, task CRUD, and
// queue settings. Existing queue commands above (`CMD_START`,
// `CMD_REMOVE_QUEUE_ITEM`, `CMD_PAUSE_QUEUE`, `CMD_RESUME_QUEUE`) are
// generalized by payload rather than duplicated.
export const CMD_PAUSE_PHASE = 'CMD_PAUSE_PHASE' as const;
export const CMD_RESUME_PHASE = 'CMD_RESUME_PHASE' as const;
export const CMD_RESTART_PHASE = 'CMD_RESTART_PHASE' as const;
export const CMD_SKIP_PHASE = 'CMD_SKIP_PHASE' as const;
export const CMD_DISABLE_PHASE = 'CMD_DISABLE_PHASE' as const;
export const CMD_ENABLE_PHASE = 'CMD_ENABLE_PHASE' as const;
export const CMD_REMOVE_TASK_PHASE = 'CMD_REMOVE_TASK_PHASE' as const;
// Feature 092 (US1, FR-019/FR-020) — the seven multi-queue mutation commands
// feature 030 removed for the single-queue collapse. `CMD_REORDER_TASK` still
// drives both the drag-and-drop drop event and the up/down arrow buttons
// *within* a queue; `CMD_MOVE_TASK` is the across-queues move.
export const CMD_CREATE_QUEUE = 'CMD_CREATE_QUEUE' as const;
export const CMD_RENAME_QUEUE = 'CMD_RENAME_QUEUE' as const;
export const CMD_DELETE_QUEUE = 'CMD_DELETE_QUEUE' as const;
export const CMD_SAVE_QUEUE_SETTINGS = 'CMD_SAVE_QUEUE_SETTINGS' as const;
export const CMD_MOVE_TASK = 'CMD_MOVE_TASK' as const;
export const CMD_MODIFY_TASK = 'CMD_MODIFY_TASK' as const;
export const CMD_REORDER_TASK = 'CMD_REORDER_TASK' as const;
// Feature 017 — BUG-001. Transition a `canceled` `FeatureRequest` back
// to `pending` by id; the host command behind it then asks the queue to
// drain, which is what starts the Task. (This used to say "so the queue
// dequeue pump picks it up again on the next tick". There is no dequeue
// pump — `AutoDrainCoordinator` is edge-triggered — and this was the
// third and last site repeating that claim.) Distinct from
// `CMD_RETRY_QUEUE_ITEM` (which already generalizes to `canceled` via
// FR-034) so the dashboard "Restart" affordance for canceled rows has a
// single, taxonomy-correct command.
export const CMD_RESTART_CANCELED_TASK = 'CMD_RESTART_CANCELED_TASK' as const;

// Feature 020 — phase log read + tail commands. Feature 020 kept them out of the
// mutating set; FR-R4-F05 (FR-003) gates them, because each appends an audit
// row (see `COMMAND_AUTHORITY`). See
// specs/020-phase-level-logs/contracts/phase-log-ipc.md.
export const CMD_READ_PHASE_LOG = 'CMD_READ_PHASE_LOG' as const;
export const CMD_START_PHASE_LOG_TAIL = 'CMD_START_PHASE_LOG_TAIL' as const;
export const CMD_STOP_PHASE_LOG_TAIL = 'CMD_STOP_PHASE_LOG_TAIL' as const;
// FR-R6-F07 (FR-009) — batch credit, gap requests and duplicate reports.
export const CMD_ACK_PHASE_LOG_TAIL = 'CMD_ACK_PHASE_LOG_TAIL' as const;
// Feature 020 — small helper command that opens the VS Code Settings
// editor scoped to `schegent.logging.verbose`. Powers the empty-state
// "Open Settings" CTA when verbose diagnostics is disabled. Read-only
// (the operator still has to flip the toggle by hand).
export const CMD_OPEN_VERBOSE_SETTING = 'CMD_OPEN_VERBOSE_SETTING' as const;
// FR-R3-143 (T039) — the same helper for the two read-only `schegent.trust.*`
// keys; `cmd-open-trust-settings.ts` records why they have no control. No
// payload on purpose: a `key` parameter would be a webview-supplied string
// reaching `executeCommand`, and the handler holds the query literal instead.
export const CMD_OPEN_TRUST_SETTINGS = 'CMD_OPEN_TRUST_SETTINGS' as const;
// FR-R3-010 — resolve a completed Run's `auditLogPointer` to its audit records.
// READ-ONLY, so out of `MUTATING_COMMANDS`; `cmd-resolve-audit-pointer.ts` says why.
export const CMD_RESOLVE_AUDIT_POINTER = 'CMD_RESOLVE_AUDIT_POINTER' as const;
// FR-R3-071 — resolve a completed Run's stored description for replay.
// READ-ONLY, so out of `MUTATING_COMMANDS`; `cmd-resolve-history-description.ts` says why.
export const CMD_RESOLVE_HISTORY_DESCRIPTION = 'CMD_RESOLVE_HISTORY_DESCRIPTION' as const;
// FR-R4-F15 — read a row's newest failure record.
// READ-ONLY, so out of MUTATING_COMMANDS; cmd-read-failure-record.ts says why.
export const CMD_READ_FAILURE_RECORD = 'CMD_READ_FAILURE_RECORD' as const;
// FR-R5-F19 — open the decision record (`decisions.md`) of the feature a blocked row's Run works on.
// READ-ONLY, so out of MUTATING_COMMANDS; cmd-open-decision-record.ts says why.
export const CMD_OPEN_DECISION_RECORD = 'CMD_OPEN_DECISION_RECORD' as const;
// FR-R6-F05 — read storage pressure and one inventory page.
// READ-ONLY, so out of MUTATING_COMMANDS; cmd-read-storage-details.ts says why.
export const CMD_READ_STORAGE_DETAILS = 'CMD_READ_STORAGE_DETAILS' as const;
// FR-R6-F06 — read one usage accounting page.
// READ-ONLY, so out of MUTATING_COMMANDS; cmd-read-usage-accounting.ts says why.
export const CMD_READ_USAGE_ACCOUNTING = 'CMD_READ_USAGE_ACCOUNTING' as const;
// FR-R6-F11 — read historical reports, pages, drill-down and saved report records.
// READ-ONLY, so out of MUTATING_COMMANDS; cmd-read-report.ts says why.
export const CMD_READ_REPORT = 'CMD_READ_REPORT' as const;
// FR-R6-F11 — host-dialog export or saved-report mutation in SQLite. Gated concurrent.
export const CMD_MUTATE_REPORT = 'CMD_MUTATE_REPORT' as const;
// FR-R6-F12, F10, F13, F14, F15 — read attempt visibility, lane posture and telemetry preview.
// READ-ONLY, so out of MUTATING_COMMANDS; cmd-read-execution-visibility.ts says why.
export const CMD_READ_EXECUTION_VISIBILITY = 'CMD_READ_EXECUTION_VISIBILITY' as const;
// FR-R6-F12 — open, refresh, classify, page or close an immutable candidate change review.
export const CMD_OPEN_CHANGE_REVIEW = 'CMD_OPEN_CHANGE_REVIEW' as const;
// FR-R6-F15 — approve or edit a manual phase-to-phase context handoff revision.
export const CMD_DECIDE_PHASE_HANDOFF = 'CMD_DECIDE_PHASE_HANDOFF' as const;
// Feature 028 — future-phase breakpoints. Operator marks a pending phase
// as a "pause when reached" point. The pipeline runs preceding phases
// then halts before invoking the marked phase. Both are mutating —
// members of `MUTATING_COMMANDS` (primary-host-only gate).
// See specs/028-advanced-phase-pausing/contracts/ipc.md.
export const CMD_SET_PHASE_BREAKPOINT = 'CMD_SET_PHASE_BREAKPOINT' as const;
export const CMD_CLEAR_PHASE_BREAKPOINT = 'CMD_CLEAR_PHASE_BREAKPOINT' as const;
// BUG-002 (FR-012a) — queue-start trigger. Mutating: promotes the oldest
// pending task to in-flight via `controller.drainQueuedWork()`. Member of
// `MUTATING_COMMANDS` and gated by the primary-host check.
export const CMD_START_QUEUE = 'CMD_START_QUEUE' as const;
// FR-R3-150 (T1618) — queue-scoped Clean All, replacing `CMD_CLEAR_ALL` as
// the sidebar-postable route (research.md D1). Subsumes the separate
// CMD_CLEAR_COMPLETED and CMD_CLEAR_FAILED commands; the lifecycle
// round-check of 2026-08-30 (finding D) deleted the latter, which had
// carried a handler, a guard and a validator arm for a route no webview
// surface took after FR-R3-140 removed ControlPanel.svelte. Mutating: drops
// every task (pending, in-flight, paused, terminal) belonging to the
// addressed queue, cancels its active run if any, and clears its pause and
// scheduled-start state in a single batched memento write — never a
// sibling queue's. Declared gated in `COMMAND_AUTHORITY`, so the primary-host
// + workspace-lock guards apply. The workspace-wide reset survives
// as `schegent.clearAll`, a Command Palette entry only (FR-009).
export const CMD_CLEAR_QUEUE = 'CMD_CLEAR_QUEUE' as const;
// Feature 063 — per-action confirmation-prompt suppression persistence.
// Mutating: writes to the `schegent.ui.confirmSuppression` memento via
// `WorkspaceState`. Declared gated in `COMMAND_AUTHORITY` for audit
// completeness, even though it does not touch run state.
export const CMD_SET_CONFIRM_SUPPRESSION = 'CMD_SET_CONFIRM_SUPPRESSION' as const;
// Feature 065 (T054a / FR-020) — operator dismisses the one-time post-migration
// notice that surfaces when at least one queue migrated into `idle-pending`.
// The handler performs a single `setQueue({...migrationNotice: 'dismissed'})`
// write that flips a UI flag and does NOT touch workflow, queue, or task state.
// FR-R4-F05 (FR-003) gates it all the same: it is a persisted write, so it is
// declared `gated` (serialized) in `COMMAND_AUTHORITY`. Feature 065 left it
// ungated as non-destructive UX state.
export const CMD_DISMISS_MIGRATION_NOTICE = 'CMD_DISMISS_MIGRATION_NOTICE' as const;
// Feature 073 — Metrics Dashboard scan; gated by FR-R4-F05, it appends a row.
export const CMD_READ_METRICS = 'CMD_READ_METRICS' as const;
export const CMD_PING_BACKEND = 'CMD_PING_BACKEND' as const;
// Feature 084 — Phase export. It writes a file the operator named in a host
// dialog and appends an export row, so FR-R4-F05 (FR-003) gates it
// (`COMMAND_AUTHORITY`, concurrent). Import commits through
// `CMD_PUBLISH_PACKAGE`, which is gated too.
export const CMD_EXPORT_PROCESS_YAML = 'CMD_EXPORT_PROCESS_YAML' as const;
// Feature 084 — import preflight. It reads one document and returns a plan, but a
// refusal appends an audit row, so FR-R4-F05 gates it (concurrent). Nothing is
// written until the operator confirms: that is a `CMD_PUBLISH_PACKAGE`.
export const CMD_PREFLIGHT_PROCESS_YAML = 'CMD_PREFLIGHT_PROCESS_YAML' as const;
// Feature 087 — compose, validate, freeze, enqueue. Mutating, as the two
// exchange commands above now are; see `COMMAND_AUTHORITY`.
export const CMD_LAUNCH_PIPELINE = 'CMD_LAUNCH_PIPELINE' as const;
// Feature 088 — connected Workflow runs. Both mutating: the first creates the
// aggregate and enqueues its first child, the second appends an attempt and
// increments the revision. Neither name carries a mutating verb prefix, so the
// naming-convention lint would not have caught an omission from
// `COMMAND_AUTHORITY` — both entries are deliberate.
export const CMD_LAUNCH_WORKFLOW = 'CMD_LAUNCH_WORKFLOW' as const;
export const CMD_CONTINUE_WORKFLOW = 'CMD_CONTINUE_WORKFLOW' as const;
export const CMD_REMOVE_CONNECTED_RUN = 'CMD_REMOVE_CONNECTED_RUN' as const;
// FR-R3-144 (T015, D-2) — grant or revoke ONE backend's uncontained posture.
// Mutating: it writes `schegent.backend.uncontainedBackends` at application
// scope, the setting that decides whether a backend with no OS-enforced bound may
// spawn at all. Why it is a command of its own rather than a key inside
// `CMD_SAVE_GENERAL_SETTINGS`: sidebar-ipc/uncontained-grant.ts.
export const CMD_SET_UNCONTAINED_BACKEND_GRANT = 'CMD_SET_UNCONTAINED_BACKEND_GRANT' as const;
// Feature 195 (T035, FR-018, FR-019) — this queue's own halt-on-failure
// answer, or `null` to follow the workspace default. Mutating: writes (or,
// for `null`, removes) `QueueState.failurePolicy`.
export const CMD_SET_QUEUE_FAILURE_POLICY = 'CMD_SET_QUEUE_FAILURE_POLICY' as const;
// Feature 195 (T064, FR-025) — the operator asserts that a `failed` task's work
// actually completed outside the tool, so the halt it caused ends without a
// re-run and without discarding the row. Mutating: it writes the task's status.
// The name carries no mutating verb prefix, so the naming-convention lint would
// not have caught an omission from `COMMAND_AUTHORITY` — that entry is
// deliberate, as `CMD_LAUNCH_PIPELINE`'s and the two Workflow ones are.
export const CMD_ATTEST_TASK_COMPLETED = 'CMD_ATTEST_TASK_COMPLETED' as const;

// -- Host message literals (host → webview) ----------------------------------

export const STATE_SNAPSHOT = 'STATE_SNAPSHOT' as const;
export const CMD_ACK = 'CMD_ACK' as const;
// FR-R6-F07 (FR-004, FR-008) — a bounded, positioned batch of live entries.
// It replaced Feature 020's one-entry push.
export const MSG_PHASE_LOG_BATCH = 'MSG_PHASE_LOG_BATCH' as const;

export const COMMAND_TYPES = [
  CMD_START,
  CMD_CANCEL,
  CMD_REMOVE_QUEUE_ITEM,
  CMD_OPEN_AUDIT_LOG,
  CMD_RETRY_QUEUE_ITEM,
  CMD_MOVE_QUEUE_ITEM_UP,
  CMD_MOVE_QUEUE_ITEM_DOWN,
  CMD_CLEAR_COMPLETED,
  CMD_PAUSE_QUEUE,
  CMD_RESUME_QUEUE,
  CMD_OPEN_DASHBOARD,
  CMD_RERUN_FROM_HISTORY,
  CMD_OPEN_HISTORY_ITEM_DETAILS,
  CMD_SAVE_MODELS,
  CMD_SAVE_DEFINITION_DRAFT,
  CMD_PUBLISH_DEFINITION,
  CMD_DEACTIVATE_DEFINITION,
  CMD_RESTORE_DEFINITION_VERSION,
  CMD_DISCARD_DEFINITION_DRAFT,
  CMD_PUBLISH_PACKAGE,
  CMD_READ_DEFINITION_VERSION,
  CMD_SAVE_GENERAL_SETTINGS,
  CMD_RETRY_PHASE_NOW,
  CMD_PAUSE_PHASE,
  CMD_RESUME_PHASE,
  CMD_RESTART_PHASE,
  CMD_SKIP_PHASE,
  CMD_DISABLE_PHASE,
  CMD_ENABLE_PHASE,
  CMD_REMOVE_TASK_PHASE,
  CMD_CREATE_QUEUE,
  CMD_RENAME_QUEUE,
  CMD_DELETE_QUEUE,
  CMD_SAVE_QUEUE_SETTINGS,
  CMD_MOVE_TASK,
  CMD_MODIFY_TASK,
  CMD_REORDER_TASK,
  CMD_RESTART_CANCELED_TASK,
  CMD_READ_PHASE_LOG,
  CMD_START_PHASE_LOG_TAIL,
  CMD_STOP_PHASE_LOG_TAIL,
  CMD_ACK_PHASE_LOG_TAIL,
  CMD_OPEN_VERBOSE_SETTING,
  CMD_OPEN_TRUST_SETTINGS,
  CMD_RESOLVE_AUDIT_POINTER,
  CMD_RESOLVE_HISTORY_DESCRIPTION,
  CMD_READ_FAILURE_RECORD,
  CMD_OPEN_DECISION_RECORD,
  CMD_READ_STORAGE_DETAILS,
  CMD_READ_USAGE_ACCOUNTING,
  CMD_READ_REPORT,
  CMD_MUTATE_REPORT,
  CMD_READ_EXECUTION_VISIBILITY,
  CMD_OPEN_CHANGE_REVIEW,
  CMD_DECIDE_PHASE_HANDOFF,
  CMD_SET_PHASE_BREAKPOINT,
  CMD_CLEAR_PHASE_BREAKPOINT,
  CMD_START_QUEUE,
  CMD_CLEAR_QUEUE,
  CMD_SET_CONFIRM_SUPPRESSION,
  CMD_DISMISS_MIGRATION_NOTICE,
  CMD_READ_METRICS,
  CMD_PING_BACKEND,
  CMD_EXPORT_PROCESS_YAML,
  CMD_PREFLIGHT_PROCESS_YAML,
  CMD_LAUNCH_PIPELINE,
  CMD_LAUNCH_WORKFLOW,
  CMD_CONTINUE_WORKFLOW,
  CMD_REMOVE_CONNECTED_RUN,
  CMD_SET_UNCONTAINED_BACKEND_GRANT,
  CMD_SET_QUEUE_FAILURE_POLICY,
  CMD_ATTEST_TASK_COMPLETED
] as const;

export const HOST_MESSAGE_TYPES = [STATE_SNAPSHOT, CMD_ACK, MSG_PHASE_LOG_BATCH] as const;
export type CommandType = (typeof COMMAND_TYPES)[number];
export type HostMessageType = (typeof HOST_MESSAGE_TYPES)[number];
// -- Command payload interfaces ---------------------------------------------

export interface CommandBase<T extends CommandType> {
  readonly type: T;
  readonly correlationId: string;
}

// Feature 065 — start-intent types (StartMode, EnqueueStartIntent,
// StartQueueIntent, IpcScheduledStartSource) live in a sibling module
// to keep this file within its LOC budget. Re-exported here for
// backward-compat with consumers that import from sidebar-ipc.ts.
export type {
  StartMode,
  IpcScheduledStartSource,
  EnqueueStartIntent,
  StartQueueIntent
} from './start-intent-types';

import type {
  AckPhaseLogTailCommand,
  ReadPhaseLogCommand,
  StartPhaseLogTailCommand,
  StopPhaseLogTailCommand
} from './sidebar-ipc/phase-log';
import type { ReadMetricsCommand } from './sidebar-ipc/metrics';
import type { ResolveAuditPointerCommand } from './sidebar-ipc/history-evidence';
import type { ResolveHistoryDescriptionCommand } from './sidebar-ipc/history-description';
import type { ReadFailureRecordCommand } from './sidebar-ipc/failure-record';
import type { OpenDecisionRecordCommand } from './sidebar-ipc/decision-record';
import type { ReadStorageDetailsCommand } from './sidebar-ipc/storage-details';
import type { ReadUsageAccountingCommand } from './sidebar-ipc/usage-accounting';
import type { MutateReportCommand, ReadReportCommand } from './sidebar-ipc/reporting';
import type {
  DecidePhaseHandoffCommand,
  OpenChangeReviewCommand,
  ReadExecutionVisibilityCommand
} from './sidebar-ipc/execution-visibility';
export type {
  SavedReportListPage,
  ReadReportRequest,
  ReadReportCommand,
  ReadReportResponse,
  MutateReportRequest,
  MutateReportCommand,
  HostReportExportResult,
  MutateReportResponse
} from './sidebar-ipc/reporting';
export type {
  VisibilityDataQuality,
  VisibilityStreamState,
  VisibilityRecoveryPosture,
  NormalizedAcpActivityState,
  AttemptVisibilityRow,
  ExecutionHierarchySummary,
  ExecutionLiveLogVisibility,
  ExecutionRecoveryVisibility,
  ExecutionAcpVisibility,
  ExecutionLaneCandidateVisibility,
  ExecutionAttemptVisibility,
  RuntimeLanePosture,
  RuntimeTelemetryPosture,
  RuntimePostureVisibility,
  ReadExecutionVisibilityRequest,
  ReadExecutionVisibilityCommand,
  ReadExecutionVisibilityResponse,
  OpenChangeReviewRequest,
  OpenChangeReviewCommand,
  ChangeReviewEditorOpenOutcome,
  OpenChangeReviewResponse,
  DecidePhaseHandoffRequest,
  DecidePhaseHandoffCommand,
  DecidePhaseHandoffResponse
} from './sidebar-ipc/execution-visibility';
export type {
  ReadUsageAccountingRequest,
  ReadUsageAccountingCommand,
  ReadUsageAccountingResponse,
  UsageAccountingReader
} from './sidebar-ipc/usage-accounting';
export type {
  ReadStorageDetailsRequest,
  ReadStorageDetailsCommand,
  ReadStorageDetailsResponse,
  StorageDetails,
  StorageDetailsReader
} from './sidebar-ipc/storage-details';
export type {
  OpenDecisionRecordRequest,
  OpenDecisionRecordCommand,
  DecisionRecordOutcome,
  OpenDecisionRecordResponse
} from './sidebar-ipc/decision-record';
export type {
  ResolveHistoryDescriptionRequest,
  ResolveHistoryDescriptionCommand,
  ResolveHistoryDescriptionResponse
} from './sidebar-ipc/history-description';
export type { ReadFailureRecordRequest, ReadFailureRecordCommand,
  ReadFailureRecordResponse } from './sidebar-ipc/failure-record';
export type { HistoryEvidenceEntry, ResolveAuditPointerRequest, ResolveAuditPointerCommand,
  ResolveAuditPointerResponse } from './sidebar-ipc/history-evidence';
import type {
  ExportProcessYamlCommand,
  PreflightProcessYamlCommand
} from './sidebar-ipc/process-yaml';
import type { SetUncontainedBackendGrantCommand } from './sidebar-ipc/uncontained-grant';
export type {
  SetUncontainedBackendGrantPayload,
  SetUncontainedBackendGrantCommand } from './sidebar-ipc/uncontained-grant';
import type { LaunchPipelineCommand } from './sidebar-ipc/run-launcher';
export type {
  LaunchPipelineRequest, LaunchPipelineCommand, LaunchPipelineResult,
  LaunchPipelineOutcome, LaunchPipelineRejectionReason } from './sidebar-ipc/run-launcher';
import type {
  ContinueWorkflowCommand, LaunchWorkflowCommand, RemoveConnectedRunCommand } from './sidebar-ipc/workflow-run';
export type {
  ConnectedInvocationAttemptProjection, ConnectedInvocationProjection, ConnectedNodeAction, ConnectedNodeProjection,
  ConnectedNodeState, ConnectedRunProjection, ConnectedRunStateRefusal, ContinueWorkflowCommand, ContinueWorkflowOutcome,
  ContinueWorkflowPayload, ContinueWorkflowResult, ControlAction, ControlActionKind, ControlCandidateProjection,
  ControlCommandAcknowledgement, ControlCommandEnvelope, ControlCommandRefusalReason, ControlLegalActionEntry, ControlProjection,
  LaunchWorkflowCommand, LaunchWorkflowOutcome, LaunchWorkflowPayload, LaunchWorkflowResult, RemoveConnectedRunCommand,
  WorkflowControlAction, WorkflowDefinitionRefusal } from './sidebar-ipc/workflow-run';
// Feature 092 (US1, FR-019/FR-020) — the seven reinstated queue commands. Their
// wire shapes live in sidebar-ipc/queue.ts, as every family since 084 does; what
// stays here is the registration the drift test requires be exhaustive — the
// literal, the COMMAND_TYPES entry, this re-export, and the SidebarCommand
// member.
import type {
  AttestTaskCompletedCommand, CreateQueueCommand, DeleteQueueCommand, MoveTaskCommand,
  RenameQueueCommand, SaveQueueSettingsCommand,
  SetQueueFailurePolicyCommand } from './sidebar-ipc/queue';
export type {
  AttestTaskCompletedCommand, CreateQueueCommand, DeleteQueueCommand, MoveTaskCommand,
  RenameQueueCommand, SaveQueueSettingsCommand,
  SetQueueFailurePolicyCommand } from './sidebar-ipc/queue';

export type {
  ReadPhaseLogRequest,
  ReadPhaseLogCommand,
  ReadPhaseLogResponse,
  StartPhaseLogTailRequest,
  StartPhaseLogTailCommand,
  StartPhaseLogTailResponse,
  StopPhaseLogTailRequest,
  StopPhaseLogTailCommand,
  StopPhaseLogTailResponse,
  AckPhaseLogTailRequest, AckPhaseLogTailCommand, AckPhaseLogTailResponse, PhaseLogCursorStatus,
  PhaseLogTailCounters, PhaseLogWireEntry, LiveLogBatchEntry, LiveLogBatchMode, PhaseLogBatchPayload
} from './sidebar-ipc/phase-log';
export type {
  PhaseRecord,
  TaskRecord,
  PhaseTypeAggregate,
  CostTimelinePoint,
  CumulativeTotals,
  MetricsCoverage,
  MetricsRunSummary,
  ReadMetricsRequest,
  ReadMetricsCommand,
  ReadMetricsResponse
} from './sidebar-ipc/metrics';
export { READ_METRICS_RUN_IDS_MAX, isReadMetricsRunIdList } from './sidebar-ipc/metrics';
export type {
  ProcessYamlResourceKind,
  WorkflowExportInclusion,
  ExportProcessYamlRequest,
  ExportProcessYamlCommand,
  ExportProcessYamlResult,
  ExportProcessYamlUnavailable,
  ExportProcessYamlUnavailableReason,
  PreflightProcessYamlRequest,
  PreflightProcessYamlCommand,
  PreflightProcessYamlResult,
  BlockedDependency,
  DocumentRefusal,
  DocumentRefusalCode,
  ImportDefect,
  ImportPlan,
  ImportPlanCounts,
  ImportPlanRow,
  ProcessYamlCatalogRevision
} from './sidebar-ipc/process-yaml';
export { TRUST_DENIED_REASONS } from './sidebar-ipc/trust';
export type {
  TrustCapability,
  ResolvedScope,
  TrustDeniedReason,
  TrustDeniedError
} from './sidebar-ipc/trust';
export type {
  StateSnapshotMessage,
  CommandAckMessage,
  PhaseLogBatchPushMessage,
  HostMessage
} from './sidebar-ipc/host-messages';
// FR-R3-154 (T1646) — the ACK's `outcome` vocabulary, published here because
// `webview-ui/src/lib/messages.ts` re-exports this module and nothing else: a
// webview that narrows on `outcome` must read the same four words the host
// writes, not a copy of them.
export { COMMAND_ACK_OUTCOMES, type CommandAckOutcome } from './command-outcome';

// FR-R7-05 — Core inbound command interfaces derived from the declarative IPC
// descriptors (`scripts/contracts/ipc-descriptors/`). Re-exported here so all
// host and webview callers keep importing from `./sidebar-ipc`.
import type {
  CancelCommand,
  ClearCompletedCommand,
  ClearQueueCommand,
  DismissMigrationNoticeCommand,
  MoveQueueItemDownCommand,
  MoveQueueItemUpCommand,
  OpenAuditLogCommand,
  OpenDashboardCommand,
  OpenHistoryItemDetailsCommand,
  OpenTrustSettingsCommand,
  OpenVerboseSettingCommand,
  PauseQueueCommand,
  PingBackendCommand,
  RemoveQueueItemCommand,
  RerunFromHistoryCommand,
  ResumeQueueCommand,
  RetryQueueItemCommand,
  SaveGeneralSettingsCommand,
  SaveModelsCommand,
  SetConfirmSuppressionCommand,
  StartCommand,
  StartQueueCommand
} from './generated/sidebar-ipc-types';
export type {
  CancelCommand,
  ClearCompletedCommand,
  ClearQueueCommand,
  DismissMigrationNoticeCommand,
  MoveQueueItemDownCommand,
  MoveQueueItemUpCommand,
  OpenAuditLogCommand,
  OpenDashboardCommand,
  OpenHistoryItemDetailsCommand,
  OpenTrustSettingsCommand,
  OpenVerboseSettingCommand,
  PauseQueueCommand,
  PingBackendCommand,
  RemoveQueueItemCommand,
  RerunFromHistoryCommand,
  ResumeQueueCommand,
  RetryQueueItemCommand,
  SaveGeneralSettingsCommand,
  SaveModelsCommand,
  SetConfirmSuppressionCommand,
  StartCommand,
  StartQueueCommand
} from './generated/sidebar-ipc-types';

// Feature 100 — the per-definition lifecycle wire command types.
import type {
  DeactivateDefinitionCommand,
  DiscardDefinitionDraftCommand,
  PublishDefinitionCommand,
  PublishPackageCommand,
  RestoreDefinitionVersionCommand,
  SaveDefinitionDraftCommand
} from './sidebar-ipc/catalog-lifecycle';
export type {
  DeactivateDefinitionCommand,
  DiscardDefinitionDraftCommand,
  PublishDefinitionCommand,
  PublishPackageCommand,
  RestoreDefinitionVersionCommand,
  SaveDefinitionDraftCommand
} from './sidebar-ipc/catalog-lifecycle';
import type { ReadDefinitionVersionCommand } from './sidebar-ipc/catalog-history';
export * from './sidebar-ipc/catalog-history';

// The live-queue controls — the phase controls, the two breakpoint commands,
// and the task edits — moved to a focused module in feature 100 (FR-R3-016).
// The ratchet in tests/lint/source-loc-budget.test.ts is what asked: this
// barrel keeps literals, guards, and registrations, and domain wire shapes go
// to sub-modules. The guards below stay because they need the literals as
// runtime values, which is the import cycle the split exists to avoid.
import type { RunControlCommand } from './sidebar-ipc/run-controls';
export type * from './sidebar-ipc/run-controls';
// FR-R4-F04 (FR-003) — the transport usage the Settings tab shows; its one home is the sub-module.
export * from './sidebar-ipc/transport-usage';

export type SidebarCommand =
  | StartCommand
  | CancelCommand
  | RemoveQueueItemCommand
  | OpenAuditLogCommand
  | RetryQueueItemCommand
  | MoveQueueItemUpCommand
  | MoveQueueItemDownCommand
  | ClearCompletedCommand
  | PauseQueueCommand
  | ResumeQueueCommand
  | OpenDashboardCommand
  | RerunFromHistoryCommand
  | OpenHistoryItemDetailsCommand
  | SaveModelsCommand
  | SaveDefinitionDraftCommand
  | PublishDefinitionCommand
  | DeactivateDefinitionCommand
  | RestoreDefinitionVersionCommand
  | DiscardDefinitionDraftCommand
  | PublishPackageCommand
  | ReadDefinitionVersionCommand
  | SaveGeneralSettingsCommand
  // Thirteen live-queue controls, named as the one family they are; the arms
  // are spelled out in sidebar-ipc/run-controls.ts.
  | RunControlCommand
  | CreateQueueCommand
  | RenameQueueCommand
  | DeleteQueueCommand
  | SaveQueueSettingsCommand
  | MoveTaskCommand
  | ReadPhaseLogCommand
  | StartPhaseLogTailCommand
  | StopPhaseLogTailCommand
  | AckPhaseLogTailCommand
  | OpenVerboseSettingCommand
  | OpenTrustSettingsCommand
  | ResolveAuditPointerCommand
  | ResolveHistoryDescriptionCommand
  | ReadFailureRecordCommand
  | OpenDecisionRecordCommand
  | ReadStorageDetailsCommand
  | ReadUsageAccountingCommand
  | ReadReportCommand
  | MutateReportCommand
  | ReadExecutionVisibilityCommand
  | OpenChangeReviewCommand
  | DecidePhaseHandoffCommand
  | StartQueueCommand
  | ClearQueueCommand
  | SetConfirmSuppressionCommand
  | DismissMigrationNoticeCommand
  | ReadMetricsCommand
  | PingBackendCommand
  | ExportProcessYamlCommand
  | PreflightProcessYamlCommand
  | LaunchPipelineCommand
  | LaunchWorkflowCommand
  | ContinueWorkflowCommand
  | RemoveConnectedRunCommand
  | SetUncontainedBackendGrantCommand
  | SetQueueFailurePolicyCommand
  | AttestTaskCompletedCommand;

// Inbound runtime validation for all 72 `COMMAND_TYPES` is owned solely by the
// descriptor-generated `validateInboundMessage` in `src/contracts/runtime-validators.ts`
// (the 72 test-only `isCmd*` guards and `COMMAND_GUARDS` were retired in Round 10 M136).
