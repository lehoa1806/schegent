import type { PhaseRunner } from './phase-runner';
import { QueueMutationRejected, type WorkspaceStateStore } from '../state/workspace-state';
import { PostCutoverMementoWriteForbiddenError } from '../state/sqlite-operational-backing';
import type { QueueManager } from '../queue/queue-manager';
import type { SchegentStatusBar } from '../ui/status-bar';
import type { Notifier } from '../ui/notifications';
import type { SanitizedLogger } from '../lib/logger';
import type { WorkspaceLockManager } from '../state/lock';
import { RunSessionRegistry } from './run-session';
import { PhaseSequencer, nextOverridesAfterSkip } from './phase-sequencer';
import { RetryHandler } from './retry-handler';
import { resolveControlTarget } from './sole-run-resolver';
import {
  patchRunForResume,
  patchRunForResumeAdmission,
  shouldContinueConversation
} from './resume-pause-fields';
import { isTerminalRunStatus, type WorkflowRun } from '../state/workflow-run';
import type { RunActivityObservation } from '../monitor/activity-coalescer';
import { recordRunLiveness } from './run-liveness-recorder';
import type { FeatureRequest } from '../queue/feature-request';
import { DEFAULT_QUEUE_ID } from '../contracts/queue-identity';
import type { ClaudeCliMonitor } from '../monitor/claude-cli-monitor';
import type { HistoryStore } from '../state/history-store';
import { createHistoryRecorder, type HistoryRecorder } from '../services/history-recorder';
import { createFailureRecorder, type FailureRecorder } from '../services/failure-record/failure-record-service';
import { AutoDrainCoordinator } from '../services/auto-drain-coordinator';
import type { ExecutionLeasePort, QueueStartFailurePort } from '../services/auto-drain-coordinator';
import type { QueueFailurePolicy } from '../contracts/queue-failure-policy';
import { releaseExecutionLeaseForTerminalRun } from '../services/execution-lease-release';
import { ExecutionLeaseManager, hasHeldQueueClaim, releaseLeaseLogged } from '../state/execution-lease';
import { EMPTY_CATALOG, type PipelineCatalog } from '../config/pipeline-config';
import { reportUnexpectedStartFailure } from './unexpected-start-failure';
import { UncontainedConsentGate, driveUnderConsent } from './uncontained-consent-gate';
import type { ContainmentAcceptancePort, UncontainedConsentPort } from './uncontained-consent-gate';
import { DELAYED_RETRY_CAP } from '../contracts/retry-bounds';
import { BlockerNoticeLedger } from '../services/blocker-notice';
import { RunDriver } from '../services/run-driver';
import type { AuditLossFacts } from '../contracts/audit-integrity-condition';
import {
  BackoffHandOff,
  RetryCoordinator,
  type BackoffWakeup,
  type DeadlineTimer,
  type RateLimitHandler
} from '../services/retry-coordinator';
import type { AuditLogWriter } from '../audit/audit-log-writer';
import { cleanupSessionArtifacts } from '../services/session-cleanup/session-cleanup-service';
import { deleteTaskWithSessionCleanup, type SessionCleanupRunner, type TaskDeletionOptions, type TaskDeletionOutcome } from './task-deletion';
import { applyManualRetryOverride } from './manual-retry-override';
import type { BackendRunnerKind } from '../contracts/backend-kinds';
import { resolvePinnedRunnerKind } from '../config/pipeline-snapshot';
import { PhaseControlService, type MutationResult } from './phase-control-service';
import { WorkflowLifecycleAuditor } from './workflow-lifecycle-auditor';
import type { BackendAvailabilityProbe } from '../services/backend-capability-service';
import { changedRunFields, LIVE_RUN_STATUSES, type RawTranscriptMode } from '../state/workflow-run';
import { canCommitLiveTerminalAtomically, commitLiveTerminalTransitionAtomically, handlePersistTransitionRefusal, isOwnershipRefusal, type PersistTransitionTerminalPort } from '../services/terminal-transition-refusal';
import { handleClaimLost } from './lost-ownership-handler';
import { buildMutationPlan, mutationPlanIsApproved } from '../services/mutation-plan';
import type { MutationPlanSnapshot } from '../state/workflow-run';
import type { RunCheckpointService } from '../services/run-checkpoint-service';
import type { RunMutationLedger } from '../services/run-mutation-ledger';
import { WorkflowRunFactory } from '../services/workflow-run-factory';
import { announceUnattendedResume } from '../services/unattended-resume';
import { admitResumeRun, resumeGuardDeps, type ResumeGuardOptions } from '../services/resume-admission-guard';
import type { UnattendedWakeup } from '../services/unattended-eligibility';

export interface WorkflowControllerOptions extends ResumeGuardOptions {
  cliPath: string;
  cwd: string; resolveRunCwd?: (run: WorkflowRun) => Promise<string>;
  iterationCap: number;
  timeoutMs: number;
  /** FR-R3-075 — absolute per-invocation wall-clock bound; see extension.ts. */
  maxDurationMs?: number;
  inheritProcessEnv?: boolean;
  processEnvAllowlist?: readonly string[];
  skipProbing?: boolean;
  /** See `RunDriverOptions.requireProbe`: the extension sets it so an unwired probe fails closed. */
  requireProbe?: boolean;
  cliPathResolver?: (runnerKind: BackendRunnerKind) => string;
  defaultRunnerKind?: BackendRunnerKind;
  isAuditEvidenceAvailable?: () => boolean;
  getAuditLossFacts?: () => AuditLossFacts; // 250 BUG-001: the facts the fail-closed notice names
  getForceContinueOnRetryCap?: () => boolean; // `retry.forceContinueOnCap`: dynamic, never cached
  getMaxUnchangedComparisons?: () => number; // FR-R4-F17 `loop.maxUnchangedComparisons`: same terms
}

/** Re-exported so the seam keeps the import path its consumers already use. */
export type { SessionCleanupRunner } from './task-deletion';

export interface WorkflowControllerDeps {
  monitor?: Pick<ClaudeCliMonitor, 'onStart'> | null;
  historyStore?: Pick<HistoryStore, 'append'> | null;
  catalog?: PipelineCatalog;
  auditWriter?: Pick<AuditLogWriter, 'append'> | null;
  /** FR-R4-F02 (U5) — the retry coordinator's timer; absent, a real one. Tests inject their own. */
  deadlineTimer?: DeadlineTimer;
  /** Dynamic reader for `schegent.retry.maxAttempts`. Falls back to DELAYED_RETRY_CAP. */
  getRetryCap?: () => number;
  /** Read only when a run is created; the result is frozen on WorkflowRun. */
  getRawTranscriptMode?: () => RawTranscriptMode;
  /**
   * Feature 034 — optional session-cleanup runner. Defaults to
   * `cleanupSessionArtifacts` from `services/session-cleanup`.
   */
  sessionCleanup?: SessionCleanupRunner;
  /** Best-effort lifecycle hook used for inactive session-artifact retention. */
  onRunTerminal?: (run: WorkflowRun) => Promise<void>;
  /** Host-owned bounded executable probe reused by the guarded run start. */
  backendCapabilities?: BackendAvailabilityProbe;
  terminalTransitions?: PersistTransitionTerminalPort;
  requestGitApproval?: (plan: MutationPlanSnapshot) => Promise<boolean>;
  /** FR-R3-146 (FR-002) — asked once when a backend is refused for want of a grant. */
  requestUncontainedConsent?: UncontainedConsentPort;
  recordContainmentAcceptance?: ContainmentAcceptancePort; // FR-R6-F09 -- binds an accepted fingerprint, origin `consent`.
  checkpoints?: Pick<RunCheckpointService, 'checkpoint'>; provisionRunLane?: (rootExecutionId: string, aliasRunId?: string) => Promise<{ readonly laneId: string; readonly laneRootRef: string } | null>; resolveRunCwd?: (run: WorkflowRun) => Promise<string>; onRunLanePaused?: (laneId: string | undefined) => void; onRunLaneResumed?: (runId: string) => void;
  /**
   * FR-R3-004 — passed straight to the driver, which brackets every phase
   * dispatch with it so `checkpoints` can attribute a patch to one Run. Carried
   * beside `checkpoints` rather than folded into it because the two answer to
   * different lifetimes: one records continuously, the other only at a
   * Git-capable phase.
   */
  mutationLedger?: Pick<RunMutationLedger, 'observeBeforePhase' | 'observeAfterPhase'>;
  /**
   * Feature 092 (T051) — the per-queue execution lease the auto-drain claims at
   * step 6. Optional so the many tests that build a controller without one keep
   * working; absent, the controller mints a manager over the same store under
   * the same owner id as the workspace lock, which is exactly what
   * `extension.ts` passes in production.
   */
  executionLease?: ExecutionLeasePort;
  /** Feature 187 — the drain's report channel; see `QueueStartFailurePort`. */
  startFailures?: QueueStartFailurePort | null;
  /** Feature 195 (FR-001) — read per drain attempt, like `getForceContinueOnRetryCap`. Absent falls back to `'halt-on-failure'`. */
  getQueueFailurePolicyDefault?: () => QueueFailurePolicy;
  spendWatcher?: { readonly onRunResumed: (runId: string) => void };
}

export interface StartNewOptions { pipelineId?: string; }

// Feature 093 (T049a) — the admission contract lives in its own module; see
// `./run-admission` for why the drain waits for admission and not completion.
import { NOTHING_TO_DRIVE, NOT_RESUMED, NOT_RESUMED_INELIGIBLE, NOT_RESUMED_LEASE_DECLINED, type RunAdmission, type ResumeAdmission, type ResumeOptions } from './run-admission';

import { errorMessage } from '../lib/errors';

export type { RunAdmission, ResumeAdmission } from './run-admission';
export type { MutationResult } from './phase-control-service';

export class SchegentWorkflowController {
  private readonly monitor: Pick<ClaudeCliMonitor, 'onStart'> | null;
  private catalog: PipelineCatalog;
  private readonly getRetryCapFn: (() => number) | null;
  // Feature 034 — pluggable session-cleanup runner; defaults to the
  // production helper from services/session-cleanup. Tests inject a
  // mock to exercise the success / failure branches deterministically.
  private readonly sessionCleanup: SessionCleanupRunner;
  private readonly historyRecorder: HistoryRecorder;
  private readonly failureRecorder: FailureRecorder;
  /** Feature 092 (T132, FR-033a) — ends a terminal Run's execution lease. */
  private readonly releaseExecutionLeaseForRun: (run: WorkflowRun) => Promise<void>;
  private readonly executionLease: ExecutionLeasePort;
  /** FR-R4-F01 (C5 G15) — queues whose claim this window lost; `drainQueuedWork` reads it. */
  private readonly lostQueueIds = new Set<string>();
  /** FR-R4-F02 — the elapsed-deadline hand-off, bound late by `setBackoffElapsedHandler`. */
  private readonly backoffHandOff: BackoffHandOff;
  private readonly autoDrainCoordinator: AutoDrainCoordinator;
  private readonly retryCoordinator: RetryCoordinator;
  /**
   * Feature 093 (T042) — one driving context per *executing* queue, in place of
   * the single `runDriver` / `isContinueGate` pair a one-Run window needed. The
   * controller stays one per window: it constructs the `AutoDrainCoordinator`
   * below, and N controllers would mean N drain coordinators, which the
   * CLAUDE.md hard rule "Never add a second idle-pending enforcement site"
   * forbids outright.
   */
  private readonly sessions: RunSessionRegistry;
  private readonly phaseControlService: PhaseControlService;
  private readonly lifecycleAuditor: WorkflowLifecycleAuditor;
  private readonly terminalTransitions: WorkflowControllerDeps['terminalTransitions'];
  private readonly requestGitApproval: WorkflowControllerDeps['requestGitApproval'];
  private readonly spendWatcher: WorkflowControllerDeps['spendWatcher'];
  private readonly onRunLaneResumed: WorkflowControllerDeps['onRunLaneResumed'];
  /** FR-R3-146 — window-lived, because its bound is one grant per kind per window. */
  private readonly consent: UncontainedConsentGate;
  private readonly runFactory: WorkflowRunFactory;

  constructor(
    runner: PhaseRunner,
    private readonly store: WorkspaceStateStore,
    private readonly queue: QueueManager,
    private readonly statusBar: SchegentStatusBar,
    private readonly notifier: Notifier,
    private readonly logger: SanitizedLogger,
    // Feature 093 (T068b, FR-028) — a parameter, no longer a property. It is
    // read twice during construction (`lock.id` for the lease owner, the manager
    // for the driver deps) and never after. Keeping it a property would leave a
    // primacy handle reachable from every Run-scoped method, which is how the
    // two releases below got there.
    lock: WorkspaceLockManager,
    private readonly options: WorkflowControllerOptions,
    deps: WorkflowControllerDeps = {}
  ) {
    this.options = deps.resolveRunCwd !== undefined ? { ...options, resolveRunCwd: deps.resolveRunCwd } : options;
    this.monitor = deps.monitor ?? null;
    const auditWriter = deps.auditWriter ?? null;
    this.catalog = deps.catalog ?? EMPTY_CATALOG;
    this.getRetryCapFn = deps.getRetryCap ?? null;
    this.sessionCleanup = deps.sessionCleanup ?? cleanupSessionArtifacts;
    this.terminalTransitions = deps.terminalTransitions;
    this.requestGitApproval = deps.requestGitApproval;
    this.spendWatcher = deps.spendWatcher;
    this.onRunLaneResumed = deps.onRunLaneResumed;
    this.consent = new UncontainedConsentGate(deps.requestUncontainedConsent, (r) => logger.sanitize(r), deps.recordContainmentAcceptance);
    this.runFactory = new WorkflowRunFactory({
      getCatalog: () => this.catalog,
      ...(options.defaultRunnerKind !== undefined ? { defaultRunnerKind: options.defaultRunnerKind } : {}),
      ...(deps.getRawTranscriptMode !== undefined ? { getRawTranscriptMode: deps.getRawTranscriptMode } : {}),
      ...(deps.requestGitApproval !== undefined ? { requestGitApproval: deps.requestGitApproval } : {}),
      // FR-R3-008 (T373) — the same cap the driver enforces, frozen onto the Run
      // so the progress denominator cannot move under it. `options.iterationCap`
      // is read at activation and is not refreshed on configuration change, so a
      // Run created after a settings edit still freezes the value this host is
      // actually running with rather than one the operator has since typed.
      getIterationCap: () => options.iterationCap,
      workspaceRoot: options.cwd,
      logger, ...(deps.provisionRunLane !== undefined ? { provisionRunLane: deps.provisionRunLane } : {})
    });
    // Feature 103 (T031) — the deps literal this site and `createRunSafetyWiring` both spelled out now lives in `createHistoryRecorder`.
    this.historyRecorder = createHistoryRecorder({
      historyStore: deps.historyStore ?? null,
      logger,
      queue,
      store,
      workspaceRoot: options.cwd
    });
    this.failureRecorder = createFailureRecorder({ logger, queue, workspaceRoot: options.cwd });
    // Feature 092 (T132, FR-033a) — one manager, addressed by both ends of the
    // tenure: the drain claims at step 6, the terminal transition releases.
    const executionLease = deps.executionLease ?? new ExecutionLeaseManager(store, lock.id);
    // FR-R3-077 (T1038) — the commit points now REQUIRE a claim, and this is where
    // the store learns who can answer for one. Bound here rather than in the
    // constructor because the lease manager is resolved here, and bound
    // unconditionally so a window that composes a controller cannot end up with
    // fenced commit points and no source to fence them against.
    store.bindRunClaimSource(executionLease);
    // FR-R4-F01 (FR-003, C5 G15) — a lost claim stops THAT queue's driver and no
    // other. Not disposed: the lease manager holds the listener and shares this
    // controller's window lifetime, and the controller has no teardown path.
    executionLease.onClaimLost?.((queueId, reason) =>
      handleClaimLost(
        { cancelActive: (id) => this.cancelActive(id), logger, lostQueueIds: this.lostQueueIds },
        queueId,
        reason
      )
    );
    // FR-R3-070 (feature 152) — the resume seam claims through the same
    // manager the drain and the terminal release share, so a resumed Run's
    // lease is returned by the one existing release path.
    this.executionLease = executionLease;
    this.releaseExecutionLeaseForRun = (run) =>
      releaseExecutionLeaseForTerminalRun({ queue, store, executionLease, logger }, run);
    this.autoDrainCoordinator = new AutoDrainCoordinator({
      store,
      queue,
      executionLease,
      controller: this,
      // Same adapter shape `extension.ts` uses for the queue's lifecycle hook:
      // the writer's entry type is stricter than the port's, so the widening
      // happens once, here, at the seam.
      auditWriter: auditWriter ? { append: (e) => auditWriter.append(e as never) } : null,
      startFailures: deps.startFailures ?? null,
      failurePolicyDefault: {
        resolve: () => deps.getQueueFailurePolicyDefault?.() ?? 'halt-on-failure'
      },
      logger
    });
    this.backoffHandOff = new BackoffHandOff(logger, () => this.retryCoordinator.noteAdmissionOutcome());
    this.retryCoordinator = new RetryCoordinator({
      store,
      queue,
      statusBar,
      notifier,
      logger,
      createRetryHandler: (handlerDeps) => new RetryHandler(handlerDeps),
      ...(deps.deadlineTimer ? { timer: deps.deadlineTimer } : {}),
      onBackoffElapsed: (wakeup) => this.backoffHandOff.handOff(wakeup),
      auditWriter,
      getRetryCap: () => this.retryCap,
      persistTransition: (prev, next) => this.persistTransition(prev, next)
    });
    this.lifecycleAuditor = new WorkflowLifecycleAuditor(auditWriter, logger);
    // Feature 093 (T041-T043) — the driver moved from a field to a per-session
    // factory. Every dep below is unchanged and still shared by reference; what
    // is now per-queue is the driver instance itself, and with it the private
    // run-loop state its re-entrancy guard protects.
    // FR-R5-F19 (FR-001): the one exception is the first-blocker ledger. A failed Run's session ends and
    // its resume builds a new driver, so the ledger lives here, above every session, to keep "once per Run".
    const blockerNoticeLedger = new BlockerNoticeLedger();
    this.sessions = new RunSessionRegistry((isContinueGate) => new RunDriver({
      execution: {
        runner,
        sequencer: Object.assign(new PhaseSequencer(), { nextOverridesAfterSkip }),
        backendCapabilities: deps.backendCapabilities,
        monitor: this.monitor,
        retryCoordinator: this.retryCoordinator,
        isContinueGate,
        blockerNoticeLedger
      },
      persistence: {
        store,
        queue,
        historyRecorder: this.historyRecorder,
        failureRecords: this.failureRecorder,
        terminalTransitions: deps.terminalTransitions,
        persistTransition: (prev, next, opts) => this.persistTransition(prev, next, opts)
      },
      presentation: { statusBar, notifier },
      audit: {
        appendPhaseControlAudit: (eventType, run, payload) => this.lifecycleAuditor.appendPhaseControl(eventType, run, payload),
        appendRunnerProbeFailedAudit: (run, payload) => this.lifecycleAuditor.appendRunnerProbeFailed(run, payload),
        appendBreakpointAudit: (eventType, run, payload) => this.lifecycleAuditor.appendBreakpoint(eventType, run, payload),
        emitRunEndedBreakpointAudit: (run) => this.lifecycleAuditor.emitRunEndedBreakpoints(run),
        emitTaskLifecycleAudit: (eventType, run, payload) => this.lifecycleAuditor.emitTaskLifecycle(eventType, run, payload),
        emitOptionalPhaseFailureContinued: (run, payload) => this.lifecycleAuditor.emitOptionalPhaseFailureContinued(run, payload),
        emitRunSnapshotDeclined: (run, payload) => this.lifecycleAuditor.emitRunSnapshotDeclined(run, payload),
        emitOutputTargetRefusedAtDispatch: (run, payload) => this.lifecycleAuditor.emitOutputTargetRefusedAtDispatch(run, payload)
      },
      lifecycle: {
        scheduleAutoDrain: () => this.scheduleAutoDrain(),
        releaseExecutionLease: (run) => this.releaseExecutionLeaseForRun(run),
        onRunTerminal: deps.onRunTerminal,
        checkpoints: deps.checkpoints,
        mutationLedger: deps.mutationLedger
      },
      logger, lock, options: this.options
    }), (queueId) => store.getRun(queueId), (queueId) => store.runTenureOf(queueId).state === 'lost');
    this.phaseControlService = new PhaseControlService({
      store,
      queue,
      logger,
      retryCoordinator: this.retryCoordinator,
      getRetryCap: () => this.retryCap,
      // Feature 093 (T042) — the three session-scoped deps became queue-addressed
      // seams. Every call site in the service already had its `queueId` in hand,
      // so what changed is that the answer now comes from that queue's session
      // instead of from the window's one driver.
      isDriving: this.isDriving.bind(this), // bound, not re-wrapped — see the method below
      noteActivePhaseOverrideAbort: (queueId, runId, phaseId) =>
        this.sessions.peek(queueId)?.driver.noteActivePhaseOverrideAbort(runId, phaseId),
      armIsContinue: (queueId) => this.sessions.acquire(queueId).isContinueGate.arm(),
      cancelActive: (queueId) => this.cancelActive(queueId),
      resumeExisting: (queueId, customPrompt) => this.resumeExisting(queueId, customPrompt),
      onRunResumed: (runId) => { this.spendWatcher?.onRunResumed(runId); deps.onRunLaneResumed?.(runId); },
      auditor: {
        appendPhaseControl: (eventType, run, payload) =>
          this.lifecycleAuditor.appendPhaseControl(eventType, run, payload),
        emitTaskPaused: (run) => { deps.onRunLanePaused?.(run.laneId); return this.lifecycleAuditor.emitTaskLifecycle('task-execution-paused', run, {
            taskId: run.featureId,
            runId: run.id,
            pauseCause: 'operator-paused' as const
          }); },
        emitPhaseJumped: (run, phaseId) =>
          this.lifecycleAuditor.emitPhaseJumped(run, phaseId),
        appendBreakpoint: (eventType, run, payload) =>
          this.lifecycleAuditor.appendBreakpoint(eventType, run, payload)
      }
    });
  }

  /** FR-R4-F02 (TA5, U5 G17) — where an elapsed delayed-retry deadline goes; bound late. */
  public setBackoffElapsedHandler(handler: (wakeup: BackoffWakeup) => unknown): void {
    this.backoffHandOff.bind(handler);
  }

  /** True while `queueId`'s delayed-retry backoff has not yet elapsed. */
  public hasPendingDelayedRetry(queueId: string): boolean { return this.retryCoordinator.hasPendingDelayedRetry(queueId); }

  /**
   * BUG-006 — late injection point. `GuardedRunService` is constructed
   * after the controller in `extension.activate()`. Wiring it here enables
   * the retry-handler's rate-limit-family → scheduled-restore branch.
   */
  public setGuardedRunService(
    service: Parameters<RetryCoordinator['setGuardedRunService']>[0]
  ): void {
    this.retryCoordinator.setGuardedRunService(service);
  }

  /**
   * Dynamic retry cap — reads `schegent.retry.maxAttempts` via the injected
   * callback, falling back to the compile-time DELAYED_RETRY_CAP constant.
   */
  private get retryCap(): number {
    const configured = this.getRetryCapFn?.() ?? DELAYED_RETRY_CAP;
    return Math.max(1, Math.min(DELAYED_RETRY_CAP, Math.trunc(configured)));
  }

  /**
   * Feature 092 (T051) — addressed. An operator restart names the queue it
   * restarted; the default keeps every pre-092 caller pointing at the default
   * queue, which is the only queue those callers ever had.
   */
  public async drainQueuedWork(queueId: string = DEFAULT_QUEUE_ID): Promise<void> {
    // FR-R4-F01 (C5 G15) — no start on a queue whose claim is lost while its old
    // driver is still being stopped. Only `tryAcquire` leaves that state.
    if (this.lostQueueIds.has(queueId)) {
      if (this.executionLease.tenureOf?.(queueId).state === 'lost') return;
      this.lostQueueIds.delete(queueId);
    }
    await this.autoDrainCoordinator.drainIfIdle(queueId);
  }

  /**
   * Feature 093 (T049a) — resolve once every auto-drained Run has terminated.
   *
   * `drainQueuedWork` above used to answer this by accident: it awaited the
   * whole Run, so its resolution meant both "the queue was offered work" and
   * "that work is over". Those are two moments now, and this is the second one.
   * It is a separate call precisely so the drain's own callers do not
   * accidentally re-serialize the sweep by awaiting it.
   */
  public async drainedRunsSettled(): Promise<void> {
    await this.autoDrainCoordinator.settled();
  }

  /** FR-R3-205 — stop the auto-drain starting work; `AutoDrainCoordinator.close()` says why. */
  public closeAutoDrain(): void { this.autoDrainCoordinator.close(); }

  public setRateLimitHandler(handler: RateLimitHandler): void {
    this.retryCoordinator.setRateLimitHandler(handler);
  }

  public setCatalog(catalog: PipelineCatalog): void {
    this.catalog = catalog;
  }

  public getCatalog(): PipelineCatalog {
    return this.catalog;
  }

  /**
   * Feature 093 (T042) — window-scoped: is *any* session driving? The C-4 aggregate shape SC-012
   * exempts, and what its one consumer means: workspace-wide Clean All's probe. Addressed sibling:
   * `isDriving` below (FR-R3-150 T1620); `runner-ack-shared.ts` says why neither substitutes.
   */
  public get running(): boolean {
    return this.sessions.all().some((session) => session.driver.running);
  }

  /**
   * Feature 093 (T072, FR-014, RS-1) — the number of live Runs this window
   * holds, which is the count the concurrency cap bounds.
   *
   * Deliberately not `running` above. `running` asks whether any driver is
   * *currently executing a phase* and goes false the moment every Run is
   * paused; this asks how many Runs this window owns, and a paused Run still
   * owns its queue, its lease, and its slot (FR-014a). Conflating them would
   * make a resume refusable once the cap refilled behind it.
   */
  public get liveRunCount(): number {
    return this.sessions.size;
  }

  /**
   * Cancel one queue's Run, or every Run in the window when no queue is named.
   *
   * Feature 093 (T042) — the unaddressed form is deliberate, not a leftover
   * ambient read: `clear-all.ts` and the queue manager's `CleanAllRunnerAckProbe`
   * mean "stop everything in this window", and with one session it is identical
   * to the pre-feature behavior. Callers that mean one Run — `cancel.ts`,
   * `deleteTask`, the phase controls — name their queue.
   */
  public cancelActive(queueId?: string): void {
    const targets = queueId === undefined ? this.sessions.all() : [this.sessions.peek(queueId)];
    for (const session of targets) session?.driver.cancelActive();
  }

  public isDriving(queueId: string): boolean { return this.sessions.peek(queueId)?.driver.running === true; } // FR-R3-150 (T1620) — see queue-runner-ack.ts

  public cancelPendingRetry(queueId: string): void { this.retryCoordinator.cancelPendingTimer(queueId); } // Addressed: never another queue's countdown.

  /**
   * FR-R3-103 (FR-046, FR-047) — this window lost the execution fence, so every child it is
   * holding is terminated.
   *
   * EVERY session, unconditionally, and no queue argument. Supersession is a WINDOW-level
   * fact: the fence is per workspace, so losing it means none of this window's Runs may keep
   * writing the tree. A per-queue variant would invite a caller to terminate one Run and leave
   * its siblings unfenced, which is the state this closes.
   *
   * It does NOT release the primacy lease and it does not end any Run. `AGENTS.md`: no
   * Run-scoped path releases primacy, and a superseded window may be primary again within one
   * heartbeat. What is terminated is the invocation; the Run's own state machine decides what
   * that means, exactly as it does for an operator cancel.
   */
  public abortOnSupersession(): void {
    for (const session of this.sessions.all()) session.driver.abortOnSupersession();
  }

  public async startNew(
    feature: FeatureRequest,
    featureDir: string | null,
    options: StartNewOptions = {}
  ): Promise<void> {
    await (await this.admitNew(feature, featureDir, options)).completed;
  }

  /**
   * Feature 093 (T049a) — admit a Run and hand back the promise of its
   * execution instead of awaiting it here.
   *
   * `startNew` above resolves when the Run *finishes*, which is what every
   * caller meaning "run this and tell me when it is done" already depends on,
   * and it is preserved byte for byte by delegating. The drain means something
   * else: it promotes a queue and moves on to the next one. A drain that awaited
   * the Run would offer work to exactly one queue per sweep and leave the rest
   * waiting for that Run to terminate — which is the serialization this feature
   * exists to remove, surviving inside the sweep after step 4b is deleted, where
   * no test for the deleted gate would find it.
   *
   * The seam is `markInFlight`, not the spawn. Once the Task is in flight the
   * queue's capacity, the workspace's in-flight count and `sessions.size` all
   * see the new Run, so the rest of a sweep evaluates its gates against current
   * counts rather than against a Run it cannot yet observe. Everything before
   * that point is admission, and a failure there is a Run that never came into
   * existence — precisely the case CLAUDE.md's lease rule assigns to the drain's
   * step 7 release rather than to `releaseExecutionLeaseForRun()`.
   */
  public async admitNew(
    feature: FeatureRequest,
    featureDir: string | null,
    options: StartNewOptions = {}
  ): Promise<RunAdmission> {
    this.logger.info(`Workflow operation triggered: startNew`, { featureId: feature.id, featureDir, options });
    let admittedRun: WorkflowRun | null = null;
    try {
      // Feature 098 (T026, US3, FR-033b) — no guard here, because that would be a
      // second refusal site. `''` is not nullish, so an empty catalog's empty
      // `defaultPipelineId` reaches `create()` and is refused there, `admittedRun` left null.
      const run = await this.runFactory.create(feature, featureDir,
        options.pipelineId ?? feature.pipelineId ?? this.catalog.defaultPipelineId
      );
      // Feature 093 (T023) — pattern B: resolve queue through the single task resolver;
      // FR-R7-01 persists the Run and marks the Task in-flight in one atomic commit.
      const queueId = this.queue.queueIdForTask(feature.id);
      await this.queue.admitRun(feature.id, run);
      admittedRun = run;
      // FR-R3-146 (FR-002) — `guardedDrive` keeps covering post-admission drive errors.
      return { completed: this.guardedDrive(queueId, run, feature) };
    } catch (err) {
      if ((err instanceof QueueMutationRejected && err.reason === 'durable-store-unavailable') || err instanceof PostCutoverMementoWriteForbiddenError) {
        const reason = err instanceof PostCutoverMementoWriteForbiddenError ? err.code : err.reason;
        this.logger.warn(`admitNew declined before commit (${reason}); leaving queue state intact`, { featureId: feature.id, reason });
        return { completed: Promise.resolve(), refusal: 'durable-store-unavailable', refusalMessage: err.message };
      }
      if (isOwnershipRefusal(err) || (err instanceof QueueMutationRejected && err.reason === 'in-flight-ownership-conflict')) {
        this.logger.warn(`admitNew declined before commit (${err.reason}); leaving queue state intact`, { featureId: feature.id, reason: err.reason });
      } else {
        await this.handleUnexpectedStartFailure(feature, admittedRun, feature.description, err);
      }
      return NOTHING_TO_DRIVE;
    }
  }

  /**
   * Feature 093 (T042/T044) — drive a queue's Run on that queue's session and
   * dispose the session iff the Run ended.
   *
   * The disposal decision sits here, after `drive()` returns, rather than inside
   * `persistTransition`: the driver is still doing terminal bookkeeping when it
   * writes the terminal record, and tearing its session down mid-write would
   * flip `controller.running` to false while the Run is still finishing. The
   * `finally` covers the throwing path too — a Run that dies takes its own
   * session with it and no sibling's (RS-5).
   *
   * `disposeIfEnded` is the whole RS-3/RS-4 rule; a paused Run leaves this
   * method with its session, its lease, and its cap slot intact.
   */
  private async driveSession(
    queueId: string,
    run: WorkflowRun,
    description: string
  ): Promise<void> {
    try {
      await this.sessions.acquire(queueId).driver.drive(run, description);
    } finally {
      this.sessions.disposeIfEnded(queueId);
    }
  }

  /**
   * FR-R3-119 — the acting half lives in `unexpected-start-failure.ts`; this is
   * the binding. Thirteen collaborators wide because the work is composition,
   * not calculation, and the width is what the function actually touches.
   */
  private handleUnexpectedStartFailure(
    feature: FeatureRequest,
    startedRun: WorkflowRun | null,
    description: string,
    err: unknown
  ): Promise<void> {
    return reportUnexpectedStartFailure(
      {
        logger: this.logger,
        store: this.store,
        queue: this.queue,
        statusBar: this.statusBar,
        notifier: this.notifier,
        historyRecorder: this.historyRecorder,
        failureRecords: this.failureRecorder,
        lifecycleAuditor: this.lifecycleAuditor,
        terminalTransitions: this.terminalTransitions,
        sessions: this.sessions,
        persist: (prev, next, opts) => this.persistTransition(prev, next, opts),
        releaseExecutionLeaseForRun: (run) => this.releaseExecutionLeaseForRun(run),
        scheduleAutoDrain: () => this.scheduleAutoDrain()
      },
      { feature, startedRun, description, err }
    );
  }

  /**
   * Feature 092 (T052) — a terminating Run frees a slot under the workspace
   * ceiling, and that slot belongs to whichever queue the round-robin cursor
   * reaches next, not to the queue that just finished. So the post-terminal
   * drain sweeps the registry rather than re-draining one queue.
   */
  public scheduleAutoDrain(): void {
    void this.autoDrainCoordinator.drainAll().catch((err) =>
      this.logger.warn(`auto-drain failed: ${errorMessage(err)}`)
    );
  }

  /**
   * Resumes the currently persisted run if it is in a legal resumable state
   * (paused, pending-retry, or failed/bugfix-terminal).
   */
  public async resumeExisting(queueId: string, customPrompt?: string): Promise<boolean> {
    const admission = await this.admitResume(queueId, { customPrompt });
    await admission.completed;
    return admission.resumed;
  }

  /**
   * Feature 093 (T049a) — the resume half of the admission seam, on the same
   * terms as `admitNew`. `resumed` is decidable at admission because every
   * refusal in `resumeExistingOnQueue` returns before `markInFlight`, so the
   * drain still learns whether to fall through to a fresh start without waiting
   * for the resumed Run to finish.
   */
  public async admitResume(queueId: string, options: ResumeOptions = {}): Promise<ResumeAdmission> {
    let admission: ResumeAdmission = NOT_RESUMED;
    try {
      admission = await this.resumeExistingOnQueue(queueId, options);
      // An unattended resume is announced once it is admitted, here, whichever path asked for it.
      if (admission.resumed && options.unattended !== undefined) {
        announceUnattendedResume(queueId, { store: this.store, notifier: this.notifier, logger: this.logger });
      }
      return admission;
    } finally {
      // Feature 093 (T044) — every early return below leaves without driving,
      // and an entry point may already have armed this queue's gate (which
      // creates the session). Without this the refused resume would strand a
      // session holding a cap slot for a Run that never started.
      //
      // Code-review finding — scoped to the refusal, and disarming first.
      //
      //   - SCOPED, because it also ran on the admitted path, where the drive is
      //     only just scheduled: `guardedDrive` returns a promise and the driver
      //     has not flipped `running` yet, so for a Run whose persisted status
      //     is terminal (a `failed` Run being retried is admitted here — only
      //     `completed`/`canceled` are refused) this disposed the session of the
      //     Run it had just admitted, taking the armed gate with it.
      //   - DISARMING FIRST, because disposal was the only thing clearing a
      //     stale arm, and it does not fire on the common refusal: a `paused`
      //     Run is non-terminal, so a declined consent left the bit set and the
      //     queue's next drive — possibly a brand-new Task from `admitNew` —
      //     consumed a `true` armed for a different conversation entirely.
      //     `disposeIfEnded` now refuses an armed session outright, so saying
      //     "this continuation is spent" here is also what keeps the cap slot
      //     from being stranded by the refusal.
      if (!admission.resumed) {
        this.sessions.peek(queueId)?.isContinueGate.disarm();
        this.sessions.disposeIfEnded(queueId);
      }
    }
  }

  private async resumeExistingOnQueue(
    queueId: string,
    { customPrompt, unattended }: ResumeOptions
  ): Promise<ResumeAdmission> {
    this.logger.info(`Workflow operation triggered: resumeExisting`);
    const run = await admitResumeRun(resumeGuardDeps({ store: this.store, coordinator: this.autoDrainCoordinator, auditor: this.lifecycleAuditor, notifier: this.notifier, options: this.options, isDriving: (id) => this.isDriving(id), unattended }), queueId); // FR-R4-F06 (P7)
    if ('resumed' in run) return run;

    // FR-R4-F01 (FR-008) — both resume writes are PATCHES of the Run as it is inside the chain.
    const prompted = customPrompt
      ? await patchRunForResume(this.store, queueId, run, 'resume-prompt', () => ({ resumePrompt: customPrompt }))
      : run;
    if (prompted === null) return NOT_RESUMED;

    const feature = this.queue.findById(run.featureId);
    if (!feature) {
      this.logger.warn(`resume: feature ${run.featureId} no longer in queue`);
      return NOT_RESUMED;
    }
    // Feature 032 — derive the continuation hint at resume entry, BEFORE the
    // `clearedPauseFieldsOnResume` spread below erases what it reads. Both
    // per-cause rules live in `resume-pause-fields.ts`. The explicit
    // `isContinueGate` (armed by `resumeActivePhase` / `retryPhaseNow`) takes
    // effect downstream in `RunDriver.drive()` regardless of what we derive.
    if (shouldContinueConversation(run)) {
      this.sessions.acquire(queueId).isContinueGate.arm();
    }
    const defaultRunnerKind = resolvePinnedRunnerKind(
      run.defaultRunnerKind, run.lastCliSessionRunnerKind, this.options.defaultRunnerKind
    );
    // Feature 098 (T026, US3, FR-025) — a pre-009 Run has no `pipeline` snapshot,
    // and this synthesized the built-in one: the Run resumed a sequence the host
    // chose rather than the one it started, recorded only as an `info` line. With
    // no built-in layer to synthesize from, and a pre-release product with no
    // installed base to migrate, the resume is refused instead and the operator
    // re-launches from an imported definition.
    const pipeline = run.pipeline;
    if (!pipeline) {
      this.logger.warn(
        `resume: run ${run.id} carries no pipeline snapshot; refusing rather than substituting one`
      );
      return NOT_RESUMED;
    }
    // FR-R3-001 — a composed Run that was already in flight when this feature
    // landed carries no `envelope`, because the field did not exist when it was
    // created. `resolveRunOutputs` reads the envelope and nothing else, so
    // without this the operator's declared targets would be probed not at all
    // and the Run would record no outputs — the silent semantic loss this
    // feature exists to remove, reintroduced at exactly one seam.
    //
    // `feature.runPlan` is not a second source: it is the same envelope
    // `validateRunRequest()` froze for this Run, aliased rather than rebuilt.
    // Nothing under `src/` writes `runPlan` after enqueue, so the row cannot have
    // drifted from what the Run was created against. It is guarded on the field's
    // absence, so a Run created after this feature never reaches the right-hand
    // side and the execution path is still the only reader of the envelope.
    const envelope = run.envelope ?? feature.runPlan;
    if (!run.envelope && envelope) {
      this.logger.info(`workflow-run.envelope-backfilled runId=${run.id}`);
    }
    const mutationPlan = run.mutationPlan ?? buildMutationPlan(pipeline);
    let gitApprovalReceipt = run.gitApprovalReceipt;
    if (
      mutationPlan.gitCapablePhaseIds.length > 0 &&
      !mutationPlanIsApproved(mutationPlan, gitApprovalReceipt)
    ) {
      const approved = await (this.requestGitApproval?.(mutationPlan) ?? Promise.resolve(true));
      if (!approved) return NOT_RESUMED;
      gitApprovalReceipt = {
        approvedAt: Date.now(),
        planFingerprint: mutationPlan.fingerprint,
        approvedPhaseIds: mutationPlan.gitCapablePhaseIds
      };
    }
    // FR-R3-070 — the resume path claims its queue's execution lease the way
    // the drain's step 6 does, so activation ordering is defence in depth
    // rather than the only defence. `tryAcquire` admits unclaimed, already-
    // ours, and stale, so a drain-covered or paused resume re-affirms rather
    // than double-claims; the terminal transition releases as it always did.
    const wasAlreadyHeld = hasHeldQueueClaim(this.executionLease, queueId);
    if (!(await this.executionLease.tryAcquire(queueId)).acquired) {
      this.logger.warn(`resume: queue ${queueId} execution lease held by another window; declining`);
      return NOT_RESUMED_LEASE_DECLINED;
    }
    let admitted = false;
    let hasLeaseFailed = false;
    try {
      if (this.executionLease.hasLease && !(await this.executionLease.hasLease(queueId))) {
        hasLeaseFailed = true;
        this.logger.warn(`resume: execution lease for queue ${queueId} could not be verified; declining`);
        return NOT_RESUMED_LEASE_DECLINED;
      }
      // FR-R4-F02 (contract U3 G9) — unattended wakeup recheck inside the lease (`patchRunForResumeAdmission`).
      const next = await patchRunForResumeAdmission(
        this.store, queueId, run, { pipeline, defaultRunnerKind, mutationPlan, envelope, gitApprovalReceipt }, unattended, this.retryCap
      );
      if (next === 'ineligible') return NOT_RESUMED_INELIGIBLE;
      if (next === null) return NOT_RESUMED;
      this.spendWatcher?.onRunResumed(next.id);
      this.onRunLaneResumed?.(next.id);
      await this.queue.markInFlight(feature.id, next.id, true);
      admitted = true;
      // Admitted. `driveSession` carries its own `finally` disposal (T049a; FR-R3-146 FR-002/005).
      return { resumed: true, completed: this.guardedDrive(queueId, next, feature) };
    } finally {
      // 152 BUG-002 (FR-006, SC-012) — roll back newly acquired lease on refusal/throw; keep
      // pre-existing held lease intact for a still-paused Run (`092` BUG-003, `240` U3 G10, Rule 4).
      if (!admitted && (hasLeaseFailed || !wasAlreadyHeld)) await releaseLeaseLogged(this.executionLease, queueId, this.logger);
    }
  }

  /** FR-R4-F02 (TA4) — whether this window holds a session, and so a slot, for `queueId`. */
  public holdsSession(queueId: string): boolean { return this.sessions.peek(queueId) !== null; }

  /** FR-R4-F02 (contract U4) — an unattended resume, through the coordinator's one capacity method. */
  public admitUnattended(queueId: string, wakeup: UnattendedWakeup): ReturnType<AutoDrainCoordinator['admitUnattended']> {
    return this.autoDrainCoordinator.admitUnattended(queueId, wakeup);
  }

  /** FR-R4-F02 — `listener` runs when each drain sweep ends; refused wakeups are retried there. */
  public onDrainSweepEnd(listener: () => Promise<void>): void { this.autoDrainCoordinator.onSweepEnd(listener); }

  /** Both admissions drive through here; the reasoning is at `driveUnderConsent`. */
  private guardedDrive(queueId: string, run: WorkflowRun, feature: FeatureRequest): Promise<void> {
    const report = (failure: unknown): Promise<void> =>
      this.handleUnexpectedStartFailure(feature, run, feature.description, failure);
    const drive = (): Promise<void> => this.driveSession(queueId, run, feature.description);
    return driveUnderConsent(this.consent, drive, report);
  }

  /**
   * FR-R3-008 (T377) — persist a coalesced liveness observation. The rule lives
   * in `recordRunLiveness`, which is where its four guards are recorded; this is
   * the seam the monitor's late-bound recorder is bound to, and it exists because
   * the store is a private field of this class.
   */
  public recordRunActivity(observation: RunActivityObservation): void {
    recordRunLiveness({ store: this.store, logger: this.logger }, observation);
  }

  /**
   * Feature 093 (T035/T036) — resolve the queue a phase control acts on, then
   * delegate. The resolution rule lives in `resolveControlTarget`; see there for
   * why an unaddressed control refuses rather than picks a queue. This folds the
   * resolve-or-refuse preamble the eight controls below would otherwise repeat
   * verbatim, which is how they are kept from drifting apart one at a time.
   */
  private async control(
    queueId: string | undefined,
    act: (queueId: string) => Promise<MutationResult>
  ): Promise<MutationResult> {
    const target = resolveControlTarget(queueId, this.store.getRunMap());
    return target.ok ? act(target.queueId) : target;
  }

  public async pauseActivePhase(queueId?: string): Promise<MutationResult> {
    return this.control(queueId, (q) => this.phaseControlService.pauseActivePhase(q));
  }

  public async resumeActivePhase(
    customPrompt?: string,
    queueId?: string
  ): Promise<MutationResult> {
    return this.control(queueId, (q) =>
      this.phaseControlService.resumeActivePhase(q, customPrompt)
    );
  }

  public async restartActivePhase(queueId?: string): Promise<MutationResult> {
    return this.control(queueId, (q) => this.phaseControlService.restartActivePhase(q));
  }

  public async skipPhase(runId: string, phaseId: string, queueId?: string): Promise<MutationResult> {
    return this.control(queueId, (q) => this.phaseControlService.skipPhase(q, runId, phaseId));
  }

  public async disablePhase(phaseId: string, queueId?: string): Promise<MutationResult> {
    return this.control(queueId, (q) => this.phaseControlService.disablePhase(q, phaseId));
  }

  public async enablePhase(phaseId: string, queueId?: string): Promise<MutationResult> {
    return this.control(queueId, (q) => this.phaseControlService.enablePhase(q, phaseId));
  }

  public async setPhaseBreakpoint(
    runId: string,
    phaseId: string,
    queueId?: string
  ): Promise<MutationResult> {
    return this.control(queueId, (q) =>
      this.phaseControlService.setPhaseBreakpoint(q, runId, phaseId)
    );
  }

  public async clearPhaseBreakpoint(
    runId: string,
    phaseId: string,
    queueId?: string
  ): Promise<MutationResult> {
    return this.control(queueId, (q) =>
      this.phaseControlService.clearPhaseBreakpoint(q, runId, phaseId)
    );
  }
  /**
   * The ordering constraints and their reasoning live in `task-deletion.ts`.
   * `cancelActive` is one of this class's own methods and the lease release a
   * bound field, so both are handed over as seams.
   */
  public async deleteTask(taskId: string, options?: TaskDeletionOptions): Promise<TaskDeletionOutcome> {
    return deleteTaskWithSessionCleanup({
      logger: this.logger,
      queue: this.queue,
      store: this.store,
      cancelActive: (queueId) => this.cancelActive(queueId),
      releaseExecutionLeaseForRun: this.releaseExecutionLeaseForRun,
      sessionCleanup: this.sessionCleanup,
      workspaceRoot: this.options.cwd
    }, taskId, options);
  }

  public async removeTaskPhase(
    taskId: string,
    phaseId: string
  ): Promise<MutationResult & { priorPhaseState?: string; runId?: string }> {
    // Feature 093 (T036) — no `resolveControlQueue` fallback here: this control
    // already names its target by Task, so the queue is derived rather than
    // inferred, and the ambiguity the helper guards against cannot arise.
    //
    // Feature 201 (FR-019, FR-020, FR-039) — the STRICT resolver, and the first
    // check of the deletion path: `queueIdForTask` guesses `DEFAULT_QUEUE_ID`
    // for an id naming no request row, so the service described the queue an
    // unknown Task landed on instead of the Task. Why the existence check can
    // only live here: `tests/unit/controller/remove-task-phase-refusals.test.ts`.
    const queueId = this.queue.queueIdForExistingTask(taskId);
    if (queueId === null) return { ok: false, reason: 'unknown-task-id' };
    return this.phaseControlService.removeTaskPhase(queueId, taskId, phaseId);
  }
  /** The transaction and its reasoning live in `manual-retry-override.ts`. */
  public async retryPhaseNow(queueId?: string): Promise<MutationResult> {
    return applyManualRetryOverride(
      {
        logger: this.logger,
        store: this.store,
        queue: this.queue,
        sessions: this.sessions,
        retryCoordinator: this.retryCoordinator,
        resumeExisting: (q) => this.resumeExisting(q)
      },
      queueId
    );
  }

  /**
   * Feature 011 — restart handshake. Called from `extension.activate()`
   * right after `store.initialize()`. If the persisted run has a pending
   * retry timestamp, re-arm the watchdog (or resume immediately if the
   * deadline has already passed). Per contracts/delayed-retry.md §Restart
   * handshake (FR-013).
   */
  public async resumeExistingFromActivation(): Promise<void> {
    // Feature 093 (T036/T039) — activation is the C-4 aggregate case: it is not
    // resuming "the" Run, it is re-arming every Run the workspace persisted, and
    // after a crash mid-concurrency there can be several. Each is then addressed
    // by its own queue. With one entry this is the previous behavior exactly.
    await this.retryCoordinator.resumeAllFromActivation(this.store.getRunMap());
  }

  // Feature 034 Item 047 — rate-limit family + cause normalization +
  // dynamic-backoff computation live in
  // src/controller/rate-limit-backoff.ts. The controller delegates via
  // module-level `toDelayedRetryCause` / `backoffForCause` imports so the
  // dynamic-backoff math is unit-testable in isolation. Semantics
  // (027 FR-009..016) preserved byte-for-byte; CLAUDE.md hard rule
  // "dynamic backoff trusts parsed resetsAtMs; DELAYED_RETRY_CAP bounds
  // attempts" remains in force.

  // Feature 013 T097 / 034 Item 047 — retry/watchdog/rate-limit orchestration
  // is owned by RetryCoordinator, which delegates phase retry state-machine
  // work to src/controller/retry-handler.ts. State-shape, audit-payload, and
  // CLAUDE.md hard-rule semantics (pause-cause pair invariant, pre-buffer
  // resetsAtMs in audit, DELAYED_RETRY_CAP bounds attempts) preserved.

  private async persistTransition(prev: WorkflowRun, next: WorkflowRun, options?: { readonly description?: string | undefined; readonly skipHistory?: boolean | undefined }): Promise<WorkflowRun> {
    // Feature 093 (T036) — pattern C-2: the driver's write funnel resolves its
    // queue from the Run it is persisting, so a transition can no longer land on
    // a sibling's record. Code-review finding — resolved from the RUN first, and
    // never from `queueIdForTask`, whose own docstring says why: it "falls back to
    // the reserved queue when the Task row is gone", which is safe for a mutation
    // that then finds nothing but not for a write. The Task row IS gone here on a
    // live path (`QueueManager.clearQueue` empties `requests` BEFORE it cancels the
    // driver), and a fallback to the default queue stamped a foreign, terminal Run
    // over whatever it held in flight. Order: the Run's own record (run ids are
    // `randomUUID()`, so `findRunById` matches at most one queue), then the Task row
    // if it still exists, then nothing.
    const located = this.store.findRunById(next.id);
    const queueId = located?.queueId ?? this.queue.queueIdForExistingTask(next.featureId);
    const description = isTerminalRunStatus(next.status) ? (options?.description ?? this.store.getRequest(next.featureId)?.description ?? next.featureId) : undefined;
    const createdAt = await this.terminalTransitions?.begin(next, description);
    if (queueId === null) return next;
    if (isTerminalRunStatus(next.status) && canCommitLiveTerminalAtomically(this.store, this.queue, this.historyRecorder, this.terminalTransitions)) {
      return commitLiveTerminalTransitionAtomically({ store: this.store, queue: this.queue, historyRecorder: this.historyRecorder, terminalTransitions: this.terminalTransitions, allowedLiveStatuses: LIVE_RUN_STATUSES }, prev, next, queueId, createdAt, description ?? next.featureId, options?.skipHistory);
    }
    try {
      // FR-R4-F01 (research R3 #3) — the driver still builds the whole `next` Run, and the
      // store applies to the CURRENT Run only the keys it changed, inside the `KEYS.run`
      // chain. This replaces a merge of `phaseOverrides` and `phaseBreakpoints` from a read
      // taken OUTSIDE the chain (hard rule 58), and a Run that was replaced while the
      // driver was mid-flight (`deleteTask` cancels and the drain starts the next Task) is
      // refused `stale-run-id` instead of being written over.
      return await this.store.updateRun(
        queueId,
        {
          runId: next.id,
          allowedStatuses: LIVE_RUN_STATUSES,
          label: 'driver-transition',
          patch: () => changedRunFields(prev, next)
        },
        this.store.runCommitClaim(queueId)
      );
    } catch (error) {
      return handlePersistTransitionRefusal({ store: this.store, terminalTransitions: this.terminalTransitions }, error, next, createdAt, queueId);
    }
  }
}
