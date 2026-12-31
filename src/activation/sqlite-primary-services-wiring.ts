// FR-R3-136 (T1525a) — TRUST CLASSIFICATION: NO PRODUCER ACT.
// Primary writable SQLite store open and domain-service wiring extracted from
// `src/activation/sqlite-cutover-wiring.ts` (R2-24). Runs only when invoked by
// `SqliteCutoverCoordinator.activatePrimary()` after trust and primacy checks.

import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';

import type { AuditLogWriter } from '../audit/audit-log-writer';
import { readExtensionVersion } from '../lib/build-identity';
import type { SanitizedLogger } from '../lib/logger';
import type { SideEffectFailureReport } from '../lib/side-effect-failure-reporter';
import {
  createSqliteAcpDurableRuntimeStore,
  type AcpDurableRuntimeStore
} from '../services/acp-runtime/acp-durable-runtime-store';
import {
  createArtifactLifecycleService,
  type ArtifactLifecycleService
} from '../services/artifact-lifecycle';
import { createLifecycleAuditSink } from '../services/artifact-lifecycle/lifecycle-audit-sink';
import {
  createChangeReviewService,
  integrationStoreSource,
  type ChangeReviewService
} from '../services/change-review';
import {
  createExecFileGitRunner,
  createRunLaneCoordinator,
  LaneService,
  type RunLaneCoordinator
} from '../services/execution-lanes';
import { IntegrationStore } from '../services/execution-lanes/integration-store';
import { createSpawnCheck } from '../services/execution-lanes/verification-runner';
import {
  createPhaseHandoffCoordinator,
  createSqliteHandoffStore,
  type PhaseHandoffCoordinator
} from '../services/phase-context';
import { createLiveLogIndex, type LiveLogIndex } from '../services/phase-log/live-log-index';
import {
  createRecoveryHandoffService,
  type RecoveryEnvelopePort,
  type RecoveryHandoffService
} from '../services/recovery-handoff';
import {
  createReportingService,
  type ReportingService
} from '../services/reporting';
import {
  assertNoSymlinkedSqlitePath,
  relocateLegacySqliteStore,
  RelocationWalFilesystemRefusedError,
  SqliteApplicationStore,
  wireAndReconcileStoreAttemptPersistence,
  type AttemptPersistenceWiring,
  type IntegrityWorkerHandle,
  type SqliteHostEngineSupportProbe,
  type StoreRelocationOutcome,
  type SwitchableCatalogFsAdapter
} from '../services/sqlite-store';
import type { FilesystemTypeVerdict } from '../services/sqlite-store/filesystem-type-detector';
import {
  createTelemetryHostService,
  type TelemetryHostService
} from '../services/telemetry-host/telemetry-host-service';
import { metricsRollupLegacySource } from '../services/usage-accounting/legacy-epoch';
import {
  createUsageAccountingService,
  type UsageAccountingService
} from '../services/usage-accounting/usage-accounting-service';
import {
  createUsageAccountingWiring,
  type UsageAccountingWiring
} from '../services/usage-accounting/usage-accounting-wiring';
import { createAttemptCostEstimator } from '../services/workflow-execution/attempt-cost-estimator';
import {
  createCutoverAuthorityGuard,
  createDesktopWorkflowComposition,
  defaultCapabilityAssessment,
  registerProductionWorkflowComposition,
  unregisterProductionWorkflowComposition,
  type ProductionWorkflowComposition
} from '../services/workflow-execution/production-workflow-composition';
import { assessStrictCostCapability } from '../services/workflow-execution/production-workflow-helpers';
import type { SwitchableOperationalMemento } from '../state/sqlite-operational-backing';
import type { WorkspaceStateStore } from '../state/workspace-state';
import {
  wireGlobalStorageRetentionSweeps,
  type GlobalStorageRetentionSweepsHandle
} from './global-storage-retention-wiring';
import {
  abortIfInterruptedWorkspaceStorePurge,
  abortIfPostCutoverDatabaseMissing,
  assessDurableHandoffCapability,
  buildContainedByteProbe,
  buildDurableHandoffSeam,
  buildNodeLifecycleFs,
  buildOwnerResolver,
  buildScanRoots,
  buildSecretPort,
  disposeSqliteRuntimeResourcesAsync,
  replayTelemetrySpoolAfterSettling,
  reportRelocationOutcome,
  reportSqliteOpenFailure,
  schedulePrimarySqliteIntegrityCheck,
  verifyHostSqliteEngineBeforeCutover,
  warnIfSqliteEngineBelowRecommendedFloor
} from './sqlite-cutover-helpers';
import {
  readLanesEnabled,
  readLanesLiveCap,
  readLanesProvisioningDeadlineMs,
  readLiveHostSpendCapMicrousd,
  readProcessEnvironmentPolicy,
  readStrictAttemptUpperBoundMicrousd,
  readTelemetryExportUserSettings
} from './uncached-settings-accessors';
import { createDesktopOwnershipFenceForStore } from './workflow-ownership-fence';

export interface SqliteCutoverServices {
  readonly sqliteStore: SqliteApplicationStore;
  readonly artifactLifecycle: ArtifactLifecycleService;
  readonly usageAccounting: UsageAccountingService;
  readonly usageWiring: UsageAccountingWiring;
  readonly attemptWiring: AttemptPersistenceWiring;
  readonly telemetryHost: TelemetryHostService;
  readonly liveLogIndex: LiveLogIndex;
  readonly recoveryHandoff: RecoveryHandoffService;
  readonly laneService: LaneService;
  readonly runLaneCoordinator: RunLaneCoordinator;
  readonly phaseHandoffCoordinator: PhaseHandoffCoordinator;
  readonly acpRuntimeStore: AcpDurableRuntimeStore;
  readonly reportingService: ReportingService;
  readonly changeReviewService: ChangeReviewService;
  readonly workflowComposition: ProductionWorkflowComposition;
  readonly disposeTelemetryConfig?: () => void;
  readonly disposeIntegrityWorkerAsync?: () => Promise<void>;
  readonly disposeRetentionSweepsAsync?: () => Promise<void>;
}

export interface CreateSqliteCutoverCoordinatorDeps {
  readonly context: Pick<vscode.ExtensionContext, 'storageUri' | 'globalStorageUri' | 'subscriptions'> & {
    readonly extension?: { readonly packageJSON?: unknown } | undefined;
    readonly secrets?: (Pick<vscode.SecretStorage, 'get'> & Partial<Pick<vscode.SecretStorage, 'onDidChange'>>) | undefined;
  };
  readonly workspaceRoot: string;
  readonly store: WorkspaceStateStore;
  readonly auditWriter: AuditLogWriter;
  readonly envelopes: RecoveryEnvelopePort;
  readonly pinnedRunIds: () => ReadonlySet<string>;
  readonly logger: SanitizedLogger;
  readonly isWorkspaceTrusted: () => boolean;
  readonly hasPrimacy: () => Promise<boolean>;
  readonly subscribePrimacyLost?: (listener: () => void) => vscode.Disposable;
  readonly subscribePrimacyGained?: ((listener: () => void) => vscode.Disposable) | undefined;
  readonly disposables: vscode.Disposable[];
  /** Optional operator notice callback (defaults to `vscode.window.showWarningMessage`). */
  readonly notifyOperator?: ((message: string) => void | Promise<void>) | undefined;
  /** Optional filesystem type for canonical storage root (enables deterministic WAL-refusal testing). */
  readonly canonicalFilesystemType?: string | undefined;
  /** Optional filesystem type for legacy storage root (test seam). */
  readonly legacyFilesystemType?: string | undefined;
  /** Optional host filesystem verdict probe (defaults to OS mount detector). */
  readonly detectFilesystemType?: ((targetPath: string) => Promise<FilesystemTypeVerdict>) | undefined;
  /** Optional additional legacy storage roots to inspect during one-time relocation (test seam). */
  readonly additionalLegacyStorageRoots?: readonly string[] | undefined;
  /** Optional host SQLite engine probe executed before relocation and store open (test seam). */
  readonly probeSqliteEngineSupport?: (() => SqliteHostEngineSupportProbe) | undefined;
}

export interface OpenPrimarySqliteServicesInput {
  readonly deps: CreateSqliteCutoverCoordinatorDeps;
  readonly scopeId: string;
  readonly globalStorageRoot: string;
  readonly legacyStorageRoot: string | undefined;
  readonly operationalMemento: SwitchableOperationalMemento | undefined;
  readonly catalogFs: SwitchableCatalogFsAdapter | undefined;
  readonly reportSideEffectFailure: SideEffectFailureReport;
  readonly onActiveLocationResolved: (location: {
    readonly activeStorageRoot: string;
    readonly activeDatabasePath: string;
    readonly preservedUnselectedPaths: readonly string[];
    readonly legacyRetired: boolean;
  }) => void;
  readonly getProtectedPaths: () => readonly string[];
  readonly isClosed: () => boolean;
}

function defaultNotifyOperator(message: string): void {
  void vscode.window.showWarningMessage(message);
}

export function emitOperatorNotice(
  deps: CreateSqliteCutoverCoordinatorDeps,
  message: string
): void {
  try {
    const fn = deps.notifyOperator ?? defaultNotifyOperator;
    void Promise.resolve(fn(message)).catch(() => undefined);
  } catch {
    // Best-effort operator notice must never crash activation.
  }
}

async function relocateAndOpenPrimaryStore(input: OpenPrimarySqliteServicesInput): Promise<{
  readonly sqliteStore: SqliteApplicationStore;
  readonly activeStorageRoot: string;
  readonly activeDatabasePath: string;
} | null> {
  const { deps, scopeId, globalStorageRoot, legacyStorageRoot } = input;
  if (
    abortIfInterruptedWorkspaceStorePurge({
      operationalMemento: input.operationalMemento,
      catalogFs: input.catalogFs,
      scopeId,
      logger: deps.logger,
      notify: (m) => emitOperatorNotice(deps, m)
    })
  ) {
    return null;
  }
  const engineProbe = verifyHostSqliteEngineBeforeCutover({
    probeEngine: deps.probeSqliteEngineSupport,
    isClosed: input.isClosed(),
    scopeId,
    operationalMemento: input.operationalMemento,
    logger: deps.logger,
    notify: (m) => emitOperatorNotice(deps, m)
  });
  if (engineProbe === null) return null;

  let relocationOutcome: StoreRelocationOutcome;
  try {
    relocationOutcome = await relocateLegacySqliteStore({
      scopeId,
      globalStorageUri: globalStorageRoot,
      legacyStorageUri: legacyStorageRoot,
      additionalLegacyStorageRoots: deps.additionalLegacyStorageRoots,
      canonicalFilesystemType: deps.canonicalFilesystemType,
      legacyFilesystemType: deps.legacyFilesystemType,
      detectFilesystemType: deps.detectFilesystemType,
      logger: deps.logger,
      verifyPrimacy: deps.hasPrimacy
    });
  } catch (error) {
    if (input.isClosed()) return null;
    const isWalFsRefusal = error instanceof RelocationWalFilesystemRefusedError;
    input.operationalMemento?.setDurableBatchUnavailableReason(
      isWalFsRefusal ? 'network-share-wal-unsupported' : 'relocation-aborted'
    );
    deps.logger.warn('sqlite cutover: relocation aborted', {
      reason: isWalFsRefusal ? error.reason : error instanceof Error ? error.name : 'unknown'
    });
    if (isWalFsRefusal) {
      emitOperatorNotice(
        deps,
        `Schegent refused to open the operational SQLite store on a WAL-ineligible network filesystem (${error.canonicalVerdict.filesystemType}).`
      );
    }
    return null;
  }

  if (input.isClosed()) return null;

  if (relocationOutcome.outcome === 'refused_newer_schema') {
    input.operationalMemento?.setDurableBatchUnavailableReason('refused-newer-schema');
    deps.logger.warn('sqlite cutover: refused relocation for newer schema', {
      reason: relocationOutcome.reason,
      recordedVersion: relocationOutcome.recordedVersion,
      maxSupportedVersion: relocationOutcome.maxSupportedVersion,
      offendingPath: relocationOutcome.offendingPath
    });
    emitOperatorNotice(
      deps,
      `Schegent refused to open or relocate the operational SQLite database (${relocationOutcome.reason}). Update Schegent before opening this workspace.`
    );
    return null;
  }

  const activeStorageRoot = relocationOutcome.activeStorageRoot;
  const activeDatabasePath = relocationOutcome.activeDatabasePath;
  const activeSourceKind = relocationOutcome.activeSourceKind;
  const legacyRetired =
    activeSourceKind === 'host_global_storage_uri' &&
    relocationOutcome.retirementPending !== true;

  input.onActiveLocationResolved({
    activeStorageRoot,
    activeDatabasePath,
    preservedUnselectedPaths: relocationOutcome.preservedUnselectedPaths,
    legacyRetired
  });
  reportRelocationOutcome(relocationOutcome, deps.logger, (msg) => emitOperatorNotice(deps, msg));

  if (
    input.isClosed() ||
    input.operationalMemento?.readPurgeIntent()?.scopeId === scopeId ||
    !(await deps.hasPrimacy()) ||
    input.isClosed()
  ) {
    return null;
  }
  if (
    await abortIfPostCutoverDatabaseMissing({
      operationalMemento: input.operationalMemento,
      scopeId,
      activeDatabasePath,
      logger: deps.logger,
      notify: (m) => emitOperatorNotice(deps, m)
    })
  ) {
    return null;
  }

  let sqliteStore: SqliteApplicationStore;
  try {
    const activeVerdict = relocationOutcome.activeFilesystemVerdict;
    sqliteStore = await SqliteApplicationStore.openAtTrustedLocation(
      {
        trustedRootDir: activeStorageRoot,
        relativeSegments: ['sqlite', scopeId],
        databaseFileName: 'schegent-state.db',
        sourceKind: activeSourceKind,
        filesystemType:
          activeVerdict?.filesystemType ??
          (activeSourceKind === 'host_global_storage_uri'
            ? deps.canonicalFilesystemType
            : deps.legacyFilesystemType),
        filesystemClassification: activeVerdict?.classification,
        detectFilesystemType: deps.detectFilesystemType
      },
      undefined,
      (message, fields) => deps.logger.warn(message, fields)
    );
  } catch (error) {
    reportSqliteOpenFailure({
      error,
      isClosed: input.isClosed(),
      scopeId,
      operationalMemento: input.operationalMemento,
      logger: deps.logger,
      notify: (m) => emitOperatorNotice(deps, m)
    });
    return null;
  }
  warnIfSqliteEngineBelowRecommendedFloor(sqliteStore.writerConnection, engineProbe, deps.logger);
  return { sqliteStore, activeStorageRoot, activeDatabasePath };
}

export async function openPrimarySqliteServices(
  input: OpenPrimarySqliteServicesInput
): Promise<SqliteCutoverServices | null> {
  const { deps, scopeId } = input;
  const opened = await relocateAndOpenPrimaryStore(input);
  if (opened === null) return null;
  const { sqliteStore, activeStorageRoot, activeDatabasePath } = opened;

  let createdTelemetryHost: TelemetryHostService | null = null;
  let createdUsageAccounting: UsageAccountingService | null = null;
  let createdReportingService: ReportingService | null = null;
  let usageWiring: UsageAccountingWiring | null = null;
  let attemptWiring: AttemptPersistenceWiring | null = null;
  let workflowComposition: ProductionWorkflowComposition | null = null;
  let configSub: vscode.Disposable | null = null;
  let secretSub: vscode.Disposable | null = null;
  let integrityWorkerHandle: IntegrityWorkerHandle | null = null;
  let retentionSweepsSub: GlobalStorageRetentionSweepsHandle | null = null;
  const cleanupPartial = async (): Promise<void> => {
    sqliteStore.suppressCleanShutdown();
    const ownedShared = !input.isClosed();
    if (workflowComposition !== null) {
      unregisterProductionWorkflowComposition(deps.store, workflowComposition);
    }
    await disposeSqliteRuntimeResourcesAsync({
      operationalMemento: input.operationalMemento,
      catalogFs: input.catalogFs,
      clearDetachedWriter: ownedShared,
      disposeTelemetryConfig: () => {
        for (const sub of [attemptWiring, retentionSweepsSub, integrityWorkerHandle, configSub, secretSub]) {
          try {
            sub?.dispose();
          } catch {
            // best-effort
          }
        }
      },
      disposeIntegrityWorkerAsync: () => integrityWorkerHandle?.disposeAsync() ?? Promise.resolve(),
      disposeRetentionSweepsAsync: () => retentionSweepsSub?.disposeAsync() ?? Promise.resolve(),
      usageAccounting: createdUsageAccounting,
      usageWiring,
      reportingService: createdReportingService,
      workflowComposition,
      telemetryHost: createdTelemetryHost,
      sqliteStore
    });
  };
  if (input.isClosed()) {
    await cleanupPartial();
    return null;
  }

  try {
    input.operationalMemento?.attachSqlite(sqliteStore, scopeId);
    await input.operationalMemento?.flushCutoverAuthority();
    integrityWorkerHandle = schedulePrimarySqliteIntegrityCheck({
      operationalMemento: input.operationalMemento,
      sqliteStore,
      activeDatabasePath,
      trustedRootDir: activeStorageRoot,
      scopeId,
      isClosed: input.isClosed,
      disposables: deps.disposables,
      logger: deps.logger
    });
    if (input.catalogFs !== undefined) {
      await input.catalogFs.attachSqlite(sqliteStore, scopeId, undefined, () => !input.isClosed());
      if (input.isClosed()) {
        await cleanupPartial();
        return null;
      }
    }

    const probe = buildContainedByteProbe(deps.workspaceRoot);
    let lifecycleAuditHealthy = true;
    const artifactLifecycle = createArtifactLifecycleService({
      conn: sqliteStore.writerConnection,
      nowMs: () => Date.now(),
      fs: buildNodeLifecycleFs([deps.workspaceRoot, activeStorageRoot], input.getProtectedPaths),
      probe,
      audit: createLifecycleAuditSink({
        writer: deps.auditWriter,
        logger: deps.logger,
        onAppendFailed: () => {
          lifecycleAuditHealthy = false;
        }
      }),
      isAuditHealthy: () => lifecycleAuditHealthy,
      scanRoots: buildScanRoots(deps.workspaceRoot),
      resolveOwner: buildOwnerResolver(deps.store, sqliteStore.writerConnection),
      workspaceRoot: deps.workspaceRoot,
      workspaceId: scopeId,
      pinnedRunIds: deps.pinnedRunIds
    });

    await artifactLifecycle.reconcileAfterRestart({
      trusted: true,
      primary: true,
      auditHealthy: lifecycleAuditHealthy
    });
    if (input.isClosed()) {
      await cleanupPartial();
      return null;
    }

    const usageAccounting = createUsageAccountingService({
      conn: sqliteStore.writerConnection,
      nowUtc: () => new Date().toISOString(),
      monotonicMs: () => performance.now(),
      workspaceId: scopeId,
      logger: deps.logger
    });
    createdUsageAccounting = usageAccounting;
    await usageAccounting.importLegacyEpoch(metricsRollupLegacySource(deps.workspaceRoot));
    if (input.isClosed()) {
      await cleanupPartial();
      return null;
    }

    const serviceVersion = readExtensionVersion(deps.context);
    const telemetryHost = createTelemetryHostService({
      sqliteStore,
      storageRoot: activeStorageRoot,
      scopeId,
      secrets: buildSecretPort(deps.context.secrets),
      isWorkspaceTrusted: deps.isWorkspaceTrusted,
      ...(serviceVersion !== undefined ? { serviceVersion } : {}),
      reportSideEffectFailure: input.reportSideEffectFailure
    });
    createdTelemetryHost = telemetryHost;
    telemetryHost.configureFromUserSettings(readTelemetryExportUserSettings());
    configSub = vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('schegent.telemetry.export')) {
        telemetryHost.configureFromUserSettings(readTelemetryExportUserSettings());
      }
    });
    const boundConfigSub = configSub;
    const secretsPort = deps.context.secrets;
    secretSub =
      secretsPort !== undefined && typeof secretsPort.onDidChange === 'function'
        ? secretsPort.onDidChange((event) => {
            telemetryHost.invalidateCredential(event.key);
          })
        : null;
    const boundSecretSub = secretSub;

    usageWiring = createUsageAccountingWiring({
      service: usageAccounting,
      auditWriter: deps.auditWriter,
      subscriptions: deps.disposables,
      logger: deps.logger,
      onAcceptedObservation: (observationId) => {
        telemetryHost.offerAcceptedObservationById(observationId);
      },
      onAcceptedAttemptOutcome: (params) => {
        telemetryHost.offerAcceptedAttemptOutcome(params);
      }
    });

    const liveLogIndex = createLiveLogIndex(sqliteStore.writerConnection);
    const acpRuntimeStore = createSqliteAcpDurableRuntimeStore(sqliteStore.writerConnection, scopeId);

    const recoveryHandoff = createRecoveryHandoffService({
      conn: sqliteStore.writerConnection,
      lifecycle: artifactLifecycle,
      probe,
      envelopes: deps.envelopes,
      acpSessionBindings: acpRuntimeStore.sessionBindings,
      clock: () => Date.now()
    });
    recoveryHandoff.reopen();

    const laneService = LaneService.open({
      connection: sqliteStore.writerConnection,
      workspaceRoot: deps.workspaceRoot,
      storageDir: activeStorageRoot,
      workspaceId: scopeId,
      liveLaneCap: readLanesLiveCap(deps.workspaceRoot),
      provisioningDeadlineMs: readLanesProvisioningDeadlineMs(deps.workspaceRoot),
      git: createExecFileGitRunner(),
      spawnCheck: createSpawnCheck({
        environmentPolicy: () => readProcessEnvironmentPolicy(deps.workspaceRoot)
      }),
      clock: () => Date.now(),
      random: (size) => randomBytes(size),
      authorizeApproval: () => false
    });
    try {
      await laneService.reconcile();
    } catch (laneError) {
      if (!(laneError instanceof Error) || laneError.name !== 'LaneGitError') {
        deps.logger.warn('sqlite cutover: lane reconciliation skipped', {
          reason: laneError instanceof Error ? laneError.name : 'unknown'
        });
      }
    }
    if (input.isClosed()) {
      await cleanupPartial();
      return null;
    }

    const runLaneCoordinator = createRunLaneCoordinator({
      getLaneService: () => laneService,
      isLanesEnabled: () => readLanesEnabled(deps.workspaceRoot),
      primaryWorkspaceRoot: deps.workspaceRoot
    });
    await runLaneCoordinator.refreshCacheFromStore();
    if (input.isClosed()) {
      await cleanupPartial();
      return null;
    }

    const handoffStore = createSqliteHandoffStore(sqliteStore.writerConnection);
    const phaseHandoffCoordinator = createPhaseHandoffCoordinator({
      store: handoffStore,
      primaryWorkspaceRoot: deps.workspaceRoot,
      workspaceId: scopeId,
      lifecycle: artifactLifecycle,
      resolveExecutionRoot: (runId) => runLaneCoordinator.resolveExecutionRootSyncOrCached(runId),
      resolveLaneId: (runId) => runLaneCoordinator.resolveLaneIdForRun(runId)
    });
    phaseHandoffCoordinator.reconcileInterruptedDispatches();

    const hostTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const reportingService = createReportingService({
      conn: sqliteStore.writerConnection,
      readPool: sqliteStore.readPool,
      workspaceId: scopeId,
      workspaceRoot: deps.workspaceRoot,
      nowMs: () => Date.now(),
      monotonicMs: () => performance.now(),
      hostTimezone,
      accounting: usageAccounting,
      logger: {
        warn: (code, ctx) => {
          deps.logger.warn(code, ctx);
        }
      }
    });
    createdReportingService = reportingService;
    await reportingService.reconcileExports();
    if (input.isClosed() || !(await deps.hasPrimacy()) || input.isClosed()) {
      await cleanupPartial();
      return null;
    }

    const changeReviewService = createChangeReviewService({
      source: integrationStoreSource(new IntegrationStore(sqliteStore.writerConnection), scopeId),
      git: createExecFileGitRunner(),
      cwd: deps.workspaceRoot
    });

    const durableHandoffSeam = buildDurableHandoffSeam(artifactLifecycle, sqliteStore.writerConnection);

    workflowComposition = createDesktopWorkflowComposition({
      store: deps.store,
      workspaceRoot: deps.workspaceRoot,
      isWorkspaceTrusted: deps.isWorkspaceTrusted,
      ...createDesktopOwnershipFenceForStore(deps.store),
      durableHandoffSeam,
      phaseHandoffCoordinator,
      attemptCostEstimator: createAttemptCostEstimator({
        readOperatorFloorMicrousd: readStrictAttemptUpperBoundMicrousd,
        readLiveHostCapMicrousd: readLiveHostSpendCapMicrousd
      }),
      cutoverAuthorityGuard: createCutoverAuthorityGuard({
        mode: 'post-cutover-strict',
        storeAuthority: 'sqlite-f04',
        runtimeAuthority: 'acp-f13'
      }),
      assessBackendCapability: (backendId, capability) =>
        capability === 'durable-handoff'
          ? assessDurableHandoffCapability(backendId, durableHandoffSeam)
          : assessStrictCostCapability(backendId, capability, readStrictAttemptUpperBoundMicrousd) ??
            defaultCapabilityAssessment(backendId, capability)
    });
    registerProductionWorkflowComposition(deps.store, workflowComposition);

    attemptWiring = wireAndReconcileStoreAttemptPersistence({
      scopeId,
      store: deps.store,
      transactions: sqliteStore.transactions,
      auditWriter: deps.auditWriter,
      subscriptions: deps.disposables,
      resolveLaneId: (runId) => runLaneCoordinator.resolveLaneIdForRun(runId) ?? null,
      logger: deps.logger
    });
    void replayTelemetrySpoolAfterSettling(telemetryHost, input.reportSideEffectFailure);
    retentionSweepsSub = wireGlobalStorageRetentionSweeps({
      sqliteStore,
      storageRoot: activeStorageRoot,
      scopeId,
      workspaceRoot: deps.workspaceRoot,
      isWorkspaceTrusted: deps.isWorkspaceTrusted,
      hasPrimacy: deps.hasPrimacy,
      getProtectedRunIds: () =>
        new Set([...deps.pinnedRunIds(), ...reportingService.activeExportRootIds()]),
      isClosed: input.isClosed,
      logger: deps.logger
    });

    input.operationalMemento?.configureDetachedTrustedSqliteWriter({
      databasePath: activeDatabasePath,
      scopeId,
      canWrite: async () =>
        !input.isClosed() && deps.isWorkspaceTrusted() && (await deps.hasPrimacy()) && !input.isClosed(),
      openStore: (databasePath) => {
        if (path.resolve(databasePath) !== path.resolve(activeDatabasePath)) {
          throw new Error('detached SQLite writer refused: path does not match active database path');
        }
        assertNoSymlinkedSqlitePath(databasePath);
        return new SqliteApplicationStore({
          databasePath,
          onWalHealth: (message, fields) => deps.logger.warn(message, fields),
          journalMode: 'wal'
        });
      }
    });

    return {
      sqliteStore,
      artifactLifecycle,
      usageAccounting,
      usageWiring,
      attemptWiring,
      telemetryHost,
      liveLogIndex,
      recoveryHandoff,
      laneService,
      runLaneCoordinator,
      phaseHandoffCoordinator,
      acpRuntimeStore,
      reportingService,
      changeReviewService,
      workflowComposition,
      disposeTelemetryConfig: () => {
        for (const sub of [attemptWiring, retentionSweepsSub, integrityWorkerHandle, boundConfigSub, boundSecretSub]) {
          try {
            sub?.dispose();
          } catch {
            // best-effort
          }
        }
      },
      disposeIntegrityWorkerAsync: () => integrityWorkerHandle?.disposeAsync() ?? Promise.resolve(),
      disposeRetentionSweepsAsync: () => retentionSweepsSub?.disposeAsync() ?? Promise.resolve()
    };
  } catch (error) {
    if (!input.isClosed()) {
      input.operationalMemento?.setDurableBatchUnavailableReason('sqlite-init-failed');
    }
    await cleanupPartial();
    deps.logger.warn('sqlite cutover: initialization failed', {
      reason: error instanceof Error ? error.name : 'unknown'
    });
    return null;
  }
}
