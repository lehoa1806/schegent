// FR-R3-136 (T1525a) — TRUST CLASSIFICATION: DEFERRED.
// Opening the writable SQLite store, executing F04 cutover migrations, and reconciling
// F05/F06/F07/F08 state are handed to `stage2-producers.ts` via `runSafety.replayTerminalTransitions`
// and `runSafety.reconcileComposableWorkflowRuns`, gated on `isWorkspaceTrusted()` and `lock.hasPrimacy()`.
// At wiring time this module only attaches a read-only SQLite snapshot if an existing DB file is present.

import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type * as vscode from 'vscode';

import type { DeliveryRepresentation } from '../contracts/phase-context/context-delivery';
import { createPhaseContextApi, type PhaseContextApi } from '../headless/phase-context-api';
import type { SanitizedLogger } from '../lib/logger';
import { createSideEffectFailureReporter } from '../lib/side-effect-failure-reporter';
import type { AcpRunnerObservationEvent } from '../runner/acp-backed-runner';
import {
  createCoalescedAcpObservationRecorder,
  type AcpSessionBindingStore
} from '../services/acp-runtime/acp-durable-runtime-store';
import type { ArtifactLifecycleService } from '../services/artifact-lifecycle';
import { SqliteCutoverStoreRegistry, type CutoverRegistrationSlot } from './sqlite-cutover-registry';
import {
  awaitBoundedSqliteTeardown,
  createDynamicStorageDetailsReader,
  createDynamicUsageAccountingReader,
  schedulePrimarySqliteIntegrityCheck,
  closeSqliteCutoverCoordinatorForPurge,
  disposeSqliteRuntimeResources,
  disposeSqliteRuntimeResourcesAsync,
  hasInFlightSqliteRunForServices,
  initializeOperationalStoreForActivation,
  isChildOfActiveComposableRun,
  isRecoveryEnvelopeProtectedForServices,
  isRecoveryRunProtectedForServices,
  ProtectedRunIdsUnavailableError,
  querySqliteProtectedRunIds,
  replayTelemetrySpoolAfterSettling,
  sweepWithReadableProtection
} from './sqlite-cutover-helpers';
import type { LaneService, RunLaneCoordinator } from '../services/execution-lanes';
import type { ChangeReviewService } from '../services/change-review';
import type { LiveLogIndex } from '../services/phase-log/live-log-index';
import type { ReportingService } from '../services/reporting';
import type { PhaseHandoffCoordinator } from '../services/phase-context';
import type { SqliteApplicationStore, SwitchableCatalogFsAdapter } from '../services/sqlite-store';
import type { TelemetryHostService } from '../services/telemetry-host/telemetry-host-service';
import type { AcpAttemptBinding, AcpUsageUpdate } from '../services/usage-accounting/acp-usage-mapping';
import type { UsageAccountingService } from '../services/usage-accounting/usage-accounting-service';
import type { TerminalRunSummary } from '../services/usage-accounting/usage-accounting-wiring';
import { unregisterProductionWorkflowComposition } from '../services/workflow-execution/production-workflow-composition';
import type { WorkspaceStateStore } from '../state/workspace-state';
import { createOpenedLogStreamTracker } from './opened-log-stream-tracker';
import {
  openPrimarySqliteServices,
  type CreateSqliteCutoverCoordinatorDeps,
  type SqliteCutoverServices
} from './sqlite-primary-services-wiring';

export type { CreateSqliteCutoverCoordinatorDeps, SqliteCutoverServices };

export {
  CutoverRegistrationOrderError,
  EXPECTED_CUTOVER_REGISTRATION_ORDER,
  type CutoverRegistrationSnapshot,
  type CutoverRegistrationSlot
} from './sqlite-cutover-registry';

const cutoverRegistry = new SqliteCutoverStoreRegistry<SqliteCutoverCoordinator>();

export const registerOperationalMementoForStore = cutoverRegistry.registerOperationalMemento.bind(cutoverRegistry);
export const getOperationalMementoForStore = cutoverRegistry.getOperationalMemento.bind(cutoverRegistry);
export function registerCatalogFsForStore(store: WorkspaceStateStore, catalogFs: SwitchableCatalogFsAdapter, options?: { readonly strictOrder?: boolean }): void {
  cutoverRegistry.registerCatalogFs(store, catalogFs, options); if (cutoverRegistry.getOperationalMemento(store)?.isPurgeFenced() === true) catalogFs.setPurgeFenced?.(true);
}
export const registerWorkspaceLockForStore = cutoverRegistry.registerWorkspaceLock.bind(cutoverRegistry);
export const getWorkspaceLockForStore = cutoverRegistry.getWorkspaceLock.bind(cutoverRegistry);
export const getSqliteCutoverCoordinator = cutoverRegistry.getCoordinator.bind(cutoverRegistry);
export const inspectCutoverRegistrations = cutoverRegistry.inspect.bind(cutoverRegistry);
export const assertCutoverRegistrationOrder = cutoverRegistry.assertCompleteAndOrdered.bind(cutoverRegistry);
export function resetCutoverStage2(store: WorkspaceStateStore): readonly CutoverRegistrationSlot[] {
  const prevCatalogFs = cutoverRegistry.getCatalogFs(store);
  try { return cutoverRegistry.resetStage2(store); }
  finally { cutoverRegistry.getOperationalMemento(store)?.clearPurgedSessionFence(); prevCatalogFs?.setPurgeFenced?.(false); unregisterProductionWorkflowComposition(store); }
}
export function disposeCutoverStore(store: WorkspaceStateStore): readonly CutoverRegistrationSlot[] {
  try { return cutoverRegistry.dispose(store); } finally { unregisterProductionWorkflowComposition(store); }
}

export function initializeStoreForActivation(input: {
  readonly context: Pick<vscode.ExtensionContext, 'storageUri' | 'globalStorageUri'>;
  readonly workspaceRoot: string;
  readonly store: WorkspaceStateStore;
  readonly logger: SanitizedLogger;
}) {
  return initializeOperationalStoreForActivation({
    globalStorageRoot: input.context.globalStorageUri.fsPath,
    legacyStorageRoot: input.context.storageUri?.fsPath,
    scopeId: deriveWorkspaceScopeId(input.workspaceRoot),
    operationalMemento: cutoverRegistry.getOperationalMemento(input.store),
    store: input.store,
    logger: input.logger
  });
}

export function deriveWorkspaceScopeId(workspaceRoot: string): string {
  return createHash('sha256').update(workspaceRoot, 'utf8').digest('hex').slice(0, 16);
}

/**
 * FR-R7-10 (closing review gap GC-26) — the canonical SQLite database a window opens:
 * `<globalStorageUri>/sqlite/<scope>/schegent-state.db`, where `<scope>` hashes the workspace root.
 * Keying strictly by `globalStorageUri` + `<scope>` gives one folder one operational store whether
 * VS Code opens it directly, via a `.code-workspace` file, or without a per-window `storageUri`.
 */
export function sqliteDatabasePathFor(
  storage: { readonly storageUri?: string | undefined; readonly globalStorageUri: string },
  workspaceRoot: string
): string {
  return path.join(storage.globalStorageUri, 'sqlite', deriveWorkspaceScopeId(workspaceRoot), 'schegent-state.db');
}

export interface SqliteCutoverCoordinator {
  readonly scopeId: string;
  readonly storageRoot: string;
  readonly legacyStorageRoot: string | undefined;
  readonly expectedDatabasePath: string;
  probePassiveSnapshots(): Promise<void>;
  activatePrimary(): Promise<SqliteCutoverServices | null>;
  getServices(): SqliteCutoverServices | null;
  getSqliteStore(): SqliteApplicationStore | null;
  hasInFlightSqliteRun(): boolean;
  reloadAfterRestore(): Promise<void>;
  getArtifactLifecycle(): ArtifactLifecycleService | null;
  getUsageAccounting(): UsageAccountingService | null;
  getTelemetryHost(): TelemetryHostService | null;
  getLiveLogIndex(): LiveLogIndex | null;
  getLaneService(): LaneService | null;
  getRunLaneCoordinator(): RunLaneCoordinator | null;
  getPhaseHandoffCoordinator(): PhaseHandoffCoordinator | null;
  resolveHandoffRepresentation(attemptId: string): DeliveryRepresentation | null;
  resolveHandoffContentDigest(handoffId: string): string | null;
  getReportingService(): ReportingService | null;
  getChangeReviewService(): ChangeReviewService | null;
  getPhaseContextApi(): PhaseContextApi;
  getAcpSessionBindingStore(): AcpSessionBindingStore | null;
  allocateAcpConnectionGeneration(): number | null;
  getProtectedRunIds(): ReadonlySet<string>;
  getDatabaseProtectedPaths(): readonly string[];
  isRecoveryEnvelopeProtected(runSegment: string, handoverSegment: string): boolean;
  isRecoveryRunProtected(runSegment: string): boolean;
  onTerminalRun(summary: TerminalRunSummary): void;
  completeRootExecutionLane(params: {
    readonly rootExecutionId: string;
    readonly laneId?: string | undefined;
    readonly status: 'completed' | 'failed' | 'canceled';
  }): void;
  recordAcpObservation(event: AcpRunnerObservationEvent): void;
  recordAcpUsageUpdate(update: AcpUsageUpdate, binding: AcpAttemptBinding | null): void;
  closeForPurge(): Promise<void>;
  resumeAfterAbortedPurge(reactivatePrimary?: boolean): Promise<void>;
  finalizePurgeTeardown(): void;
  waitForPendingDisposal(timeoutMs?: number): Promise<void>;
  close(): void;
}

export function createSqliteCutoverCoordinator(
  deps: CreateSqliteCutoverCoordinatorDeps
): SqliteCutoverCoordinator {
  cutoverRegistry.assertNotDisposed(deps.store, 'coordinator');
  cutoverRegistry.getCoordinator(deps.store)?.close();
  const scopeId = deriveWorkspaceScopeId(deps.workspaceRoot);
  const globalStorageRoot = deps.context.globalStorageUri.fsPath;
  const legacyStorageRoot = deps.context.storageUri?.fsPath;
  const expectedDatabasePath = sqliteDatabasePathFor(
    { storageUri: legacyStorageRoot, globalStorageUri: globalStorageRoot },
    deps.workspaceRoot
  );
  const legacyDatabasePath =
    legacyStorageRoot !== undefined && path.resolve(legacyStorageRoot) !== path.resolve(globalStorageRoot)
      ? path.join(legacyStorageRoot, 'sqlite', scopeId, 'schegent-state.db')
      : null;

  const operationalMemento = cutoverRegistry.getOperationalMemento(deps.store);
  const catalogFs = cutoverRegistry.getCatalogFs(deps.store);
  operationalMemento?.requireDurableBatch();

  const relSegments = ['sqlite', scopeId] as const;
  const canonicalContainment = { rootDir: globalStorageRoot, relativeDirSegments: relSegments, dbFileName: 'schegent-state.db' };
  const legacyContainment =
    legacyDatabasePath !== null && legacyStorageRoot !== undefined
      ? { rootDir: legacyStorageRoot, relativeDirSegments: relSegments, dbFileName: 'schegent-state.db' }
      : null;

  const hasPendingPurgeIntent = (): boolean => operationalMemento?.readPurgeIntent()?.scopeId === scopeId;
  if (hasPendingPurgeIntent()) catalogFs?.setPurgeFenced?.(true);
  // Safe at wiring time (even in untrusted or non-primary windows): strict-contained, zero-mutation read-only snapshot probe.
  let canonicalOperationalAttached = !hasPendingPurgeIntent() && (operationalMemento?.attachReadOnlySnapshotIfPresent(expectedDatabasePath, scopeId, canonicalContainment) ?? false);
  let canonicalCatalogAttached = !hasPendingPurgeIntent() && (catalogFs?.attachReadOnlySnapshotIfPresent(expectedDatabasePath, scopeId, canonicalContainment) ?? false);
  let attachedOperational = canonicalOperationalAttached;
  let attachedCatalog = canonicalCatalogAttached;
  let canonicalPassiveAttached = canonicalOperationalAttached || canonicalCatalogAttached;
  let legacyPassiveAttached = false;
  if (!hasPendingPurgeIntent() && legacyDatabasePath !== null && legacyContainment !== null) {
    if (!attachedOperational) { attachedOperational = operationalMemento?.attachReadOnlySnapshotIfPresent(legacyDatabasePath, scopeId, legacyContainment) ?? false; if (attachedOperational) legacyPassiveAttached = true; }
    if (!attachedCatalog) { attachedCatalog = catalogFs?.attachReadOnlySnapshotIfPresent(legacyDatabasePath, scopeId, legacyContainment) ?? false; if (attachedCatalog) legacyPassiveAttached = true; }
  }

  let activeStorageRoot =
    !canonicalPassiveAttached && legacyPassiveAttached && legacyStorageRoot !== undefined
      ? legacyStorageRoot
      : globalStorageRoot;
  let activeDatabasePath =
    !canonicalPassiveAttached && legacyPassiveAttached && legacyDatabasePath !== null
      ? legacyDatabasePath
      : expectedDatabasePath;
  let preservedUnselectedPaths: readonly string[] = [];
  let legacyRetired = legacyDatabasePath === null;

  let activeServices: SqliteCutoverServices | null = null;
  const openedLogStreams = createOpenedLogStreamTracker();
  // Review gap GC-05 — the best-effort paths below report a failure instead of dropping it.
  const reportSideEffectFailure = createSideEffectFailureReporter(deps.logger);
  const acpObservationRecorder = createCoalescedAcpObservationRecorder(
    () => activeServices?.acpRuntimeStore ?? null,
    (err) => reportSideEffectFailure('acp-observation-ledger', err)
  );
  let activatingPromise: Promise<SqliteCutoverServices | null> | null = null;
  let pendingDisposalPromise: Promise<void> | null = null;
  let closingForPurgePromise: Promise<void> | null = null;
  let purgeSuspended = false;
  let closed = false;

  const getDatabaseProtectedPaths = (): readonly string[] => {
    const bases = [activeDatabasePath, ...preservedUnselectedPaths];
    if (legacyDatabasePath !== null && !legacyRetired) bases.push(legacyDatabasePath);
    const protectedSet = new Set<string>();
    for (const base of bases) {
      protectedSet.add(base);
      protectedSet.add(`${base}-wal`);
      protectedSet.add(`${base}-shm`);
    }
    return [...protectedSet];
  };

  const isInactive = (): boolean => closed || purgeSuspended || cutoverRegistry.getCoordinator(deps.store) !== coordinator;
  const isPassive = (): boolean => !isInactive() && !hasPendingPurgeIntent() && activeServices === null && activatingPromise === null && !(operationalMemento?.isSqliteAttached() ?? false) && !(catalogFs?.isSqliteAttached() ?? false);
  const safeProbeAsync = async (probe: () => Promise<boolean>): Promise<boolean> => {
    try {
      return await probe();
    } catch {
      return false;
    }
  };

  let passiveProbePromise: Promise<void> | null = null;
  const runPassiveProbeOnce = async (): Promise<void> => {
    if (!isPassive()) return;
    if (!canonicalOperationalAttached && operationalMemento !== undefined) {
      const canonicalOk = await safeProbeAsync(() =>
        operationalMemento.attachReadOnlySnapshotIfPresentAsync(globalStorageRoot, relSegments, 'schegent-state.db', scopeId, isPassive)
      );
      if (!isPassive()) return;
      if (canonicalOk) {
        canonicalOperationalAttached = true;
        attachedOperational = true;
        canonicalPassiveAttached = true;
      } else if (!attachedOperational && legacyStorageRoot !== undefined && legacyDatabasePath !== null) {
        attachedOperational = await safeProbeAsync(() =>
          operationalMemento.attachReadOnlySnapshotIfPresentAsync(legacyStorageRoot, relSegments, 'schegent-state.db', scopeId, isPassive)
        );
        if (!isPassive()) return;
        if (attachedOperational) legacyPassiveAttached = true;
      }
    }
    if (!canonicalCatalogAttached && catalogFs !== undefined) {
      const canonicalOk = await safeProbeAsync(() =>
        catalogFs.attachReadOnlySnapshotIfPresentAsync(globalStorageRoot, relSegments, 'schegent-state.db', scopeId, isPassive)
      );
      if (!isPassive()) return;
      if (canonicalOk) {
        canonicalCatalogAttached = true;
        attachedCatalog = true;
        canonicalPassiveAttached = true;
      } else if (!attachedCatalog && legacyStorageRoot !== undefined && legacyDatabasePath !== null) {
        attachedCatalog = await safeProbeAsync(() =>
          catalogFs.attachReadOnlySnapshotIfPresentAsync(legacyStorageRoot, relSegments, 'schegent-state.db', scopeId, isPassive)
        );
        if (!isPassive()) return;
        if (attachedCatalog) legacyPassiveAttached = true;
      }
    }
    if (isPassive()) {
      if (canonicalPassiveAttached) {
        activeStorageRoot = globalStorageRoot;
        activeDatabasePath = expectedDatabasePath;
      } else if (legacyPassiveAttached && legacyStorageRoot !== undefined && legacyDatabasePath !== null) {
        activeStorageRoot = legacyStorageRoot;
        activeDatabasePath = legacyDatabasePath;
      }
    }
  };

  const probePassiveSnapshots = (): Promise<void> => {
    if (!isPassive()) return Promise.resolve();
    passiveProbePromise ??= runPassiveProbeOnce().finally(() => {
      passiveProbePromise = null;
    });
    return passiveProbePromise;
  };

  const disposeServices = (current: SqliteCutoverServices, includeShared = true): void => {
    const prev = pendingDisposalPromise;
    const next = Promise.allSettled([
      prev,
      disposeSqliteRuntimeResources({
        operationalMemento, catalogFs, clearDetachedWriter: includeShared,
        disposeTelemetryConfig: current.disposeTelemetryConfig, disposeIntegrityWorkerAsync: current.disposeIntegrityWorkerAsync,
        disposeRetentionSweepsAsync: current.disposeRetentionSweepsAsync,
        usageAccounting: current.usageAccounting, usageWiring: current.usageWiring,
        reportingService: current.reportingService, workflowComposition: current.workflowComposition,
        telemetryHost: current.telemetryHost, sqliteStore: current.sqliteStore
      })
    ]).then(() => undefined);
    pendingDisposalPromise = next.finally(() => { if (pendingDisposalPromise === next) pendingDisposalPromise = null; });
  };

  const demoteActiveServices = (): void => {
    if (activeServices === null) return;
    acpObservationRecorder.flush();
    const current = activeServices; activeServices = null;
    openedLogStreams.clear();
    disposeServices(current, cutoverRegistry.getCoordinator(deps.store) === coordinator);
    unregisterProductionWorkflowComposition(deps.store, current.workflowComposition);
  };
  const demoteOnPrimacyLoss = (): void => { if (!closed && !purgeSuspended) demoteActiveServices(); };
  const close = (): void => {
    if (closed) return;
    closed = true;
    purgeSuspended = false;
    const ownsRegistration = cutoverRegistry.getCoordinator(deps.store) === coordinator;
    if (activeServices !== null) demoteActiveServices();
    else if (ownsRegistration) {
      operationalMemento?.configureDetachedTrustedSqliteWriter(null);
      operationalMemento?.detachSqlite();
      catalogFs?.detachSqlite();
      unregisterProductionWorkflowComposition(deps.store);
    }
    cutoverRegistry.unregisterCoordinator(deps.store, coordinator);
  };

  const openAndWirePrimary = async (): Promise<SqliteCutoverServices | null> => {
    if (isInactive()) return null;
    if (!deps.isWorkspaceTrusted() || !(await deps.hasPrimacy())) {
      return null;
    }
    if (isInactive()) return null;
    if (activeServices !== null) return activeServices;
    const opened = await openPrimarySqliteServices({
      deps,
      scopeId,
      globalStorageRoot,
      legacyStorageRoot,
      operationalMemento,
      catalogFs,
      reportSideEffectFailure,
      onActiveLocationResolved: (location) => {
        if (isInactive()) return;
        activeStorageRoot = location.activeStorageRoot;
        activeDatabasePath = location.activeDatabasePath;
        preservedUnselectedPaths = location.preservedUnselectedPaths;
        legacyRetired = location.legacyRetired;
      },
      getProtectedPaths: getDatabaseProtectedPaths,
      isClosed: isInactive
    });
    if (isInactive()) {
      if (opened !== null) {
        unregisterProductionWorkflowComposition(deps.store, opened.workflowComposition);
        await disposeSqliteRuntimeResourcesAsync({
          operationalMemento, catalogFs, clearDetachedWriter: false,
          disposeTelemetryConfig: opened.disposeTelemetryConfig, disposeIntegrityWorkerAsync: opened.disposeIntegrityWorkerAsync,
          disposeRetentionSweepsAsync: opened.disposeRetentionSweepsAsync,
          usageAccounting: opened.usageAccounting, usageWiring: opened.usageWiring,
          reportingService: opened.reportingService, workflowComposition: opened.workflowComposition,
          telemetryHost: opened.telemetryHost, sqliteStore: opened.sqliteStore
        });
      }
      return null;
    }
    activeServices = opened;
    openedLogStreams.clear();
    return activeServices;
  };

  const coordinator: SqliteCutoverCoordinator = {
    scopeId,
    get storageRoot() {
      return activeStorageRoot;
    },
    expectedDatabasePath,
    probePassiveSnapshots,
    activatePrimary() {
      if (activeServices !== null) return Promise.resolve(activeServices);
      activatingPromise ??= openAndWirePrimary().finally(() => {
        activatingPromise = null;
      });
      return activatingPromise;
    },
    getServices: () => activeServices,
    getSqliteStore: () => activeServices?.sqliteStore ?? null,
    hasInFlightSqliteRun: () => hasInFlightSqliteRunForServices(activeServices),
    async reloadAfterRestore() {
      const errors: unknown[] = [];
      try {
        operationalMemento?.reloadSqliteCache();
      } catch (err) {
        errors.push(err);
      }
      if (activeServices !== null) {
        try {
          await activeServices.runLaneCoordinator.refreshCacheFromStore();
        } catch (err) {
          reportSideEffectFailure('restore-lane-cache-reload', err);
          errors.push(err);
        }
        try {
          activeServices.recoveryHandoff.reopen();
        } catch (err) {
          reportSideEffectFailure('restore-handoff-reopen', err);
          errors.push(err);
        }
        try {
          activeServices.phaseHandoffCoordinator.reloadFromStore();
        } catch (err) {
          reportSideEffectFailure('restore-handoff-reopen', err);
          errors.push(err);
        }
        try {
          acpObservationRecorder.discard(); activeServices.acpRuntimeStore.resetInMemoryState(); openedLogStreams.clear(); activeServices.workflowComposition.wakeupPlanner.dispose();
        } catch (err) {
          reportSideEffectFailure('acp-observation-ledger', err);
          errors.push(err);
        }
      }
      if (errors.length > 0) throw errors[0];
    },
    getArtifactLifecycle: () => activeServices?.artifactLifecycle ?? null,
    getUsageAccounting: () => activeServices?.usageAccounting ?? null,
    getTelemetryHost: () => activeServices?.telemetryHost ?? null,
    getLiveLogIndex: () => activeServices?.liveLogIndex ?? null,
    getLaneService: () => activeServices?.laneService ?? null,
    getRunLaneCoordinator: () => activeServices?.runLaneCoordinator ?? null,
    getPhaseHandoffCoordinator: () => activeServices?.phaseHandoffCoordinator ?? null,
    resolveHandoffRepresentation: (attemptId) =>
      activeServices?.phaseHandoffCoordinator.resolveHandoffRepresentation(attemptId) ?? null,
    resolveHandoffContentDigest: (handoffId) =>
      activeServices?.phaseHandoffCoordinator.resolveHandoffContentDigest(handoffId) ?? null,
    getReportingService: () => activeServices?.reportingService ?? null,
    getChangeReviewService: () => activeServices?.changeReviewService ?? null,
    getPhaseContextApi: () => createPhaseContextApi(() => activeServices?.phaseHandoffCoordinator ?? null),
    getAcpSessionBindingStore: () => activeServices?.acpRuntimeStore.sessionBindings ?? null,
    allocateAcpConnectionGeneration: () =>
      activeServices?.acpRuntimeStore.allocateConnectionGeneration() ?? null,
    getProtectedRunIds: () => querySqliteProtectedRunIds(activeServices, reportSideEffectFailure),
    getDatabaseProtectedPaths,
    isRecoveryEnvelopeProtected: (runSegment, handoverSegment) =>
      isRecoveryEnvelopeProtectedForServices(activeServices, runSegment, handoverSegment),
    isRecoveryRunProtected: (runSegment) => isRecoveryRunProtectedForServices(activeServices, runSegment),
    onTerminalRun(summary) {
      if (activeServices === null) return;
      acpObservationRecorder.flush();
      activeServices.usageWiring.onTerminalRun(summary);
      activeServices.attemptWiring.onTerminalRun(summary);
      try {
        const matchedRun = Object.values(deps.store.getRunMap()).find(
          (candidate) => candidate.id === summary.runId
        );
        const handoff = matchedRun?.envelope?.phaseHandoff;
        if (handoff?.handoffId != null && handoff.revision != null) {
          const cleanCompletion =
            summary.status === 'completed' || summary.status === 'succeeded';
          activeServices.phaseHandoffCoordinator.settleAttemptDispatch({
            handoffId: handoff.handoffId,
            revision: handoff.revision,
            targetAttemptId: handoff.attemptId,
            delivered: cleanCompletion
          });
        }
        if (
          (summary.status === 'completed' ||
            summary.status === 'failed' ||
            summary.status === 'canceled') &&
          !isChildOfActiveComposableRun(deps.store, matchedRun?.featureId)
        ) {
          void activeServices.runLaneCoordinator.onRunTerminal({
            runId: summary.runId,
            laneId: matchedRun?.laneId,
            status: summary.status
          }).catch((err: unknown) => reportSideEffectFailure('lane-settlement', err));
        }
      } catch (err) {
        // Best-effort handoff dispatch and lane settlement.
        reportSideEffectFailure('handoff-and-lane-settlement', err);
      }
    },
    completeRootExecutionLane(params) {
      if (activeServices === null) return;
      void activeServices.runLaneCoordinator.onRunTerminal({
        runId: params.rootExecutionId,
        laneId: params.laneId,
        status: params.status
      }).catch((err: unknown) => reportSideEffectFailure('lane-settlement', err));
    },
    recordAcpObservation(event) {
      if (activeServices === null) return;
      const now = Date.now();
      const sessionId = event.observation.acpSessionId || `${event.attemptId}-session`;
      try {
        acpObservationRecorder.record(
          {
            profileId: event.projection.profileId,
            attemptId: event.attemptId,
            observation: event.observation
          },
          now
        );
        const streamKey = `${event.runId ?? 'adhoc'}:${event.attemptId}`;
        if (openedLogStreams.shouldOpen(streamKey, sessionId)) {
          activeServices.liveLogIndex.openStream({
            streamKey,
            generation: sessionId,
            captureMode: 'captured',
            nowMs: now
          });
          openedLogStreams.markOpened(streamKey, sessionId);
        }
      } catch (err) {
        // Best-effort observation ledger recording.
        reportSideEffectFailure('acp-observation-ledger', err);
      }
      if (event.observation.kind === 'usage') {
        coordinator.recordAcpUsageUpdate(event.observation.usage, event.observation.binding);
      }
    },
    recordAcpUsageUpdate(update, binding) {
      if (activeServices === null) return;
      activeServices.usageWiring.recordAcpUsageUpdate(update, binding);
    },
    get legacyStorageRoot() { return legacyStorageRoot; },
    closeForPurge() {
      closingForPurgePromise ??= (() => {
        purgeSuspended = true;
        return closeSqliteCutoverCoordinatorForPurge({
          ownsRegistration: () => !closed && cutoverRegistry.getCoordinator(deps.store) === coordinator,
          activatingPromise, passiveProbePromise, getPendingDisposalPromise: () => pendingDisposalPromise, operationalMemento, catalogFs,
          takeActiveServices: () => { acpObservationRecorder.flush(); const cur = activeServices; activeServices = null; openedLogStreams.clear(); return cur; },
          unregisterWorkflowComposition: (wf) => unregisterProductionWorkflowComposition(deps.store, wf)
        });
      })();
      return closingForPurgePromise;
    },
    async resumeAfterAbortedPurge(reactivatePrimary = false) {
      if (closed || cutoverRegistry.getCoordinator(deps.store) !== coordinator) return;
      purgeSuspended = false; closingForPurgePromise = null;
      if (!hasPendingPurgeIntent()) catalogFs?.setPurgeFenced?.(false);
      canonicalOperationalAttached = false; canonicalCatalogAttached = false; attachedOperational = false; attachedCatalog = false; canonicalPassiveAttached = false; legacyPassiveAttached = false;
      const activated = reactivatePrimary || (deps.isWorkspaceTrusted() && (await deps.hasPrimacy())) ? await coordinator.activatePrimary() : null;
      if (activated === null && !isInactive()) await probePassiveSnapshots();
    },
    finalizePurgeTeardown() { if (cutoverRegistry.getCoordinator(deps.store) === coordinator) catalogFs?.setPurgeFenced?.(true); closed = true; purgeSuspended = false; cutoverRegistry.unregisterCoordinator(deps.store, coordinator); },
    waitForPendingDisposal: (timeoutMs) => awaitBoundedSqliteTeardown(pendingDisposalPromise, timeoutMs),
    close
  };

  cutoverRegistry.registerCoordinator(deps.store, coordinator, { allowMissingCatalogFs: catalogFs === undefined && !deps.isWorkspaceTrusted() });
  if (deps.subscribePrimacyLost !== undefined) deps.disposables.push(deps.subscribePrimacyLost(demoteOnPrimacyLoss));
  if (deps.subscribePrimacyGained !== undefined) deps.disposables.push(deps.subscribePrimacyGained(() => { if (!isInactive() && activeServices === null) void coordinator.activatePrimary().catch((err: unknown) => deps.logger.warn('sqlite cutover: primacy-regain activation failed', { reason: err instanceof Error ? err.name : typeof err })); }));
  deps.disposables.push({ dispose: close });
  return coordinator;
}

export { createDynamicStorageDetailsReader, createDynamicUsageAccountingReader, schedulePrimarySqliteIntegrityCheck, ProtectedRunIdsUnavailableError, querySqliteProtectedRunIds, replayTelemetrySpoolAfterSettling, sweepWithReadableProtection };
