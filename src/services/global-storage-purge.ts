/**
 * FR-R9-04 (Wave 2.2) — Operator-authorized, crash-safe, ownership-verified purge of
 * out-of-workspace `<globalStorage>` (and distinct legacy `<storageUri>`) data for a
 * single workspace scope.
 *
 * Preserves:
 * - Other workspaces' SQLite databases, backups, checkpoints, and telemetry spool dirs.
 * - Unknown-owner checkpoint directories and unindexed flat telemetry spool files.
 * - `.schegent/audit.log` (records a metadata-only `workspace-store-purged` row with zero paths).
 * - `KEYS.sqliteCutoverAuthority` until all disk removals succeed (fail-closed if interrupted).
 *
 * Zero `vscode` imports (host-agnostic service module).
 */

import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

import type { AuditLogWriter } from '../audit/audit-log-writer';
import { projectWorkspaceStorePurgedPayload, type WorkspaceStorePurgedAuditPayload } from '../audit/store-backup-restore-payload';
import { readBoundedRange } from '../lib/bounded-read';
import { resolveContainedLink } from '../lib/path-containment';
import { openWithinRoot } from '../lib/safe-open';
import type { SwitchableOperationalMemento } from '../state/sqlite-operational-backing';
import {
  withZeroMutationReadOnlySqliteConnection,
  type SqliteConnectionPort
} from '../state/sqlite-operational-port';
import type { GlobalStoragePurgeIntent } from '../state/sqlite-purge-intent';
import type { WorkspaceStateStore } from '../state/workspace-state';
import { RUN_CHECKPOINT_DIRECTORY, safeRunSegment } from './run-checkpoint-paths';
import {
  isLiveConnectedRunObject,
  isLiveConnectedRunPayload
} from './phase-context/handoff-content-retention';
import { listBackupsInRoot } from './sqlite-store/backup-manifest-store';
import type { NodeSqliteConnection } from './sqlite-store/sqlite-driver';
import { listLegacyStorageRootsForPurge } from './sqlite-store/store-relocation';
import {
  extractLegacyFlatSpoolRelPath,
  TELEMETRY_SPOOL_SUBDIR,
  telemetrySpoolSegmentsForRelPath
} from './telemetry-host/telemetry-durable-store';

export const CHECKPOINT_OWNER_MARKER_FILE = '.owner.json';
const MAX_OWNER_MARKER_BYTES = 1024;
const SAFE_SCOPE_ID = /^[A-Za-z0-9._-]{1,64}$/;
const inFlightPurgeScopes = new Set<string>();

export type CheckpointOwnerVerdict =
  | { readonly kind: 'owned'; readonly scopeId: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable' };

function isMissingPathError(err: unknown): boolean {
  const code = (err as { readonly code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export async function readCheckpointOwnerScopeId(
  globalStorageRoot: string,
  safeRunDirName: string
): Promise<CheckpointOwnerVerdict> {
  const markerPath = path.join(
    globalStorageRoot,
    RUN_CHECKPOINT_DIRECTORY,
    safeRunDirName,
    CHECKPOINT_OWNER_MARKER_FILE
  );
  const contained = await resolveContainedLink(markerPath, [globalStorageRoot]);
  if (contained.outcome === 'absent') return { kind: 'absent' };
  if (contained.outcome !== 'contained') return { kind: 'unreadable' };
  try {
    const lst = await fsp.lstat(contained.resolved);
    if (lst.isSymbolicLink() || !lst.isFile()) return { kind: 'unreadable' };
  } catch (err) {
    return isMissingPathError(err) ? { kind: 'absent' } : { kind: 'unreadable' };
  }
  const opened = await openWithinRoot(
    globalStorageRoot,
    [RUN_CHECKPOINT_DIRECTORY, safeRunDirName, CHECKPOINT_OWNER_MARKER_FILE],
    { flags: 'r' }
  );
  if (opened.outcome !== 'opened') {
    return { kind: 'unreadable' };
  }
  try {
    const st = await opened.handle.stat();
    if (!st.isFile() || st.size > MAX_OWNER_MARKER_BYTES) return { kind: 'unreadable' };
    const { bytes } = await readBoundedRange(opened.handle, 0, st.size, MAX_OWNER_MARKER_BYTES);
    const parsed: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { kind: 'unreadable' };
    }
    const obj = parsed as Record<string, unknown>;
    if (
      obj.schemaVersion === 1 &&
      typeof obj.scopeId === 'string' &&
      SAFE_SCOPE_ID.test(obj.scopeId) &&
      obj.scopeId !== '.' &&
      obj.scopeId !== '..'
    ) {
      return { kind: 'owned', scopeId: obj.scopeId };
    }
    return { kind: 'unreadable' };
  } catch {
    return { kind: 'unreadable' };
  } finally {
    await opened.handle.close();
  }
}

function collectRunIdsFromUnknown(value: unknown, target: Set<string>, depth: number = 0): void {
  if (depth > 6 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) collectRunIdsFromUnknown(item, target, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  const rec = value as Record<string, unknown>;
  for (const field of ['runId', 'rootRunId', 'childRunId', 'id']) {
    const candidate = rec[field];
    if (typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 256) {
      if (field !== 'id' || typeof rec.startedAt === 'number' || typeof rec.status === 'string') {
        target.add(candidate);
      }
    }
  }
  for (const nested of Object.values(rec)) {
    if (typeof nested === 'object' && nested !== null) {
      collectRunIdsFromUnknown(nested, target, depth + 1);
    }
  }
}

const TERMINAL_OPERATIONAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'canceled'
]);

function isPlainRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonTerminalOperationalRunRecord(record: Record<string, unknown>): boolean {
  return typeof record.status !== 'string' || !TERMINAL_OPERATIONAL_RUN_STATUSES.has(record.status);
}

function hasActiveOrPausedSqliteRunInConn(conn: Pick<SqliteConnectionPort, 'all' | 'get'>): boolean {
  const countRows = (sql: string): number => {
    try {
      return Number(conn.get<{ readonly cnt: number }>(sql)?.cnt ?? 0);
    } catch {
      return 0;
    }
  };
  if (
    countRows(`SELECT COUNT(*) AS cnt FROM runs WHERE status NOT IN ('succeeded', 'failed', 'cancelled', 'aborted')`) > 0 ||
    countRows(`SELECT COUNT(*) AS cnt FROM operational_runs WHERE status NOT IN ('completed', 'failed', 'canceled')`) > 0 ||
    countRows(`SELECT COUNT(*) AS cnt FROM operational_queue_meta WHERE in_flight_id IS NOT NULL`) > 0
  ) {
    return true;
  }

  const activeFeatureIds = new Set<string>();
  const queryIds = (sql: string): void => {
    try {
      for (const row of conn.all<{ readonly id: string }>(sql)) {
        if (typeof row.id === 'string' && row.id.length > 0) activeFeatureIds.add(row.id);
      }
    } catch {
      // Optional table on pre-v9/pre-v10 snapshots.
    }
  };
  queryIds(`SELECT feature_id AS id FROM operational_runs WHERE status NOT IN ('completed', 'failed', 'canceled')`);
  queryIds(`SELECT task_id AS id FROM operational_tasks WHERE status NOT IN ('completed', 'failed', 'canceled')`);

  // Inspect pre-v9 / pre-v10 KV documents (`schegent.run`, `schegent.queue`, `schegent.connectedRuns`)
  // so legacy SQLite snapshots still fail closed on active/paused runs or in-flight queues.
  try {
    const kvRows = conn.all<{ readonly doc_key: string; readonly payload_json: string }>(
      `SELECT doc_key, payload_json FROM operational_kv_documents WHERE doc_key IN ('schegent.run', 'schegent.queue', 'schegent.connectedRuns')`
    );
    const connectedPayloads: unknown[] = [];
    for (const row of kvRows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.payload_json);
      } catch {
        return true;
      }
      if (row.doc_key === 'schegent.connectedRuns' && parsed === null) return true;
      if (parsed === null || parsed === undefined) continue;
      if (!isPlainRecordValue(parsed)) return true;
      if (row.doc_key === 'schegent.run') {
        const candidates =
          typeof parsed.id === 'string' && typeof parsed.status === 'string'
            ? [parsed]
            : Object.values(parsed);
        for (const candidate of candidates) {
          if (candidate === null || candidate === undefined) continue;
          if (!isPlainRecordValue(candidate) || isNonTerminalOperationalRunRecord(candidate)) {
            return true;
          }
        }
      } else if (row.doc_key === 'schegent.queue') {
        const candidates =
          Array.isArray(parsed.requests) || 'inFlightId' in parsed
            ? [parsed]
            : Object.values(parsed);
        for (const candidate of candidates) {
          if (candidate === null || candidate === undefined) continue;
          if (!isPlainRecordValue(candidate)) return true;
          if (candidate.inFlightId !== undefined && candidate.inFlightId !== null) return true;
          if (Array.isArray(candidate.requests)) {
            for (const req of candidate.requests) {
              if (!isPlainRecordValue(req)) return true;
              if (req.status === 'in-flight') return true;
              if (typeof req.status !== 'string' || !TERMINAL_OPERATIONAL_RUN_STATUSES.has(req.status)) {
                if (typeof req.id === 'string' && req.id.length > 0) activeFeatureIds.add(req.id);
              }
            }
          }
        }
      } else if (row.doc_key === 'schegent.connectedRuns') {
        for (const entry of Object.values(parsed)) {
          if (entry !== undefined) connectedPayloads.push(entry);
        }
      }
    }
    for (const connected of connectedPayloads) {
      if (isLiveConnectedRunObject(connected, activeFeatureIds)) return true;
    }
  } catch {
    // Table may be absent on minimal test schemas.
  }

  try {
    const rows = conn.all<{ readonly payload_json: string }>(
      `SELECT payload_json FROM operational_connected_runs`
    );
    for (const row of rows) {
      if (isLiveConnectedRunPayload(row.payload_json, activeFeatureIds)) return true;
    }
  } catch {
    // Table may be absent on pre-v10 snapshots.
  }
  return false;
}

export function collectWorkspaceOwnedPurgeInventory(params: {
  readonly store?: Pick<
    WorkspaceStateStore,
    'getRunMap' | 'getConnectedRuns' | 'getHistory' | 'getQueueStates'
  > | null;
  readonly sqliteConn?: (Pick<SqliteConnectionPort, 'all'> & { isClosed?: () => boolean }) | null;
}): {
  readonly ownedRunIds: readonly string[];
  readonly ownedLegacySpoolRelPaths: readonly string[];
} {
  const runIds = new Set<string>();
  const legacySpools = new Set<string>();

  if (params.store) {
    try {
      for (const run of Object.values(params.store.getRunMap())) {
        if (typeof run.id === 'string' && run.id.length > 0) runIds.add(run.id);
      }
      for (const connected of Object.values(params.store.getConnectedRuns())) {
        if (typeof connected.connectedRunId === 'string' && connected.connectedRunId.length > 0) {
          runIds.add(connected.connectedRunId);
        }
        collectRunIdsFromUnknown(connected, runIds, 0);
      }
      for (const entry of params.store.getHistory()) {
        const rec = entry as unknown as Record<string, unknown>;
        if (typeof rec.id === 'string' && rec.id.length > 0) runIds.add(rec.id);
        if (typeof rec.runId === 'string' && rec.runId.length > 0) runIds.add(rec.runId);
      }
      for (const queue of Object.values(params.store.getQueueStates())) {
        for (const req of queue.requests) {
          if (typeof req.runId === 'string' && req.runId.length > 0) runIds.add(req.runId);
        }
      }
    } catch {
      // Best-effort read of in-memory store; SQLite query below supplements it.
    }
  }

  const conn = params.sqliteConn;
  if (conn && conn.isClosed?.() !== true) {
    const queryIds = (sql: string): void => {
      try {
        const rows = conn.all<{ id: string }>(sql);
        for (const row of rows) {
          if (typeof row.id === 'string' && row.id.length > 0) runIds.add(row.id);
        }
      } catch {
        // Table may not exist in older or partially initialized snapshots.
      }
    };
    queryIds(`SELECT run_id AS id FROM runs`);
    queryIds(`SELECT DISTINCT run_id AS id FROM recovery_manifests WHERE run_id IS NOT NULL`);
    queryIds(`SELECT run_id AS id FROM operational_runs`);
    queryIds(`SELECT connected_run_id AS id FROM operational_connected_runs`);
    queryIds(`SELECT DISTINCT run_id AS id FROM phase_handoff_records`);
    queryIds(`SELECT DISTINCT run_id AS id FROM operational_tasks WHERE run_id IS NOT NULL`);
    queryIds(`SELECT DISTINCT run_id AS id FROM operational_history_entries WHERE run_id IS NOT NULL`);
    queryIds(`SELECT DISTINCT run_id AS id FROM operational_terminal_intents`);
    const collectJsonColumn = (sql: string): void => {
      try {
        const rows = conn.all<{ payload_json: string }>(sql);
        for (const row of rows) {
          try {
            collectRunIdsFromUnknown(JSON.parse(row.payload_json), runIds, 0);
          } catch {
            // Skip malformed row.
          }
        }
      } catch {
        // Optional table.
      }
    };
    collectJsonColumn(`SELECT payload_json FROM operational_connected_runs`);
    collectJsonColumn(
      `SELECT payload_json FROM operational_kv_documents WHERE doc_key IN ('schegent.run', 'schegent.queue', 'schegent.connectedRuns', 'schegent.history', 'schegent.terminalTransitionIntent')`
    );
    try {
      const spoolRows = conn.all<{ batch_id: string; payload_json: string }>(
        `SELECT batch_id, payload_json FROM telemetry_spool_batches`
      );
      for (const row of spoolRows) {
        const flat = extractLegacyFlatSpoolRelPath(row.batch_id, row.payload_json);
        if (flat !== null) legacySpools.add(flat);
      }
    } catch {
      // Optional table.
    }
  }

  return {
    ownedRunIds: Object.freeze([...runIds].sort()),
    ownedLegacySpoolRelPaths: Object.freeze([...legacySpools].sort())
  };
}

async function countFilesRecursiveContained(dirPath: string): Promise<number> {
  let count = 0;
  try {
    const entries = await fsp.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile()) count += 1;
      else if (entry.isDirectory()) {
        count += await countFilesRecursiveContained(path.join(dirPath, entry.name));
      }
    }
  } catch {
    return 0;
  }
  return count;
}

async function checkExistingAncestorChain(
  realRoot: string,
  segments: readonly string[]
): Promise<'exists' | 'absent' | 'refused'> {
  let cursor = realRoot;
  for (const [i, seg] of segments.entries()) {
    if (seg.length === 0 || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return 'refused';
    }
    cursor = path.join(cursor, seg);
    try {
      const st = await fsp.lstat(cursor);
      if (st.isSymbolicLink()) return 'refused';
      if (i < segments.length - 1 && !st.isDirectory()) return 'refused';
    } catch (err) {
      if (isMissingPathError(err)) return 'absent';
      throw err;
    }
  }
  return 'exists';
}

async function removeContainedSubdir(
  trustedRootDir: string,
  segments: readonly string[]
): Promise<{ readonly status: 'removed' | 'absent' | 'refused'; readonly fileCount: number }> {
  let realRoot: string;
  try {
    realRoot = await fsp.realpath(trustedRootDir);
  } catch (err) {
    if (isMissingPathError(err)) return { status: 'absent', fileCount: 0 };
    throw err;
  }
  const chain = await checkExistingAncestorChain(realRoot, segments);
  if (chain === 'absent') return { status: 'absent', fileCount: 0 };
  if (chain === 'refused') return { status: 'refused', fileCount: 0 };
  const target = path.join(realRoot, ...segments);
  const contained = await resolveContainedLink(target, [realRoot]);
  if (contained.outcome === 'absent') return { status: 'absent', fileCount: 0 };
  if (contained.outcome !== 'contained') return { status: 'refused', fileCount: 0 };
  if (contained.resolved !== target) return { status: 'refused', fileCount: 0 };
  let st: Awaited<ReturnType<typeof fsp.lstat>>;
  try {
    st = await fsp.lstat(contained.resolved);
  } catch (err) {
    if (isMissingPathError(err)) return { status: 'absent', fileCount: 0 };
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return { status: 'refused', fileCount: 0 };
  const fileCount = await countFilesRecursiveContained(contained.resolved);
  await fsp.rm(contained.resolved, { recursive: true, force: true });
  return { status: 'removed', fileCount };
}

async function removeContainedLeafFile(
  trustedRootDir: string,
  segments: readonly string[]
): Promise<'removed' | 'absent' | 'refused'> {
  let realRoot: string;
  try {
    realRoot = await fsp.realpath(trustedRootDir);
  } catch (err) {
    if (isMissingPathError(err)) return 'absent';
    throw err;
  }
  const chain = await checkExistingAncestorChain(realRoot, segments);
  if (chain === 'absent') return 'absent';
  if (chain === 'refused') return 'refused';
  const target = path.join(realRoot, ...segments);
  const contained = await resolveContainedLink(target, [realRoot]);
  if (contained.outcome === 'absent') return 'absent';
  if (contained.outcome !== 'contained') return 'refused';
  if (contained.resolved !== target) return 'refused';
  let st: Awaited<ReturnType<typeof fsp.lstat>>;
  try {
    st = await fsp.lstat(contained.resolved);
  } catch (err) {
    if (isMissingPathError(err)) return 'absent';
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) return 'refused';
  await fsp.unlink(contained.resolved);
  return 'removed';
}

export type PurgeStepName =
  | 'close-handles'
  | 'remove-databases'
  | 'remove-checkpoints'
  | 'remove-spool'
  | 'release-authority';

export interface PurgeWorkspaceGlobalStorageDeps {
  readonly scopeId: string;
  readonly globalStorageRoot: string;
  readonly legacyStorageRoot?: string | undefined;
  readonly additionalStorageRoots?: readonly string[] | undefined;
  readonly operationalMemento: Pick<
    SwitchableOperationalMemento,
    'readPurgeIntent' | 'writePurgeIntent' | 'clearPurgeIntent' | 'clearAfterAuthorizedPurge'
  >;
  readonly store?: Pick<
    WorkspaceStateStore,
    'getRunMap' | 'getConnectedRuns' | 'getHistory' | 'getQueueStates'
  > | null;
  readonly getSqliteConnection: () => NodeSqliteConnection | null;
  readonly closeHandlesForPurge: () => Promise<void> | void;
  readonly areHandlesClosed?: () => boolean;
  readonly hasPrimacy: () => Promise<boolean>;
  readonly hasActiveOrPausedRun: () => boolean;
  readonly auditWriter: Pick<AuditLogWriter, 'append'>;
  readonly nowMs?: () => number;
  /** Optional hook allowing integration tests to inject an interruption before a named step. */
  readonly beforeStep?: (step: PurgeStepName) => Promise<void> | void;
}

export type PurgeWorkspaceGlobalStorageResult =
  | { readonly ok: true; readonly summary: WorkspaceStorePurgedAuditPayload }
  | {
      readonly ok: false;
      readonly reason:
        | 'invalid-scope'
        | 'not-primary'
        | 'active-or-paused-run'
        | 'purge-in-progress'
        | 'foreign-purge-intent-pending'
        | 'handles-still-open'
        | 'containment-refused'
        | 'partial-failure';
      readonly failedStep?: PurgeStepName | undefined;
    };

export async function purgeWorkspaceGlobalStorage(
  deps: PurgeWorkspaceGlobalStorageDeps
): Promise<PurgeWorkspaceGlobalStorageResult> {
  const { scopeId } = deps;
  if (!SAFE_SCOPE_ID.test(scopeId) || scopeId === '.' || scopeId === '..' || scopeId.includes('..')) {
    return { ok: false, reason: 'invalid-scope' };
  }
  if (inFlightPurgeScopes.has(scopeId)) {
    return { ok: false, reason: 'purge-in-progress' };
  }
  inFlightPurgeScopes.add(scopeId);
  try {
    return await executePurgeWorkspaceGlobalStorage(deps);
  } finally {
    inFlightPurgeScopes.delete(scopeId);
  }
}

async function deduplicateStorageRootsByPhysicalPath(roots: readonly string[]): Promise<readonly string[]> {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const root of roots) {
    let key: string;
    try {
      key = await fsp.realpath(root);
    } catch (err) {
      if (isMissingPathError(err)) key = path.resolve(root);
      else throw err;
    }
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(root);
    }
  }
  return unique;
}

async function executePurgeWorkspaceGlobalStorage(
  deps: PurgeWorkspaceGlobalStorageDeps
): Promise<PurgeWorkspaceGlobalStorageResult> {
  const { scopeId, globalStorageRoot } = deps;
  if (!path.isAbsolute(globalStorageRoot) || globalStorageRoot.includes('\0')) {
    return { ok: false, reason: 'containment-refused' };
  }
  if (
    deps.legacyStorageRoot !== undefined &&
    (!path.isAbsolute(deps.legacyStorageRoot) || deps.legacyStorageRoot.includes('\0'))
  ) {
    return { ok: false, reason: 'containment-refused' };
  }
  for (const extraRoot of deps.additionalStorageRoots ?? []) {
    if (!path.isAbsolute(extraRoot) || extraRoot.includes('\0')) {
      return { ok: false, reason: 'containment-refused' };
    }
  }
  if (!(await deps.hasPrimacy())) {
    return { ok: false, reason: 'not-primary' };
  }
  if (deps.hasActiveOrPausedRun()) {
    return { ok: false, reason: 'active-or-paused-run' };
  }

  let storageRoots: readonly string[];
  try {
    const discoveredLegacy = await listLegacyStorageRootsForPurge(
      globalStorageRoot,
      deps.legacyStorageRoot,
      deps.additionalStorageRoots
    );
    if (discoveredLegacy.incompleteDiscovery) {
      return { ok: false, reason: 'containment-refused', failedStep: 'remove-databases' };
    }
    storageRoots = await deduplicateStorageRootsByPhysicalPath([
      globalStorageRoot,
      ...discoveredLegacy.roots
    ]);
  } catch {
    return { ok: false, reason: 'containment-refused', failedStep: 'remove-databases' };
  }

  if (!(await deps.hasPrimacy())) {
    return { ok: false, reason: 'not-primary' };
  }
  if (deps.hasActiveOrPausedRun()) {
    return { ok: false, reason: 'active-or-paused-run' };
  }

  const priorIntent = deps.operationalMemento.readPurgeIntent();
  if (priorIntent !== null && priorIntent.scopeId !== scopeId) {
    return { ok: false, reason: 'foreign-purge-intent-pending' };
  }
  const matchingPrior = priorIntent;
  const hadInterruptedPriorPurge = matchingPrior !== null;

  const liveConn = deps.getSqliteConnection();
  const liveInventory = collectWorkspaceOwnedPurgeInventory({
    store: deps.store ?? null,
    sqliteConn: liveConn
  });

  const mergedRunIds = new Set<string>([
    ...(matchingPrior?.ownedRunIds ?? []),
    ...liveInventory.ownedRunIds
  ]);
  const mergedLegacySpools = new Set<string>([
    ...(matchingPrior?.ownedLegacySpoolRelPaths ?? []),
    ...liveInventory.ownedLegacySpoolRelPaths
  ]);

  // Zero-mutation read-only SQLite fallback so inventory from SQLite-only tables (`telemetry_spool_batches`,
  // `runs`, `recovery_manifests`, `phase_handoff_records`) is still collected when `getSqliteConnection()`
  // is null (e.g. `activatePrimary()` not yet settled or after a prior close) or across sibling legacy roots.
  // When `liveConn === null && !hadInterruptedPriorPurge`, also verify the authoritative on-disk DB carries
  // no active/paused Runs before writing `purgeIntent` or tearing down handles.
  const liveDbPath = liveConn && !liveConn.isClosed() ? path.resolve(liveConn.databasePath) : null;
  let checkedAuthoritativeOnDiskRunState = false;
  for (const root of storageRoots) {
    if (liveDbPath !== null && path.resolve(root, 'sqlite', scopeId, 'schegent-state.db') === liveDbPath) {
      continue;
    }
    try {
      const checkRunState =
        liveConn === null && !hadInterruptedPriorPurge && !checkedAuthoritativeOnDiskRunState;
      const roResult = await withZeroMutationReadOnlySqliteConnection(
        root,
        ['sqlite', scopeId],
        'schegent-state.db',
        (roConn) => ({
          inventory: collectWorkspaceOwnedPurgeInventory({ store: null, sqliteConn: roConn }),
          hasLiveRun: checkRunState && hasActiveOrPausedSqliteRunInConn(roConn)
        })
      );
      if (roResult.outcome === 'ok') {
        if (checkRunState) {
          checkedAuthoritativeOnDiskRunState = true;
          if (roResult.value.hasLiveRun) {
            return { ok: false, reason: 'active-or-paused-run' };
          }
        }
        for (const runId of roResult.value.inventory.ownedRunIds) mergedRunIds.add(runId);
        for (const spoolRel of roResult.value.inventory.ownedLegacySpoolRelPaths) mergedLegacySpools.add(spoolRel);
      }
    } catch {
      // Best-effort read-only inventory fallback; corrupt or unreadable DB must not block purge.
    }
  }

  if (!(await deps.hasPrimacy())) {
    return { ok: false, reason: 'not-primary' };
  }
  if (deps.hasActiveOrPausedRun()) {
    return { ok: false, reason: 'active-or-paused-run' };
  }

  const now = deps.nowMs ? deps.nowMs() : Date.now();
  const intent: GlobalStoragePurgeIntent = {
    schemaVersion: 1,
    scopeId,
    startedAtMs: matchingPrior?.startedAtMs ?? now,
    ownedRunIds: Object.freeze([...mergedRunIds].sort()),
    ownedLegacySpoolRelPaths: Object.freeze([...mergedLegacySpools].sort())
  };
  await deps.operationalMemento.writePurgeIntent(intent);

  const clearIntentIfFresh = async (): Promise<void> => {
    if (!hadInterruptedPriorPurge) {
      try {
        await deps.operationalMemento.clearPurgeIntent();
      } catch {
        /* best-effort fresh intent cleanup before refusal */
      }
    }
  };

  if (!(await deps.hasPrimacy())) {
    await clearIntentIfFresh();
    return { ok: false, reason: 'not-primary' };
  }
  if (deps.hasActiveOrPausedRun()) {
    await clearIntentIfFresh();
    return { ok: false, reason: 'active-or-paused-run' };
  }

  let removedDatabaseDirs = 0;
  let removedBackupCount = 0;
  let removedCheckpointDirs = 0;
  let removedSpoolFiles = 0;
  let preservedUnknownCount = 0;

  let currentStep: PurgeStepName = 'close-handles';
  let summary: WorkspaceStorePurgedAuditPayload;
  try {
    await deps.beforeStep?.('close-handles');
    await deps.closeHandlesForPurge();
    if (deps.areHandlesClosed !== undefined && !deps.areHandlesClosed()) {
      await clearIntentIfFresh();
      return { ok: false, reason: 'handles-still-open', failedStep: 'close-handles' };
    }
    if (!(await deps.hasPrimacy())) {
      await clearIntentIfFresh();
      return { ok: false, reason: 'not-primary', failedStep: 'close-handles' };
    }
    if (deps.hasActiveOrPausedRun()) {
      await clearIntentIfFresh();
      return { ok: false, reason: 'active-or-paused-run', failedStep: 'close-handles' };
    }

    currentStep = 'remove-databases';
    await deps.beforeStep?.('remove-databases');
    for (const root of storageRoots) {
      const backups = await listBackupsInRoot(root, ['sqlite', scopeId, 'backups']);
      const removed = await removeContainedSubdir(root, ['sqlite', scopeId]);
      if (removed.status === 'refused') {
        return { ok: false, reason: 'containment-refused', failedStep: 'remove-databases' };
      }
      if (removed.status === 'removed') {
        removedDatabaseDirs += 1;
        removedBackupCount += backups.length;
      }
    }

    currentStep = 'remove-checkpoints';
    await deps.beforeStep?.('remove-checkpoints');
    const ownedSafeRunSegments = new Set<string>(
      [...mergedRunIds].map((runId) => safeRunSegment(runId))
    );
    let realGlobalRoot: string | null = null;
    try {
      realGlobalRoot = await fsp.realpath(globalStorageRoot);
    } catch (err) {
      if (!isMissingPathError(err)) throw err;
    }
    if (realGlobalRoot !== null) {
      const cpRootChain = await checkExistingAncestorChain(realGlobalRoot, [RUN_CHECKPOINT_DIRECTORY]);
      if (cpRootChain === 'refused') {
        return { ok: false, reason: 'containment-refused', failedStep: 'remove-checkpoints' };
      }
      if (cpRootChain === 'exists') {
        const expectedCpRoot = path.join(realGlobalRoot, RUN_CHECKPOINT_DIRECTORY);
        const containedCpRoot = await resolveContainedLink(expectedCpRoot, [realGlobalRoot]);
        if (containedCpRoot.outcome === 'refused') {
          return { ok: false, reason: 'containment-refused', failedStep: 'remove-checkpoints' };
        }
        if (containedCpRoot.outcome === 'contained') {
          if (containedCpRoot.resolved !== expectedCpRoot) {
            return { ok: false, reason: 'containment-refused', failedStep: 'remove-checkpoints' };
          }
          let cpStat: Awaited<ReturnType<typeof fsp.lstat>> | null = null;
          try {
            cpStat = await fsp.lstat(containedCpRoot.resolved);
          } catch (err) {
            if (!isMissingPathError(err)) throw err;
          }
          if (cpStat !== null) {
            if (cpStat.isSymbolicLink() || !cpStat.isDirectory()) {
              return { ok: false, reason: 'containment-refused', failedStep: 'remove-checkpoints' };
            }
            const entries = await fsp.readdir(containedCpRoot.resolved, { withFileTypes: true });
            for (const entry of entries) {
              if (entry.isSymbolicLink() || !entry.isDirectory()) {
                preservedUnknownCount += 1;
                continue;
              }
              const verdict = await readCheckpointOwnerScopeId(globalStorageRoot, entry.name);
              if (verdict.kind === 'unreadable') {
                preservedUnknownCount += 1;
                continue;
              }
              if (verdict.kind === 'owned' && verdict.scopeId !== scopeId) {
                preservedUnknownCount += 1;
                continue;
              }
              const isProvablyOwned =
                (verdict.kind === 'owned' && verdict.scopeId === scopeId) ||
                (verdict.kind === 'absent' && ownedSafeRunSegments.has(entry.name));
              if (!isProvablyOwned) {
                preservedUnknownCount += 1;
                continue;
              }
              const rmCp = await removeContainedSubdir(globalStorageRoot, [
                RUN_CHECKPOINT_DIRECTORY,
                entry.name
              ]);
              if (rmCp.status === 'refused') {
                return { ok: false, reason: 'containment-refused', failedStep: 'remove-checkpoints' };
              }
              if (rmCp.status === 'removed') removedCheckpointDirs += 1;
            }
          }
        }
      }
    }

    currentStep = 'remove-spool';
    await deps.beforeStep?.('remove-spool');
    for (const root of storageRoots) {
      const rmScoped = await removeContainedSubdir(root, [TELEMETRY_SPOOL_SUBDIR, scopeId]);
      if (rmScoped.status === 'refused') {
        return { ok: false, reason: 'containment-refused', failedStep: 'remove-spool' };
      }
      if (rmScoped.status === 'removed') removedSpoolFiles += rmScoped.fileCount;

      for (const relPath of mergedLegacySpools) {
        const segments = telemetrySpoolSegmentsForRelPath(relPath, scopeId, true);
        if (segments === null || segments.length !== 2) continue;
        const rmFlat = await removeContainedLeafFile(root, segments);
        if (rmFlat === 'refused') {
          return { ok: false, reason: 'containment-refused', failedStep: 'remove-spool' };
        }
        if (rmFlat === 'removed') removedSpoolFiles += 1;
      }

      // Count remaining unindexed flat files (unknown ownership) for metadata-only reporting.
      let realRoot: string | null = null;
      try {
        realRoot = await fsp.realpath(root);
      } catch (err) {
        if (!isMissingPathError(err)) throw err;
      }
      if (realRoot !== null) {
        const spoolChain = await checkExistingAncestorChain(realRoot, [TELEMETRY_SPOOL_SUBDIR]);
        if (spoolChain === 'refused') {
          return { ok: false, reason: 'containment-refused', failedStep: 'remove-spool' };
        }
        if (spoolChain === 'exists') {
          const expectedSpoolRoot = path.join(realRoot, TELEMETRY_SPOOL_SUBDIR);
          const containedSpool = await resolveContainedLink(expectedSpoolRoot, [realRoot]);
          if (
            containedSpool.outcome === 'refused' ||
            (containedSpool.outcome === 'contained' && containedSpool.resolved !== expectedSpoolRoot)
          ) {
            return { ok: false, reason: 'containment-refused', failedStep: 'remove-spool' };
          }
          if (containedSpool.outcome === 'contained') {
            let spoolStat: Awaited<ReturnType<typeof fsp.lstat>> | null = null;
            try {
              spoolStat = await fsp.lstat(containedSpool.resolved);
            } catch (err) {
              if (!isMissingPathError(err)) throw err;
            }
            if (spoolStat !== null) {
              if (spoolStat.isSymbolicLink() || !spoolStat.isDirectory()) {
                return { ok: false, reason: 'containment-refused', failedStep: 'remove-spool' };
              }
              const items = await fsp.readdir(containedSpool.resolved, { withFileTypes: true });
              for (const item of items) {
                if (item.isFile() || item.isSymbolicLink()) preservedUnknownCount += 1;
              }
            }
          }
        }
      }
    }

    currentStep = 'release-authority';
    await deps.beforeStep?.('release-authority');
    if (!(await deps.hasPrimacy())) {
      return { ok: false, reason: 'not-primary', failedStep: 'release-authority' };
    }
    summary = projectWorkspaceStorePurgedPayload({
      scopeId,
      removedDatabaseDirs,
      removedBackupCount,
      removedCheckpointDirs,
      removedSpoolFiles,
      preservedUnknownCount,
      hadInterruptedPriorPurge
    });
    // Record the metadata-only audit event BEFORE releasing cutover authority so an audit failure
    // keeps the workspace fail-closed and retryable instead of allowing an unaudited fresh reopen.
    await deps.auditWriter.append({
      runId: 'workspace',
      phase: 'system',
      iteration: 0,
      eventType: 'workspace-store-purged',
      payload: { ...summary },
      outcome: 'info'
    });
    // Only after all disk removals AND audit recording succeed: wipe stale legacy Memento keys,
    // release `KEYS.sqliteCutoverAuthority`, and clear `SQLITE_PURGE_INTENT_KEY` inside the error
    // boundary so a failed clear surfaces `partial-failure` while `activePurgeIntent()` stays fenced.
    await deps.operationalMemento.clearAfterAuthorizedPurge(scopeId);
    await deps.operationalMemento.clearPurgeIntent();
  } catch {
    // Leave `purgeIntent` and `KEYS.sqliteCutoverAuthority` intact so restart stays fail-closed
    // and retrying the purge command resumes from the persisted inventory.
    return { ok: false, reason: 'partial-failure', failedStep: currentStep };
  }

  return { ok: true, summary };
}
