// FR-R3-136 (T1525a) — TRUST CLASSIFICATION: NO PRODUCER ACT.
// Pure helper factories for `sqlite-cutover-wiring.ts`: contained artifact-lifecycle
// filesystem adapters (enforcing protected SQLite database paths), contained workspace
// byte readers, scan roots, owner resolution, and relocation outcome notices.

import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

import type { SanitizedLogger } from '../lib/logger';
import type { SideEffectFailureReport } from '../lib/side-effect-failure-reporter';
import type { StorageDetailsReader } from '../contracts/sidebar-ipc/storage-details';
import type { UsageAccountingReader } from '../contracts/sidebar-ipc/usage-accounting';
import { createStorageDetailsReader } from '../headless/artifact-lifecycle-api';
import { createUsageAccountingReader } from '../headless/usage-accounting-api';
import { resolveContainedLink } from '../lib/path-containment';
import { isTargetProtectedPathSync } from '../lib/protected-path-match';
import { openWithinRoot } from '../lib/safe-open';
import { HANDOFF_ACCEPTED_STORE_KINDS } from '../contracts/recovery-handoff/handoff-types';
import {
  ArtifactRecordStore,
  type ArtifactByteProbe,
  type ArtifactLifecycleService,
  type ArtifactLocator,
  type LifecycleFs,
  type OwnerResolver,
  type StorageScanRoot
} from '../services/artifact-lifecycle';
import {
  assessRecoveryEnvelopeProtection,
  handoffOwnerResolution
} from '../services/recovery-handoff';
import { assessRunSegmentProtection } from '../services/recovery-handoff/handoff-envelope-protection';
import {
  probeHostSqliteEngineSupport,
  SqliteUnsupportedEngineError,
  startSqliteIntegrityWorker,
  type IntegrityWorkerHandle,
  type NodeSqliteConnection,
  type SqliteApplicationStore,
  type SqliteHostEngineSupportProbe,
  type StoreRelocationOutcome,
  type SwitchableCatalogFsAdapter
} from '../services/sqlite-store';
import {
  SQLITE_MIN_RISK_ACCEPTED_HOST_ENGINE_VERSION,
  SQLITE_MIN_SUPPORTED_ENGINE_VERSION,
  SQLITE_MIN_UPSTREAM_VSCODE_HOST_VERSION,
  type StorageAuthorityDiagnostics
} from '../contracts/sqlite-store/schema-types';
import type { TelemetrySecretPort } from '../contracts/telemetry-export';
import type { TelemetryHostService } from '../services/telemetry-host/telemetry-host-service';
import type { UsageAccountingService } from '../services/usage-accounting/usage-accounting-service';
import type { UsageAccountingWiring } from '../services/usage-accounting/usage-accounting-wiring';
import {
  createWorkflowRefusalOutcome,
  type DurableArtifactHandoverSeam,
  type ProductionWorkflowComposition
} from '../services/workflow-execution/production-workflow-composition';
import {
  PostCutoverMementoWriteForbiddenError,
  type SwitchableOperationalMemento
} from '../state/sqlite-operational-backing';
import { isTerminalRunStatus } from '../state/workflow-run';
import type { InitializeResult, WorkspaceStateStore } from '../state/workspace-state';
import { completeInterruptedResetOnActivation } from '../commands/reset-wiring';

export function buildNodeLifecycleFs(
  allowedRoots: readonly string[],
  getProtectedPaths: () => readonly string[]
): LifecycleFs {
  return {
    async lstat(absolutePath) {
      try {
        const st = await fsp.lstat(absolutePath);
        const kind = st.isSymbolicLink()
          ? 'symlink'
          : st.isDirectory()
            ? 'directory'
            : st.isFile()
              ? 'file'
              : 'other';
        return { kind, sizeBytes: st.size, mtimeMs: st.mtimeMs };
      } catch {
        return null;
      }
    },
    async readdir(absolutePath) {
      try {
        return await fsp.readdir(absolutePath);
      } catch {
        return [];
      }
    },
    realpath: (absolutePath) => fsp.realpath(absolutePath),
    async unlink(absolutePath) {
      const contained = await resolveContainedLink(absolutePath, allowedRoots);
      if (contained.outcome === 'absent') return;
      if (contained.outcome !== 'contained') {
        throw new Error(`lifecycle unlink refused outside allowed roots (${contained.reason})`);
      }
      const protectedPaths = getProtectedPaths();
      if (
        isTargetProtectedPathSync(absolutePath, protectedPaths) ||
        isTargetProtectedPathSync(contained.resolved, protectedPaths)
      ) {
        throw new Error('lifecycle unlink refused for protected SQLite store path');
      }
      await fsp.unlink(contained.resolved);
    }
  };
}

function splitRelativeSegments(relPath: string): readonly string[] | null {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalized.length === 0) return null;
  const parts = normalized.split('/').filter((s) => s.length > 0);
  if (parts.some((p) => p === '.' || p === '..')) return null;
  return parts;
}

export function buildContainedByteProbe(workspaceRoot: string): ArtifactByteProbe {
  const readSafeBytes = async (locator: ArtifactLocator): Promise<Buffer | null> => {
    if (locator.storageTier !== 'workspace_file') return null;
    const segments = splitRelativeSegments(locator.uriOrRelpath);
    if (segments === null) return null;
    const opened = await openWithinRoot(workspaceRoot, segments, { flags: 'r' });
    if (opened.outcome === 'refused') return null;
    try {
      return await opened.handle.readFile();
    } catch {
      return null;
    } finally {
      await opened.handle.close().catch(() => undefined);
    }
  };

  return {
    async observe(locator) {
      const bytes = await readSafeBytes(locator);
      if (bytes === null) {
        return { exists: false, sizeBytes: 0, producerIdentity: null, generation: null };
      }
      return { exists: true, sizeBytes: bytes.byteLength, producerIdentity: null, generation: null };
    },
    async digestSha256(locator) {
      const bytes = await readSafeBytes(locator);
      if (bytes === null) return null;
      return createHash('sha256').update(bytes).digest('hex');
    }
  };
}

export function buildScanRoots(workspaceRoot: string): readonly StorageScanRoot[] {
  return [
    {
      rootId: 'transcripts',
      root: path.join(workspaceRoot, '.schegent', 'transcripts'),
      retentionClass: 'transcripts-diagnostics-checkpoints-audit-catalog',
      storeKind: 'transcript'
    },
    {
      rootId: 'diagnostics',
      root: path.join(workspaceRoot, '.schegent', 'diagnostics'),
      retentionClass: 'transcripts-diagnostics-checkpoints-audit-catalog',
      storeKind: 'diagnostic'
    },
    {
      rootId: 'reports',
      root: path.join(workspaceRoot, '.schegent', 'reports'),
      retentionClass: 'generated-reports-handoff-exports',
      storeKind: 'report'
    },
    {
      rootId: 'handoff-materialized',
      root: path.join(workspaceRoot, '.schegent', 'handoff-materialized'),
      retentionClass: 'generated-reports-handoff-exports',
      storeKind: 'handoff-context'
    },
    {
      rootId: 'immutable-results',
      root: path.join(workspaceRoot, '.schegent', 'immutable-results'),
      retentionClass: 'generated-reports-handoff-exports',
      storeKind: 'handoff-context'
    }
  ];
}

export function isRecoveryEnvelopeProtectedForServices(
  services: { readonly sqliteStore: SqliteApplicationStore } | null,
  runSegment: string,
  handoverSegment: string
): boolean {
  if (services === null) return true;
  try {
    return services.sqliteStore.readPool.withReadConnection(
      services.sqliteStore.writerConnection,
      (conn) => assessRecoveryEnvelopeProtection(conn, runSegment, handoverSegment).protected
    );
  } catch {
    return true;
  }
}

export function isRecoveryRunProtectedForServices(
  services: { readonly sqliteStore: SqliteApplicationStore } | null,
  runSegment: string
): boolean {
  if (services === null) return true;
  try {
    return services.sqliteStore.readPool.withReadConnection(
      services.sqliteStore.writerConnection,
      (conn) => assessRunSegmentProtection(conn, runSegment).protected
    );
  } catch {
    return true;
  }
}

export function buildOwnerResolver(
  store: WorkspaceStateStore,
  conn?: NodeSqliteConnection
): OwnerResolver {
  return (ownerKind, ownerId) => {
    if (ownerKind === 'handoff') {
      if (conn === undefined || conn.isClosed()) return 'unresolved';
      try {
        return handoffOwnerResolution(conn, ownerId);
      } catch {
        return 'unresolved';
      }
    }
    if (ownerKind === 'run') {
      try {
        const live = Object.values(store.getRunMap()).find((r) => r.id === ownerId);
        if (live) {
          return isTerminalRunStatus(live.status) ? 'settled' : 'live';
        }
        const presence = store.getConnectedRunPresence(ownerId);
        if (presence === 'present') return 'live';
        if (presence === 'unreadable-refused') return 'unresolved';
        return 'settled';
      } catch {
        return 'unresolved';
      }
    }
    return 'live';
  };
}

export function reportRelocationOutcome(
  outcome: Exclude<StoreRelocationOutcome, { readonly outcome: 'refused_newer_schema' }>,
  logger: SanitizedLogger,
  notify: (message: string) => void
): void {
  const notices: string[] = [];
  if (outcome.outcome === 'relocated') {
    logger.info('sqlite cutover: relocated legacy store into folder-keyed global storage', {
      relocatedFromPath: outcome.relocatedFromPath,
      activeDatabasePath: outcome.activeDatabasePath
    });
  } else if (outcome.outcome === 'conflict_resolved') {
    logger.warn('sqlite cutover: multiple databases held state; kept unselected database unmodified', {
      selectionRule: outcome.selectionRule,
      winnerSourcePath: outcome.winnerSourcePath,
      preservedUnselectedPaths: outcome.preservedUnselectedPaths
    });
    if (outcome.newlyDiscoveredConflictPaths.length > 0) {
      const preservedList = outcome.newlyDiscoveredConflictPaths.join(', ');
      notices.push(
        `Schegent found more than one operational store for this folder and selected the most recently written database. The other data is available at ${preservedList}.`
      );
    }
  } else if (outcome.outcome === 'fallback_legacy_preserved') {
    logger.warn('sqlite cutover: canonical store target unavailable; keeping legacy store active in place', {
      reason: outcome.reason,
      activeDatabasePath: outcome.activeDatabasePath
    });
    notices.push(
      `Schegent could not relocate the SQLite store to global storage (${outcome.reason}). The legacy store remains active at ${outcome.activeDatabasePath}.`
    );
  }
  if (
    outcome.noticeRequired &&
    outcome.diagnostics &&
    outcome.diagnostics.length > 0
  ) {
    notices.push(
      `Schegent SQLite store relocation reported diagnostic conditions (${outcome.diagnostics.join(', ')}). Review the Schegent output log for details.`
    );
  }
  if (notices.length > 0) notify(notices.join(' '));
}

export function buildSecretPort(
  secrets: { get(key: string): Thenable<string | undefined> } | undefined
): TelemetrySecretPort | null {
  if (secrets === undefined) return null;
  return {
    availability: () => 'available',
    async read(reference: string): Promise<string | null> {
      const value = await secrets.get(reference);
      return typeof value === 'string' && value.length > 0 ? value : null;
    }
  };
}

export function buildDurableHandoffSeam(
  artifactLifecycle: ArtifactLifecycleService,
  conn?: NodeSqliteConnection
): DurableArtifactHandoverSeam {
  const records = conn === undefined ? null : new ArtifactRecordStore(conn, () => Date.now());
  return Object.freeze({
    status: 'qualified' as const,
    requestHandover(req: Parameters<DurableArtifactHandoverSeam['requestHandover']>[0]) {
      for (const artifactId of req.artifactIds) {
        const check = artifactLifecycle.getArtifact(artifactId);
        if (!check.ok) {
          return {
            accepted: false,
            refusal: createWorkflowRefusalOutcome({
              category: 'missing-collaborator',
              reasonCode: `durable-handoff-artifact-unavailable:${check.refusal.code}`,
              message: check.refusal.message,
              rootExecutionId: req.rootExecutionId,
              invocationId: req.invocationId,
              attemptsConsumed: 0
            })
          };
        }
        if (!HANDOFF_ACCEPTED_STORE_KINDS.has(check.value.storeKind)) {
          return {
            accepted: false,
            refusal: createWorkflowRefusalOutcome({
              category: 'missing-collaborator',
              reasonCode: `durable-handoff-artifact-unsupported:${check.value.storeKind}`,
              message: `Artifact store kind "${check.value.storeKind}" is not eligible for durable handoff.`,
              rootExecutionId: req.rootExecutionId,
              invocationId: req.invocationId,
              attemptsConsumed: 0
            })
          };
        }
        if (check.value.availability !== 'present') {
          return {
            accepted: false,
            refusal: createWorkflowRefusalOutcome({
              category: 'missing-collaborator',
              reasonCode: `durable-handoff-artifact-unavailable:${check.value.availability}`,
              message: `Artifact availability is "${check.value.availability}", not "present".`,
              rootExecutionId: req.rootExecutionId,
              invocationId: req.invocationId,
              attemptsConsumed: 0
            })
          };
        }
        if (records !== null && records.locatorOf(artifactId) === null) {
          return {
            accepted: false,
            refusal: createWorkflowRefusalOutcome({
              category: 'missing-collaborator',
              reasonCode: 'durable-handoff-artifact-unavailable:missing-locator',
              message: 'Artifact has no durable locator registered.',
              rootExecutionId: req.rootExecutionId,
              invocationId: req.invocationId,
              attemptsConsumed: 0
            })
          };
        }
      }
      return { accepted: true };
    }
  });
}

export function isChildOfActiveComposableRun(
  store: WorkspaceStateStore,
  featureId: string | undefined
): boolean {
  if (featureId === undefined) return false;
  for (const wfRun of Object.values(store.getConnectedRuns())) {
    if (wfRun.invocations === undefined) continue;
    for (const frame of Object.values(wfRun.invocations)) {
      for (const attempts of Object.values(frame.attemptsByNodeId)) {
        if (attempts.some((a) => a.queueItemId === featureId)) {
          const rootFrame = Object.values(wfRun.invocations).find(
            (f) => f.parentInvocationId === null
          );
          const status = rootFrame?.status;
          return status === 'in-flight' || status === 'waiting-for-handoff' || status === 'paused';
        }
      }
    }
  }
  // Fail closed when a child task belongs to a connected parent that is unreadable/refused so a
  // child terminal event cannot prematurely close a shared isolated lane.
  if (store.hasUnreadableConnectedRuns()) {
    for (const queue of Object.values(store.getQueueStates())) {
      const task = queue.requests.find((req) => req.id === featureId);
      const rootRunId = task?.workflowOccurrence?.rootRunId;
      if (rootRunId !== undefined && store.getConnectedRunPresence(rootRunId) === 'unreadable-refused') {
        return true;
      }
    }
  }
  return false;
}

function runBestEffortDispose(fn: (() => void) | undefined): void {
  if (fn === undefined) return;
  try {
    fn();
  } catch {
    /* best-effort disposal: continue releasing remaining SQLite resources */
  }
}

/** Round 10 (L164): upper bound for waiting on SQLite close (and telemetry shutdown) before lock release. */
export const SQLITE_TEARDOWN_WAIT_BOUND_MS = 1_000;

export async function awaitBoundedSqliteTeardown(pending: Promise<void> | null, timeoutMs: number = SQLITE_TEARDOWN_WAIT_BOUND_MS): Promise<void> {
  if (pending === null) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending.catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); timer.unref(); })
    ]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

export function disposeSqliteRuntimeResources(resources: {
  readonly operationalMemento?: SwitchableOperationalMemento | undefined;
  readonly catalogFs?: SwitchableCatalogFsAdapter | undefined;
  readonly clearDetachedWriter?: boolean | undefined;
  readonly disposeTelemetryConfig?: (() => void) | undefined;
  readonly disposeIntegrityWorkerAsync?: (() => Promise<void>) | undefined;
  readonly disposeRetentionSweepsAsync?: (() => Promise<void>) | undefined;
  readonly usageAccounting?: UsageAccountingService | null | undefined;
  readonly usageWiring?: UsageAccountingWiring | null | undefined;
  readonly reportingService?: { readonly close?: () => Promise<void> } | null | undefined;
  readonly workflowComposition?: ProductionWorkflowComposition | null | undefined;
  readonly telemetryHost?: TelemetryHostService | null | undefined;
  readonly sqliteStore: SqliteApplicationStore;
}): Promise<void> {
  if (resources.clearDetachedWriter !== false) {
    runBestEffortDispose(() => resources.operationalMemento?.configureDetachedTrustedSqliteWriter(null));
  }
  runBestEffortDispose(() => resources.operationalMemento?.detachSqlite(resources.sqliteStore));
  runBestEffortDispose(() => resources.catalogFs?.detachSqlite(resources.sqliteStore));
  runBestEffortDispose(resources.disposeTelemetryConfig);
  runBestEffortDispose(() => resources.usageWiring?.dispose());
  runBestEffortDispose(() => resources.workflowComposition?.dispose());
  const awaitBestEffort = async (fn: (() => Promise<void> | undefined) | undefined): Promise<void> => {
    try { await fn?.(); } catch { /* best-effort async disposal */ }
  };
  const closeStore = (): void => {
    try { resources.sqliteStore.close(); } catch { /* best-effort disposal */ }
  };
  const asyncTasks: Promise<void>[] = [
    awaitBestEffort(resources.disposeIntegrityWorkerAsync),
    awaitBestEffort(resources.disposeRetentionSweepsAsync),
    awaitBestEffort(() => resources.usageAccounting?.close()),
    awaitBestEffort(() => resources.reportingService?.close?.())
  ];
  const host = resources.telemetryHost;
  if (host !== null && host !== undefined) {
    let disabled = true;
    try { disabled = host.getStatus().evaluation.kind === 'disabled'; } catch { disabled = true; }
    const shutdownPromise = awaitBestEffort(() => host.shutdown());
    if (disabled) {
      closeStore();
      asyncTasks.push(shutdownPromise);
    } else {
      asyncTasks.push(shutdownPromise.finally(closeStore));
    }
  } else {
    closeStore();
  }
  return Promise.all(asyncTasks).then(() => undefined);
}

/**
 * FR-R9-04 — Awaits all async SQLite-backed runtime teardowns (integrity worker termination,
 * telemetry export shutdown + spool drain, usage accounting close, reporting service close)
 * and then closes `sqliteStore` synchronously before returning so callers such as
 * `closeForPurge()` observe `writerConnection.isClosed() === true` regardless of telemetry state.
 */
export async function disposeSqliteRuntimeResourcesAsync(resources: {
  readonly operationalMemento?: SwitchableOperationalMemento | undefined;
  readonly catalogFs?: SwitchableCatalogFsAdapter | undefined;
  readonly clearDetachedWriter?: boolean | undefined;
  readonly disposeTelemetryConfig?: (() => void) | undefined;
  readonly disposeIntegrityWorkerAsync?: (() => Promise<void>) | undefined;
  readonly disposeRetentionSweepsAsync?: (() => Promise<void>) | undefined;
  readonly usageAccounting?: UsageAccountingService | null | undefined;
  readonly usageWiring?: UsageAccountingWiring | null | undefined;
  readonly reportingService?: { readonly close?: () => Promise<void> } | null | undefined;
  readonly workflowComposition?: ProductionWorkflowComposition | null | undefined;
  readonly telemetryHost?: TelemetryHostService | null | undefined;
  readonly sqliteStore: SqliteApplicationStore;
}): Promise<void> {
  if (resources.clearDetachedWriter !== false) runBestEffortDispose(() => resources.operationalMemento?.configureDetachedTrustedSqliteWriter(null));
  runBestEffortDispose(() => resources.operationalMemento?.detachSqlite(resources.sqliteStore));
  runBestEffortDispose(() => resources.catalogFs?.detachSqlite(resources.sqliteStore));
  runBestEffortDispose(resources.disposeTelemetryConfig);
  runBestEffortDispose(() => resources.usageWiring?.dispose());
  runBestEffortDispose(() => resources.workflowComposition?.dispose());
  const awaitBestEffort = async (fn: (() => Promise<void> | undefined) | undefined): Promise<void> => {
    try { await fn?.(); } catch { /* best-effort async disposal */ }
  };
  await Promise.all([
    awaitBestEffort(resources.disposeIntegrityWorkerAsync),
    awaitBestEffort(resources.disposeRetentionSweepsAsync),
    awaitBestEffort(() => resources.usageAccounting?.close()),
    awaitBestEffort(() => resources.reportingService?.close?.()),
    awaitBestEffort(() => resources.telemetryHost?.shutdown())
  ]);
  try { resources.sqliteStore.close(); } catch { /* best-effort disposal */ }
}

export async function closeSqliteCutoverCoordinatorForPurge(input: {
  readonly ownsRegistration: () => boolean;
  readonly activatingPromise: Promise<unknown> | null;
  readonly passiveProbePromise: Promise<void> | null;
  readonly getPendingDisposalPromise: () => Promise<void> | null;
  readonly takeActiveServices: () => {
    readonly disposeTelemetryConfig?: (() => void) | undefined;
    readonly disposeIntegrityWorkerAsync?: (() => Promise<void>) | undefined;
    readonly disposeRetentionSweepsAsync?: (() => Promise<void>) | undefined;
    readonly usageAccounting?: UsageAccountingService | null | undefined;
    readonly usageWiring?: UsageAccountingWiring | null | undefined;
    readonly reportingService?: { readonly close?: () => Promise<void> } | null | undefined;
    readonly workflowComposition?: ProductionWorkflowComposition | null | undefined;
    readonly telemetryHost?: TelemetryHostService | null | undefined;
    readonly sqliteStore: SqliteApplicationStore;
  } | null;
  readonly operationalMemento?: SwitchableOperationalMemento | undefined;
  readonly catalogFs?: SwitchableCatalogFsAdapter | undefined;
  readonly unregisterWorkflowComposition: (composition?: ProductionWorkflowComposition) => void;
  readonly unregisterCoordinator?: (() => void) | undefined;
}): Promise<void> {
  await Promise.allSettled([
    input.activatingPromise,
    input.passiveProbePromise,
    input.getPendingDisposalPromise()
  ]);
  await Promise.allSettled([input.getPendingDisposalPromise()]);
  const current = input.takeActiveServices();
  if (current !== null) {
    await disposeSqliteRuntimeResourcesAsync({
      operationalMemento: input.operationalMemento, catalogFs: input.catalogFs, clearDetachedWriter: input.ownsRegistration(),
      disposeTelemetryConfig: current.disposeTelemetryConfig, disposeIntegrityWorkerAsync: current.disposeIntegrityWorkerAsync,
      disposeRetentionSweepsAsync: current.disposeRetentionSweepsAsync,
      usageAccounting: current.usageAccounting, usageWiring: current.usageWiring,
      reportingService: current.reportingService, workflowComposition: current.workflowComposition,
      telemetryHost: current.telemetryHost, sqliteStore: current.sqliteStore
    });
    if (input.ownsRegistration()) input.catalogFs?.setPurgeFenced?.(true);
    if (current.workflowComposition != null) input.unregisterWorkflowComposition(current.workflowComposition);
    else if (input.ownsRegistration()) input.unregisterWorkflowComposition();
  } else {
    await Promise.allSettled([input.getPendingDisposalPromise()]);
    if (input.ownsRegistration()) {
      input.operationalMemento?.configureDetachedTrustedSqliteWriter(null);
      input.operationalMemento?.detachSqlite();
      input.catalogFs?.detachSqlite();
      input.catalogFs?.setPurgeFenced?.(true);
      input.unregisterWorkflowComposition();
    }
  }
  input.unregisterCoordinator?.();
}

export function hasInFlightSqliteRunForServices(services: { readonly sqliteStore: SqliteApplicationStore } | null): boolean {
  if (services === null) return false;
  try {
    return services.sqliteStore.readPool.withReadConnection(services.sqliteStore.writerConnection, (conn) =>
      Number(conn.scalar(`SELECT COUNT(*) FROM runs WHERE status NOT IN ('succeeded', 'failed', 'cancelled', 'aborted')`) ?? 0) > 0 ||
      Number(conn.scalar(`SELECT COUNT(*) FROM operational_runs WHERE status NOT IN ('completed', 'failed', 'canceled')`) ?? 0) > 0 ||
      Number(conn.scalar(`SELECT COUNT(*) FROM operational_queue_meta WHERE in_flight_id IS NOT NULL`) ?? 0) > 0
    );
  } catch {
    return true;
  }
}

/** The SQLite half of the protected-run set could not be read, so no sweep may act on the rest. */
export class ProtectedRunIdsUnavailableError extends Error {
  public constructor() {
    super('the protected run set could not be read');
    this.name = 'ProtectedRunIdsUnavailableError';
  }
}

/**
 * Review gap GC-05 follow-up (2026-11-12) — runs `sweep` only on a protected set that was read
 * whole. When the set is unavailable the query has already reported why, and the sweep is skipped.
 */
export async function sweepWithReadableProtection(
  readProtected: () => ReadonlySet<string>,
  sweep: (protectedIds: ReadonlySet<string>) => Promise<unknown>
): Promise<'swept' | 'skipped'> {
  let protectedIds: ReadonlySet<string>;
  try {
    protectedIds = readProtected();
  } catch (err) {
    if (err instanceof ProtectedRunIdsUnavailableError) return 'skipped';
    throw err;
  }
  await sweep(protectedIds);
  return 'swept';
}

/** Re-sends the batches a previous host spooled once, after destination setup settles. */
export async function replayTelemetrySpoolAfterSettling(
  host: Pick<TelemetryHostService, 'idle' | 'reconcileAndReplaySpool'>,
  reportFailure: SideEffectFailureReport
): Promise<void> {
  try {
    await host.idle();
    await host.reconcileAndReplaySpool();
  } catch (err) {
    reportFailure('telemetry-spool', err);
  }
}

export function schedulePrimarySqliteIntegrityCheck(input: {
  readonly operationalMemento: SwitchableOperationalMemento | undefined;
  readonly sqliteStore: SqliteApplicationStore;
  readonly activeDatabasePath: string;
  readonly trustedRootDir?: string | undefined;
  readonly scopeId: string;
  readonly isClosed: () => boolean;
  readonly disposables: { push(item: { dispose(): void }): void };
  readonly logger: SanitizedLogger;
}): IntegrityWorkerHandle | null {
  const memento = input.operationalMemento;
  if (memento === undefined) return null;
  const shutdownState = input.sqliteStore.shutdownStateAtOpen;
  if (input.activeDatabasePath === ':memory:') {
    memento.setIntegrityCheckSummary({
      status: 'skipped',
      shutdownStateAtOpen: shutdownState,
      checkedAt: Date.now(),
      offloaded: false,
      reason: 'in-memory-store'
    });
    return null;
  }
  memento.setIntegrityCheckSummary({
    status: 'pending',
    shutdownStateAtOpen: shutdownState,
    checkedAt: null,
    offloaded: true,
    reason: null
  });
  const rawHandle = startSqliteIntegrityWorker({
    databasePath: input.activeDatabasePath,
    shutdownStateAtOpen: shutdownState,
    runForeignKeyCheck: input.sqliteStore.foreignKeyCheckSkippedAtOpen,
    ...(input.trustedRootDir !== undefined ? { trustedRootDir: input.trustedRootDir } : {})
  });
  let disposed = false;
  const isDisposed = (): boolean => disposed;
  const wrapped: IntegrityWorkerHandle = {
    promise: rawHandle.promise,
    dispose(): void {
      disposed = true;
      rawHandle.dispose();
    },
    disposeAsync(): Promise<void> {
      disposed = true;
      return rawHandle.disposeAsync();
    }
  };
  input.disposables.push(wrapped);
  void rawHandle.promise.then((summary) => {
    if (isDisposed() || input.isClosed()) return;
    input.sqliteStore.recordIntegrityVerificationResult(summary.status === 'passed');
    memento.setIntegrityCheckSummary(summary);
    if (summary.status === 'failed') {
      input.logger.warn('sqlite integrity worker reported anomaly', {
        scopeId: input.scopeId,
        shutdownStateAtOpen: summary.shutdownStateAtOpen,
        reason: summary.reason ?? 'unknown'
      });
    }
  });
  return wrapped;
}

export function createDynamicStorageDetailsReader(
  getService: () => ArtifactLifecycleService | null,
  getAuthority?: () => StorageAuthorityDiagnostics | null
): StorageDetailsReader {
  return {
    read(cursor) {
      const base = createStorageDetailsReader(getService()).read(cursor);
      const authority = getAuthority?.() ?? null;
      if (authority === null) return base;
      if (base.ok) {
        return { ok: true, value: { ...base.value, authority }, authority };
      }
      return { ...base, authority };
    }
  };
}

export function createDynamicUsageAccountingReader(
  getService: () => UsageAccountingService | null
): UsageAccountingReader {
  return {
    query: (req, signal) => createUsageAccountingReader(getService()).query(req, signal),
    queryAsync: (req, signal) => {
      const reader = createUsageAccountingReader(getService());
      return reader.queryAsync !== undefined ? reader.queryAsync(req, signal) : Promise.resolve(reader.query(req, signal));
    },
    readGaps: (req) => createUsageAccountingReader(getService()).readGaps(req),
    readQualifications: () => createUsageAccountingReader(getService()).readQualifications()
  };
}

export async function checkPostCutoverDatabasePresentOnDisk(databasePath: string): Promise<boolean> {
  try {
    const st = await fsp.lstat(databasePath);
    return st.isFile();
  } catch {
    return false;
  }
}

export function abortIfInterruptedWorkspaceStorePurge(input: {
  readonly operationalMemento: SwitchableOperationalMemento | undefined;
  readonly catalogFs?: SwitchableCatalogFsAdapter | undefined;
  readonly scopeId: string;
  readonly logger: SanitizedLogger;
  readonly notify: (message: string) => void;
}): boolean {
  if (input.operationalMemento?.readPurgeIntent()?.scopeId !== input.scopeId) return false;
  input.operationalMemento.setDurableBatchUnavailableReason('interrupted-workspace-store-purge');
  input.catalogFs?.setPurgeFenced?.(true);
  input.logger.warn('sqlite cutover: interrupted workspace store purge detected; refusing relocation and primary open', { scopeId: input.scopeId });
  input.notify('A previous workspace store purge did not complete. Operational writes are disabled; re-run "Schegent: Purge Workspace Store Data" to finish cleanup.');
  return true;
}

export async function abortIfPostCutoverDatabaseMissing(input: {
  readonly operationalMemento: SwitchableOperationalMemento | undefined;
  readonly scopeId: string;
  readonly activeDatabasePath: string;
  readonly logger: SanitizedLogger;
  readonly notify: (message: string) => void;
}): Promise<boolean> {
  if (!input.operationalMemento?.hasCutoverAuthorityForScope(input.scopeId)) return false;
  if (await checkPostCutoverDatabasePresentOnDisk(input.activeDatabasePath)) return false;
  input.operationalMemento.setDurableBatchUnavailableReason('sqlite-database-missing-after-cutover');
  input.logger.warn(
    'sqlite cutover: authoritative database is missing after cutover; refusing fresh creation or legacy memento re-import',
    { scopeId: input.scopeId }
  );
  input.notify(
    'Schegent operational SQLite database is missing after cutover. Operational writes are disabled to prevent resurrecting stale state; restore a backup or reset workspace state.'
  );
  return true;
}

export function reportSqliteOpenFailure(input: {
  readonly error: unknown;
  readonly isClosed: boolean;
  readonly scopeId: string;
  readonly operationalMemento: SwitchableOperationalMemento | undefined;
  readonly logger: SanitizedLogger;
  readonly notify: (message: string) => void;
}): void {
  if (input.error instanceof SqliteUnsupportedEngineError) {
    if (!input.isClosed) {
      input.operationalMemento?.setDurableBatchUnavailableReason('sqlite-engine-unsupported');
      input.notify(
        `Schegent cannot open its operational SQLite store on this editor host (detected SQLite ${input.error.actualVersion}; requires SQLite ${input.error.minimumVersion}+ with DatabaseSync.isTransaction, as bundled in Antigravity IDE 1.107.0 or VS Code 1.107.0+; SQLite ${SQLITE_MIN_SUPPORTED_ENGINE_VERSION}+ in VS Code ${SQLITE_MIN_UPSTREAM_VSCODE_HOST_VERSION}+ recommended for the WAL-reset fix). Operational writes are disabled.`
      );
    }
    input.logger.warn('sqlite cutover: host SQLite runtime below required floor', {
      reason: input.error.name,
      code: input.error.code,
      actualVersion: input.error.actualVersion,
      minimumVersion: input.error.minimumVersion,
      missingTransactionApi: input.error.missingTransactionApi
    });
    return;
  }
  if (!input.isClosed) {
    input.operationalMemento?.setDurableBatchUnavailableReason('sqlite-open-failed');
    if (input.operationalMemento?.hasCutoverAuthorityForScope(input.scopeId)) {
      input.notify(
        'Schegent could not open the operational SQLite database after cutover. Operational writes are disabled; restore a backup or inspect the output log.'
      );
    }
  }
  input.logger.warn('sqlite cutover: failed to open application store', {
    reason: input.error instanceof Error ? input.error.name : 'unknown'
  });
}

export function verifyHostSqliteEngineBeforeCutover(input: {
  readonly probeEngine?: (() => SqliteHostEngineSupportProbe) | undefined;
  readonly isClosed: boolean;
  readonly scopeId: string;
  readonly operationalMemento: SwitchableOperationalMemento | undefined;
  readonly logger: SanitizedLogger;
  readonly notify: (message: string) => void;
}): SqliteHostEngineSupportProbe | null {
  try {
    return (input.probeEngine ?? probeHostSqliteEngineSupport)();
  } catch (error) {
    reportSqliteOpenFailure({
      error,
      isClosed: input.isClosed,
      scopeId: input.scopeId,
      operationalMemento: input.operationalMemento,
      logger: input.logger,
      notify: input.notify
    });
    return null;
  }
}

export function warnIfSqliteEngineBelowRecommendedFloor(
  writerConnection: Pick<NodeSqliteConnection, 'sqliteVersion' | 'belowRecommendedEngineFloor'>,
  probeResult: SqliteHostEngineSupportProbe,
  logger: SanitizedLogger
): void {
  if (!writerConnection.belowRecommendedEngineFloor && !probeResult.riskAccepted) return;
  const actualVersion = writerConnection.belowRecommendedEngineFloor
    ? writerConnection.sqliteVersion
    : probeResult.actualVersion;
  logger.warn(
    'sqlite cutover: host SQLite runtime is below recommended WAL-reset floor; operating under time-bounded BUG-002 risk acceptance',
    {
      actualVersion,
      riskAcceptedFloorVersion: SQLITE_MIN_RISK_ACCEPTED_HOST_ENGINE_VERSION,
      recommendedMinimumVersion: SQLITE_MIN_SUPPORTED_ENGINE_VERSION,
      recommendedUpstreamVsCodeVersion: SQLITE_MIN_UPSTREAM_VSCODE_HOST_VERSION
    }
  );
}

export function createEmptyInitializeResult(): InitializeResult {
  return {
    migrated: false,
    v6MigrationEvents: [],
    v7MigrationEvents: [],
    v10MigrationEvents: [],
    v11MigrationEvents: [],
    v12MigrationEvents: [],
    v13MigrationEvents: [],
    v14MigrationEvents: [],
    orphanedRunEvents: [],
    runRepairEvents: []
  };
}

export async function probeOperationalMementoSnapshotBeforeInitialize(input: {
  readonly globalStorageRoot: string;
  readonly legacyStorageRoot?: string | undefined;
  readonly scopeId: string;
  readonly operationalMemento: SwitchableOperationalMemento | undefined;
  readonly logger: SanitizedLogger;
  readonly probeSqliteEngineSupport?: (() => SqliteHostEngineSupportProbe) | undefined;
}): Promise<boolean> {
  const { globalStorageRoot, legacyStorageRoot, scopeId, operationalMemento, logger } = input;
  if (operationalMemento === undefined) return false;
  operationalMemento.setActiveScope(scopeId);
  if (operationalMemento.readPurgeIntent()?.scopeId === scopeId) {
    operationalMemento.setDurableBatchUnavailableReason('sqlite-unavailable-post-cutover');
    logger.warn('sqlite cutover: interrupted workspace store purge detected at startup; refusing snapshot attach', { scopeId });
    return false;
  }
  if (operationalMemento.isSqliteAttached()) return true;

  try {
    (input.probeSqliteEngineSupport ?? probeHostSqliteEngineSupport)();
  } catch (error) {
    if (error instanceof SqliteUnsupportedEngineError) {
      operationalMemento.setDurableBatchUnavailableReason('sqlite-engine-unsupported');
      logger.warn('sqlite cutover: host SQLite runtime below required floor during startup snapshot probe', {
        reason: error.name,
        code: error.code,
        actualVersion: error.actualVersion,
        minimumVersion: error.minimumVersion,
        missingTransactionApi: error.missingTransactionApi
      });
      return false;
    }
    throw error;
  }

  const relSegments = ['sqlite', scopeId] as const;
  const canonicalPath = path.join(globalStorageRoot, 'sqlite', scopeId, 'schegent-state.db');
  const canonicalContainment = {
    rootDir: globalStorageRoot,
    relativeDirSegments: relSegments,
    dbFileName: 'schegent-state.db'
  };
  const safeAsync = async (fn: () => Promise<boolean>): Promise<boolean> => {
    try {
      return await fn();
    } catch {
      return false;
    }
  };

  let attached = operationalMemento.attachReadOnlySnapshotIfPresent(
    canonicalPath,
    scopeId,
    canonicalContainment
  );
  if (!attached && operationalMemento.lastSyncReadOnlyProbeNeededAsync()) {
    attached = await safeAsync(() =>
      operationalMemento.attachReadOnlySnapshotIfPresentAsync(
        globalStorageRoot,
        relSegments,
        'schegent-state.db',
        scopeId
      )
    );
  }
  if (
    !attached &&
    legacyStorageRoot !== undefined &&
    path.resolve(legacyStorageRoot) !== path.resolve(globalStorageRoot)
  ) {
    const legacyPath = path.join(legacyStorageRoot, 'sqlite', scopeId, 'schegent-state.db');
    attached = operationalMemento.attachReadOnlySnapshotIfPresent(legacyPath, scopeId, {
      rootDir: legacyStorageRoot,
      relativeDirSegments: relSegments,
      dbFileName: 'schegent-state.db'
    });
    if (!attached && operationalMemento.lastSyncReadOnlyProbeNeededAsync()) {
      attached = await safeAsync(() =>
        operationalMemento.attachReadOnlySnapshotIfPresentAsync(
          legacyStorageRoot,
          relSegments,
          'schegent-state.db',
          scopeId
        )
      );
    }
  }
  if (!attached && operationalMemento.hasCutoverAuthorityForScope(scopeId)) {
    operationalMemento.setDurableBatchUnavailableReason('sqlite-unavailable-post-cutover');
    logger.warn(
      'sqlite cutover: authoritative database is missing or unreadable at startup; refusing legacy memento fallback',
      { scopeId }
    );
  }
  return attached;
}

export async function initializeOperationalStoreForActivation(input: {
  readonly globalStorageRoot: string;
  readonly legacyStorageRoot?: string | undefined;
  readonly scopeId: string;
  readonly operationalMemento: SwitchableOperationalMemento | undefined;
  readonly store: WorkspaceStateStore;
  readonly logger: SanitizedLogger;
}): Promise<{
  readonly completedResetGeneration: number | null;
  readonly migrationEvents: InitializeResult;
}> {
  const attached = await probeOperationalMementoSnapshotBeforeInitialize(input);
  if (!attached && input.operationalMemento?.readPurgeIntent()?.scopeId === input.scopeId) {
    input.logger.warn(
      'sqlite cutover: interrupted workspace store purge detected; deferring store initialization so purge recovery can resume',
      { scopeId: input.scopeId }
    );
    return { completedResetGeneration: null, migrationEvents: createEmptyInitializeResult() };
  }
  const completedResetGeneration = await completeInterruptedResetOnActivation(input.store, input.logger);
  try {
    const migrationEvents = await input.store.initialize();
    return { completedResetGeneration, migrationEvents };
  } catch (err) {
    if (
      err instanceof PostCutoverMementoWriteForbiddenError &&
      input.operationalMemento?.isReadOnlySnapshotAttached() === true
    ) {
      input.logger.info('deferred load-time state repairs until primary SQLite attach', {
        scopeId: input.scopeId
      });
      return { completedResetGeneration, migrationEvents: createEmptyInitializeResult() };
    }
    throw err;
  }
}

export function extractPrimacyGainedSubscriber(
  lock: object
): ((listener: () => void) => { dispose: () => void }) | undefined {
  if (
    'onPrimacyGained' in lock &&
    typeof (lock as { onPrimacyGained?: unknown }).onPrimacyGained === 'function'
  ) {
    const subscribe = (
      lock as {
        onPrimacyGained: (
          cb: (result: { acquired: boolean; ownerId: string }) => void
        ) => { dispose: () => void };
      }
    ).onPrimacyGained;
    return (listener: () => void) =>
      subscribe.call(lock, (result) => {
        if (result.acquired) listener();
      });
  }
  return undefined;
}

/**
 * The run ids a sweep must spare: lane pins, export pins and active protective references.
 * Empty when SQLite is not open, since nothing can be pinned there. Throws
 * {@link ProtectedRunIdsUnavailableError}, after reporting, when the query fails.
 */
export function querySqliteProtectedRunIds(
  services: {
    readonly runLaneCoordinator: { getProtectedRunIds(): Iterable<string> };
    readonly reportingService: { activeExportRootIds(): Iterable<string> };
    readonly sqliteStore: SqliteApplicationStore;
  } | null,
  reportFailure: SideEffectFailureReport
): ReadonlySet<string> {
  const result = new Set<string>();
  if (services === null) return result;
  for (const lanePinnedRunId of services.runLaneCoordinator.getProtectedRunIds()) {
    result.add(lanePinnedRunId);
  }
  for (const exportPinnedRunId of services.reportingService.activeExportRootIds()) {
    result.add(exportPinnedRunId);
  }
  try {
    const rows = services.sqliteStore.writerConnection.all<{ readonly run_id: string }>(
      `SELECT DISTINCT al.owner_run_id AS run_id
         FROM artifact_lifecycle al
         JOIN artifact_references ar ON ar.artifact_id = al.artifact_id
        WHERE ar.protective = 1 AND ar.released_revision IS NULL AND al.owner_run_id IS NOT NULL
       UNION
       SELECT DISTINCT ar.owner_id AS run_id
         FROM artifact_references ar
        WHERE ar.protective = 1 AND ar.released_revision IS NULL AND ar.owner_type = 'run'`
    );
    for (const row of rows) {
      if (row.run_id) result.add(row.run_id);
    }
  } catch (err) {
    // Fail closed: a partial set would expose the runs pinned only here.
    reportFailure('sweep-protection-query', err);
    throw new ProtectedRunIdsUnavailableError();
  }
  return result;
}

