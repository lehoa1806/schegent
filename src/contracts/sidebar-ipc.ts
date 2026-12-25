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

import {
  isValidEnqueueStartIntent,
  isValidStartQueueIntent
} from './start-intent-types';
import type {
  AckPhaseLogTailCommand,
  ReadPhaseLogCommand,
  StartPhaseLogTailCommand,
  StopPhaseLogTailCommand
} from './sidebar-ipc/phase-log';
import { isBackendRunnerKind } from './backend-kinds';
import type { ReadMetricsCommand } from './sidebar-ipc/metrics';
import { isReadMetricsRequest } from './sidebar-ipc/metrics';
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
import { admitsExportInclusion } from './sidebar-ipc/process-yaml';
import {
  isSetUncontainedBackendGrantPayload,
  type SetUncontainedBackendGrantCommand } from './sidebar-ipc/uncontained-grant';
export type {
  SetUncontainedBackendGrantPayload,
  SetUncontainedBackendGrantCommand } from './sidebar-ipc/uncontained-grant';
import { isLaunchPipelinePayload, type LaunchPipelineCommand } from './sidebar-ipc/run-launcher';
export type {
  LaunchPipelineRequest, LaunchPipelineCommand, LaunchPipelineResult,
  LaunchPipelineOutcome, LaunchPipelineRejectionReason } from './sidebar-ipc/run-launcher';
import {
  isContinueWorkflowPayload, isLaunchWorkflowPayload,
  type ContinueWorkflowCommand, type LaunchWorkflowCommand, type RemoveConnectedRunCommand } from './sidebar-ipc/workflow-run';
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
// literal, the COMMAND_TYPES entry, this re-export, the SidebarCommand
// member, and the COMMAND_GUARDS entry.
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

// Feature 100 — the per-definition lifecycle shapes and their payload
// predicates. Same split as the launcher commands: the payload checks live in
// the sub-module and need nothing from here; only the discriminator does.
import {
  isDefinitionOperationPayload,
  isPublishPackagePayload,
  isRestoreDefinitionVersionPayload,
  isSaveDefinitionDraftPayload,
  type DeactivateDefinitionCommand,
  type DiscardDefinitionDraftCommand,
  type PublishDefinitionCommand,
  type PublishPackageCommand,
  type RestoreDefinitionVersionCommand,
  type SaveDefinitionDraftCommand
} from './sidebar-ipc/catalog-lifecycle';
export type {
  DeactivateDefinitionCommand,
  DiscardDefinitionDraftCommand,
  PublishDefinitionCommand,
  PublishPackageCommand,
  RestoreDefinitionVersionCommand,
  SaveDefinitionDraftCommand
} from './sidebar-ipc/catalog-lifecycle';
import { isCmdReadDefinitionVersion, type ReadDefinitionVersionCommand } from './sidebar-ipc/catalog-history';
export * from './sidebar-ipc/catalog-history';

// The live-queue controls — the phase controls, the two breakpoint commands,
// and the task edits — moved to a focused module in feature 100 (FR-R3-016).
// The ratchet in tests/lint/source-loc-budget.test.ts is what asked: this
// barrel keeps literals, guards, and registrations, and domain wire shapes go
// to sub-modules. The guards below stay because they need the literals as
// runtime values, which is the import cycle the split exists to avoid.
import type {
  ClearPhaseBreakpointCommand,
  DisablePhaseCommand,
  EnablePhaseCommand,
  ModifyTaskCommand,
  PausePhaseCommand,
  RemoveTaskPhaseCommand,
  ReorderTaskCommand,
  RestartCanceledTaskCommand,
  RestartPhaseCommand,
  ResumePhaseCommand,
  RetryPhaseNowCommand,
  RunControlCommand,
  SetPhaseBreakpointCommand,
  SkipPhaseCommand
} from './sidebar-ipc/run-controls';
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

// -- Runtime guards ----------------------------------------------------------
//
// Each guard validates the discriminator literal only — the deeper
// payload validation is performed by `src/ui/sidebar/ipc-validator.ts`.
// The exhaustive `COMMAND_GUARDS` registry has no production reader (ingress is
// `validateInboundMessage`; the router decides from `COMMAND_AUTHORITY`); tests read it.

function isObjectWithType<T extends string>(value: unknown, type: T): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === type
  );
}

export function isCmdStart(value: unknown): value is StartCommand {
  if (!isObjectWithType(value, CMD_START)) return false;
  // Feature 065 — optional `startIntent` validation. Omission is always
  // valid; presence requires shape per the IPC diff doc.
  const payload = (value as { payload?: unknown }).payload;
  if (payload === undefined || payload === null) return true;
  if (typeof payload !== 'object') return false;
  const intent = (payload as { startIntent?: unknown }).startIntent;
  if (intent === undefined) return true;
  return isValidEnqueueStartIntent(intent);
}

export function isCmdCancel(value: unknown): value is CancelCommand {
  return isObjectWithType(value, CMD_CANCEL);
}
export function isCmdRemoveQueueItem(value: unknown): value is RemoveQueueItemCommand {
  return isObjectWithType(value, CMD_REMOVE_QUEUE_ITEM);
}
export function isCmdOpenAuditLog(value: unknown): value is OpenAuditLogCommand {
  return isObjectWithType(value, CMD_OPEN_AUDIT_LOG);
}
export function isCmdRetryQueueItem(value: unknown): value is RetryQueueItemCommand {
  return isObjectWithType(value, CMD_RETRY_QUEUE_ITEM);
}
export function isCmdMoveQueueItemUp(value: unknown): value is MoveQueueItemUpCommand {
  return isObjectWithType(value, CMD_MOVE_QUEUE_ITEM_UP);
}
export function isCmdMoveQueueItemDown(value: unknown): value is MoveQueueItemDownCommand {
  return isObjectWithType(value, CMD_MOVE_QUEUE_ITEM_DOWN);
}
export function isCmdClearCompleted(value: unknown): value is ClearCompletedCommand {
  return isObjectWithType(value, CMD_CLEAR_COMPLETED);
}
export function isCmdPauseQueue(value: unknown): value is PauseQueueCommand {
  return isObjectWithType(value, CMD_PAUSE_QUEUE);
}
export function isCmdResumeQueue(value: unknown): value is ResumeQueueCommand {
  return isObjectWithType(value, CMD_RESUME_QUEUE);
}
export function isCmdOpenDashboard(value: unknown): value is OpenDashboardCommand {
  return isObjectWithType(value, CMD_OPEN_DASHBOARD);
}
export function isCmdRerunFromHistory(value: unknown): value is RerunFromHistoryCommand {
  return isObjectWithType(value, CMD_RERUN_FROM_HISTORY);
}
export function isCmdOpenHistoryItemDetails(value: unknown): value is OpenHistoryItemDetailsCommand {
  return isObjectWithType(value, CMD_OPEN_HISTORY_ITEM_DETAILS);
}
// Feature 011 catalog/settings/retry guards.
// Feature 100 lifecycle guards. Unlike the layer saves above, these check the
// payload: `kind`, `id`, and `expectedDraftVersion` choose which definition is
// written and gate the write, so an absent one must not reach the store as
// `undefined`. The definition body stays `unknown` at the boundary as ever.
export function isCmdSaveDefinitionDraft(value: unknown): value is SaveDefinitionDraftCommand {
  return isObjectWithType(value, CMD_SAVE_DEFINITION_DRAFT)
    && isSaveDefinitionDraftPayload((value as { payload?: unknown }).payload);
}
export function isCmdPublishDefinition(value: unknown): value is PublishDefinitionCommand {
  return isObjectWithType(value, CMD_PUBLISH_DEFINITION)
    && isDefinitionOperationPayload((value as { payload?: unknown }).payload);
}
export function isCmdDeactivateDefinition(value: unknown): value is DeactivateDefinitionCommand {
  return isObjectWithType(value, CMD_DEACTIVATE_DEFINITION)
    && isDefinitionOperationPayload((value as { payload?: unknown }).payload);
}
export function isCmdRestoreDefinitionVersion(
  value: unknown
): value is RestoreDefinitionVersionCommand {
  return isObjectWithType(value, CMD_RESTORE_DEFINITION_VERSION)
    && isRestoreDefinitionVersionPayload((value as { payload?: unknown }).payload);
}
export function isCmdDiscardDefinitionDraft(
  value: unknown
): value is DiscardDefinitionDraftCommand {
  return isObjectWithType(value, CMD_DISCARD_DEFINITION_DRAFT)
    && isDefinitionOperationPayload((value as { payload?: unknown }).payload);
}
export function isCmdPublishPackage(value: unknown): value is PublishPackageCommand {
  return isObjectWithType(value, CMD_PUBLISH_PACKAGE)
    && isPublishPackagePayload((value as { payload?: unknown }).payload);
}
export function isCmdSaveModels(value: unknown): value is SaveModelsCommand {
  if (!isObjectWithType(value, CMD_SAVE_MODELS)) return false;
  // Feature 096 — `expectedRevision`/`mutation` are optional; omission is
  // always valid (the manual add/remove call site), presence requires shape
  // (the import-confirm call site, contracts/model-catalog-exchange.md §4).
  const payload = (value as { payload?: unknown }).payload;
  if (payload === null || typeof payload !== 'object') return false;
  const { expectedRevision, mutation } = payload as {
    expectedRevision?: unknown;
    mutation?: unknown;
  };
  if (expectedRevision !== undefined && typeof expectedRevision !== 'string') return false;
  if (mutation === undefined) return true;
  if (mutation === null || typeof mutation !== 'object') return false;
  const kind = (mutation as { kind?: unknown }).kind;
  return kind === 'manual-edit' || kind === 'import-package';
}
export function isCmdSaveGeneralSettings(value: unknown): value is SaveGeneralSettingsCommand {
  return isObjectWithType(value, CMD_SAVE_GENERAL_SETTINGS);
}
export function isCmdRetryPhaseNow(value: unknown): value is RetryPhaseNowCommand {
  return isObjectWithType(value, CMD_RETRY_PHASE_NOW);
}
export function isCmdPausePhase(value: unknown): value is PausePhaseCommand {
  return isObjectWithType(value, CMD_PAUSE_PHASE);
}
export function isCmdResumePhase(value: unknown): value is ResumePhaseCommand {
  return isObjectWithType(value, CMD_RESUME_PHASE);
}
export function isCmdRestartPhase(value: unknown): value is RestartPhaseCommand {
  return isObjectWithType(value, CMD_RESTART_PHASE);
}
export function isCmdSkipPhase(value: unknown): value is SkipPhaseCommand {
  return isObjectWithType(value, CMD_SKIP_PHASE);
}
export function isCmdDisablePhase(value: unknown): value is DisablePhaseCommand {
  return isObjectWithType(value, CMD_DISABLE_PHASE);
}
export function isCmdEnablePhase(value: unknown): value is EnablePhaseCommand {
  return isObjectWithType(value, CMD_ENABLE_PHASE);
}
export function isCmdRemoveTaskPhase(value: unknown): value is RemoveTaskPhaseCommand {
  return isObjectWithType(value, CMD_REMOVE_TASK_PHASE);
}
export function isCmdCreateQueue(value: unknown): value is CreateQueueCommand {
  return isObjectWithType(value, CMD_CREATE_QUEUE);
}
export function isCmdRenameQueue(value: unknown): value is RenameQueueCommand {
  return isObjectWithType(value, CMD_RENAME_QUEUE);
}
export function isCmdDeleteQueue(value: unknown): value is DeleteQueueCommand {
  return isObjectWithType(value, CMD_DELETE_QUEUE);
}
export function isCmdSaveQueueSettings(value: unknown): value is SaveQueueSettingsCommand {
  return isObjectWithType(value, CMD_SAVE_QUEUE_SETTINGS);
}
// Feature 195 (T035) — discriminator only, same split as every other guard
// here: the deeper `policy ∈ QUEUE_FAILURE_POLICIES ∪ {null}` check lives in
// `generated/validators/queue-management.ts`, the ingress gate `MessageRouter`
// dispatches behind.
export function isCmdSetQueueFailurePolicy(
  value: unknown
): value is SetQueueFailurePolicyCommand {
  return isObjectWithType(value, CMD_SET_QUEUE_FAILURE_POLICY);
}
// Feature 195 (T064, FR-025) — discriminator only. The `confirmed: true` check
// that makes this an assertion rather than a click lives in the ingress gate
// (`runtime-validators.ts`), which is the single site allowed to decide whether
// the operator asserted anything.
export function isCmdAttestTaskCompleted(
  value: unknown
): value is AttestTaskCompletedCommand {
  return isObjectWithType(value, CMD_ATTEST_TASK_COMPLETED);
}
export function isCmdMoveTask(value: unknown): value is MoveTaskCommand {
  return isObjectWithType(value, CMD_MOVE_TASK);
}
export function isCmdModifyTask(value: unknown): value is ModifyTaskCommand {
  return isObjectWithType(value, CMD_MODIFY_TASK);
}
export function isCmdReorderTask(value: unknown): value is ReorderTaskCommand {
  return isObjectWithType(value, CMD_REORDER_TASK);
}
export function isCmdRestartCanceledTask(value: unknown): value is RestartCanceledTaskCommand {
  return isObjectWithType(value, CMD_RESTART_CANCELED_TASK);
}
// Feature 020 — phase-log read + tail guards.
export function isCmdReadPhaseLog(value: unknown): value is ReadPhaseLogCommand {
  return isObjectWithType(value, CMD_READ_PHASE_LOG);
}
export function isCmdStartPhaseLogTail(value: unknown): value is StartPhaseLogTailCommand {
  return isObjectWithType(value, CMD_START_PHASE_LOG_TAIL);
}
export function isCmdStopPhaseLogTail(value: unknown): value is StopPhaseLogTailCommand {
  return isObjectWithType(value, CMD_STOP_PHASE_LOG_TAIL);
}
export function isCmdAckPhaseLogTail(value: unknown): value is AckPhaseLogTailCommand {
  return isObjectWithType(value, CMD_ACK_PHASE_LOG_TAIL);
}
export function isCmdOpenVerboseSetting(value: unknown): value is OpenVerboseSettingCommand {
  return isObjectWithType(value, CMD_OPEN_VERBOSE_SETTING);
}
export function isCmdOpenTrustSettings(value: unknown): value is OpenTrustSettingsCommand {
  return isObjectWithType(value, CMD_OPEN_TRUST_SETTINGS);
}
export function isCmdResolveAuditPointer(value: unknown): value is ResolveAuditPointerCommand {
  return isObjectWithType(value, CMD_RESOLVE_AUDIT_POINTER);
}
export function isCmdResolveHistoryDescription(
  value: unknown
): value is ResolveHistoryDescriptionCommand {
  return isObjectWithType(value, CMD_RESOLVE_HISTORY_DESCRIPTION);
}
export function isCmdReadFailureRecord(value: unknown): value is ReadFailureRecordCommand {
  return isObjectWithType(value, CMD_READ_FAILURE_RECORD);
}
export function isCmdOpenDecisionRecord(value: unknown): value is OpenDecisionRecordCommand {
  return isObjectWithType(value, CMD_OPEN_DECISION_RECORD);
}
export function isCmdReadStorageDetails(value: unknown): value is ReadStorageDetailsCommand {
  return isObjectWithType(value, CMD_READ_STORAGE_DETAILS);
}
export function isCmdReadUsageAccounting(value: unknown): value is ReadUsageAccountingCommand {
  return isObjectWithType(value, CMD_READ_USAGE_ACCOUNTING);
}
export function isCmdReadReport(value: unknown): value is ReadReportCommand {
  return isObjectWithType(value, CMD_READ_REPORT);
}
export function isCmdMutateReport(value: unknown): value is MutateReportCommand {
  return isObjectWithType(value, CMD_MUTATE_REPORT);
}
export function isCmdReadExecutionVisibility(
  value: unknown
): value is ReadExecutionVisibilityCommand {
  return isObjectWithType(value, CMD_READ_EXECUTION_VISIBILITY);
}
export function isCmdOpenChangeReview(value: unknown): value is OpenChangeReviewCommand {
  return isObjectWithType(value, CMD_OPEN_CHANGE_REVIEW);
}
export function isCmdDecidePhaseHandoff(value: unknown): value is DecidePhaseHandoffCommand {
  return isObjectWithType(value, CMD_DECIDE_PHASE_HANDOFF);
}
// Feature 028 — phase breakpoint set/clear guards.
export function isCmdSetPhaseBreakpoint(value: unknown): value is SetPhaseBreakpointCommand {
  return isObjectWithType(value, CMD_SET_PHASE_BREAKPOINT);
}
export function isCmdClearPhaseBreakpoint(value: unknown): value is ClearPhaseBreakpointCommand {
  return isObjectWithType(value, CMD_CLEAR_PHASE_BREAKPOINT);
}
// BUG-002 (FR-012a) — start-queue guard.
// Feature 065 — also accepts `payload.startIntent` (additive) per
// sidebar-ipc.diff.md. Empty-object payload remains valid for back-compat.
// Feature 092 (T061, FR-034) — also accepts `payload.queueId` (additive).
// The key set stays closed: an unknown key is still a rejection, so a
// misspelled `queueID` fails at the boundary rather than silently
// addressing the default queue. This predicate checks shape only, as every
// predicate in this file does — the `QUEUE_ID_MAX` length bound is
// `validateStartQueue`'s, the ingress gate this must stay in lockstep with,
// and membership of the id in the registry is the host's business.
export function isCmdStartQueue(value: unknown): value is StartQueueCommand {
  if (!isObjectWithType(value, CMD_START_QUEUE)) return false;
  const payload = (value as { payload?: unknown }).payload;
  if (payload === undefined) return true;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const keys = Object.keys(payload);
  if (keys.some((key) => key !== 'queueId' && key !== 'startIntent')) return false;
  const { queueId, startIntent } = payload as {
    queueId?: unknown;
    startIntent?: unknown;
  };
  if (queueId !== undefined && (typeof queueId !== 'string' || queueId.length === 0)) {
    return false;
  }
  return startIntent === undefined || isValidStartQueueIntent(startIntent);
}
// FR-R3-150 (T1618) — shallow discriminator-only check, matching
// `isCmdClearCompleted` above: deep `queueId` validation (non-empty,
// length-bounded, registry membership) is architecturally out of scope
// here (see this file's own header comment) and lives in
// `validateQueueCleanupPayload` / `QueueManager.clearQueue`.
export function isCmdClearQueue(value: unknown): value is ClearQueueCommand {
  return isObjectWithType(value, CMD_CLEAR_QUEUE);
}
// Feature 063 — confirmation-suppression guard. Validates the discriminator
// and the payload shape `{ actionKey: string; suppressed: boolean }`.
// Action-key membership is enforced by the suppression handler against
// the closed ActionKey union — keeping the per-string check out of the
// IPC contract layer.
export function isCmdSetConfirmSuppression(
  value: unknown
): value is SetConfirmSuppressionCommand {
  if (!isObjectWithType(value, CMD_SET_CONFIRM_SUPPRESSION)) return false;
  const payload = (value as { payload?: unknown }).payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const { actionKey, suppressed } = payload as {
    actionKey?: unknown;
    suppressed?: unknown;
  };
  return typeof actionKey === 'string'
    && actionKey.length > 0
    && typeof suppressed === 'boolean';
}

// Feature 065 (T054a / FR-020) — dismiss-migration-notice guard. Discriminator-only
// (no payload).
export function isCmdDismissMigrationNotice(
  value: unknown
): value is DismissMigrationNoticeCommand {
  return isObjectWithType(value, CMD_DISMISS_MIGRATION_NOTICE);
}

// Feature 073 — read-only metrics scan guard. The payload rule itself is
// `isReadMetricsRequest`, extracted beside the shape it describes for the
// reason the 087 entry in this file's LOC budget gives: a predicate needing
// none of this module's runtime values belongs there, and what stays here is
// the discriminator check, which cannot leave without creating a cycle.
export function isCmdReadMetrics(value: unknown): value is ReadMetricsCommand {
  if (!isObjectWithType(value, CMD_READ_METRICS)) return false;
  return isReadMetricsRequest((value as { payload?: unknown }).payload);
}

// FR-R3-144 — same split as 087 and 088 above: only the discriminator needs a
// runtime value from this module.
export function isCmdSetUncontainedBackendGrant(
  value: unknown
): value is SetUncontainedBackendGrantCommand {
  return isObjectWithType(value, CMD_SET_UNCONTAINED_BACKEND_GRANT)
    && isSetUncontainedBackendGrantPayload((value as { payload?: unknown }).payload);
}

export function isCmdPingBackend(value: unknown): value is PingBackendCommand {
  if (!isObjectWithType(value, CMD_PING_BACKEND)) return false;
  const payload = (value as { payload?: unknown }).payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (Object.keys(payload).length !== 1) return false;
  const runner = (payload as { runner?: unknown }).runner;
  return isBackendRunnerKind(runner);
}

// Feature 084 / feature 085 — read-only export guard. The payload is the
// discriminated union `ExportProcessYamlRequest`: a Phase carries an id and
// nothing else, a Pipeline additionally carries the operator's inclusion choice
// (FR-012). The two arms are checked separately so `inclusion` cannot ride along
// on a Phase export — that is the whole reason the wire type is a union rather
// than an optional field, and a guard that ignored it would let the boundary
// admit a shape the type forbids. Length bounds stay in
// `src/contracts/generated/validators/catalog.ts`, which is what the router runs.
export function isCmdExportProcessYaml(value: unknown): value is ExportProcessYamlCommand {
  if (!isObjectWithType(value, CMD_EXPORT_PROCESS_YAML)) return false;
  const payload = (value as { payload?: unknown }).payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const { resourceKind, resourceId, inclusion } = payload as {
    resourceKind?: unknown;
    resourceId?: unknown;
    inclusion?: unknown;
  };
  // Feature 096 — modelCatalog has exactly one catalog, so it carries no
  // resourceId; every other kind still requires one, unchanged.
  if (resourceKind === 'modelCatalog') {
    return resourceId === undefined && admitsExportInclusion(resourceKind, inclusion);
  }
  if (typeof resourceId !== 'string') return false;
  return admitsExportInclusion(resourceKind, inclusion);
}

// Feature 084 / feature 085 — read-only import preflight guard. The payload is
// empty and stays empty: no location, no bytes, no scope (FR-020a), and as of
// 085 no kind either, because the host dispatches on the `kind:` the document
// itself declares (FR-055a). Every field is rejected rather than ignored, so a
// kind can only come back by a deliberate edit here.
export function isCmdPreflightProcessYaml(
  value: unknown
): value is PreflightProcessYamlCommand {
  if (!isObjectWithType(value, CMD_PREFLIGHT_PROCESS_YAML)) return false;
  const payload = (value as { payload?: unknown }).payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  return Object.keys(payload).length === 0;
}

// Feature 087 — only the discriminator needs a runtime value from this module.
export function isCmdLaunchPipeline(value: unknown): value is LaunchPipelineCommand {
  return isObjectWithType(value, CMD_LAUNCH_PIPELINE)
    && isLaunchPipelinePayload((value as { payload?: unknown }).payload);
}

// Feature 088 — same split: the payload predicates live in the sub-module and
// need nothing from here; only the discriminator does.
export function isCmdLaunchWorkflow(value: unknown): value is LaunchWorkflowCommand {
  return isObjectWithType(value, CMD_LAUNCH_WORKFLOW)
    && isLaunchWorkflowPayload((value as { payload?: unknown }).payload);
}

export function isCmdContinueWorkflow(value: unknown): value is ContinueWorkflowCommand {
  return isObjectWithType(value, CMD_CONTINUE_WORKFLOW)
    && isContinueWorkflowPayload((value as { payload?: unknown }).payload);
}
export function isCmdRemoveConnectedRun(value: unknown): value is RemoveConnectedRunCommand {
  return isObjectWithType(value, CMD_REMOVE_CONNECTED_RUN);
}

// Exhaustive guard registry. The drift test asserts the keys of this
// record equal `COMMAND_TYPES`; missing entries fail the test.
export const COMMAND_GUARDS: Readonly<
  Record<CommandType, (value: unknown) => boolean>
> = Object.freeze({
  [CMD_START]: isCmdStart,
  [CMD_CANCEL]: isCmdCancel,
  [CMD_REMOVE_QUEUE_ITEM]: isCmdRemoveQueueItem,
  [CMD_OPEN_AUDIT_LOG]: isCmdOpenAuditLog,
  [CMD_RETRY_QUEUE_ITEM]: isCmdRetryQueueItem,
  [CMD_MOVE_QUEUE_ITEM_UP]: isCmdMoveQueueItemUp,
  [CMD_MOVE_QUEUE_ITEM_DOWN]: isCmdMoveQueueItemDown,
  [CMD_CLEAR_COMPLETED]: isCmdClearCompleted,
  [CMD_PAUSE_QUEUE]: isCmdPauseQueue,
  [CMD_RESUME_QUEUE]: isCmdResumeQueue,
  [CMD_OPEN_DASHBOARD]: isCmdOpenDashboard,
  [CMD_RERUN_FROM_HISTORY]: isCmdRerunFromHistory,
  [CMD_OPEN_HISTORY_ITEM_DETAILS]: isCmdOpenHistoryItemDetails,
  [CMD_SAVE_MODELS]: isCmdSaveModels,
  [CMD_SAVE_DEFINITION_DRAFT]: isCmdSaveDefinitionDraft,
  [CMD_PUBLISH_DEFINITION]: isCmdPublishDefinition,
  [CMD_DEACTIVATE_DEFINITION]: isCmdDeactivateDefinition,
  [CMD_RESTORE_DEFINITION_VERSION]: isCmdRestoreDefinitionVersion,
  [CMD_DISCARD_DEFINITION_DRAFT]: isCmdDiscardDefinitionDraft,
  [CMD_PUBLISH_PACKAGE]: isCmdPublishPackage,
  [CMD_READ_DEFINITION_VERSION]: isCmdReadDefinitionVersion,
  [CMD_SAVE_GENERAL_SETTINGS]: isCmdSaveGeneralSettings,
  [CMD_RETRY_PHASE_NOW]: isCmdRetryPhaseNow,
  [CMD_PAUSE_PHASE]: isCmdPausePhase,
  [CMD_RESUME_PHASE]: isCmdResumePhase,
  [CMD_RESTART_PHASE]: isCmdRestartPhase,
  [CMD_SKIP_PHASE]: isCmdSkipPhase,
  [CMD_DISABLE_PHASE]: isCmdDisablePhase,
  [CMD_ENABLE_PHASE]: isCmdEnablePhase,
  [CMD_REMOVE_TASK_PHASE]: isCmdRemoveTaskPhase,
  [CMD_CREATE_QUEUE]: isCmdCreateQueue,
  [CMD_RENAME_QUEUE]: isCmdRenameQueue,
  [CMD_DELETE_QUEUE]: isCmdDeleteQueue,
  [CMD_SAVE_QUEUE_SETTINGS]: isCmdSaveQueueSettings,
  [CMD_SET_QUEUE_FAILURE_POLICY]: isCmdSetQueueFailurePolicy,
  [CMD_ATTEST_TASK_COMPLETED]: isCmdAttestTaskCompleted,
  [CMD_MOVE_TASK]: isCmdMoveTask,
  [CMD_MODIFY_TASK]: isCmdModifyTask,
  [CMD_REORDER_TASK]: isCmdReorderTask,
  [CMD_RESTART_CANCELED_TASK]: isCmdRestartCanceledTask,
  [CMD_READ_PHASE_LOG]: isCmdReadPhaseLog,
  [CMD_START_PHASE_LOG_TAIL]: isCmdStartPhaseLogTail,
  [CMD_STOP_PHASE_LOG_TAIL]: isCmdStopPhaseLogTail,
  [CMD_ACK_PHASE_LOG_TAIL]: isCmdAckPhaseLogTail,
  [CMD_OPEN_VERBOSE_SETTING]: isCmdOpenVerboseSetting,
  [CMD_OPEN_TRUST_SETTINGS]: isCmdOpenTrustSettings,
  [CMD_RESOLVE_AUDIT_POINTER]: isCmdResolveAuditPointer,
  [CMD_RESOLVE_HISTORY_DESCRIPTION]: isCmdResolveHistoryDescription,
  [CMD_READ_FAILURE_RECORD]: isCmdReadFailureRecord,
  [CMD_OPEN_DECISION_RECORD]: isCmdOpenDecisionRecord,
  [CMD_READ_STORAGE_DETAILS]: isCmdReadStorageDetails,
  [CMD_READ_USAGE_ACCOUNTING]: isCmdReadUsageAccounting,
  [CMD_READ_REPORT]: isCmdReadReport,
  [CMD_MUTATE_REPORT]: isCmdMutateReport,
  [CMD_READ_EXECUTION_VISIBILITY]: isCmdReadExecutionVisibility,
  [CMD_OPEN_CHANGE_REVIEW]: isCmdOpenChangeReview,
  [CMD_DECIDE_PHASE_HANDOFF]: isCmdDecidePhaseHandoff,
  [CMD_SET_PHASE_BREAKPOINT]: isCmdSetPhaseBreakpoint,
  [CMD_CLEAR_PHASE_BREAKPOINT]: isCmdClearPhaseBreakpoint,
  [CMD_START_QUEUE]: isCmdStartQueue,
  [CMD_CLEAR_QUEUE]: isCmdClearQueue,
  [CMD_SET_CONFIRM_SUPPRESSION]: isCmdSetConfirmSuppression,
  [CMD_DISMISS_MIGRATION_NOTICE]: isCmdDismissMigrationNotice,
  [CMD_READ_METRICS]: isCmdReadMetrics,
  [CMD_PING_BACKEND]: isCmdPingBackend,
  [CMD_EXPORT_PROCESS_YAML]: isCmdExportProcessYaml,
  [CMD_PREFLIGHT_PROCESS_YAML]: isCmdPreflightProcessYaml,
  [CMD_LAUNCH_PIPELINE]: isCmdLaunchPipeline,
  [CMD_LAUNCH_WORKFLOW]: isCmdLaunchWorkflow,
  [CMD_CONTINUE_WORKFLOW]: isCmdContinueWorkflow,
  [CMD_REMOVE_CONNECTED_RUN]: isCmdRemoveConnectedRun,
  [CMD_SET_UNCONTAINED_BACKEND_GRANT]: isCmdSetUncontainedBackendGrant
});
