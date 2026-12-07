/**
 * FR-R9-02 — SQLite Migration 10 (`010_fr_r9_02_per_entity_connected_ledger_history_intents`):
 * `STRICT` per-entity operational tables decomposing `connectedRuns`, `controlLedger`, `history`,
 * and `terminalTransitionIntent` out of whole-document `operational_kv_documents` JSON blobs,
 * plus lossless transactional backfill with exact row-count and SHA-256 digest verification.
 *
 * Every table is `STRICT`. Never edit migrations 1 to 9; checksum verification covers their text.
 * Zero `vscode` imports (docs/hard-rules.md rule 13).
 * Zero raw `node:fs` write primitives (docs/hard-rules.md rule 69).
 */

import type { ShutdownStateKind } from '../../contracts/sqlite-store/schema-types';
import { createHash } from 'node:crypto';
import {
  computeCanonicalSha256,
  hasOwnDefinedEntries,
  isPlainRecord
} from '../../lib/operational-value-helpers';
import {
  MIGRATION_10_TABLE_NAMES,
  deleteOperationalConnectedRunsScopeInTx,
  deleteOperationalControlLedgerScopeInTx,
  deleteOperationalHistoryScopeInTx,
  deleteOperationalTerminalIntentsScopeInTx,
  isLegacySingleTerminalIntent,
  isOperationalConnectedRunsMap,
  isOperationalControlLedgerV1,
  isOperationalHistoryMap,
  isOperationalTerminalIntentMap,
  readOperationalConnectedRunsMapFromDb,
  readOperationalControlLedgerFromDb,
  readOperationalHistoryMapFromDb,
  readOperationalTerminalIntentMapFromDb,
  writeOperationalConnectedRunsDiffInTx,
  writeOperationalControlLedgerDiffInTx,
  writeOperationalHistoryMapDiffInTx,
  writeOperationalTerminalIntentMapDiffInTx
} from '../../state/sqlite-operational-entity-rows-v10';
import type { NodeSqliteConnection } from './sqlite-driver';

export const FR_R9_02_MIGRATION_10_VERSION = 10 as const;
export const FR_R9_02_MIGRATION_10_NAME =
  '010_fr_r9_02_per_entity_connected_ledger_history_intents' as const;

export const SHUTDOWN_STATE_META_KEY = 'shutdown_state' as const;

export function readShutdownStateMeta(conn: NodeSqliteConnection): ShutdownStateKind {
  const row = conn.get<{ meta_value: string }>(
    `SELECT meta_value FROM schema_meta WHERE meta_key = ?`,
    SHUTDOWN_STATE_META_KEY
  );
  if (row?.meta_value === 'clean') return 'clean';
  if (row?.meta_value === 'dirty') return 'dirty';
  return 'unknown';
}

export function writeShutdownStateMeta(
  conn: NodeSqliteConnection,
  state: 'clean' | 'dirty',
  nowMs: number
): void {
  conn.run(
    `INSERT INTO schema_meta (meta_key, meta_value, updated_at_ms) VALUES (?, ?, ?)
     ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value, updated_at_ms = excluded.updated_at_ms`,
    SHUTDOWN_STATE_META_KEY,
    state,
    nowMs
  );
}

export const FR_R9_02_MIGRATION_10_TABLE_NAMES = MIGRATION_10_TABLE_NAMES;

export const OPERATIONAL_CONNECTED_RUNS_DOC_KEY = 'schegent.connectedRuns' as const;
export const OPERATIONAL_CONTROL_LEDGER_DOC_KEY = 'schegent.controlLedger' as const;
export const OPERATIONAL_HISTORY_DOC_KEY = 'schegent.history' as const;
export const OPERATIONAL_TERMINAL_INTENT_DOC_KEY = 'schegent.terminalTransitionIntent' as const;

export const FR_R9_02_MIGRATION_10_DDL: readonly string[] = Object.freeze([
  `CREATE TABLE IF NOT EXISTS operational_connected_runs (
    scope_id TEXT NOT NULL,
    connected_run_id TEXT NOT NULL,
    row_revision INTEGER NOT NULL CHECK (row_revision >= 1),
    workflow_id TEXT,
    queue_id TEXT,
    run_revision INTEGER,
    started_at_ms INTEGER,
    updated_at_ms INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (scope_id, connected_run_id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS idx_operational_connected_runs_queue ON operational_connected_runs (scope_id, queue_id, started_at_ms DESC)`,
  `CREATE TABLE IF NOT EXISTS operational_control_ledger_meta (
    scope_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    next_wait_sequence INTEGER NOT NULL CHECK (next_wait_sequence >= 0),
    row_revision INTEGER NOT NULL CHECK (row_revision >= 1),
    remainder_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (scope_id)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS operational_control_ledger_roots (
    scope_id TEXT NOT NULL,
    root_id TEXT NOT NULL,
    row_revision INTEGER NOT NULL CHECK (row_revision >= 1),
    status TEXT,
    updated_at_ms INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (scope_id, root_id)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS operational_control_ledger_records (
    scope_id TEXT NOT NULL,
    collection TEXT NOT NULL CHECK (collection IN ('quotaObservations', 'checks', 'waiters', 'permits')),
    record_key TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
    row_revision INTEGER NOT NULL CHECK (row_revision >= 1),
    updated_at_ms INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (scope_id, collection, record_key)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS idx_operational_control_ledger_records_order ON operational_control_ledger_records (scope_id, collection, position ASC)`,
  `CREATE TABLE IF NOT EXISTS operational_history_partitions (
    scope_id TEXT NOT NULL,
    queue_id TEXT NOT NULL,
    row_revision INTEGER NOT NULL CHECK (row_revision >= 1),
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (scope_id, queue_id)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS operational_history_entries (
    scope_id TEXT NOT NULL,
    queue_id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK (position >= 0),
    row_revision INTEGER NOT NULL CHECK (row_revision >= 1),
    run_id TEXT,
    feature_id TEXT,
    terminal_status TEXT,
    started_at_iso TEXT,
    completed_at_iso TEXT,
    updated_at_ms INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (scope_id, queue_id, position)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS idx_operational_history_entries_run ON operational_history_entries (scope_id, run_id, terminal_status)`,
  `CREATE TABLE IF NOT EXISTS operational_terminal_intents (
    scope_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    row_revision INTEGER NOT NULL CHECK (row_revision >= 1),
    schema_version INTEGER,
    feature_id TEXT,
    terminal_status TEXT,
    task_revision INTEGER,
    created_at_ms INTEGER,
    updated_at_ms INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (scope_id, run_id)
  ) STRICT`
]);

/**
 * Compute deterministic SHA-256 over a record map. Uses `computeCanonicalSha256` for bounded-depth
 * values, and falls back to sorted-key per-entry `JSON.stringify` hashing when an entry exceeds
 * `MAX_OPERATIONAL_JSON_DEPTH` so over-depth records migrate verbatim without tombstone loss.
 */
function digestRecordMapLossless(record: Readonly<Record<string, unknown>>): string {
  try {
    return computeCanonicalSha256(record);
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    const hash = createHash('sha256');
    const keys = Object.keys(record).sort();
    for (const key of keys) {
      const val = record[key];
      if (val === undefined) continue;
      hash.update(JSON.stringify(key));
      hash.update(':');
      try {
        hash.update(JSON.stringify(val));
      } catch (stringifyErr) {
        if (stringifyErr instanceof RangeError) {
          throw new Error(
            `MIGRATION_10_UNSERIALIZABLE_DEPTH: entry '${key.slice(0, 64)}' exceeds V8 JSON serialization stack depth.`
          );
        }
        throw stringifyErr;
      }
      hash.update('\n');
    }
    return hash.digest('hex');
  }
}

export interface Migration10BackfillSummary {
  readonly migratedScopes: number;
  readonly migratedConnectedRuns: number;
  readonly migratedControlLedgers: number;
  readonly migratedHistoryPartitions: number;
  readonly migratedHistoryEntries: number;
  readonly migratedTerminalIntents: number;
}

/**
 * Transactional Migration 10 backfill: moves eligible `connectedRuns`, `controlLedger` (v1),
 * `history` (v12 map), and `terminalTransitionIntent` (record map) blobs out of
 * `operational_kv_documents` into normalized `STRICT` per-entity tables, verifies exact row
 * counts and SHA-256 digests, and deletes migrated non-empty KV rows.
 *
 * Preserves untouched in `operational_kv_documents`:
 * - explicit `{}` empty maps (keeping `{}` distinct from `undefined`),
 * - `null` values,
 * - legacy pre-v12 array `history` blobs,
 * - legacy single-intent `terminalTransitionIntent` envelopes,
 * - unknown `controlLedger.version !== 1` records.
 */
export function backfillMigration10EntitiesInTx(
  conn: NodeSqliteConnection,
  nowMs: number
): Migration10BackfillSummary {
  const sourceRows = conn.all<{
    doc_namespace: string;
    doc_key: string;
    payload_json: string;
  }>(
    `SELECT doc_namespace, doc_key, payload_json
     FROM operational_kv_documents
     WHERE doc_key IN (?, ?, ?, ?)
     ORDER BY doc_namespace ASC, doc_key ASC`,
    OPERATIONAL_CONNECTED_RUNS_DOC_KEY,
    OPERATIONAL_CONTROL_LEDGER_DOC_KEY,
    OPERATIONAL_HISTORY_DOC_KEY,
    OPERATIONAL_TERMINAL_INTENT_DOC_KEY
  );

  const scopesSeen = new Set<string>();
  let migratedConnectedRuns = 0;
  let migratedControlLedgers = 0;
  let migratedHistoryPartitions = 0;
  let migratedHistoryEntries = 0;
  let migratedTerminalIntents = 0;

  for (const row of sourceRows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload_json);
    } catch {
      throw new Error(
        `MIGRATION_10_INVALID_SOURCE_JSON: scope '${row.doc_namespace}' key '${row.doc_key}' contains invalid JSON payload`
      );
    }

    if (row.doc_key === OPERATIONAL_CONNECTED_RUNS_DOC_KEY) {
      if (parsed === null || !isOperationalConnectedRunsMap(parsed)) {
        if (parsed === null) continue;
        throw new Error(
          `MIGRATION_10_INVALID_SOURCE_SHAPE: scope '${row.doc_namespace}' key '${row.doc_key}' is not a connectedRuns map`
        );
      }
      if (!hasOwnDefinedEntries(parsed)) {
        deleteOperationalConnectedRunsScopeInTx(conn, row.doc_namespace);
        continue;
      }
      const sourceDigest = digestRecordMapLossless(parsed);
      const expectedCount = Object.keys(parsed).filter((k) => parsed[k] !== undefined).length;
      deleteOperationalConnectedRunsScopeInTx(conn, row.doc_namespace);
      writeOperationalConnectedRunsDiffInTx(conn, row.doc_namespace, {}, parsed, nowMs);

      const actualCount = Number(
        conn.scalar(
          `SELECT COUNT(*) FROM operational_connected_runs WHERE scope_id = ?`,
          row.doc_namespace
        ) ?? 0
      );
      if (actualCount !== expectedCount) {
        throw new Error(
          `MIGRATION_10_COUNT_MISMATCH: scope '${row.doc_namespace}' connectedRuns=${actualCount}/${expectedCount}`
        );
      }
      const reconstructed = readOperationalConnectedRunsMapFromDb(conn, row.doc_namespace, {
        skipFreeze: true
      });
      const actualDigest = digestRecordMapLossless(reconstructed.map);
      if (actualDigest !== sourceDigest) {
        throw new Error(
          `MIGRATION_10_DIGEST_MISMATCH: scope '${row.doc_namespace}' key '${row.doc_key}'`
        );
      }
      conn.run(
        `DELETE FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = ?`,
        row.doc_namespace,
        row.doc_key
      );
      scopesSeen.add(row.doc_namespace);
      migratedConnectedRuns += expectedCount;
    } else if (row.doc_key === OPERATIONAL_CONTROL_LEDGER_DOC_KEY) {
      if (parsed === null) continue;
      if (!isOperationalControlLedgerV1(parsed)) {
        // Unknown future/legacy control-ledger version stays untouched in KV.
        if (isPlainRecord(parsed) && parsed.version !== 1) continue;
        throw new Error(
          `MIGRATION_10_INVALID_SOURCE_SHAPE: scope '${row.doc_namespace}' key '${row.doc_key}' is not a valid v1 controlLedger`
        );
      }
      const sourceDigest = computeCanonicalSha256(parsed);
      const expectedRoots = Object.keys(parsed.roots as Record<string, unknown>).filter(
        (k) => (parsed.roots as Record<string, unknown>)[k] !== undefined
      ).length;
      const expectedRecords =
        Object.keys(parsed.quotaObservations as Record<string, unknown>).filter(
          (k) => (parsed.quotaObservations as Record<string, unknown>)[k] !== undefined
        ).length +
        Object.keys(parsed.checks as Record<string, unknown>).filter(
          (k) => (parsed.checks as Record<string, unknown>)[k] !== undefined
        ).length +
        Object.keys(parsed.permits as Record<string, unknown>).filter(
          (k) => (parsed.permits as Record<string, unknown>)[k] !== undefined
        ).length +
        (parsed.waiters as readonly unknown[]).length;

      deleteOperationalControlLedgerScopeInTx(conn, row.doc_namespace);
      writeOperationalControlLedgerDiffInTx(conn, row.doc_namespace, null, parsed, nowMs);

      const actualRoots = Number(
        conn.scalar(
          `SELECT COUNT(*) FROM operational_control_ledger_roots WHERE scope_id = ?`,
          row.doc_namespace
        ) ?? 0
      );
      const actualRecords = Number(
        conn.scalar(
          `SELECT COUNT(*) FROM operational_control_ledger_records WHERE scope_id = ?`,
          row.doc_namespace
        ) ?? 0
      );
      if (actualRoots !== expectedRoots || actualRecords !== expectedRecords) {
        throw new Error(
          `MIGRATION_10_COUNT_MISMATCH: scope '${row.doc_namespace}' ledger roots=${actualRoots}/${expectedRoots} records=${actualRecords}/${expectedRecords}`
        );
      }
      const reconstructed = readOperationalControlLedgerFromDb(conn, row.doc_namespace, {
        skipFreeze: true
      });
      if (!reconstructed.present || reconstructed.value === null) {
        throw new Error(
          `MIGRATION_10_DIGEST_MISMATCH: scope '${row.doc_namespace}' key '${row.doc_key}' missing after write`
        );
      }
      const actualDigest = computeCanonicalSha256(reconstructed.value);
      if (actualDigest !== sourceDigest) {
        throw new Error(
          `MIGRATION_10_DIGEST_MISMATCH: scope '${row.doc_namespace}' key '${row.doc_key}'`
        );
      }
      conn.run(
        `DELETE FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = ?`,
        row.doc_namespace,
        row.doc_key
      );
      scopesSeen.add(row.doc_namespace);
      migratedControlLedgers += 1;
    } else if (row.doc_key === OPERATIONAL_HISTORY_DOC_KEY) {
      if (parsed === null || Array.isArray(parsed)) {
        // Legacy pre-v12 array history stays in KV for WorkspaceStateStore.initialize() migration.
        continue;
      }
      if (!isOperationalHistoryMap(parsed)) {
        throw new Error(
          `MIGRATION_10_INVALID_SOURCE_SHAPE: scope '${row.doc_namespace}' key '${row.doc_key}' is neither a history map nor a legacy array`
        );
      }
      if (!hasOwnDefinedEntries(parsed)) {
        deleteOperationalHistoryScopeInTx(conn, row.doc_namespace);
        continue;
      }
      const sourceDigest = computeCanonicalSha256(parsed);
      const parsedPartial: Readonly<Partial<Record<string, readonly unknown[]>>> = parsed;
      const partKeys = Object.keys(parsed).filter((k) => parsedPartial[k] !== undefined);
      const expectedPartitions = partKeys.length;
      const expectedEntries = partKeys.reduce((acc, k) => acc + (parsedPartial[k]?.length ?? 0), 0);

      deleteOperationalHistoryScopeInTx(conn, row.doc_namespace);
      writeOperationalHistoryMapDiffInTx(conn, row.doc_namespace, {}, parsed, nowMs);

      const actualPartitions = Number(
        conn.scalar(
          `SELECT COUNT(*) FROM operational_history_partitions WHERE scope_id = ?`,
          row.doc_namespace
        ) ?? 0
      );
      const actualEntries = Number(
        conn.scalar(
          `SELECT COUNT(*) FROM operational_history_entries WHERE scope_id = ?`,
          row.doc_namespace
        ) ?? 0
      );
      if (actualPartitions !== expectedPartitions || actualEntries !== expectedEntries) {
        throw new Error(
          `MIGRATION_10_COUNT_MISMATCH: scope '${row.doc_namespace}' history partitions=${actualPartitions}/${expectedPartitions} entries=${actualEntries}/${expectedEntries}`
        );
      }
      const reconstructed = readOperationalHistoryMapFromDb(conn, row.doc_namespace, {
        skipFreeze: true
      });
      const actualDigest = computeCanonicalSha256(reconstructed.map);
      if (actualDigest !== sourceDigest) {
        throw new Error(
          `MIGRATION_10_DIGEST_MISMATCH: scope '${row.doc_namespace}' key '${row.doc_key}'`
        );
      }
      conn.run(
        `DELETE FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = ?`,
        row.doc_namespace,
        row.doc_key
      );
      scopesSeen.add(row.doc_namespace);
      migratedHistoryPartitions += expectedPartitions;
      migratedHistoryEntries += expectedEntries;
    } else if (row.doc_key === OPERATIONAL_TERMINAL_INTENT_DOC_KEY) {
      if (parsed === null || isLegacySingleTerminalIntent(parsed)) {
        // Legacy single-intent envelope stays in KV until decoded/migrated by runtime.
        continue;
      }
      if (!isOperationalTerminalIntentMap(parsed)) {
        throw new Error(
          `MIGRATION_10_INVALID_SOURCE_SHAPE: scope '${row.doc_namespace}' key '${row.doc_key}' is not a terminalTransitionIntent map`
        );
      }
      if (!hasOwnDefinedEntries(parsed)) {
        deleteOperationalTerminalIntentsScopeInTx(conn, row.doc_namespace);
        continue;
      }
      const sourceDigest = digestRecordMapLossless(parsed);
      const expectedIntents = Object.keys(parsed).filter((k) => parsed[k] !== undefined).length;
      deleteOperationalTerminalIntentsScopeInTx(conn, row.doc_namespace);
      writeOperationalTerminalIntentMapDiffInTx(conn, row.doc_namespace, {}, parsed, nowMs);

      const actualIntents = Number(
        conn.scalar(
          `SELECT COUNT(*) FROM operational_terminal_intents WHERE scope_id = ?`,
          row.doc_namespace
        ) ?? 0
      );
      if (actualIntents !== expectedIntents) {
        throw new Error(
          `MIGRATION_10_COUNT_MISMATCH: scope '${row.doc_namespace}' intents=${actualIntents}/${expectedIntents}`
        );
      }
      const reconstructed = readOperationalTerminalIntentMapFromDb(conn, row.doc_namespace, {
        skipFreeze: true
      });
      const actualDigest = digestRecordMapLossless(reconstructed.map);
      if (actualDigest !== sourceDigest) {
        throw new Error(
          `MIGRATION_10_DIGEST_MISMATCH: scope '${row.doc_namespace}' key '${row.doc_key}'`
        );
      }
      conn.run(
        `DELETE FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = ?`,
        row.doc_namespace,
        row.doc_key
      );
      scopesSeen.add(row.doc_namespace);
      migratedTerminalIntents += expectedIntents;
    }
  }

  return {
    migratedScopes: scopesSeen.size,
    migratedConnectedRuns,
    migratedControlLedgers,
    migratedHistoryPartitions,
    migratedHistoryEntries,
    migratedTerminalIntents
  };
}
