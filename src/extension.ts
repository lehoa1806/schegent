import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import { UnsupportedStateSchemaVersionError, WorkspaceStateStore } from './state/workspace-state';
import { createSwitchableOperationalMemento } from './state/sqlite-operational-backing';
import { disposeCutoverStore, getOperationalMementoForStore, initializeStoreForActivation, registerOperationalMementoForStore, resetCutoverStage2 } from './activation/sqlite-cutover-wiring';
import { resetMultiRootWarningState } from './state/multi-root-warning';
import { getCanonicalWorkspaceRoot, disposeWorkspaceFolderPicker } from './host-services/workspace-folder-picker';
import { resolveCliPath } from './config/cli-path-accessor';
import { SchegentWorkflowController } from './controller/workflow-controller';
import { SanitizedLogger } from './lib/logger';
import { describeFailure } from './lib/errors';
import { formatActivationBuildStamp } from './lib/build-identity';
import { singleFlight } from './lib/single-flight';
import { createRuntimeEvidenceWiring, type RuntimeEvidenceWiring } from './activation/backend-wiring';
import { registerStage2Ui } from './activation/ui-wiring';
import { registerGuardedCommand } from './activation/guarded-command-registration';
import { Notifier } from './ui/notifications';
import { SchegentOutputChannel } from './ui/output-channel';
import { runReset, type ResetHost, type ResetStageSupport } from './commands/reset';
import { createResetStageSupport } from './commands/reset-wiring';
import { readAuditLossFacts } from './commands/reset-audit-checkpoint';
import { StateProjector } from './ui/sidebar/state-projector';
import { SidebarViewProvider } from './ui/sidebar/sidebar-view-provider';
import { PlaceholderProjector, type PlaceholderReason } from './ui/sidebar/placeholder-projector';
import { GuardedRunService } from './services/guarded-run-service';
import { createWorkflowLeafEnd } from './controller/workflow-leaf-end';
import { createWorkflowQueueWake } from './services/workflow-execution/workflow-leaf-control';
import { createSidebarRouter } from './activation/sidebar-router-wiring';
import { wireBackendExecution } from './activation/backend-execution-wiring';
import { resolveWorkspaceSettings } from './activation/workspace-settings';
import { openWorkspaceSession } from './activation/workspace-session';
import { wireScheduledWork } from './activation/scheduled-work-wiring';
import { wireEvidence } from './activation/evidence-wiring';
import { wireLivePicture } from './activation/live-picture-wiring';
import { wirePhaseExecution } from './activation/phase-execution-wiring';
import { createStage2Producers, type Stage2Producers } from './activation/stage2-producers';
import { wireTrustGrant } from './activation/trust-grant-wiring';
import { wirePrimacyGain } from './activation/primacy-gain-wiring';
import { wireEvidenceMaintenance } from './activation/evidence-maintenance-wiring';
import { createStage2ConstructionTracker, closeStage2Resources } from './activation/stage2-teardown';
import { pauseQueuesAtLifecycleBoundary } from './activation/queue-lifecycle-boundary';
import {
  readForceContinueOnRetryCap,
  readMaxUnchangedComparisons,
  readQueueFailurePolicyDefault,
  readRetryCap,
  readRawTranscriptMode, readInvalidSpendCapSetting
} from './activation/uncached-settings-accessors';

/**
 * FR-R3-136 (FR-005) — the one live read of Workspace Trust in this file, and a
 * function rather than a value so every taker re-decides when it acts. Four
 * inline copies were four places for one to become a captured boolean.
 */
const isWorkspaceTrusted = (): boolean => vscode.workspace.isTrusted;

// FR-R3-137 (FR-010) — the host teardown, module-scoped so `deactivate()` can await it.
let hostTeardown: (() => Promise<void>) | null = null;

interface Stage2Wiring {
  readonly workspaceRoot: string;
  readonly disposables: readonly vscode.Disposable[];
  /**
   * Feature FR-R3-006 — the two reset capabilities that only exist once stage 2
   * is up. Carried on the wiring rather than reached for through a module-level
   * reference, so a reset that runs across a teardown/reload cycle necessarily
   * talks to whichever stage 2 is current.
   */
  readonly reset: ResetStageSupport;
  /**
   * FR-R3-136 (FR-010) — what a later trust grant calls. On the wiring for the
   * same reason `reset` is: a reload replaces the graph, and a grant arriving
   * after one must reach the CURRENT producers, not a disposed lock.
   */
  readonly producers: Stage2Producers;
  dispose(): Promise<void>;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const logger = new SanitizedLogger();
  const ownerId = `schegent-${process.pid}-${randomUUID().slice(0, 8)}`;

  // Stage-1 evidence sinks capture activation diagnostics even without a workspace.
  const { runtimeLogAccessor, runtimeLogSink, evidenceHealth, webviewLogSink } =
    createRuntimeEvidenceWiring(context, logger);

  // Stage 1 — always-on sidebar registration. Must happen before any workspace-folder
  // or store-initialize guard so the view is available even when the workspace is empty
  // or the workspace state cannot be migrated. See plan.md "Activation Lifecycle".
  const placeholder = new PlaceholderProjector({ reason: 'no-workspace' });
  const sidebarProvider = new SidebarViewProvider({
    extensionRoot: context.extensionUri.fsPath,
    projector: placeholder,
    logger
  });
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SidebarViewProvider.viewId, sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    { dispose: () => sidebarProvider.dispose() },
    { dispose: () => placeholder.dispose() }
  );

  const operationalMemento = createSwitchableOperationalMemento(context.workspaceState, logger, { requireDurableBatch: true });
  const store = new WorkspaceStateStore(operationalMemento, logger);
  registerOperationalMementoForStore(store, operationalMemento, { strictOrder: true });

  let stage2: Stage2Wiring | null = null;
  let activeOutput: SchegentOutputChannel | null = null;
  let activePlaceholder = placeholder;
  const showPlaceholder = (reason: PlaceholderReason): void => {
    activePlaceholder.dispose();
    activePlaceholder = new PlaceholderProjector({ reason });
    sidebarProvider.setProjector(activePlaceholder);
  };
  let hostStopping = false;
  // A folder removal or reset clears Stage 2 before its disposal ends.
  const stage2Disposals = new Set<Promise<void>>();

  // Feature 058 — pre-warm the canonical-folder picker so its
  // `onDidChangeWorkspaceFolders` cache-invalidator is registered BEFORE
  // the extension's own listener below. This way, when VS Code fires a
  // workspace-folders change, the picker resets its memoized value first
  // and the extension's listener observes a fresh canonical folder when
  // it calls `getCanonicalWorkspaceRoot()` via `ensureStage2()`.
  void getCanonicalWorkspaceRoot();
  const currentStage2Root = (): string | undefined =>
    hostStopping ? undefined : getCanonicalWorkspaceRoot()?.uri.fsPath;

  const ensureStage2 = singleFlight(async (): Promise<void> => {
    if (stage2Disposals.size > 0) await Promise.allSettled(stage2Disposals);
    const targetRoot = currentStage2Root();
    if (!hostStopping && stage2 && stage2.workspaceRoot !== targetRoot) {
      await tearDownStage2();
      resetMultiRootWarningState();
    }
    while (!stage2) {
      const workspaceRoot = currentStage2Root();
      if (!workspaceRoot) return;
      const wiring = await wireStage2({
        context,
        logger,
        ownerId,
        workspaceRoot,
        store,
        onInitFailure: (failedOutput) => { activeOutput?.dispose(); activeOutput = failedOutput; showPlaceholder('init-failed'); },
        runtimeLogSink,
        runtimeLogAccessor,
        evidenceHealth,
        webviewLogSink
      });
      const workspaceStillCurrent = currentStage2Root() === workspaceRoot;
      if (!wiring && workspaceStillCurrent) return;
      if (!wiring) continue;
      stage2 = wiring.stage2;
      if (!workspaceStillCurrent) {
        await tearDownStage2();
        continue;
      }
      sidebarProvider.setProjector(wiring.projector);
      sidebarProvider.setDispatch(wiring.dispatch);
      activeOutput = wiring.output;
      return;
    }
  });

  const tearDownStage2 = async (): Promise<void> => {
    if (!stage2) return;
    const previous = stage2;
    stage2 = null;
    sidebarProvider.setDispatch(null);
    showPlaceholder('no-workspace');
    activeOutput = null;
    const disposal = previous.dispose();
    stage2Disposals.add(disposal);
    await disposal.finally(() => stage2Disposals.delete(disposal));
  };

  // Feature FR-R3-006 — the reset transaction's host seam. Registered here
  // rather than immediately after the store because it needs `ensureStage2` and
  // `tearDownStage2`, and reset composes with that existing lifecycle instead of
  // adding a second stop/start path. Every member reads `stage2` at call time,
  // so the audit append after a reload reaches the *new* wiring's writer rather
  // than the disposed one it started with.
  const resetHost: ResetHost = {
    support: () => stage2?.reset ?? null,
    stopProducers: tearDownStage2,
    reload: ensureStage2
  };

  // FR-R3-136 — why the guard helper depends on nothing from Stage 2.
  // `schegent.reset` is registered here and stays reachable with no folder open,
  // so a guard needing a store or a lock could not be applied to it. This
  // `Notifier` is not a second notification path: it is a stateless wrapper over
  // three `vscode.window.show*Message` calls, available before `wireStage2`.
  // FR-R4-F03 — the reset records an audit event, so it is owner-only; its predicate asks the live
  // Stage 2, and with no Stage 2 there is no lock, writer or log, so it answers owner.
  const stage1Notifier = new Notifier(vscode.window);

  context.subscriptions.push(
    registerGuardedCommand(
      {
        isWorkspaceTrusted,
        notifier: stage1Notifier,
        logger,
        isOwner: () => resetHost.support()?.isOwner() ?? Promise.resolve(true)
      },
      'schegent.reset',
      () => runReset({ store, logger, host: resetHost })
    )
  );

  // FR-R3-136 (FR-010) — a later grant reaches the CURRENT producers, which is
  // why the thunk and not the value: `wireTrustGrant` carries the rest.
  context.subscriptions.push(
    wireTrustGrant({ logger, getProducers: () => stage2?.producers ?? null })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(async () => {
      await ensureStage2();
    })
  );

  // FR-R3-137 (FR-010) — published so `deactivate()` can AWAIT it. This entry
  // opened `void stage2?.dispose()`, and VS Code disposes `context.subscriptions`
  // synchronously: the promise carrying the transport flush, the lease release and
  // the lock release was discarded at the one moment the three had to finish.
  // Feature 218 (FR-011, FR-013) — it runs once per activation, so whichever of the
  // two paths fires second awaits the same run, and it releases the runtime log
  // writer once the Stage 2 teardown has settled, resolved or rejected. The
  // subscription calls this activation's `teardownOnce`, never the module's.
  let hostTeardownRun: Promise<void> | null = null;
  const runHostTeardown = async (): Promise<void> => {
    hostStopping = true;
    const output = activeOutput; // read first: `tearDownStage2` clears it
    try {
      await Promise.allSettled([ensureStage2()]);
      await tearDownStage2();
    } finally {
      // F6 — settled, never rethrown: a failure belongs to the path that began it.
      await Promise.allSettled(stage2Disposals);
      disposeCutoverStore(store);
      await runtimeLogSink.flushAndDispose(); // never rejects
      if (hostTeardown === teardownOnce) hostTeardown = null;
    }
    output?.dispose();
    activePlaceholder.dispose();
  };
  const teardownOnce = (): Promise<void> => (hostTeardownRun ??= runHostTeardown());
  hostTeardown = teardownOnce;
  context.subscriptions.push({ dispose: () => void teardownOnce() });

  // Stage 2 — workspace-bound wiring. Only proceeds when a workspace folder is open.
  await ensureStage2();
}

interface Stage2Result {
  readonly stage2: Stage2Wiring;
  readonly projector: StateProjector;
  readonly dispatch: (
    command: import('./ui/sidebar/messages').SidebarCommand,
    ack: (msg: import('./ui/sidebar/messages').CommandAckMessage) => Thenable<boolean> | Promise<boolean>
  ) => void | Promise<void>;
  readonly output: SchegentOutputChannel;
}

interface Stage2Inputs {
  readonly context: vscode.ExtensionContext;
  readonly logger: SanitizedLogger;
  readonly ownerId: string;
  readonly workspaceRoot: string;
  readonly store: WorkspaceStateStore;
  readonly onInitFailure: (output: SchegentOutputChannel) => void;
  readonly runtimeLogSink: RuntimeEvidenceWiring['runtimeLogSink'];
  readonly runtimeLogAccessor: RuntimeEvidenceWiring['runtimeLogAccessor'];
  readonly evidenceHealth: RuntimeEvidenceWiring['evidenceHealth'];
  readonly webviewLogSink: RuntimeEvidenceWiring['webviewLogSink'];
}

async function wireStage2(inputs: Stage2Inputs): Promise<Stage2Result | null> {
  const {
    context,
    logger,
    ownerId,
    workspaceRoot,
    store,
    onInitFailure,
    runtimeLogSink,
    runtimeLogAccessor,
    evidenceHealth,
    webviewLogSink
  } = inputs;
  evidenceHealth.reset();
  const disposables: vscode.Disposable[] = [];

  const channel = vscode.window.createOutputChannel('Schegent');
  const output = new SchegentOutputChannel(channel, logger);

  // Feature FR-R3-006 (T346) & F-02 — probe post-cutover SQLite snapshot before
  // completing an interrupted reset and invoking `store.initialize()`, so load-time
  // migrations and reconcilers act on SQLite state instead of drifted legacy Memento.
  let completedResetGeneration: number | null;
  let migrationEvents: import('./state/workspace-state').InitializeResult;
  let initializedDatabasePath: string | null;
  try {
    ({ completedResetGeneration, migrationEvents, initializedDatabasePath } = await initializeStoreForActivation({ context, workspaceRoot, store, logger }));
  } catch (err) {
    // Round 10 M023 — log sanitized failure first; keep designed text for unsupported schema versions and fixed text otherwise.
    logger.error('activate: workspace state initialization failed', { error: describeFailure(err, (v) => logger.sanitize(v)) });
    const message = err instanceof UnsupportedStateSchemaVersionError ? `Schegent: ${err.message}` : 'Schegent: workspace state could not be loaded. Check the Schegent output log or reset workspace state.';
    void vscode.window.showErrorMessage(message, 'Open Reset Command').then((s) => { if (s === 'Open Reset Command') void vscode.commands.executeCommand('schegent.reset'); });
    onInitFailure(output);
    return null;
  }
  disposables.push(output);

  const construction = createStage2ConstructionTracker(disposables, () => { resetCutoverStage2(store); });
  try {

  // FR-R3-119 — extracted to `src/activation/workspace-settings.ts`.
  const {
    cliPath,
    processEnvironmentPolicy,
    iterationCap,
    pollIntervalMinutes,
    timeoutSeconds,
    maxDurationSeconds,
    rotationSizeMB,
    rotationMaxAgeDays,
    limits
  } = resolveWorkspaceSettings({ workspaceRoot, logger });
  // FR-R3-119 — extracted to `src/activation/workspace-session.ts`.
  // `getHistoryStore` is a getter because `catalogStore`'s retained-history
  // enumerator reads it inside a thunk and the store is built below.
  const session = await openWorkspaceSession({
    workspaceRoot,
    ownerId,
    logger,
    store,
    disposables,
    processEnvironmentPolicy,
    getHistoryStore: () => historyStore
  });
  const { catalogReader, catalogStore, catalogSession, catalogLifecycle, lock,
    executionLeases, queueStartFailures, statusBar, notifier, queue, startMountProbe } = session;
  construction.trackSync(statusBar);
  // FR-R3-119 — extracted to `src/activation/evidence-wiring.ts`.
  // Migration events are passed rather than re-derived so `initialize()` runs once.
  const {
    auditWriter,
    sessionRetention,
    collectAllWorkflowPipelineRefs,
    protectedSessionRunIds,
    replayEvidenceBacklog,
    operatorAttribution
  } = await wireEvidence({
    workspaceRoot,
    lock,
    globalStorageRoot: context.globalStorageUri.fsPath,
    logger,
    store,
    queue,
    notifier,
    evidenceHealth,
    catalogSession,
    rotationSizeMB,
    rotationMaxAgeDays,
    completedResetGeneration,
    // FR-R5-F09 — spread the full `InitializeResult` bundle so `v10MigrationEvents`
    // and `v13MigrationEvents` (along with v6, v7, v11, v12, v14, orphaned-run, and
    // run-repair events) reach `wireEvidence` without per-field omission drift.
    // Keeping this comment block preserves `wireStage2` within its ratchet window.
    // Every field of `InitializeResult` matches `EvidenceWiringDeps`.
    // See `src/state/migration-audit-forwarder.ts`.
    ...migrationEvents
  });
  // FR-R3-119 — extracted to `src/activation/backend-execution-wiring.ts`.
  // The `bind*` setters replace `let x = null` closures so late bindings are
  // explicit at both ends.
  const backend = wireBackendExecution({
    workspaceRoot, cliPath, logger, store, auditWriter, disposables,
    hostSubscriptions: context.subscriptions, evidenceHealth, processEnvironmentPolicy,
    memento: getOperationalMementoForStore(store) ?? context.workspaceState,
    isWorkspaceTrusted, hasPrimacy: () => lock.hasPrimacy(), onFenceLost: (listener) => lock.onFenceLost(listener)
  });
  construction.setBackend(backend);
  const {
    monitor,
    runnerRegistry,
    historyStore,
    promptBuilder,
    rawTranscript,
    backendKind,
    backendCapabilities,
    backendPing
  } = backend;
  // FR-R3-119 — extracted to `src/activation/phase-execution-wiring.ts`: the
  // call-time setting accessors, retry-decision sink, phase runner, and run-safety net.
  const { phaseRunner, runSafety } = await wirePhaseExecution({
    context, workspaceRoot, logger, store, queue, notifier, auditWriter, historyStore,
    rawTranscript, promptBuilder, runnerRegistry, evidenceHealth, sessionRetention,
    protectedSessionRunIds, backend, initializedDatabasePath
  });
  construction.setWaitForSqliteTeardown(runSafety.waitForSqliteTeardown);

  const controller = new SchegentWorkflowController(
    phaseRunner,
    store,
    queue,
    statusBar,
    notifier,
    logger,
    lock,
    {
      cliPath,
      cwd: workspaceRoot,
      iterationCap,
      timeoutMs: timeoutSeconds * 1000,
      maxDurationMs: maxDurationSeconds * 1000,
      inheritProcessEnv: processEnvironmentPolicy.inheritProcessEnv,
      ...(processEnvironmentPolicy.processEnvAllowlist !== undefined
        ? { processEnvAllowlist: processEnvironmentPolicy.processEnvAllowlist }
        : {}),
      defaultRunnerKind: backendKind,
      requireProbe: true, // GC-07 follow-up: a lost probe service fails the Run, never skips the probe
      isAuditEvidenceAvailable: () => evidenceHealth.getSnapshot().audit.status !== 'unavailable',
      getAuditLossFacts: () => readAuditLossFacts(workspaceRoot, evidenceHealth.getSnapshot().audit.cause),
      // FR-R3-119 — the never-cached settings reads live together in
      // `src/activation/uncached-settings-accessors.ts`, which says why they are closures.
      getForceContinueOnRetryCap: () => readForceContinueOnRetryCap(workspaceRoot),
      getMaxUnchangedComparisons: () => readMaxUnchangedComparisons(workspaceRoot),
      // Feature 074 — resolve CLI binary path per-runner-kind. Reads the
      // setting per-invocation (never cached at activation) so the operator
      // can change `schegent.agy.path` without restarting VS Code.
      cliPathResolver: (runnerKind) => resolveCliPath(runnerKind, workspaceRoot, cliPath)
    },
    {
      monitor,
      historyStore,
      catalog: catalogSession.catalog,
      auditWriter,
      backendCapabilities,
      // Feature 092 (T051) — the same manager the deactivate path releases,
      // so one window holds one set of leases regardless of which seam
      // claimed them.
      executionLease: executionLeases,
      startFailures: queueStartFailures,
      // FR-R3-119 — see the note on `getForceContinueOnRetryCap` above; these
      // three join the two readers there in the same set.
      getQueueFailurePolicyDefault: () => readQueueFailurePolicyDefault(workspaceRoot),
      ...runSafety,
      getRetryCap: () => readRetryCap(workspaceRoot),
      getRawTranscriptMode: () => readRawTranscriptMode(workspaceRoot)
    }
  );

  // FR-R3-008 (T377) — close the late binding opened above the monitor.
  backend.bindLivenessRecorder(controller);

  const guardedRunService = new GuardedRunService({
    // FR-R3-136 (FR-008) — admission is re-decided at the moment of the write,
    // not at the moment this service was built.
    isWorkspaceTrusted,
    lock,
    queue,
    controller,
    logger,
    audit: auditWriter,
    store, workspaceRoot, defaultRunnerKind: backendKind, checkSpendCapConfig: readInvalidSpendCapSetting
  });
  runSafety.bindGuardedRun(
    guardedRunService,
    backendKind,
    createWorkflowLeafEnd({ logger, queue, store, controller, executionLease: executionLeases, terminalTransitions: runSafety.terminalTransitions, audit: auditWriter }),
    createWorkflowQueueWake({ controller, logger })
  );

  // FR-R3-119 — extracted to `src/activation/scheduled-work-wiring.ts`: the three
  // things that act on a clock. 168 lines for seventeen bindings in and three out.
  const { watchdog, queueScheduleWatchdog, scheduledStartCoordinator } = wireScheduledWork({
    workspaceRoot, cliPath, logger, store, queue, controller, auditWriter, notifier,
    statusBar, lock, guardedRunService, runnerRegistry, catalogSession, backendKind,
    pollIntervalMinutes, processEnvironmentPolicy
  });
  construction.trackSync(watchdog, queueScheduleWatchdog);

  // FR-R3-136 — the four recovery landmarks moved to `stage2-producers.ts` with
  // the election gating them; `elect-before-recovering` reads them there now.
  // FR-R3-119 — extracted to `src/activation/live-picture-wiring.ts`: the state
  // projector, the connected-run service it reads, and the phase-log tail.
  //
  // The first region taken from the coupled core rather than the edges, and the
  // binding count says so — 22, where every earlier region ran nine to eighteen.
  // Two of them are `backend`'s setters passed individually rather than the whole
  // bundle: the projector is built in there, so the calls that bind it belong
  // there too, and naming the two functions is narrower than handing over an
  // object to reach them.
  const { projector, connectedRuns, phaseLogTail, refreshCatalog } = wireLivePicture({
    context,
    workspaceRoot,
    ownerId,
    logger,
    isWorkspaceTrusted,
    store,
    queue,
    controller,
    historyStore,
    auditWriter,
    statusBar,
    monitor,
    watchdog,
    catalogSession,
    evidenceHealth,
    sessionRetention,
    webviewLogSink,
    disposables,
    backendKind,
    backendCapabilities,
    backendPing,
    backendQualification: backend.backendQualification,
    protectedSessionRunIds,
    queueStartFailures,
    collectAllWorkflowPipelineRefs,
    effectiveLimitSources: { limits, spendTrust: runSafety.spendWatcher.trustFor },
    bindCapabilityProjector: backend.bindCapabilityProjector,
    bindTelemetryProjector: backend.bindTelemetryProjector,
    transportUsage: () => backend.transportRouter.usage()
  });
  construction.trackSync(projector);

  // Feature 073 — constructed once per activation so its lifetime matches
  // "session" per contracts/metrics-view-opened-event.md.
  const metricsViewOpenedState = { emitted: false };

  // FR-R3-119 — extracted to `src/activation/sidebar-router-wiring.ts`. This was
  // the largest independent span in `wireStage2`: 240 lines constructing one
  // collaborator. `context`, `output` and `config` are not passed because the
  // router reads none of them — they were in scope, which is not the same thing.
  const sidebarRouter = createSidebarRouter({
    logger,
    ownerId,
    workspaceRoot,
    store,
    queue,
    controller,
    terminalTransitions: runSafety.terminalTransitions,
    lock,
    executionLease: executionLeases,
    notifier,
    auditWriter,
    historyStore,
    guardedRunService,
    backendKind,
    metricsViewOpenedState,
    projector,
    catalogStore,
    catalogReader,
    catalogSession,
    catalogLifecycle,
    connectedRuns,
    backendPing,
    evidenceHealth,
    phaseLogTail,
    runtimeLogSink,
    runtimeLogAccessor,
    refreshCatalog, registerDisposable: (disposable) => disposables.push(disposable) // GC-03: Stage 2's own
  });

  const uiWiring = registerStage2Ui({
    extensionRoot: context.extensionUri.fsPath,
    globalStorageRoot: context.globalStorageUri.fsPath,
    workspaceRoot,
    projector, refreshCatalog,
    dispatch: (cmd, ack) => sidebarRouter.dispatch(cmd, ack),
    guardedRunService,
    store,
    auditWriter,
    operatorAttribution,
    notifier,
    logger,
    controller,
    queue,
    lock,
    executionLease: executionLeases, // FR-R3-150 — direct per-queue lease release (D5).
    historyStore,
    runtimeLogAccessor, // FR-R4-F04 (T171): the diagnostics bundle reads the runtime log
    getWorkspaceFolders: () => vscode.workspace.workspaceFolders,
    queueStartFailures,
    transportRouter: backend.transportRouter,
    secrets: context.secrets,
    scannerConsent: backend.scannerConsent
  });
  construction.trackSync(uiWiring);
  phaseLogTail.bindDashboardBridge(uiWiring.dashboardBridge);
  output.log(`activated; ${formatActivationBuildStamp(context)}, cli=${cliPath}, cap=${iterationCap}, pollIntervalMin=${pollIntervalMinutes}`);

  // FR-R3-103 (FR-046) — a lost fence terminates this window's children.
  disposables.push(lock.onFenceLost(() => controller.abortOnSupersession())); // GC-03: disposed with Stage 2

  // FR-R3-136 (FR-009…FR-012) — THE TRUST GATE. Everything above constructs or
  // subscribes and writes nothing, which is why the fence line stays on this side;
  // `stage2-producers.ts` carries why the split falls on the act, not construction.
  const pauseQueues = () => pauseQueuesAtLifecycleBoundary({ store, queue, lock, scheduledStartCoordinator, logger });
  const producers = createStage2Producers({
    isWorkspaceTrusted, logger, store, auditWriter, lock, controller, operatorAttribution,
    watchdog, scheduledStartCoordinator, replayEvidenceBacklog, runSafety, backendCapabilities,
    startMountProbe, refreshCatalog, pauseQueuesOnStartup: pauseQueues,
    ...(backend.sweepOrphanedSandboxRuns !== undefined ? { sweepOrphanedSandboxRuns: backend.sweepOrphanedSandboxRuns } : {}),
    disposables
  });
  // Round 10 M097 / L034 — declare `dispose` before starting stage-2 producers so
  // any startup failure after election releases leases, heartbeat, disposables, and lock.
  // Both releases stay in THIS file (Hard Rule 4).
  const dispose = async (): Promise<void> => {
    controller.closeAutoDrain(); // FR-R3-205 first, then FR-R3-137 (T1530c); why in each callee.
    await closeStage2Resources({ sync: [uiWiring, projector, watchdog, queueScheduleWatchdog, statusBar], disposables, transport: backend.transport, teardown: backend.teardown, pauseQueues, awaitSqliteTeardown: runSafety.waitForSqliteTeardown });
    try { await executionLeases.releaseAll(); } finally { await lock.release(); }
  };
  disposables.push(wirePrimacyGain({ logger, lock, producers }));
  construction.markHandedOff();
  try { await producers.run(); } catch (err) {
    try { await dispose(); } catch (dErr) { logger.warn('activate: stage2 cleanup after startup failure failed', { error: describeFailure(dErr, (v) => logger.sanitize(v)) }); }
    throw err;
  }
  disposables.push(wireEvidenceMaintenance({ logger, isWorkspaceTrusted, lock, protectedSessionRunIds, transportRouter: backend.transportRouter, sessionRetention })); // FR-R4-F04 (FR-031, G7): after the election; why in that module.

  // Feature FR-R3-006 (T342, T344, T345, T348) — the reset transaction's
  // stage-2 half. `dispose()` above is the rest of it.
  const resetSupport: ResetStageSupport = createResetStageSupport({ controller, lock, auditWriter, logger });
  return {
    stage2: { workspaceRoot, disposables, reset: resetSupport, producers, dispose },
    projector, dispatch: (cmd, ack) => sidebarRouter.dispatch(cmd, ack), output
  };
  } catch (err) {
    await construction.cleanupIfIncomplete();
    throw err;
  }
}

export async function deactivate(): Promise<void> {
  // FR-R3-137 (FR-010) — awaited, which is the whole point: VS Code awaits a
  // `Thenable` returned from `deactivate`, and does not await a `Disposable`.
  await hostTeardown?.();
  // Feature 058 — release the workspace-folder-picker subscription and clear
  // its memoized canonical folder so a fresh activation rebuilds from a clean
  // state. Idempotent and never throws.
  disposeWorkspaceFolderPicker();
}
