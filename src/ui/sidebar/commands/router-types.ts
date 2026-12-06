import type { SanitizedLogger } from '../../../lib/logger';
import type { AuditEventType } from '../../../contracts/audit-events';
import type { BackendPingService } from '../../../services/backend-ping-service';
import type { HistoryEvidenceResolution } from '../../../services/history/history-evidence-service';
import type { DescriptionResolution } from '../../../services/history/history-description-resolver';
import type { DecisionRecordOpener } from '../../../services/decision-record/decision-record-open';
import type { FailureRecordAnswerer } from '../../../services/failure-record/failure-record-service';
import type { StorageDetailsReader } from '../../../contracts/sidebar-ipc/storage-details';
import type { UsageAccountingReader } from '../../../contracts/sidebar-ipc/usage-accounting';
import type { ExportFormat } from '../../../contracts/reporting/report-manifest';
import type { HostReportExportResult } from '../../../contracts/sidebar-ipc/reporting';
import type { ChangeEntry, ReviewOpened } from '../../../contracts/change-review';
import type { ChangeReviewEditorOpenOutcome } from '../../../contracts/sidebar-ipc/execution-visibility';
import type { ChangeReviewApi } from '../../../headless/change-review-api';
import type { ExecutionVisibilityApi } from '../../../headless/execution-visibility-api';
import type { PhaseContextApi } from '../../../headless/phase-context-api';
import type { ReportingApi } from '../../../headless/reporting-api';
import type { CatalogLifecycleOps, CatalogStore } from '../../../catalog';
import type { PipelineCatalog } from '../../../config/pipeline-config';
import type { CatalogVersionRef } from '../../../contracts/catalog-version';
import type { RunOutputRecord } from '../../../contracts/run-results';
import type { BackendMap } from '../../../contracts/backend-descriptors';
import type { BackendRunnerKind } from '../../../contracts/backend-kinds';
import type { UncontainedGrantOutcome } from '../../../services/uncontained-grant-writer';
import type { ConnectedWorkflowRun } from '../../../state/connected-workflow-run';
import type { ConnectedRunWriteResult } from '../../../state/workspace-state';
import type { ChildRunStateReader } from '../connected-run-projector';
import type { CompletionProvenance } from '../../../queue/feature-request';
import type { QueueDeletionImpact } from '../../../queue/queue-manager';
import type { WorkflowLeafControlHooks } from '../../../services/workflow-execution/workflow-leaf-control';
import type { ProductionWorkflowComposition } from '../../../services/workflow-execution/production-workflow-composition';
import type {
  GuardedRunService,
  GuardedScheduleRequest,
  GuardedScheduleResult
} from '../../../services/guarded-run-service';
import type {
  AckPhaseLogTailRequest,
  AckPhaseLogTailResponse,
  CommandAckMessage,
  ExportProcessYamlResult,
  ReadMetricsRequest,
  ReadMetricsResponse,
  ReadPhaseLogRequest,
  ReadPhaseLogResponse,
  StartPhaseLogTailRequest,
  StartPhaseLogTailResponse,
  StopPhaseLogTailRequest,
  StopPhaseLogTailResponse
} from '../messages';

// FR-R3-161 (T047, FR-007a) — 2026-09-04. `interface QueueRemover { remove(id):
// Promise<boolean> }` stood here, and `RouterDeps` declared a `queueRemover`
// field of that type. Both are gone with the fallback branch T046 deleted: the
// capability's only consumer was that branch, and a declared-but-unconsumed
// capability is an invitation for the next handler to reach for a boolean
// deletion route rather than the typed one. Task removal is `PhaseOps.deleteTask`
// (`controller/task-deletion.ts`), which releases the lease, records a
// session-cleanup decision, and distinguishes its two refusals.
export interface QueueOps {
  retry(id: string): Promise<{ ok: boolean; reason?: string }>;
  moveUp(id: string): Promise<{ ok: boolean; reason?: string }>;
  moveDown(id: string): Promise<{ ok: boolean; reason?: string }>;
  // FR-R3-150 (T1621) — required, not optional. The sidebar route no longer
  // relies on `QueueManager.clearCompleted`'s `DEFAULT_QUEUE_ID` default
  // parameter; that default remains on the real method for the separate
  // `schegent.clearCompleted` palette route (`queue-ops.ts`), which is not
  // this port.
  clearCompleted(
    queueId: string
  ): Promise<{ ok: boolean; reason?: string; removed: number }>;
  // `clearFailed` left this port with `CMD_CLEAR_FAILED` in the lifecycle
  // round-check of 2026-08-30 (finding D). `QueueManager` still implements it
  // for `schegent.clearFailed`; the router just has nothing that calls it.
  setQueuePausedState(
    paused: boolean,
    queueId?: string,
    reason?: string | null,
    pauseSource?: 'operator' | 'cascade' | 'retry-cap',
    resumePrompt?: string
  ): Promise<{ ok: boolean; reason?: string; queueId?: string }>;
  // Feature 092 (T029, US1) — the multi-queue management surface feature 030
  // removed. Optional for the same reason as the task mutators below: unit
  // tests supply a partial port, and the handlers answer `unsupported` when a
  // member is absent.
  createQueue?(name: string): Promise<{ ok: boolean; reason?: string; queueId?: string }>;
  renameQueue?(
    queueId: string,
    name: string
  ): Promise<{ ok: boolean; reason?: string; queueId?: string }>;
  queueDeletionImpact?(queueId: string): QueueDeletionImpact;
  deleteQueue?(queueId: string): Promise<{ ok: boolean; reason?: string; queueId?: string }>;
  saveQueueSettings?(params: {
    globalConcurrencyCap: number;
    defaultQueueId: string;
  }): Promise<{ ok: boolean; reason?: string; queueId?: string }>;
  moveTask?(
    taskId: string,
    targetQueueId: string,
    position?: number | null
  ): Promise<{ ok: boolean; reason?: string; queueId?: string; taskId?: string }>;
  modifyTask?(
    taskId: string,
    description: string
  ): Promise<{ ok: boolean; reason?: string; queueId?: string }>;
  removeTask?(
    taskId: string
  ): Promise<{
    ok: boolean;
    reason?: string;
    queueId?: string;
    taskId?: string;
    priorStatus?: string;
    runId?: string | null;
    completionProvenance?: CompletionProvenance | null;
    sessionCleaned?: boolean;
    sessionCleanupRefusal?: 'not-contained' | 'resolve-failed';
  }>;
  reorderTask?(
    taskId: string,
    newPosition: number
  ): Promise<{ ok: boolean; reason?: string; queueId?: string }>;
  // Feature 065 BUG-009 T078 (FR-030) — `newPosition` is interpreted as
  // an index into the projector's flattened `orderedItems` array (global
  // sequence). `fromPosition` / `toPosition` are PENDING-ARRAY indices
  // (audit coordinate); `fromGlobalPosition` exposes the source row's
  // global index for the arrow-move handler's `globalPos + delta` math.
  reorderTaskInUnifiedQueue?(
    taskId: string,
    newPosition: number
  ): Promise<{
    outcome: 'success' | 'rejected';
    cause?: 'task-not-pending' | 'invalid-position' | 'no-op';
    fromPosition: number;
    toPosition: number;
    fromGlobalPosition: number;
    newOrder: readonly string[];
  }>;
}

/**
 * Feature 093 (FR-018 / T080) — `queueId` is required on every control that
 * addresses a Run. The controller's own signatures keep it optional so the
 * palette callers of T038 can still resolve a sole Run, but nothing reaching
 * this interface comes from the palette: it all comes from a webview command
 * that named a queue, and requiring the parameter here is what stops a handler
 * from quietly dropping it.
 */
export interface PhaseOps {
  skipPhase(
    runId: string,
    phaseId: string,
    queueId: string
  ): Promise<{ ok: boolean; reason?: string }>;
  disablePhase(phaseId: string, queueId: string): Promise<{ ok: boolean; reason?: string }>;
  enablePhase(phaseId: string, queueId: string): Promise<{ ok: boolean; reason?: string }>;
  deleteTask?(
    taskId: string
  ): Promise<{
    ok: boolean;
    reason?: string;
    queueId?: string;
    taskId?: string;
    priorStatus?: string;
    runId?: string | null;
    completionProvenance?: CompletionProvenance | null;
    sessionCleaned?: boolean;
    sessionCleanupRefusal?: 'not-contained' | 'resolve-failed';
  }>;
  removeTaskPhase?(
    taskId: string,
    phaseId: string
  ): Promise<{ ok: boolean; reason?: string; priorPhaseState?: string; runId?: string }>;
  setPhaseBreakpoint?(
    runId: string,
    phaseId: string,
    queueId: string
  ): Promise<{ ok: boolean; reason?: string }>;
  clearPhaseBreakpoint?(
    runId: string,
    phaseId: string,
    queueId: string
  ): Promise<{ ok: boolean; reason?: string }>;
}

/**
 * One Workflow → Pipeline reference the removal gate must not break (FR-022a,
 * 083 FR-041). Two senses of "Workflow" reach this type and the discriminant
 * keeps them apart: a queued run request waiting on a Pipeline, and a stored
 * Workflow *definition* whose node names one.
 *
 * A union rather than one shape with an optional `scope`, because the two
 * senses differ in exactly that field: a definition reference must name the
 * layer that blocked (the same identifier may exist in more than one scope,
 * FR-041), and a queued request has no layer at all. Narrowing on `kind`
 * yields `scope` without a fallback for a state that cannot occur.
 *
 * Host-internal: never persisted, never sent over IPC.
 */
export interface WorkflowRunRequestPipelineReference {
  readonly kind: 'run-request';
  readonly workflowId: string;
  readonly pipelineId: string;
}

export interface WorkflowDefinitionPipelineReference {
  readonly kind: 'workflow-definition';
  readonly workflowId: string;
  readonly pipelineId: string;
  // Feature 099 (T489a, FR-043) — `scope` named the layer holding the referencing
  // record, so the surface could point at the one worth editing. One layer: the
  // `workflowId` already names it.
}

export type WorkflowPipelineReference =
  | WorkflowRunRequestPipelineReference
  | WorkflowDefinitionPipelineReference;

/**
 * Feature 088 (T036, T037) — the connected-run store, as the two connected-run
 * commands need it: one read, one compare-and-set write, and one oracle for the
 * state of a child Pipeline Run.
 *
 * `readChildState` is a single reader rather than a pair, even though the launcher
 * wants a settled/not-settled boolean and the projector wants a state. Two ports
 * would be two answers to one question, and the FR-044 gate and the action set the
 * view renders would drift apart the first time one of them changed; the boolean is
 * derived from the state at the call site instead.
 */
export interface ConnectedRunPort {
  get(connectedRunId: string): ConnectedWorkflowRun | null;
  compareAndSetConnectedRun(
    next: ConnectedWorkflowRun,
    expectedRevision: number
  ): Promise<ConnectedRunWriteResult>;
  readChildState: ChildRunStateReader;
}

export interface RouterDeps {
  readonly executeCommand: <T = unknown>(commandId: string, ...args: unknown[]) => Thenable<T> | Promise<T>;
  readonly queueOps?: QueueOps;
  readonly phaseOps?: PhaseOps;
  /**
   * Whether this window may perform mutating work.
   *
   * Feature FR-R3-003 (T300) widened the return to admit a promise, because the
   * authoritative answer is a read of the fenced ownership record rather than of
   * a `Memento` mirror: the mirror is per extension host, so a window whose claim
   * was reclaimed by a rival would keep reading its own stale `true`. The host
   * wires `lock.hasPrimacy()`, which carries the fencing token issued at
   * acquisition and fails closed.
   */
  readonly isPrimary?: () => boolean | Promise<boolean>;
  /**
   * Reports whether the current workspace is trusted (VS Code Workspace Trust).
   * When the callback returns `false`, mutating commands are rejected before
   * any handler runs — closes the gap where an operator who opens a malicious
   * untrusted workspace could still trigger writes to `schegent.*` settings
   * (e.g. `CMD_SAVE_DEFINITION_DRAFT` to inject a hostile custom prompt). Read-only
   * commands (snapshot reads, phase-log reads) are unaffected.
   *
   * Optional for the same reason as `isPrimary`: absent in unit tests, the
   * gate defaults to trusted.
   */
  readonly isTrusted?: () => boolean;
  readonly notifyWarning?: (message: string) => void;
  /**
   * BUG-001 (FR-019) — optional post-unpause hook invoked after `CMD_RESUME_QUEUE`
   * transitions a queue out of `'operator-paused'` so one-click manual Resume
   * immediately resumes a paused Run or drains pending work.
   */
  readonly onQueueResumed?: (queueId?: string, prompt?: string) => Promise<void>;
  readonly logger: Pick<SanitizedLogger, 'info' | 'warn' | 'error' | 'debug' | 'sanitize'>;
  readonly audit?: {
    append(entry: {
      runId: string;
      phase: string;
      iteration: number;
      eventType: AuditEventType;
      payload: Record<string, unknown>;
      outcome: 'info' | 'success' | 'failure';
      correlationId?: string;
    }): Promise<unknown>;
  };
  /**
   * Feature 099 (T493d, FR-054) — the Model Catalog is the last catalog written
   * through configuration, so this is narrowed to that one key. Phase, Pipeline,
   * and Workflow saves go to {@link catalogStore} and produce a version record.
   */
  readonly updateConfig?: (key: 'models', value: unknown) => Promise<void>;
  /**
   * Feature 099 (T493d, FR-042a) — the versioned store the three catalog save
   * commands write through, and `null` in an untrusted workspace (FR-051).
   *
   * `null` rather than absent-and-optional: a save in an untrusted workspace is
   * refused by name, which is a different answer from "this host wired no store"
   * and the operator reads them differently.
   */
  readonly catalogStore?: CatalogStore | null;
  /**
   * Feature 100 (T508, FR-047) — the six lifecycle commands' one dependency, and
   * `null` in an untrusted workspace for the same reason {@link catalogStore} is.
   *
   * Separate from the store rather than derived from it inside a handler: building
   * the service needs a `DefinitionSemantics`, which needs a configuration read,
   * and a handler that constructs its own service is a handler that reads
   * configuration on every keystroke-driven save.
   */
  readonly catalogLifecycle?: CatalogLifecycleOps | null;
  /**
   * The stored rows of each catalog and the revision they were read at, taken
   * from the snapshot the host is currently resolving against.
   *
   * Feature 099 (FR-041) — one layer, so a read is one list rather than a
   * `{user, workspace}` pair, and the revision travels with the rows so a save
   * cannot be gated against a revision the rows never came from.
   */
  readonly readPhaseConfig?: () => { readonly rows: readonly unknown[]; readonly revision: string };
  readonly readPipelineConfig?: () => {
    readonly rows: readonly unknown[];
    readonly revision: string;
  };
  readonly readWorkflowConfig?: () => {
    readonly rows: readonly unknown[];
    readonly revision: string;
  };
  /**
   * Re-read the store and re-resolve every catalog derived from it.
   *
   * Feature 099 (T493b, FR-054) — a store write raises no configuration event, so
   * nothing else can notice one. The window that wrote calls this; a save that
   * changed nothing on disk does not. Absent in a host that wired no store, where
   * there is nothing to re-read.
   */
  readonly refreshCatalog?: () => Promise<void>;
  /**
   * Feature 096 — the Model Catalog stays in workspace configuration (research.md
   * Decision 6) and is out of feature 099's scope. Read fresh per save so the
   * revision gate compares against the configuration as it stands now.
   */
  readonly readModelsConfig?: () => BackendMap<readonly string[]>;
  readonly getCatalog?: () => PipelineCatalog;
  /**
   * Feature 102 (T038, FR-022) — the published version behind `getCatalog`'s copy
   * of a Pipeline, for the two commands that freeze a plan.
   *
   * Declared here so it travels with `getCatalog` and reaches
   * `startPipelineRun()` on the same `deps` object rather than as a second
   * argument the two call sites could disagree about. Handlers never call it;
   * only the freeze does.
   */
  readonly resolveCatalogVersion?: (pipelineId: string) => CatalogVersionRef | undefined;
  /**
   * Feature 087 (T044, US3, plan D3) — the one seam `CMD_LAUNCH_PIPELINE`
   * submits through: the `GuardedRunService` itself, narrowed to the single
   * method the handler calls. A composed run therefore passes every foreign-lock,
   * pause, and horizon guard the pre-existing start paths pass, and the
   * `no-direct-run-start` allowlist does not grow.
   *
   * Deliberately NOT routed through `executeCommand('schegent.enqueue', …)` the
   * way `cmd-start.ts` reaches the same service. That command is registered with
   * VS Code and is therefore callable by any other extension in the window;
   * carrying a `FrozenRunPlan` on it would let a third party submit arbitrary
   * Phase instructions, runner, and model without the catalog being consulted at
   * all. Keeping the composed path host-internal keeps that surface where it is.
   *
   * Optional so unit tests that do not exercise this command can omit it.
   */
  readonly guardedRun?: {
    scheduleOrEnqueue(request: GuardedScheduleRequest): Promise<GuardedScheduleResult>;
    admitComposableWorkflowLaunchAtomically?: GuardedRunService['admitComposableWorkflowLaunchAtomically'];
  };
  /**
   * Feature 087 (FR-030) — the effective global backend, as the run factory and
   * the runner already receive it. The composed run freezes its Phase snapshot
   * here rather than at drain, so the default a Phase inherits when it names no
   * runner has to be the same value those two see; taking `DEFAULT_BACKEND`
   * instead would make a composed run diverge from every other run the moment an
   * operator configures a different backend (FR-037).
   */
  readonly defaultRunnerKind?: BackendRunnerKind;
  /**
   * Feature 087 (FR-028) — the outputs a completed Run recorded, for a
   * supplemental `prior-output` reference.
   *
   * Optional, and a host that supplies none answers `prior-run-not-found` —
   * which is also the honest answer today. `run-output-resolver.ts` shipped
   * with 087 T063 and resolves correctly in isolation, but nothing calls it at
   * run completion, so no Run has ever written `runOutputs`. Feature 089
   * records that as its one coverage gap (`FR-R2-007-S06`); until the
   * completion path invokes the resolver, supplying this seam would only hand
   * back an always-empty list. Wiring is one line here once a Run writes them;
   * nothing in the handler changes.
   */
  readonly readPriorRunOutputs?: (runId: string) => readonly RunOutputRecord[] | null;
  // Feature 100 (FR-R3-016) T513b — `readWorkflowPipelineRefs` is gone. It was
  // feature 082's data source for gate 13 of `cmd-save-pipelines.ts`, and that
  // gate went with the whole-array save (T509). Its successor is the `referenced`
  // refusal on deactivate, which FR-025b scopes deliberately narrower: direct
  // references from *active stored definitions*, computed in
  // `src/config/definition-semantics.ts`, never queued run requests. A queued
  // request that has not frozen its plan is covered by FR-026 rather than by a
  // blocker. The collector itself is still live for a different consumer — the
  // Library's `getWorkflowPipelineRefs` (082 FR-002) — so only this dep was
  // removed, not `workflow-pipeline-ref-source.ts`.
  /**
   * Feature 088 — the connected-run store behind `CMD_LAUNCH_WORKFLOW` and
   * `CMD_CONTINUE_WORKFLOW`. Optional like every other port here; a host that
   * supplies none refuses both commands as `queue-refused`, which is the same
   * answer `startPipelineRun` already gives when `guardedRun` is absent.
   */
  readonly connectedRuns?: ConnectedRunPort;
  /** FR-R8-01 (01-03) — resolves the SQLite-backed production composition registered on `WorkspaceStateStore`. */
  readonly getProductionComposition?: () => ProductionWorkflowComposition;
  /** Feature 097 BUG-001 (FR-021) — removes a connected Workflow run and all of its member queue rows as a unit. */
  readonly removeConnectedRun?: (connectedRunId: string) => Promise<{
    readonly ok: boolean;
    readonly reason?: string;
    readonly connectedRunId?: string;
    readonly queueId?: string;
    readonly removedTasks: ReadonlyArray<{
      readonly ok: boolean;
      readonly reason?: string;
      readonly queueId?: string;
      readonly taskId?: string;
      readonly priorStatus?: string;
      readonly runId?: string | null;
      readonly completionProvenance?: CompletionProvenance | null;
      readonly sessionCleaned?: boolean;
      readonly sessionCleanupRefusal?: 'not-contained' | 'resolve-failed';
    }>;
  }>;
  /** Reaches `continueConnectedRun` with the rest of these deps; see `ContinuationDeps`. */
  readonly workflowControlHooks?: WorkflowLeafControlHooks;
  /** Reaches `continueConnectedRun` the same way; see `ContinuationDeps`. */
  readonly wakeWorkflowQueue?: (queueId: string) => void;
  /** Reaches `continueConnectedRun` the same way; see `ContinuationDeps`. */
  readonly retireWorkflowFailures?: (run: ConnectedWorkflowRun) => Promise<void>;
  readonly writeGeneralSettings?: (
    updates: Readonly<Record<string, unknown>>
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  /**
   * FR-R3-144 (T018, D-2) — `CMD_SET_UNCONTAINED_BACKEND_GRANT` handler hook.
   *
   * A port of its own, beside `writeGeneralSettings` rather than inside it. The
   * two write different things for different reasons: one is a batched draft of
   * `KEY_SPECS` values, this one is a per-id read-modify-write of the
   * application-scoped setting that decides whether a backend with no OS-enforced
   * bound may spawn. Sharing a port would let one write's failure be reported as
   * the other's, and would make a rejected draft field able to take a grant with
   * it.
   *
   * Optional so unit tests that do not exercise this command can omit the wiring;
   * the handler REJECTS when it is absent rather than accepting silently.
   */
  readonly setUncontainedBackendGrant?: (
    kind: BackendRunnerKind,
    granted: boolean
  ) => Promise<UncontainedGrantOutcome>;
  /**
   * Feature 063 — `CMD_SET_CONFIRM_SUPPRESSION` handler hook. Persists
   * the per-action "Don't ask again" preference to the
   * `schegent.ui.confirmSuppression` memento. The handler validates the
   * action key against the closed `KNOWN_ACTION_KEYS` set before
   * invoking this; an unknown key is rejected without a memento touch.
   * Optional so unit tests that do not exercise this command can omit
   * the wiring.
   */
  readonly setConfirmSuppression?: (
    actionKey: string,
    suppressed: boolean
  ) => Promise<void>;
  /**
   * Feature 065 (T054a / FR-020) — `CMD_DISMISS_MIGRATION_NOTICE` handler
   * hook. Flips the persisted queue state's `migrationNotice` field from
   * `'pending'` to `'dismissed'` via a single persisted-state write.
   * MUST NOT touch `scheduledStartSource` on any queue record (those
   * clear only on the operator's next explicit start, per FR-020).
   * Optional so unit tests that do not exercise this command can omit
   * the wiring.
   */
  readonly dismissMigrationNotice?: () => Promise<void>;
  readonly phaseLogService?: {
    read(req: ReadPhaseLogRequest): Promise<ReadPhaseLogResponse>;
  };
  readonly phaseLogTailService?: {
    start(req: StartPhaseLogTailRequest): Promise<StartPhaseLogTailResponse>;
    stop(req: StopPhaseLogTailRequest): Promise<StopPhaseLogTailResponse>;
    /** FR-R6-F07 (FR-009) — batch credit, the ready ack, gap and duplicate reports. */
    ack(req: AckPhaseLogTailRequest): Promise<AckPhaseLogTailResponse>;
  };
  /**
   * Feature 084 (FR-018, FR-019, research R3) — hands a serialized document to
   * the host's own save flow. This directory is vscode-free, so the dialog and
   * the write live in an adapter wired in `src/extension.ts`.
   *
   * `suggestedFileName` is a bare name the dialog seeds its field with, never a
   * location; the adapter decides where to anchor it and never reports back
   * where the operator put it. `'unavailable'` is not in the return type
   * because resolving the resource is the handler's job, not the adapter's.
   */
  readonly saveProcessYamlDocument?: (request: {
    readonly suggestedFileName: string;
    readonly text: string;
  }) => Promise<Exclude<ExportProcessYamlResult, { readonly outcome: 'unavailable' }>>;
  /**
   * Feature 084 (FR-020, FR-020a, research R3) — the mirror of
   * `saveProcessYamlDocument` for import preflight. The host opens its own open
   * dialog and does its own read, so no location is supplied by the webview and
   * none is returned to it.
   *
   * Returns BYTES, not text: the decode is the parser's job, because "not valid
   * UTF-8" and "has a byte-order mark" are refusals this format states rather
   * than repairs (FR-004). Reads the chosen file exactly once and retains
   * nothing — no lock, no watch, no copy (FR-031, FR-045).
   *
   * Feature 254 (FR-R4-F07, FR-003) — `too-large` is a fourth arm: the host judged the file over the
   * parser's 1 MiB cap BEFORE reading its contents, so no bytes accompany it. It adds no member
   * name (it reuses `outcome`), so the process-YAML paths pin holds, and the command turns it into
   * the parser's own `too-large` refusal.
   */
  readonly openProcessYamlDocument?: () => Promise<
    | { readonly outcome: 'read'; readonly bytes: Uint8Array }
    | { readonly outcome: 'too-large' }
    | { readonly outcome: 'canceled' }
    | { readonly outcome: 'failed'; readonly message: string }
  >;
  readonly metricsService?: {
    read(req: ReadMetricsRequest): Promise<ReadMetricsResponse>;
  };
  /**
   * FR-R3-010 — the history evidence drill-down seam. Constructed once at
   * activation with a resolved workspace root, for the same reason
   * `metricsService` is: `cmd-resolve-audit-pointer.ts` reads the audit corpus
   * from disk and there is no route by which a handler may learn a workspace
   * root of its own.
   */
  readonly historyEvidenceService?: {
    resolve(runId: string): Promise<HistoryEvidenceResolution>;
  };
  /**
   * FR-R3-071 (feature 152) — resolves one history row's stored description
   * for the sidebar's replay panel. Optional and injected at activation for
   * the same reason `historyEvidenceService` is: the sidecar read needs a
   * workspace root, and no handler may learn one of its own.
   *
   * `null` means the run id names no history row — state, answered here rather
   * than by the validator.
   */
  readonly historyDescriptionService?: {
    resolve(runId: string): Promise<DescriptionResolution | null>;
  };
  /**
   * FR-R4-F15 (contract Q4) — the row's newest failure record, read for "Show last error". Absent in
   * a harness that builds no service; the handler then answers `internal-error`. The service is built
   * over the requesting window's own queue state, so a pair it does not hold is an unknown row.
   */
  readonly readFailureRecord?: FailureRecordAnswerer['answer'];
  /**
   * FR-R6-F05 (contract surfaces-and-wiring.md §5) — storage pressure and one inventory page, read
   * for the storage details view. Absent in a harness that builds no reader; the handler then answers
   * `unavailable`. Built by the headless API's `createStorageDetailsReader`, so this surface and the
   * headless one give the same answer.
   */
  readonly storageDetails?: StorageDetailsReader;
  /**
   * FR-R6-F06 (contracts/surfaces-and-wiring.md section 4) — one revision-pinned accounting page.
   * Absent in a harness that builds no reader; the handler then answers `store-unavailable`. Built
   * by the headless API's `createUsageAccountingReader`, so both surfaces give the same answer.
   */
  readonly usageAccounting?: UsageAccountingReader;
  readonly reportingApi?: () => ReportingApi | null;
  readonly exportReportWithDialog?: (request: {
    readonly reportId: string;
    readonly format: ExportFormat;
  }) => Promise<HostReportExportResult>;
  readonly executionVisibility?: ExecutionVisibilityApi;
  readonly changeReviewApi?: () => ChangeReviewApi | null;
  readonly openReviewInEditor?: (
    opened: ReviewOpened,
    entries: readonly ChangeEntry[]
  ) => Promise<ChangeReviewEditorOpenOutcome>;
  readonly phaseContextApi?: () => PhaseContextApi | null;
  /**
   * FR-R5-F19 (feature 278, contract decision-record-open.md) — opens a blocked row's `decisions.md`
   * read-only. Absent in a harness that builds no opener; the handler then answers `internal-error`.
   * The opener checks workspace trust itself, because this command is read-only and so passes no
   * router trust gate.
   */
  readonly openDecisionRecord?: (request: { readonly rowId: string }) => ReturnType<DecisionRecordOpener['open']>;
  readonly backendPingService?: Pick<BackendPingService, 'ping'>;
  /**
   * Feature 073 — existing session-scoped correlation id reused (not newly
   * minted) for the `metrics-view-opened` audit payload
   * (contracts/metrics-view-opened-event.md). Sourced from the same
   * `ownerId` already computed once at extension activation.
   */
  readonly sessionId?: string;
  /**
   * Feature 073 — tracks whether `metrics-view-opened` has already been
   * appended this session (first CMD_READ_METRICS dispatch only).
   * Constructed once in wireStage2() alongside sessionId so its lifetime
   * matches "session" per contracts/metrics-view-opened-event.md.
   */
  readonly metricsViewOpenedState?: { emitted: boolean };
}

export type AckPoster = (msg: CommandAckMessage) => Thenable<boolean> | Promise<boolean>;
