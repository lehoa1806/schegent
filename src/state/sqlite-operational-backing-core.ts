/**
 * FR-R6-F04 (FR-001..FR-010, FR-024, NFR-005), FR-R6-F01-B, & FR-R6-F03
 * (`finding-persisted-connected-runs-map`) — core `SqliteOperationalBacking` class
 * extracted from `sqlite-operational-backing.ts` (Round 10 `M076`).
 *
 * - Commits schema-9 per-entity queue/Task and Run diffs (`operational_queue_meta`,
 *   `operational_tasks`, `operational_runs`), relational projections (`runs`,
 *   `containment_acceptance_bindings`), and non-entity operational keys
 *   (`operational_kv_documents`) in a single serialized `BEGIN IMMEDIATE ... COMMIT`
 *   transaction with monotonic `revision = revision + 1` upserts (Hard Rule 58;
 *   `steps`, `attempts`, `queue_entries`, `execution_summary_revisions`, and SQLite-level
 *   `expectedRevision` CAS belong to `AtomicTransactionUnitsService`).
 * - Imports pre-cutover `context.workspaceState` records once through `MigrationCoordinator`
 *   (`prepare-copy` .. `retain-source`) and fences post-cutover legacy Memento writes with
 *   `PostCutoverMementoWriteForbiddenError` (`post-cutover-memento-write-forbidden`).
 * - Bounds `KEYS.connectedRuns` terminal history at `CONNECTED_RUNS_CACHE_MAX = 512` entries,
 *   90-day retention, and `256 MiB` serialized payload while preserving every non-terminal run.
 *
 * Zero `vscode` imports (state-no-runtime-vscode.test.ts).
 * Zero raw `node:fs` write primitives (docs/hard-rules.md rule 69).
 */

import { ACCEPTANCE_BINDINGS_KEY } from '../contracts/containment-qualification';
import type { SanitizedLogger } from '../lib/logger';
import {
  deepFreezeValue,
  freezeSnapshotWithStructuralSharing,
  hasOwnDefinedEntries,
  isPlainRecord
} from '../lib/operational-value-helpers';
import type {
  LegacyRunRecordInputPort,
  OperationalMigrationOutcomePort,
  SqliteConnectionPort,
  SqliteOperationalStorePort
} from './sqlite-operational-port';
import {
  deleteOperationalQueueScopeInTx,
  deleteOperationalRunScopeInTx,
  isOperationalQueueMap,
  isOperationalRunMap,
  readOperationalQueueMapFromDb,
  readOperationalRunMapFromDb,
  writeOperationalQueueMapDiffInTx,
  writeOperationalRunMapDiffInTx
} from './sqlite-operational-rows';
import {
  SQLITE_STATUS_PROJECTORS,
  cancelRemovedConnectedRunRowsInTx,
  mapWorkflowStatusToSqlite,
  projectRelationalStateInTx,
  projectRunEntriesInTx,
  pruneConnectedRunsMap,
  reconcileLegacyConnectedRunRows,
  reconcileOrphanedConnectedRunRows,
  refreshLegacyConnectedRunsInTx
} from './sqlite-operational-projections';
import {
  applyV10TrackingState,
  cloneV10TrackingState,
  createEmptyV10TrackingState,
  deleteV10EntityScopeForKeyInTx,
  loadV10EntitiesIntoSnapshot,
  sanitizeDiagnosticKeyList,
  tryWriteV10EntityKeyInTx
} from './sqlite-operational-v10-dispatch';
import {
  buildDurableStoreUnavailableError,
  parseAndFreezeKvDocument,
  readCutoverAuthorityTombstone,
  type OperationalCorruptionDiagnostics
} from './sqlite-cutover-authority';
import { decodeTerminalTransitionJournal } from './terminal-transition-journal';
import type { WorkflowRun } from './workflow-run';
import type { MementoBatchEntry } from './memento-write-gate';
import { KEYS, type Memento } from './workspace-state';

const EXTRA_IMPORTED_MEMENTO_KEYS: readonly string[] = Object.freeze([
  ACCEPTANCE_BINDINGS_KEY
]);

/**
 * FR-R6-F04 (§Scope & policy, L80) — cross-window ownership/fencing leases and per-window
 * operator attribution remain on the existing ownership/Memento mechanism outside SQLite
 * operational migration so primacy election (`lock.tryAcquire()`), non-primary attribution,
 * and post-disposable lock teardown (`executionLeases.releaseAll()` / `lock.release()`)
 * operate across windows without circular SQLite writer authority.
 */
export const PASSTHROUGH_OWNERSHIP_KEYS: ReadonlySet<string> = new Set([
  KEYS.lock,
  KEYS.executionLeases,
  KEYS.operatorPseudonym
]);

export class PostCutoverMementoWriteForbiddenError extends Error {
  public readonly code = 'post-cutover-memento-write-forbidden' as const;

  public constructor(key: string, scopeId: string) {
    super(
      `Refused legacy Memento write for '${key}' in scope '${scopeId}': SQLite store is authoritative (post-cutover-memento-write-forbidden).`
    );
    this.name = 'PostCutoverMementoWriteForbiddenError';
  }
}

/**
 * The cutover migration stopped before SQLite authority was published (F04-FR-15). The legacy
 * Memento stays authoritative; attaching SQLite over a partial store is refused.
 */
export class SqliteCutoverMigrationIncompleteError extends Error {
  public readonly code = 'sqlite-cutover-migration-incomplete' as const;

  public constructor(scopeId: string, stage: string) {
    super(
      `Refused to attach SQLite for scope '${scopeId}': cutover migration stopped at stage '${stage}' (sqlite-cutover-migration-incomplete).`
    );
    this.name = 'SqliteCutoverMigrationIncompleteError';
  }
}

export class SqliteOperationalBacking {
  private readonly cache = new Map<string, unknown>();
  private readonly kvDocKeysPresent = new Set<string>();
  private readonly v10 = createEmptyV10TrackingState();
  public readonly migrationOutcome: OperationalMigrationOutcomePort | null;

  public constructor(
    public readonly store: SqliteOperationalStorePort,
    public readonly scopeId: string,
    legacyMemento: Memento,
    private readonly nowMs: () => number = () => Date.now(),
    private readonly logger?: SanitizedLogger
  ) {
    this.migrationOutcome = this.importIfNeeded(legacyMemento);
    this.reloadCacheFromSqlite();
    reconcileOrphanedConnectedRunRows(
      this.store.writerConnection,
      this.scopeId,
      this.cache.get(KEYS.connectedRuns),
      this.cache.get(KEYS.run),
      this.nowMs()
    );
    reconcileLegacyConnectedRunRows(this.store.writerConnection, this.scopeId, this.nowMs());
  }

  /**
   * FR-R7-02 (FR-007) — returns a deeply frozen snapshot view directly from cache without
   * whole-document `structuredClone`, while preventing callers from mutating internal cache state.
   */
  public get<T>(key: string): T | undefined {
    if (!this.cache.has(key)) return undefined;
    return this.cache.get(key) as T | undefined;
  }

  public exportSnapshot(): Map<string, unknown> {
    return new Map<string, unknown>(this.cache);
  }

  public getCorruptionDiagnostics(): OperationalCorruptionDiagnostics {
    return {
      corruptKvKeys: sanitizeDiagnosticKeyList(this.v10.corruptKvKeys),
      overDepthTerminalIntentCount: this.v10.overDepthTerminalIntentKeys.size
    };
  }

  public getControlLedgerRowRevision(): number {
    return this.v10.controlLedgerRowRevision;
  }

  public updateControlLedgerFenced(value: unknown, expectedRowRevision: number): void {
    this.updateBatchInternal([{ key: KEYS.controlLedger, value }], expectedRowRevision);
  }

  public update(key: string, value: unknown): void {
    this.updateBatch([{ key, value }]);
  }

  /**
   * FR-R7-01, FR-R7-02 & FR-R9-02 — commit operational keys atomically in one
   * `BEGIN IMMEDIATE ... COMMIT` SQLite transaction (Hard Rule 58). Entity maps
   * (`queue`, `run`, `connectedRuns`, `controlLedger`, `history`, `terminalTransitionIntent`)
   * write only changed per-entity rows plus relational projections; corrupt non-critical KV
   * keys fail closed on same-key writes while preserving raw SQLite bytes.
   */
  public updateBatch(entries: readonly MementoBatchEntry[]): void {
    this.updateBatchInternal(entries, undefined);
  }

  private updateBatchInternal(
    entries: readonly MementoBatchEntry[],
    expectedControlLedgerRowRevision: number | undefined
  ): void {
    if (entries.length === 0) return;
    const conn = this.store.writerConnection;
    const now = this.nowMs();
    let runEntry: MementoBatchEntry | undefined;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i]!.key === KEYS.run) {
        runEntry = entries[i];
        break;
      }
    }
    const liveRuns =
      ((runEntry !== undefined ? runEntry.value : this.cache.get(KEYS.run)) as
        | Readonly<Record<string, WorkflowRun | undefined>>
        | undefined) ?? {};

    // Pre-freeze snapshots before BEGIN IMMEDIATE so depth/cycle/clone validation fails
    // cleanly before SQLite commits and post-commit cache publication is infallible.
    const prepared = entries.map(({ key, value }) => {
      const effectiveValue =
        key === KEYS.connectedRuns && value !== undefined
          ? pruneConnectedRunsMap(value, liveRuns, now, this.logger)
          : value;
      return {
        key,
        value:
          effectiveValue === undefined
            ? undefined
            : freezeSnapshotWithStructuralSharing(effectiveValue)
      };
    });

    const txCache = new Map<string, unknown>(this.cache);
    const txKvKeys = new Set<string>(this.kvDocKeysPresent);
    const txV10 = cloneV10TrackingState(this.v10);

    conn.exec('BEGIN IMMEDIATE');
    try {
      for (const { key, value: effectiveValue } of prepared) {
        const prevValue = txCache.get(key);
        if (
          prevValue !== undefined &&
          effectiveValue !== undefined &&
          (((key === KEYS.controlLedger || key === KEYS.connectedRuns) && !isPlainRecord(prevValue)) ||
            (key === KEYS.terminalTransitionIntent &&
              decodeTerminalTransitionJournal(prevValue).status === 'unreadable-envelope'))
        ) {
          throw new Error(
            key === KEYS.controlLedger
              ? 'control-ledger-corrupt'
              : key === KEYS.connectedRuns
                ? 'connected-run-refused'
                : 'terminal-journal-corrupt'
          );
        }
        if (effectiveValue !== undefined && txV10.corruptKvKeys.has(key)) {
          throw new Error(`kv-document-corrupt:${key}`);
        }
        if (effectiveValue === undefined) {
          if (key === KEYS.queue) deleteOperationalQueueScopeInTx(conn, this.scopeId);
          else if (key === KEYS.run) deleteOperationalRunScopeInTx(conn, this.scopeId);
          else {
            if (key === KEYS.connectedRuns) {
              cancelRemovedConnectedRunRowsInTx(conn, this.scopeId, prevValue, {}, now);
            }
            deleteV10EntityScopeForKeyInTx(conn, this.scopeId, key, txV10, expectedControlLedgerRowRevision);
          }
          this.deleteKvDocInTx(conn, key);
          txKvKeys.delete(key);
          txV10.corruptKvKeys.delete(key);
          txCache.delete(key);
        } else if (
          key === KEYS.queue &&
          isOperationalQueueMap(effectiveValue) &&
          hasOwnDefinedEntries(effectiveValue)
        ) {
          const fromKv = txKvKeys.has(key);
          const prevValid = !fromKv && isOperationalQueueMap(prevValue);
          if (!prevValid) deleteOperationalQueueScopeInTx(conn, this.scopeId);
          writeOperationalQueueMapDiffInTx(conn, this.scopeId, prevValid ? prevValue : {}, effectiveValue, now);
          if (fromKv) {
            this.deleteKvDocInTx(conn, key);
            txKvKeys.delete(key);
          }
          refreshLegacyConnectedRunsInTx(conn, this.scopeId, now, {
            known: true,
            value: txCache.get(KEYS.connectedRuns)
          });
          txCache.set(key, effectiveValue);
        } else if (
          key === KEYS.run &&
          isOperationalRunMap(effectiveValue) &&
          hasOwnDefinedEntries(effectiveValue)
        ) {
          const fromKv = txKvKeys.has(key);
          const prevValid = !fromKv && isOperationalRunMap(prevValue);
          if (!prevValid) deleteOperationalRunScopeInTx(conn, this.scopeId);
          const diff = writeOperationalRunMapDiffInTx(
            conn,
            this.scopeId,
            prevValid ? prevValue : {},
            effectiveValue,
            now
          );
          if (fromKv) {
            this.deleteKvDocInTx(conn, key);
            txKvKeys.delete(key);
          }
          projectRunEntriesInTx(conn, this.scopeId, diff.changedRuns, now, mapWorkflowStatusToSqlite);
          refreshLegacyConnectedRunsInTx(conn, this.scopeId, now, {
            known: true,
            value: txCache.get(KEYS.connectedRuns)
          });
          txCache.set(key, effectiveValue);
        } else {
          const fromKv = txKvKeys.has(key);
          const v10Res = tryWriteV10EntityKeyInTx(
            conn,
            this.scopeId,
            key,
            prevValue,
            effectiveValue,
            fromKv,
            now,
            txV10,
            expectedControlLedgerRowRevision
          );
          if (v10Res.handled) {
            if (fromKv) {
              this.deleteKvDocInTx(conn, key);
              txKvKeys.delete(key);
            }
            projectRelationalStateInTx(
              conn,
              this.scopeId,
              key,
              v10Res.cacheValue,
              prevValue,
              now,
              SQLITE_STATUS_PROJECTORS,
              { known: true, value: txCache.get(KEYS.connectedRuns) }
            );
            txCache.set(key, v10Res.cacheValue);
          } else {
            if (key === KEYS.queue) deleteOperationalQueueScopeInTx(conn, this.scopeId);
            else if (key === KEYS.run) deleteOperationalRunScopeInTx(conn, this.scopeId);
            this.upsertKvDocInTx(conn, key, effectiveValue, now);
            txKvKeys.add(key);
            projectRelationalStateInTx(
              conn,
              this.scopeId,
              key,
              effectiveValue,
              prevValue,
              now,
              SQLITE_STATUS_PROJECTORS
            );
            txCache.set(key, effectiveValue);
          }
        }
      }
      conn.exec('COMMIT');
    } catch (error) {
      try {
        conn.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }

    this.kvDocKeysPresent.clear();
    for (const k of txKvKeys) this.kvDocKeysPresent.add(k);
    applyV10TrackingState(this.v10, txV10);
    for (const { key } of prepared) {
      if (!txCache.has(key)) this.cache.delete(key);
      else this.cache.set(key, txCache.get(key));
    }
    this.store.writerCoordinator.afterCommit();
  }

  private importIfNeeded(legacyMemento: Memento): OperationalMigrationOutcomePort | null {
    const sentinel = this.store.cutoverGuard.getSentinel(this.scopeId);
    if (sentinel && (sentinel.authority === 'sqlite' || sentinel.authority === 'retired_legacy')) {
      return null;
    }

    const tombstone = readCutoverAuthorityTombstone(legacyMemento);
    if (tombstone !== null && tombstone.scopeId === this.scopeId) {
      this.logger?.warn('sqlite cutover sentinel missing despite durable cutover tombstone; refusing legacy re-import', {
        scopeId: this.scopeId
      });
      throw buildDurableStoreUnavailableError(
        'sqlite-cutover-import',
        this.scopeId,
        'sqlite-sentinel-missing-after-cutover'
      );
    }

    const legacyRunRecords: LegacyRunRecordInputPort[] = [];
    const runMapRaw = legacyMemento.get<unknown>(KEYS.run);
    if (runMapRaw !== null && typeof runMapRaw === 'object' && !Array.isArray(runMapRaw)) {
      for (const [queueId, rawRun] of Object.entries(runMapRaw as Record<string, unknown>)) {
        if (rawRun === null || typeof rawRun !== 'object') continue;
        const run = rawRun as Partial<WorkflowRun>;
        if (typeof run.id === 'string' && run.id.length > 0) {
          legacyRunRecords.push({
            recordKey: `run:${queueId}:${run.id}`,
            rawJson: JSON.stringify({
              schemaVersion: 1,
              runId: run.id,
              workspaceId: this.scopeId,
              workflowId: run.pipeline?.id ?? 'default-pipeline',
              status: mapWorkflowStatusToSqlite(run.status),
              revision: 1,
              createdAtMs: typeof run.startedAt === 'number' ? run.startedAt : this.nowMs(),
              updatedAtMs: typeof run.lastTransitionAt === 'number' ? run.lastTransitionAt : this.nowMs()
            })
          });
        }
      }
    }

    const allKeys = [...Object.values(KEYS), ...EXTRA_IMPORTED_MEMENTO_KEYS].filter(
      (k) => !PASSTHROUGH_OWNERSHIP_KEYS.has(k) && k !== KEYS.sqliteCutoverAuthority
    );
    const liveRuns =
      runMapRaw !== null && typeof runMapRaw === 'object' && !Array.isArray(runMapRaw)
        ? (runMapRaw as Readonly<Record<string, WorkflowRun | undefined>>)
        : {};

    const migrationId = `f04-cutover-${this.scopeId}`;
    const outcome = this.store.migration.runMigrationThroughRetainSource({
      migrationId,
      scopeId: this.scopeId,
      runRecords: legacyRunRecords,
      importOperationalDocuments: (conn) => {
        this.copyLegacyDocumentsInTx(conn, legacyMemento, allKeys, liveRuns, this.nowMs());
      }
    });

    if (!outcome.completed) {
      this.logger?.warn('sqlite cutover migration incomplete', {
        stage: outcome.currentStage,
        quarantined: outcome.quarantinedRecords
      });
    }
    return outcome;
  }

  /**
   * Copies every non-run legacy key into SQLite inside the migration's `import` stage transaction.
   * Queue/Task and Run maps write directly to schema-9 per-entity tables; remaining keys write to
   * `operational_kv_documents`. Legacy is still authoritative here, so a retried import replaces
   * an earlier committed copy and removes keys the legacy source no longer holds.
   */
  private copyLegacyDocumentsInTx(
    conn: SqliteConnectionPort,
    legacyMemento: Memento,
    keys: readonly string[],
    liveRuns: Readonly<Record<string, WorkflowRun | undefined>>,
    now: number
  ): void {
    for (const key of keys) {
      const rawVal = legacyMemento.get<unknown>(key);
      if (rawVal === undefined) {
        if (key === KEYS.queue) deleteOperationalQueueScopeInTx(conn, this.scopeId);
        else if (key === KEYS.run) deleteOperationalRunScopeInTx(conn, this.scopeId);
        else deleteV10EntityScopeForKeyInTx(conn, this.scopeId, key);
        this.deleteKvDocInTx(conn, key);
        continue;
      }
      const effectiveVal =
        key === KEYS.connectedRuns ? pruneConnectedRunsMap(rawVal, liveRuns, now, this.logger) : rawVal;
      if (key === KEYS.queue && isOperationalQueueMap(effectiveVal) && hasOwnDefinedEntries(effectiveVal)) {
        deleteOperationalQueueScopeInTx(conn, this.scopeId);
        writeOperationalQueueMapDiffInTx(conn, this.scopeId, {}, effectiveVal, now);
        this.deleteKvDocInTx(conn, key);
        continue;
      }
      if (key === KEYS.run && isOperationalRunMap(effectiveVal) && hasOwnDefinedEntries(effectiveVal)) {
        deleteOperationalRunScopeInTx(conn, this.scopeId);
        const diff = writeOperationalRunMapDiffInTx(conn, this.scopeId, {}, effectiveVal, now);
        this.deleteKvDocInTx(conn, key);
        projectRunEntriesInTx(conn, this.scopeId, diff.changedRuns, now, mapWorkflowStatusToSqlite);
        continue;
      }
      const scratchTracking = createEmptyV10TrackingState();
      const v10Res = tryWriteV10EntityKeyInTx(
        conn,
        this.scopeId,
        key,
        undefined,
        effectiveVal,
        true,
        now,
        scratchTracking
      );
      if (v10Res.handled) {
        this.deleteKvDocInTx(conn, key);
        projectRelationalStateInTx(conn, this.scopeId, key, effectiveVal, undefined, now, SQLITE_STATUS_PROJECTORS);
        continue;
      }
      if (key === KEYS.queue) deleteOperationalQueueScopeInTx(conn, this.scopeId);
      else if (key === KEYS.run) deleteOperationalRunScopeInTx(conn, this.scopeId);
      this.upsertKvDocInTx(conn, key, effectiveVal, now);
      projectRelationalStateInTx(conn, this.scopeId, key, effectiveVal, undefined, now, SQLITE_STATUS_PROJECTORS);
    }
    refreshLegacyConnectedRunsInTx(conn, this.scopeId, now);
  }

  private deleteKvDocInTx(conn: SqliteConnectionPort, key: string): void {
    conn.run(`DELETE FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = ?`, this.scopeId, key);
  }

  private upsertKvDocInTx(conn: SqliteConnectionPort, key: string, value: unknown, now: number): void {
    const json = JSON.stringify(value);
    conn.run(
      `INSERT INTO operational_kv_documents (
        doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms
      ) VALUES (?, ?, 1, 1, ?, ?, 0, ?)
      ON CONFLICT(doc_namespace, doc_key) DO UPDATE SET
        revision = operational_kv_documents.revision + 1,
        payload_json = excluded.payload_json,
        payload_bytes = excluded.payload_bytes,
        updated_at_ms = excluded.updated_at_ms`,
      this.scopeId,
      key,
      json,
      Buffer.byteLength(json, 'utf8'),
      now
    );
  }

  public reloadCacheFromSqlite(): void {
    const conn = this.store.writerConnection;
    const nextCache = new Map<string, unknown>();
    const nextKvKeys = new Set<string>();
    const nextV10 = createEmptyV10TrackingState();
    const onCorruptRow = ({ table, queueId }: { readonly table: string; readonly queueId: string }): void => {
      this.logger?.warn('corrupt operational entity row skipped', { table, queueId });
    };
    conn.exec('BEGIN');
    try {
      const rows = conn.all<{ doc_key: string; payload_json: string }>(
        `SELECT doc_key, payload_json FROM operational_kv_documents WHERE doc_namespace = ?`,
        this.scopeId
      );
      for (const row of rows) {
        nextKvKeys.add(row.doc_key);
        const loaded = parseAndFreezeKvDocument(row.doc_key, row.payload_json, this.logger);
        if (loaded.corrupt) nextV10.corruptKvKeys.add(row.doc_key);
        if (loaded.present) {
          nextCache.set(row.doc_key, loaded.value);
          if (loaded.overDepthKeys !== undefined) {
            if (row.doc_key === KEYS.connectedRuns) {
              for (const k of loaded.overDepthKeys) nextV10.overDepthConnectedRunKeys.add(k);
            } else if (row.doc_key === KEYS.terminalTransitionIntent) {
              for (const k of loaded.overDepthKeys) nextV10.overDepthTerminalIntentKeys.add(k);
            }
          }
        }
      }
      const queueRes = readOperationalQueueMapFromDb(conn, this.scopeId, { onCorruptRow });
      if (queueRes.present) nextCache.set(KEYS.queue, deepFreezeValue(queueRes.map));
      const runRes = readOperationalRunMapFromDb(conn, this.scopeId, { onCorruptRow });
      if (runRes.present) nextCache.set(KEYS.run, deepFreezeValue(runRes.map));
      const v10Summary = loadV10EntitiesIntoSnapshot(conn, this.scopeId, nextCache, this.logger);
      for (const k of v10Summary.overDepthConnectedRunKeys) nextV10.overDepthConnectedRunKeys.add(k);
      for (const k of v10Summary.overDepthTerminalIntentKeys) nextV10.overDepthTerminalIntentKeys.add(k);
      nextV10.controlLedgerRowRevision = v10Summary.controlLedgerRowRevision;
    } finally {
      try {
        conn.exec('COMMIT');
      } catch {
        // Ignore read-transaction close error.
      }
    }
    this.cache.clear();
    for (const [k, v] of nextCache) this.cache.set(k, v);
    this.kvDocKeysPresent.clear();
    for (const k of nextKvKeys) this.kvDocKeysPresent.add(k);
    applyV10TrackingState(this.v10, nextV10);
  }
}
