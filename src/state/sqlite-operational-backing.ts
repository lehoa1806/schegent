/**
 * FR-R6-F04 (FR-001..FR-010, FR-024, NFR-005), FR-R6-F01-B, & FR-R6-F03
 * (`finding-persisted-connected-runs-map`) — switchable SQLite operational memento
 * facade and re-export hub for `WorkspaceStateStore`.
 *
 * `SqliteOperationalBacking` and its ownership-key / error definitions live in the
 * sibling module `sqlite-operational-backing-core.ts` and are re-exported here so
 * all existing import sites remain unchanged.
 *
 * - Supports read-only SQLite snapshot inspection in untrusted or non-primary windows
 *   without creating files, opening mutating connections, or touching `.schegent/`.
 * - Fences post-cutover legacy Memento writes with `PostCutoverMementoWriteForbiddenError`.
 *
 * Zero `vscode` imports (state-no-runtime-vscode.test.ts).
 * Zero raw `node:fs` write primitives (docs/hard-rules.md rule 69).
 */

import {
  clearLegacyOperationalStateAfterPurge,
  clearPurgeIntentFromMemento,
  readPurgeIntentFromMemento,
  resolveActivePurgeFence,
  writePurgeIntentToMemento,
  type GlobalStoragePurgeIntent
} from './sqlite-purge-intent';
import type { AcceptanceMementoPort } from '../services/containment-qualification/acceptance-bindings';
import type { SanitizedLogger } from '../lib/logger';
import {
  openReadOnlySqliteConnection,
  withZeroMutationReadOnlySqliteConnection,
  type DetachedSqliteWriterConfig,
  type SqliteConnectionPort,
  type SqliteOperationalStorePort,
  type StrictReadOnlyContainment
} from './sqlite-operational-port';
import {
  CONNECTED_RUNS_REFUSED_MAX_BYTES,
  CONNECTED_RUNS_REFUSED_MAX_COUNT
} from './connected-run-migrator';
export { CONNECTED_RUNS_REFUSED_MAX_BYTES, CONNECTED_RUNS_REFUSED_MAX_COUNT };
import {
  CONNECTED_RUNS_CACHE_MAX,
  CONNECTED_RUNS_MAX_TOTAL_BYTES,
  CONNECTED_RUNS_TERMINAL_RETENTION_MS,
  pruneConnectedRunsMap,
  resolveConnectedRunSqliteStatus
} from './sqlite-operational-projections';
export {
  CONNECTED_RUNS_CACHE_MAX,
  CONNECTED_RUNS_MAX_TOTAL_BYTES,
  CONNECTED_RUNS_TERMINAL_RETENTION_MS,
  pruneConnectedRunsMap,
  resolveConnectedRunSqliteStatus
};
import type {
  IntegrityCheckSummary,
  StorageAuthorityDiagnostics
} from '../contracts/sqlite-store/schema-types';
import {
  MixedOperationalBatchError,
  buildDurableStoreUnavailableError,
  isSameSerializedState,
  persistCutoverAuthorityTombstone,
  readCutoverAuthorityTombstone,
  readOperationalSnapshotWithDiagnosticsFromConnection,
  type CutoverAuthorityMode,
  type CutoverAuthorityStatus,
  type OperationalCorruptionDiagnostics,
  type SqliteCutoverAuthorityTombstone
} from './sqlite-cutover-authority';
export {
  MixedOperationalBatchError,
  readCutoverAuthorityTombstone,
  type CutoverAuthorityMode,
  type CutoverAuthorityStatus,
  type SqliteCutoverAuthorityTombstone
};
import {
  PASSTHROUGH_OWNERSHIP_KEYS,
  PostCutoverMementoWriteForbiddenError,
  SqliteCutoverMigrationIncompleteError,
  SqliteOperationalBacking
} from './sqlite-operational-backing-core';
export {
  PostCutoverMementoWriteForbiddenError,
  SqliteCutoverMigrationIncompleteError,
  SqliteOperationalBacking
};
import type { MementoBatchEntry } from './memento-write-gate';
import { KEYS, QueueMutationRejected, type Memento } from './workspace-state';

export interface SwitchableOperationalMementoOptions {
  readonly requireDurableBatch?: boolean | undefined;
}

export interface SwitchableOperationalMemento extends Memento, AcceptanceMementoPort {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Promise<void>;
  updateBatch(entries: readonly MementoBatchEntry[]): Promise<void>;
  requireDurableBatch(reason?: string): void;
  setDurableBatchUnavailableReason(reason: string | null): void;
  attachSqlite(
    store: SqliteOperationalStorePort,
    scopeId: string,
    nowMs?: () => number
  ): SqliteOperationalBacking;
  flushCutoverAuthority(): Promise<void>;
  attachReadOnlySnapshotIfPresent(
    databasePath: string,
    scopeId: string,
    openReadOnlyConnectionOrContainment?:
      | ((databasePath: string) => SqliteConnectionPort)
      | StrictReadOnlyContainment
  ): boolean;
  /** True when the last `attachReadOnlySnapshotIfPresent` call saw a live `-wal` requiring async snapshot copy. */
  lastSyncReadOnlyProbeNeededAsync(): boolean;
  attachReadOnlySnapshotIfPresentAsync(
    rootDir: string,
    relativeDirSegments: readonly string[],
    dbFileName: string,
    scopeId: string,
    shouldCommit?: () => boolean
  ): Promise<boolean>;
  configureDetachedTrustedSqliteWriter(config: DetachedSqliteWriterConfig | null): void;
  reloadSqliteCache(): void;
  detachSqlite(expectedStore?: SqliteOperationalStorePort): void;
  isSqliteAttached(): boolean;
  isReadOnlySnapshotAttached(): boolean;
  isPostCutoverAuthorityActive(): boolean;
  hasCutoverAuthorityForScope(scopeId: string): boolean;
  /**
   * Aligns the switchable memento to the active workspace folder scope when Stage 2
   * wires or rewires on folder change, dropping any detached snapshot cached from a
   * different workspace scope so a new folder neither inherits a prior folder's cache
   * nor mistakes that folder's tombstone for its own.
   */
  setActiveScope(scopeId: string): void;
  getCutoverAuthorityStatus(): CutoverAuthorityStatus;
  getControlLedgerRowRevision(): number | null;
  updateControlLedgerFenced(value: unknown, expectedRowRevision: number): Promise<void>;
  setIntegrityCheckSummary(summary: IntegrityCheckSummary): void;
  getStorageAuthorityDiagnostics(): StorageAuthorityDiagnostics;
  readPurgeIntent(): GlobalStoragePurgeIntent | null;
  writePurgeIntent(intent: GlobalStoragePurgeIntent): Promise<void>;
  clearPurgeIntent(): Promise<void>;
  clearAfterAuthorizedPurge(scopeId: string): Promise<void>;
  clearPurgedSessionFence(): void;
  isPurgeFenced(): boolean;
}

export function createSwitchableOperationalMemento(
  legacyMemento: Memento,
  logger?: SanitizedLogger,
  options?: SwitchableOperationalMementoOptions
): SwitchableOperationalMemento {
  let activeSqlite: SqliteOperationalBacking | null = null;
  let readOnlyCache: Map<string, unknown> | null = null;
  let readOnlyControlLedgerRowRevision = 0;
  let readOnlyDiagnostics: OperationalCorruptionDiagnostics = Object.freeze({
    corruptKvKeys: Object.freeze([]),
    overDepthTerminalIntentCount: 0
  });
  let integritySummary: IntegrityCheckSummary = Object.freeze({
    status: 'skipped',
    shutdownStateAtOpen: 'unknown',
    checkedAt: null,
    offloaded: false,
    reason: null
  });
  let postCutoverScopeId: string | null = null;
  let expectedScopeId: string | null = null;
  let detachedWriter: DetachedSqliteWriterConfig | null = null;
  let durableBatchRequired = options?.requireDurableBatch === true;
  let durableBatchUnavailableReason: string | null = null;
  let purgedScopeId: string | null = null;
  let cutoverUnavailableWarned = false;
  let lastSyncProbeNeededAsync = false;
  let pendingTombstoneWrite: Promise<void> | null = null;
  let stateEpoch = 0;

  const currentActiveSqlite = (): SqliteOperationalBacking | null => activeSqlite;
  const currentDetachedWriter = (): DetachedSqliteWriterConfig | null => detachedWriter;
  const currentPostCutoverScopeId = (): string | null => postCutoverScopeId;

  const activeTombstone = (): SqliteCutoverAuthorityTombstone | null => {
    const tombstone = readCutoverAuthorityTombstone(legacyMemento);
    return tombstone !== null && (expectedScopeId === null || tombstone.scopeId === expectedScopeId)
      ? tombstone
      : null;
  };

  const activePurgeFence = () =>
    resolveActivePurgeFence(
      legacyMemento,
      purgedScopeId,
      expectedScopeId,
      durableBatchUnavailableReason
    );

  const warnUnavailablePostCutoverOnce = (
    tombstone: SqliteCutoverAuthorityTombstone,
    keyLabel: string
  ): void => {
    if (cutoverUnavailableWarned) return;
    cutoverUnavailableWarned = true;
    logger?.warn(
      'sqlite cutover authority active but durable store is unavailable; refusing legacy memento fallback',
      {
        scopeId: tombstone.scopeId,
        key: keyLabel,
        reason: durableBatchUnavailableReason ?? 'sqlite-unavailable'
      }
    );
  };

  const canUseDetachedWriter = async (writer: DetachedSqliteWriterConfig): Promise<boolean> => {
    try {
      return (await writer.canWrite()) === true;
    } catch {
      return false;
    }
  };

  const writeViaDetachedOrThrow = async (
    scope: string,
    keyLabel: string,
    apply: (backing: SqliteOperationalBacking) => void
  ): Promise<void> => {
    const writer = detachedWriter;
    if (writer === null || writer.scopeId !== scope || !(await canUseDetachedWriter(writer))) {
      throw new PostCutoverMementoWriteForbiddenError(keyLabel, scope);
    }
    const live = currentActiveSqlite();
    if (live !== null && postCutoverScopeId === scope) {
      apply(live);
      return;
    }
    if (detachedWriter !== writer || postCutoverScopeId !== scope) {
      throw new PostCutoverMementoWriteForbiddenError(keyLabel, scope);
    }
    const transient = writer.openStore(writer.databasePath);
    try {
      const allowed = await canUseDetachedWriter(writer);
      if (
        !allowed ||
        currentActiveSqlite() !== null ||
        currentDetachedWriter() !== writer ||
        currentPostCutoverScopeId() !== scope
      ) {
        transient.suppressCleanShutdown?.();
        throw new PostCutoverMementoWriteForbiddenError(keyLabel, scope);
      }
      const backing = new SqliteOperationalBacking(transient, scope, legacyMemento, () => Date.now(), logger);
      apply(backing);
      stateEpoch += 1;
      readOnlyCache = backing.exportSnapshot();
      readOnlyDiagnostics = backing.getCorruptionDiagnostics();
      readOnlyControlLedgerRowRevision = backing.getControlLedgerRowRevision();
    } finally {
      transient.close();
    }
  };

  return {
    get<T>(key: string): T | undefined {
      if (key === KEYS.sqliteCutoverAuthority || PASSTHROUGH_OWNERSHIP_KEYS.has(key)) {
        return legacyMemento.get<T>(key);
      }
      if (activeSqlite !== null) {
        return activeSqlite.get<T>(key);
      }
      if (readOnlyCache !== null) {
        return readOnlyCache.get(key) as T | undefined;
      }
      if (activePurgeFence() !== null) {
        return key === KEYS.schemaVersion ||
          key === KEYS.schemaVersionNumeric ||
          key === KEYS.resetMarker
          ? legacyMemento.get<T>(key)
          : undefined;
      }
      const tombstone = activeTombstone();
      if (tombstone !== null) {
        warnUnavailablePostCutoverOnce(tombstone, key);
        return undefined;
      }
      return legacyMemento.get<T>(key);
    },

    async update(key: string, value: unknown): Promise<void> {
      if (key === KEYS.sqliteCutoverAuthority) {
        throw new PostCutoverMementoWriteForbiddenError(
          key,
          postCutoverScopeId ?? activeTombstone()?.scopeId ?? 'cutover-authority'
        );
      }
      if (PASSTHROUGH_OWNERSHIP_KEYS.has(key)) {
        await legacyMemento.update(key, value);
        return;
      }
      if (activeSqlite !== null) {
        activeSqlite.update(key, value);
        return;
      }
      if (postCutoverScopeId !== null) {
        // Pure read-only followers (no detached writer) allow identical no-op writes from
        // idempotent load-time normalizers. Detached writers NEVER skip on stale readOnlyCache.
        if (
          detachedWriter === null &&
          readOnlyCache !== null &&
          isSameSerializedState(readOnlyCache.get(key), value)
        ) {
          return;
        }
        await writeViaDetachedOrThrow(postCutoverScopeId, key, (b) => b.update(key, value));
        return;
      }
      const purgeFence = activePurgeFence();
      if (purgeFence !== null) {
        throw buildDurableStoreUnavailableError(key, purgeFence.scopeId, purgeFence.reason);
      }
      const tombstone = activeTombstone();
      if (tombstone !== null) {
        warnUnavailablePostCutoverOnce(tombstone, key);
        throw buildDurableStoreUnavailableError(key, tombstone.scopeId, durableBatchUnavailableReason);
      }
      if (durableBatchRequired && key === KEYS.controlLedger) {
        throw buildDurableStoreUnavailableError(key, null, durableBatchUnavailableReason);
      }
      await legacyMemento.update(key, value);
    },

    async updateBatch(entries: readonly MementoBatchEntry[]): Promise<void> {
      if (entries.length === 0) return;
      if (entries.some((entry) => entry.key === KEYS.sqliteCutoverAuthority)) {
        throw new PostCutoverMementoWriteForbiddenError(
          KEYS.sqliteCutoverAuthority,
          postCutoverScopeId ?? activeTombstone()?.scopeId ?? 'cutover-authority'
        );
      }
      const passthroughEntries = entries.filter((entry) => PASSTHROUGH_OWNERSHIP_KEYS.has(entry.key));
      const operationalEntries = entries.filter((entry) => !PASSTHROUGH_OWNERSHIP_KEYS.has(entry.key));
      if (passthroughEntries.length > 0 && operationalEntries.length > 0) {
        throw new MixedOperationalBatchError(
          passthroughEntries.map((entry) => entry.key),
          operationalEntries.map((entry) => entry.key)
        );
      }
      const appliedLegacy: Array<{ readonly key: string; readonly previous: unknown }> = [];
      const applyLegacyWithRollback = async (batch: readonly MementoBatchEntry[]): Promise<void> => {
        for (const entry of batch) {
          const previous = legacyMemento.get<unknown>(entry.key);
          try {
            await legacyMemento.update(entry.key, entry.value);
            appliedLegacy.push({ key: entry.key, previous });
          } catch (error) {
            for (let i = appliedLegacy.length - 1; i >= 0; i -= 1) {
              const prior = appliedLegacy[i]!;
              try {
                await legacyMemento.update(prior.key, prior.previous);
              } catch {
                // Best-effort compensating rollback on pre-cutover legacy Memento.
              }
            }
            throw error;
          }
        }
      };
      if (operationalEntries.length > 0) {
        const keyLabel = operationalEntries.map((entry) => entry.key).join('+');
        if (activeSqlite !== null) {
          activeSqlite.updateBatch(operationalEntries);
        } else if (postCutoverScopeId !== null) {
          const allUnchangedReadOnly =
            detachedWriter === null &&
            readOnlyCache !== null &&
            operationalEntries.every((entry) =>
              isSameSerializedState(readOnlyCache?.get(entry.key), entry.value)
            );
          if (!allUnchangedReadOnly) {
            await writeViaDetachedOrThrow(postCutoverScopeId, keyLabel, (b) =>
              b.updateBatch(operationalEntries)
            );
          }
        } else {
          const purgeFence = activePurgeFence();
          if (purgeFence !== null) {
            throw buildDurableStoreUnavailableError(keyLabel, purgeFence.scopeId, purgeFence.reason);
          }
          const tombstone = activeTombstone();
          if (tombstone !== null) {
            warnUnavailablePostCutoverOnce(tombstone, keyLabel);
            throw buildDurableStoreUnavailableError(
              keyLabel,
              tombstone.scopeId,
              durableBatchUnavailableReason
            );
          }
          if (durableBatchRequired) {
            const detail = durableBatchUnavailableReason ? ` (${durableBatchUnavailableReason})` : '';
            throw new QueueMutationRejected(
              'durable-store-unavailable',
              `Refused atomic operational batch write for ${keyLabel}: durable SQLite store is unavailable${detail}.`
            );
          }
          await applyLegacyWithRollback(operationalEntries);
        }
        return;
      }
      if (passthroughEntries.length > 0) {
        await applyLegacyWithRollback(passthroughEntries);
      }
    },

    requireDurableBatch(reason?: string): void {
      durableBatchRequired = true;
      if (reason !== undefined) {
        durableBatchUnavailableReason = reason;
      }
    },

    setDurableBatchUnavailableReason(reason: string | null): void {
      durableBatchUnavailableReason = reason;
    },

    attachSqlite(
      store: SqliteOperationalStorePort,
      scopeId: string,
      nowMs: () => number = () => Date.now()
    ): SqliteOperationalBacking {
      if (readPurgeIntentFromMemento(legacyMemento)?.scopeId === scopeId) {
        throw buildDurableStoreUnavailableError('sqlite-attach', scopeId, 'interrupted-workspace-store-purge');
      }
      if (activeSqlite !== null && activeSqlite.store === store && activeSqlite.scopeId === scopeId) {
        pendingTombstoneWrite = persistCutoverAuthorityTombstone(legacyMemento, scopeId, nowMs(), logger);
        return activeSqlite;
      }
      let backing: SqliteOperationalBacking;
      try {
        backing = new SqliteOperationalBacking(store, scopeId, legacyMemento, nowMs, logger);
      } catch (error) {
        let sentinelAuthority: string | null = null;
        try {
          sentinelAuthority = store.cutoverGuard.getSentinel(scopeId)?.authority ?? null;
        } catch {
          sentinelAuthority = null;
        }
        if (sentinelAuthority === 'sqlite' || sentinelAuthority === 'retired_legacy') {
          stateEpoch += 1;
          postCutoverScopeId = scopeId;
          cutoverUnavailableWarned = false;
          pendingTombstoneWrite = persistCutoverAuthorityTombstone(legacyMemento, scopeId, nowMs(), logger);
          try {
            const snapshot = readOperationalSnapshotWithDiagnosticsFromConnection(
              store.writerConnection,
              scopeId
            );
            if (snapshot !== null) {
              readOnlyCache = snapshot.snapshot;
              readOnlyDiagnostics = snapshot.diagnostics;
              readOnlyControlLedgerRowRevision = snapshot.controlLedgerRowRevision;
            }
          } catch {
            // Even when the post-publish snapshot read fails, postCutoverScopeId + tombstone
            // stay active so legacy Memento writes remain refused fail-closed.
          }
        }
        throw error;
      }
      const outcome = backing.migrationOutcome;
      if (outcome !== null && !outcome.completed) {
        const sentinelAuthority = store.cutoverGuard.getSentinel(scopeId)?.authority ?? null;
        const sqliteAuthorityPublished =
          sentinelAuthority === 'sqlite' || sentinelAuthority === 'retired_legacy';
        if (!sqliteAuthorityPublished || outcome.currentStage !== 'retain-source') {
          if (sqliteAuthorityPublished) {
            stateEpoch += 1;
            postCutoverScopeId = scopeId;
            cutoverUnavailableWarned = false;
            pendingTombstoneWrite = persistCutoverAuthorityTombstone(legacyMemento, scopeId, nowMs(), logger);
            readOnlyCache = backing.exportSnapshot();
            readOnlyDiagnostics = backing.getCorruptionDiagnostics();
            readOnlyControlLedgerRowRevision = backing.getControlLedgerRowRevision();
          }
          throw new SqliteCutoverMigrationIncompleteError(scopeId, outcome.currentStage);
        }
        logger?.warn(
          'sqlite cutover: retain-source bookkeeping failed after publish-authority; attaching SQLite as authoritative',
          { scopeId, stage: outcome.currentStage }
        );
      }
      stateEpoch += 1;
      readOnlyCache = null;
      readOnlyControlLedgerRowRevision = 0;
      activeSqlite = backing;
      postCutoverScopeId = scopeId;
      purgedScopeId = null;
      durableBatchUnavailableReason = null;
      cutoverUnavailableWarned = false;
      pendingTombstoneWrite = persistCutoverAuthorityTombstone(legacyMemento, scopeId, nowMs(), logger);
      return activeSqlite;
    },

    async flushCutoverAuthority(): Promise<void> {
      await pendingTombstoneWrite;
    },

    attachReadOnlySnapshotIfPresent(
      databasePath: string,
      scopeId: string,
      openReadOnlyConnectionOrContainment?:
        | ((databasePath: string) => SqliteConnectionPort)
        | StrictReadOnlyContainment
    ): boolean {
      lastSyncProbeNeededAsync = false;
      if (readPurgeIntentFromMemento(legacyMemento)?.scopeId === scopeId) return false;
      if (activeSqlite !== null) return true;
      let roConn: SqliteConnectionPort | null = null;
      try {
        roConn =
          typeof openReadOnlyConnectionOrContainment === 'function'
            ? openReadOnlyConnectionOrContainment(databasePath)
            : openReadOnlySqliteConnection(databasePath, openReadOnlyConnectionOrContainment);
        const loaded = readOperationalSnapshotWithDiagnosticsFromConnection(roConn, scopeId);
        if (loaded === null) return false;
        stateEpoch += 1;
        readOnlyCache = loaded.snapshot;
        readOnlyDiagnostics = loaded.diagnostics;
        readOnlyControlLedgerRowRevision = loaded.controlLedgerRowRevision;
        postCutoverScopeId = scopeId;
        cutoverUnavailableWarned = false;
        return true;
      } catch (err) {
        if (err instanceof Error && err.message === 'SQLITE_READONLY_WAL_PRESENT_REQUIRES_ASYNC') {
          lastSyncProbeNeededAsync = true;
        }
        return false;
      } finally {
        roConn?.close();
      }
    },

    lastSyncReadOnlyProbeNeededAsync(): boolean {
      return lastSyncProbeNeededAsync;
    },

    async attachReadOnlySnapshotIfPresentAsync(
      rootDir: string,
      relativeDirSegments: readonly string[],
      dbFileName: string,
      scopeId: string,
      shouldCommit?: () => boolean
    ): Promise<boolean> {
      if (activeSqlite !== null || readPurgeIntentFromMemento(legacyMemento)?.scopeId === scopeId) {
        return false;
      }
      const startEpoch = stateEpoch;
      const result = await withZeroMutationReadOnlySqliteConnection(
        rootDir,
        relativeDirSegments,
        dbFileName,
        (roConn) => {
          try {
            return readOperationalSnapshotWithDiagnosticsFromConnection(roConn, scopeId);
          } catch {
            return null;
          }
        }
      );
      if (result.outcome !== 'ok' || result.value === null) return false;
      if (
        this.isSqliteAttached() ||
        stateEpoch !== startEpoch ||
        shouldCommit?.() === false ||
        readPurgeIntentFromMemento(legacyMemento)?.scopeId === scopeId
      ) {
        return false;
      }
      stateEpoch += 1;
      readOnlyCache = result.value.snapshot;
      readOnlyDiagnostics = result.value.diagnostics;
      readOnlyControlLedgerRowRevision = result.value.controlLedgerRowRevision;
      postCutoverScopeId = scopeId;
      cutoverUnavailableWarned = false;
      return true;
    },

    configureDetachedTrustedSqliteWriter(config): void {
      detachedWriter = config;
    },

    reloadSqliteCache(): void {
      activeSqlite?.reloadCacheFromSqlite();
    },

    detachSqlite(expectedStore?: SqliteOperationalStorePort): void {
      if (expectedStore !== undefined && activeSqlite?.store !== expectedStore) return;
      stateEpoch += 1;
      if (activeSqlite !== null) {
        readOnlyCache = activeSqlite.exportSnapshot();
        readOnlyDiagnostics = activeSqlite.getCorruptionDiagnostics();
        readOnlyControlLedgerRowRevision = activeSqlite.getControlLedgerRowRevision();
        activeSqlite = null;
      }
    },

    isSqliteAttached(): boolean {
      return activeSqlite !== null;
    },

    isReadOnlySnapshotAttached(): boolean {
      return activeSqlite === null && readOnlyCache !== null;
    },

    isPostCutoverAuthorityActive(): boolean {
      return activeSqlite !== null || postCutoverScopeId !== null || activeTombstone() !== null;
    },

    hasCutoverAuthorityForScope(scopeId: string): boolean {
      if (postCutoverScopeId === scopeId) return true;
      const tombstone = activeTombstone();
      return tombstone !== null && tombstone.scopeId === scopeId;
    },

    setActiveScope(scopeId: string): void {
      expectedScopeId = scopeId;
      const stalePostCutover = postCutoverScopeId !== null && postCutoverScopeId !== scopeId;
      const stalePurged = purgedScopeId !== null && purgedScopeId !== scopeId;
      if (activeSqlite === null && (stalePostCutover || stalePurged)) {
        stateEpoch += 1;
        readOnlyCache = null;
        readOnlyControlLedgerRowRevision = 0;
        postCutoverScopeId = null;
        purgedScopeId = null;
        detachedWriter = null;
        durableBatchUnavailableReason = null;
        cutoverUnavailableWarned = false;
      }
    },

    getCutoverAuthorityStatus(): CutoverAuthorityStatus {
      const tombstone = activeTombstone();
      if (activeSqlite !== null) {
        return {
          mode: 'sqlite-primary',
          scopeId: activeSqlite.scopeId,
          cutoverAt: tombstone?.cutoverAt ?? null,
          reason: null
        };
      }
      if (readOnlyCache !== null && postCutoverScopeId !== null) {
        return {
          mode: 'sqlite-readonly',
          scopeId: postCutoverScopeId,
          cutoverAt: tombstone?.cutoverAt ?? null,
          reason: durableBatchUnavailableReason
        };
      }
      if (tombstone !== null) {
        return {
          mode: 'sqlite-unavailable-post-cutover',
          scopeId: tombstone.scopeId,
          cutoverAt: tombstone.cutoverAt,
          reason: durableBatchUnavailableReason ?? 'sqlite-unavailable'
        };
      }
      const purgeFence = activePurgeFence();
      if (purgeFence !== null) {
        return {
          mode: 'sqlite-unavailable-post-cutover',
          scopeId: purgeFence.scopeId,
          cutoverAt: null,
          reason: purgeFence.reason
        };
      }
      return {
        mode: 'pre-cutover',
        scopeId: null,
        cutoverAt: null,
        reason: durableBatchUnavailableReason
      };
    },

    getControlLedgerRowRevision(): number | null {
      if (activeSqlite !== null) {
        return activeSqlite.getControlLedgerRowRevision();
      }
      if (readOnlyCache !== null && postCutoverScopeId !== null) {
        return readOnlyControlLedgerRowRevision;
      }
      return null;
    },

    async updateControlLedgerFenced(value: unknown, expectedRowRevision: number): Promise<void> {
      if (activeSqlite !== null) {
        activeSqlite.updateControlLedgerFenced(value, expectedRowRevision);
        return;
      }
      if (postCutoverScopeId !== null) {
        await writeViaDetachedOrThrow(postCutoverScopeId, KEYS.controlLedger, (b) =>
          b.updateControlLedgerFenced(value, expectedRowRevision)
        );
        return;
      }
      await this.update(KEYS.controlLedger, value);
    },

    setIntegrityCheckSummary(summary: IntegrityCheckSummary): void {
      integritySummary = Object.freeze({ ...summary });
    },

    getStorageAuthorityDiagnostics(): StorageAuthorityDiagnostics {
      const status = this.getCutoverAuthorityStatus();
      const diag =
        activeSqlite !== null
          ? activeSqlite.getCorruptionDiagnostics()
          : readOnlyCache !== null
            ? readOnlyDiagnostics
            : { corruptKvKeys: Object.freeze([]), overDepthTerminalIntentCount: 0 };
      return {
        mode: status.mode,
        scopeId: status.scopeId,
        cutoverAt: status.cutoverAt,
        reason: status.reason,
        corruptKvKeys: diag.corruptKvKeys,
        overDepthTerminalIntentCount: diag.overDepthTerminalIntentCount,
        integrity: integritySummary
      };
    },

    readPurgeIntent: () => readPurgeIntentFromMemento(legacyMemento),
    writePurgeIntent: (intent) => writePurgeIntentToMemento(legacyMemento, intent),
    clearPurgeIntent: () => clearPurgeIntentFromMemento(legacyMemento),

    async clearAfterAuthorizedPurge(scopeId: string): Promise<void> {
      if (activeSqlite !== null) {
        throw new Error('detach SQLite before clearing cutover authority');
      }
      const unfilteredTombstone = readCutoverAuthorityTombstone(legacyMemento);
      if (unfilteredTombstone === null || unfilteredTombstone.scopeId === scopeId) {
        await clearLegacyOperationalStateAfterPurge(legacyMemento, scopeId);
      } else if (expectedScopeId !== scopeId) {
        throw new Error('cutover authority scope mismatch during purge');
      }
      stateEpoch += 1;
      readOnlyCache = null;
      readOnlyControlLedgerRowRevision = 0;
      postCutoverScopeId = null;
      detachedWriter = null;
      purgedScopeId = scopeId;
      durableBatchUnavailableReason = 'workspace-store-purged';
      cutoverUnavailableWarned = false;
    },

    clearPurgedSessionFence(): void {
      if (activeSqlite === null && purgedScopeId !== null) {
        stateEpoch += 1;
        purgedScopeId = null;
        if (durableBatchUnavailableReason === 'workspace-store-purged') {
          durableBatchUnavailableReason = null;
        }
      }
    },

    isPurgeFenced: () => activePurgeFence() !== null
  };
}
