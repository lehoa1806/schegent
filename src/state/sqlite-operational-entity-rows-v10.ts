/**
 * FR-R9-02 — Per-entity SQLite operational row readers and incremental diff writers
 * for SQLite Migration 10 (`010_fr_r9_02_per_entity_connected_ledger_history_intents`):
 *   - `KEYS.connectedRuns` → `operational_connected_runs`
 *   - `KEYS.controlLedger` → `operational_control_ledger_meta`,
 *     `operational_control_ledger_roots`, `operational_control_ledger_records`
 *   - `KEYS.history` → `operational_history_partitions`, `operational_history_entries`
 *   - `KEYS.terminalTransitionIntent` → `operational_terminal_intents`
 *
 * Placed under `src/state/` and typed strictly against `SqliteConnectionPort` so `src/state/`
 * never value-imports `src/services/sqlite-store/` (layer dependency direction rule).
 *
 * Security & durability invariants:
 * - Over-depth (`depth > MAX_OPERATIONAL_JSON_DEPTH`) entries in `operational_terminal_intents`
 *   and `operational_connected_runs` retain their exact raw `payload_json` bytes on disk across
 *   sibling writes and reopens — in-memory tombstones never overwrite raw SQLite rows.
 * - `writeOperationalControlLedgerDiffInTx` supports an optional monotonic `expectedRowRevision`
 *   CAS guard enforced inside the caller's `BEGIN IMMEDIATE` transaction.
 * - Zero `vscode` imports (Hard Rule 13); zero raw `node:fs` write primitives (Hard Rule 69).
 */

import { ControlLedgerRevisionConflictError } from './workspace-state-types';
import {
  deepFreezeValue,
  isDeepEqualJsonValue,
  isDeepFrozenSnapshot,
  isPlainRecord,
  isSafeEntityKey,
  setOwnProp,
  toSafeIntOrDefault,
  toSafeIntOrNull,
  toStringOrNull
} from '../lib/operational-value-helpers';
import type { SqliteConnectionPort } from './sqlite-operational-port';

export const CONTROL_LEDGER_RECORD_COLLECTIONS = [
  'quotaObservations',
  'checks',
  'waiters',
  'permits'
] as const;
export type ControlLedgerRecordCollection = (typeof CONTROL_LEDGER_RECORD_COLLECTIONS)[number];

const CONTROL_LEDGER_KNOWN_KEYS: ReadonlySet<string> = new Set([
  'version',
  'revision',
  'nextWaitSequence',
  'roots',
  'quotaObservations',
  'checks',
  'waiters',
  'permits'
]);

export const QUARANTINED_CONNECTED_SENTINEL_KEY = '__schegentQuarantined';

export interface ReadV10CorruptRowEvent {
  readonly table: string;
  readonly entityKey: string;
}

export interface ReadV10EntityOptions {
  readonly onCorruptRow?: (event: ReadV10CorruptRowEvent) => void;
  /** When `true`, skip `deepFreezeValue` (used inside migration-10 raw digest verification). */
  readonly skipFreeze?: boolean;
}

export interface EntityMapReadResult {
  readonly present: boolean;
  readonly map: Record<string, unknown>;
  readonly overDepthKeys: readonly string[];
  readonly corruptRowCount: number;
}

export interface ControlLedgerReadResult {
  readonly present: boolean;
  readonly value: Record<string, unknown> | null;
  readonly rowRevision: number;
  readonly corruptRowCount: number;
}

export interface EntityDiffCounts {
  readonly upserted: number;
  readonly deleted: number;
}

export interface ControlLedgerDiffSummary {
  readonly changed: boolean;
  readonly rowRevision: number;
  readonly rootsUpserted: number;
  readonly rootsDeleted: number;
  readonly recordsUpserted: number;
  readonly recordsDeleted: number;
}

export const MIGRATION_10_TABLE_NAMES = Object.freeze([
  'operational_connected_runs',
  'operational_control_ledger_meta',
  'operational_control_ledger_records',
  'operational_control_ledger_roots',
  'operational_history_entries',
  'operational_history_partitions',
  'operational_terminal_intents'
] as const);

export function hasMigration10EntityTables(conn: SqliteConnectionPort): boolean {
  const rows = conn.all<{ name: string }>(
    `SELECT name FROM sqlite_master
     WHERE type = 'table' AND name IN (
       'operational_connected_runs',
       'operational_control_ledger_meta',
       'operational_control_ledger_records',
       'operational_control_ledger_roots',
       'operational_history_entries',
       'operational_history_partitions',
       'operational_terminal_intents'
     )`
  );
  return rows.length === MIGRATION_10_TABLE_NAMES.length;
}

export function isQuarantinedConnectedSentinel(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    Object.keys(value).length === 1 &&
    value[QUARANTINED_CONNECTED_SENTINEL_KEY] === 'unfreezable'
  );
}

function safeEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  try {
    return isDeepEqualJsonValue(a, b);
  } catch {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// Shape guards
// ---------------------------------------------------------------------------

const VALIDATED_CONNECTED_MAPS = new WeakSet<object>();
const VALIDATED_HISTORY_MAPS = new WeakSet<object>();
const VALIDATED_INTENT_MAPS = new WeakSet<object>();

export function isOperationalConnectedRunsMap(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  if (isDeepFrozenSnapshot(value) && VALIDATED_CONNECTED_MAPS.has(value)) return true;
  if (
    typeof value.connectedRunId === 'string' &&
    isPlainRecord(value.graph) &&
    isPlainRecord(value.nodes)
  ) {
    return false;
  }
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) continue;
    if (!isSafeEntityKey(key)) return false;
  }
  if (isDeepFrozenSnapshot(value)) VALIDATED_CONNECTED_MAPS.add(value);
  return true;
}

export function isOperationalControlLedgerV1(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  if (value.version !== 1) return false;
  if (
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0
  ) {
    return false;
  }
  if (
    typeof value.nextWaitSequence !== 'number' ||
    !Number.isSafeInteger(value.nextWaitSequence) ||
    value.nextWaitSequence < 0
  ) {
    return false;
  }
  if (!isPlainRecord(value.roots)) return false;
  if (!isPlainRecord(value.quotaObservations)) return false;
  if (!isPlainRecord(value.checks)) return false;
  if (!Array.isArray(value.waiters)) return false;
  if (!isPlainRecord(value.permits)) return false;
  for (const k of Object.keys(value)) {
    if (value[k] !== undefined && !isSafeEntityKey(k)) return false;
  }
  for (const mapVal of [value.roots, value.quotaObservations, value.checks, value.permits]) {
    for (const k of Object.keys(mapVal)) {
      if (mapVal[k] !== undefined && !isSafeEntityKey(k)) return false;
    }
  }
  return true;
}

export function isOperationalHistoryMap(
  value: unknown
): value is Record<string, readonly unknown[]> {
  if (!isPlainRecord(value)) return false;
  if (isDeepFrozenSnapshot(value) && VALIDATED_HISTORY_MAPS.has(value)) return true;
  for (const queueId of Object.keys(value)) {
    const entry = value[queueId];
    if (entry === undefined) continue;
    if (!isSafeEntityKey(queueId) || !Array.isArray(entry)) return false;
  }
  if (isDeepFrozenSnapshot(value)) VALIDATED_HISTORY_MAPS.add(value);
  return true;
}

export function isLegacySingleTerminalIntent(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    Object.hasOwn(value, 'schemaVersion') &&
    !isPlainRecord(value.schemaVersion)
  );
}

export function isOperationalTerminalIntentMap(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  if (isDeepFrozenSnapshot(value) && VALIDATED_INTENT_MAPS.has(value)) return true;
  if (isLegacySingleTerminalIntent(value)) return false;
  for (const runId of Object.keys(value)) {
    if (value[runId] === undefined) continue;
    if (!isSafeEntityKey(runId)) return false;
  }
  if (isDeepFrozenSnapshot(value)) VALIDATED_INTENT_MAPS.add(value);
  return true;
}

// ---------------------------------------------------------------------------
// 1. connectedRuns (`operational_connected_runs`)
// ---------------------------------------------------------------------------

export function deleteOperationalConnectedRunsScopeInTx(
  conn: SqliteConnectionPort,
  scopeId: string
): void {
  conn.run(`DELETE FROM operational_connected_runs WHERE scope_id = ?`, scopeId);
}

export function writeOperationalConnectedRunsDiffInTx(
  conn: SqliteConnectionPort,
  scopeId: string,
  prevMap: Readonly<Record<string, unknown>>,
  nextMap: Readonly<Record<string, unknown>>,
  nowMs: number,
  preservedOverDepthKeys?: ReadonlySet<string>
): EntityDiffCounts {
  let upserted = 0;
  let deleted = 0;

  for (const id of Object.keys(prevMap)) {
    if (prevMap[id] === undefined) continue;
    if (!Object.hasOwn(nextMap, id) || nextMap[id] === undefined) {
      // Never delete an over-depth row implicitly when omitted from sibling/empty writes.
      if (preservedOverDepthKeys?.has(id)) continue;
      conn.run(
        `DELETE FROM operational_connected_runs WHERE scope_id = ? AND connected_run_id = ?`,
        scopeId,
        id
      );
      deleted += 1;
    }
  }

  for (const id of Object.keys(nextMap)) {
    const nextVal = nextMap[id];
    if (nextVal === undefined) continue;
    // Never overwrite an on-disk over-depth row with a quarantine sentinel or overflow null tombstone.
    if (
      preservedOverDepthKeys?.has(id) &&
      (nextVal === null || isQuarantinedConnectedSentinel(nextVal))
    ) {
      continue;
    }
    const prevVal = Object.hasOwn(prevMap, id) ? prevMap[id] : undefined;
    if (prevVal !== undefined && safeEqualJson(prevVal, nextVal)) {
      continue;
    }
    const rec = isPlainRecord(nextVal) ? nextVal : null;
    const workflowId = rec ? toStringOrNull(rec.workflowId) : null;
    const queueId = rec ? toStringOrNull(rec.queueId) : null;
    const runRevision = rec ? toSafeIntOrNull(rec.revision) : null;
    const startedAtMs = rec ? toSafeIntOrNull(rec.startedAt) : null;
    const payloadJson = JSON.stringify(nextVal);
    conn.run(
      `INSERT INTO operational_connected_runs (
        scope_id, connected_run_id, row_revision, workflow_id, queue_id, run_revision,
        started_at_ms, updated_at_ms, payload_json
      ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_id, connected_run_id) DO UPDATE SET
        row_revision = operational_connected_runs.row_revision + 1,
        workflow_id = excluded.workflow_id,
        queue_id = excluded.queue_id,
        run_revision = excluded.run_revision,
        started_at_ms = excluded.started_at_ms,
        updated_at_ms = excluded.updated_at_ms,
        payload_json = excluded.payload_json`,
      scopeId,
      id,
      workflowId,
      queueId,
      runRevision,
      startedAtMs,
      nowMs,
      payloadJson
    );
    upserted += 1;
  }

  return { upserted, deleted };
}

export function readOperationalConnectedRunsMapFromDb(
  conn: SqliteConnectionPort,
  scopeId: string,
  options?: ReadV10EntityOptions
): EntityMapReadResult {
  const rows = conn.all<{ connected_run_id: string; payload_json: string }>(
    `SELECT connected_run_id, payload_json
     FROM operational_connected_runs
     WHERE scope_id = ?
     ORDER BY connected_run_id ASC`,
    scopeId
  );
  if (rows.length === 0) {
    return { present: false, map: {}, overDepthKeys: [], corruptRowCount: 0 };
  }
  const map: Record<string, unknown> = {};
  const overDepthKeys: string[] = [];
  let corruptRowCount = 0;

  for (const row of rows) {
    if (!isSafeEntityKey(row.connected_run_id)) {
      corruptRowCount += 1;
      options?.onCorruptRow?.({ table: 'operational_connected_runs', entityKey: row.connected_run_id });
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload_json);
    } catch {
      corruptRowCount += 1;
      options?.onCorruptRow?.({ table: 'operational_connected_runs', entityKey: row.connected_run_id });
      continue;
    }
    if (options?.skipFreeze === true) {
      setOwnProp(map, row.connected_run_id, parsed);
      continue;
    }
    try {
      setOwnProp(map, row.connected_run_id, deepFreezeValue(parsed, 1));
    } catch {
      // Preserve raw bytes in SQLite; expose bounded quarantine sentinel in memory.
      overDepthKeys.push(row.connected_run_id);
      setOwnProp(
        map,
        row.connected_run_id,
        Object.freeze({ [QUARANTINED_CONNECTED_SENTINEL_KEY]: 'unfreezable' })
      );
    }
  }
  if (options?.skipFreeze !== true) {
    Object.freeze(map);
  }
  return { present: true, map, overDepthKeys, corruptRowCount };
}

// ---------------------------------------------------------------------------
// 2. controlLedger (`operational_control_ledger_{meta,roots,records}`)
// ---------------------------------------------------------------------------

export function deleteOperationalControlLedgerScopeInTx(
  conn: SqliteConnectionPort,
  scopeId: string
): void {
  conn.run(`DELETE FROM operational_control_ledger_records WHERE scope_id = ?`, scopeId);
  conn.run(`DELETE FROM operational_control_ledger_roots WHERE scope_id = ?`, scopeId);
  conn.run(`DELETE FROM operational_control_ledger_meta WHERE scope_id = ?`, scopeId);
}

export function readControlLedgerRowRevision(
  conn: SqliteConnectionPort,
  scopeId: string
): number {
  const row = conn.get<{ row_revision: number }>(
    `SELECT row_revision FROM operational_control_ledger_meta WHERE scope_id = ?`,
    scopeId
  );
  return row ? toSafeIntOrDefault(row.row_revision, 0) : 0;
}

function serializeLedgerRemainder(ledger: Readonly<Record<string, unknown>>): string {
  const remainder: Record<string, unknown> = {};
  for (const key of Object.keys(ledger)) {
    if (CONTROL_LEDGER_KNOWN_KEYS.has(key)) continue;
    const val = ledger[key];
    if (val !== undefined) setOwnProp(remainder, key, val);
  }
  return JSON.stringify(remainder);
}

export function writeOperationalControlLedgerDiffInTx(
  conn: SqliteConnectionPort,
  scopeId: string,
  prevLedger: Readonly<Record<string, unknown>> | null,
  nextLedger: Readonly<Record<string, unknown>>,
  nowMs: number,
  expectedRowRevision?: number
): ControlLedgerDiffSummary {
  const currentRowRev = readControlLedgerRowRevision(conn, scopeId);
  if (expectedRowRevision !== undefined && currentRowRev !== expectedRowRevision) {
    throw new ControlLedgerRevisionConflictError(
      `control-ledger-revision-conflict: expected row_revision=${expectedRowRevision}, actual=${currentRowRev}`
    );
  }

  let rootsUpserted = 0;
  let rootsDeleted = 0;
  let recordsUpserted = 0;
  let recordsDeleted = 0;

  const prevRoots = prevLedger && isPlainRecord(prevLedger.roots) ? prevLedger.roots : {};
  const nextRoots = nextLedger.roots as Readonly<Record<string, unknown>>;

  for (const rootId of Object.keys(prevRoots)) {
    if (prevRoots[rootId] === undefined) continue;
    if (!Object.hasOwn(nextRoots, rootId) || nextRoots[rootId] === undefined) {
      conn.run(
        `DELETE FROM operational_control_ledger_roots WHERE scope_id = ? AND root_id = ?`,
        scopeId,
        rootId
      );
      rootsDeleted += 1;
    }
  }
  for (const rootId of Object.keys(nextRoots)) {
    const nextRoot = nextRoots[rootId];
    if (nextRoot === undefined) continue;
    const prevRoot = Object.hasOwn(prevRoots, rootId) ? prevRoots[rootId] : undefined;
    if (prevRoot !== undefined && safeEqualJson(prevRoot, nextRoot)) continue;
    const status = isPlainRecord(nextRoot) ? toStringOrNull(nextRoot.status) : null;
    conn.run(
      `INSERT INTO operational_control_ledger_roots (
        scope_id, root_id, row_revision, status, updated_at_ms, payload_json
      ) VALUES (?, ?, 1, ?, ?, ?)
      ON CONFLICT(scope_id, root_id) DO UPDATE SET
        row_revision = operational_control_ledger_roots.row_revision + 1,
        status = excluded.status,
        updated_at_ms = excluded.updated_at_ms,
        payload_json = excluded.payload_json`,
      scopeId,
      rootId,
      status,
      nowMs,
      JSON.stringify(nextRoot)
    );
    rootsUpserted += 1;
  }

  for (const collection of ['quotaObservations', 'checks', 'permits'] as const) {
    const prevCol =
      prevLedger && isPlainRecord(prevLedger[collection])
        ? (prevLedger[collection] as Readonly<Record<string, unknown>>)
        : {};
    const nextCol = nextLedger[collection] as Readonly<Record<string, unknown>>;
    for (const recKey of Object.keys(prevCol)) {
      if (prevCol[recKey] === undefined) continue;
      if (!Object.hasOwn(nextCol, recKey) || nextCol[recKey] === undefined) {
        conn.run(
          `DELETE FROM operational_control_ledger_records
           WHERE scope_id = ? AND collection = ? AND record_key = ?`,
          scopeId,
          collection,
          recKey
        );
        recordsDeleted += 1;
      }
    }
    for (const recKey of Object.keys(nextCol)) {
      const nextVal = nextCol[recKey];
      if (nextVal === undefined) continue;
      const prevVal = Object.hasOwn(prevCol, recKey) ? prevCol[recKey] : undefined;
      if (prevVal !== undefined && safeEqualJson(prevVal, nextVal)) continue;
      conn.run(
        `INSERT INTO operational_control_ledger_records (
          scope_id, collection, record_key, position, row_revision, updated_at_ms, payload_json
        ) VALUES (?, ?, ?, 0, 1, ?, ?)
        ON CONFLICT(scope_id, collection, record_key) DO UPDATE SET
          position = 0,
          row_revision = operational_control_ledger_records.row_revision + 1,
          updated_at_ms = excluded.updated_at_ms,
          payload_json = excluded.payload_json`,
        scopeId,
        collection,
        recKey,
        nowMs,
        JSON.stringify(nextVal)
      );
      recordsUpserted += 1;
    }
  }

  const prevWaiters =
    prevLedger && Array.isArray(prevLedger.waiters) ? (prevLedger.waiters as readonly unknown[]) : [];
  const nextWaiters = nextLedger.waiters as readonly unknown[];
  if (prevWaiters.length > nextWaiters.length) {
    conn.run(
      `DELETE FROM operational_control_ledger_records
       WHERE scope_id = ? AND collection = 'waiters' AND position >= ?`,
      scopeId,
      nextWaiters.length
    );
    recordsDeleted += prevWaiters.length - nextWaiters.length;
  }
  for (let idx = 0; idx < nextWaiters.length; idx += 1) {
    const nextItem = nextWaiters.at(idx);
    const prevItem = idx < prevWaiters.length ? prevWaiters.at(idx) : undefined;
    if (idx < prevWaiters.length && safeEqualJson(prevItem, nextItem)) continue;
    conn.run(
      `INSERT INTO operational_control_ledger_records (
        scope_id, collection, record_key, position, row_revision, updated_at_ms, payload_json
      ) VALUES (?, 'waiters', ?, ?, 1, ?, ?)
      ON CONFLICT(scope_id, collection, record_key) DO UPDATE SET
        position = excluded.position,
        row_revision = operational_control_ledger_records.row_revision + 1,
        updated_at_ms = excluded.updated_at_ms,
        payload_json = excluded.payload_json`,
      scopeId,
      String(idx),
      idx,
      nowMs,
      JSON.stringify(nextItem === undefined ? null : nextItem)
    );
    recordsUpserted += 1;
  }

  const nextRemainder = serializeLedgerRemainder(nextLedger);
  const metaChanged =
    currentRowRev === 0 ||
    prevLedger === null ||
    prevLedger.version !== nextLedger.version ||
    prevLedger.revision !== nextLedger.revision ||
    prevLedger.nextWaitSequence !== nextLedger.nextWaitSequence ||
    serializeLedgerRemainder(prevLedger) !== nextRemainder;
  const anyChanged =
    metaChanged ||
    rootsUpserted > 0 ||
    rootsDeleted > 0 ||
    recordsUpserted > 0 ||
    recordsDeleted > 0;

  if (!anyChanged && expectedRowRevision === undefined) {
    return {
      changed: false,
      rowRevision: currentRowRev,
      rootsUpserted: 0,
      rootsDeleted: 0,
      recordsUpserted: 0,
      recordsDeleted: 0
    };
  }

  const nextRowRev = currentRowRev + 1;
  conn.run(
    `INSERT INTO operational_control_ledger_meta (
      scope_id, version, revision, next_wait_sequence, row_revision, remainder_json, updated_at_ms
    ) VALUES (?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(scope_id) DO UPDATE SET
      version = excluded.version,
      revision = excluded.revision,
      next_wait_sequence = excluded.next_wait_sequence,
      row_revision = operational_control_ledger_meta.row_revision + 1,
      remainder_json = excluded.remainder_json,
      updated_at_ms = excluded.updated_at_ms`,
    scopeId,
    toSafeIntOrDefault(nextLedger.version, 1),
    toSafeIntOrDefault(nextLedger.revision, 0),
    toSafeIntOrDefault(nextLedger.nextWaitSequence, 0),
    nextRemainder,
    nowMs
  );

  return {
    changed: true,
    rowRevision: nextRowRev,
    rootsUpserted,
    rootsDeleted,
    recordsUpserted,
    recordsDeleted
  };
}

export function readOperationalControlLedgerFromDb(
  conn: SqliteConnectionPort,
  scopeId: string,
  options?: ReadV10EntityOptions
): ControlLedgerReadResult {
  const meta = conn.get<{
    version: number;
    revision: number;
    next_wait_sequence: number;
    row_revision: number;
    remainder_json: string;
  }>(
    `SELECT version, revision, next_wait_sequence, row_revision, remainder_json
     FROM operational_control_ledger_meta
     WHERE scope_id = ?`,
    scopeId
  );
  if (meta === undefined) {
    return { present: false, value: null, rowRevision: 0, corruptRowCount: 0 };
  }
  let corruptRowCount = 0;
  let remainder: Record<string, unknown> = {};
  try {
    const parsedRem: unknown = JSON.parse(meta.remainder_json);
    if (isPlainRecord(parsedRem)) {
      remainder = parsedRem;
    } else {
      corruptRowCount += 1;
      options?.onCorruptRow?.({ table: 'operational_control_ledger_meta', entityKey: scopeId });
    }
  } catch {
    corruptRowCount += 1;
    options?.onCorruptRow?.({ table: 'operational_control_ledger_meta', entityKey: scopeId });
    return { present: true, value: null, rowRevision: toSafeIntOrDefault(meta.row_revision, 0), corruptRowCount };
  }

  const roots: Record<string, unknown> = {};
  const rootRows = conn.all<{ root_id: string; payload_json: string }>(
    `SELECT root_id, payload_json
     FROM operational_control_ledger_roots
     WHERE scope_id = ?
     ORDER BY root_id ASC`,
    scopeId
  );
  for (const row of rootRows) {
    if (!isSafeEntityKey(row.root_id)) {
      corruptRowCount += 1;
      options?.onCorruptRow?.({ table: 'operational_control_ledger_roots', entityKey: row.root_id });
      continue;
    }
    try {
      setOwnProp(roots, row.root_id, JSON.parse(row.payload_json));
    } catch {
      corruptRowCount += 1;
      options?.onCorruptRow?.({ table: 'operational_control_ledger_roots', entityKey: row.root_id });
    }
  }

  const quotaObservations: Record<string, unknown> = {};
  const checks: Record<string, unknown> = {};
  const permits: Record<string, unknown> = {};
  const waiters: unknown[] = [];

  const recRows = conn.all<{
    collection: ControlLedgerRecordCollection;
    record_key: string;
    position: number;
    payload_json: string;
  }>(
    `SELECT collection, record_key, position, payload_json
     FROM operational_control_ledger_records
     WHERE scope_id = ?
     ORDER BY collection ASC, position ASC, record_key ASC`,
    scopeId
  );
  for (const row of recRows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload_json);
    } catch {
      corruptRowCount += 1;
      options?.onCorruptRow?.({
        table: 'operational_control_ledger_records',
        entityKey: `${row.collection}:${row.record_key}`
      });
      continue;
    }
    if (row.collection === 'waiters') {
      waiters.push(parsed);
      continue;
    }
    if (!isSafeEntityKey(row.record_key)) {
      corruptRowCount += 1;
      options?.onCorruptRow?.({
        table: 'operational_control_ledger_records',
        entityKey: `${row.collection}:${row.record_key}`
      });
      continue;
    }
    if (row.collection === 'quotaObservations') setOwnProp(quotaObservations, row.record_key, parsed);
    else if (row.collection === 'checks') setOwnProp(checks, row.record_key, parsed);
    else setOwnProp(permits, row.record_key, parsed);
  }

  const out: Record<string, unknown> = {};
  for (const k of Object.keys(remainder)) {
    if (!CONTROL_LEDGER_KNOWN_KEYS.has(k) && remainder[k] !== undefined) {
      setOwnProp(out, k, remainder[k]);
    }
  }
  out.version = meta.version;
  out.revision = meta.revision;
  out.nextWaitSequence = meta.next_wait_sequence;
  out.roots = roots;
  out.quotaObservations = quotaObservations;
  out.checks = checks;
  out.waiters = waiters;
  out.permits = permits;

  const rowRevision = toSafeIntOrDefault(meta.row_revision, 1);
  if (options?.skipFreeze === true) {
    return { present: true, value: out, rowRevision, corruptRowCount };
  }
  try {
    return {
      present: true,
      value: deepFreezeValue(out) as Record<string, unknown>,
      rowRevision,
      corruptRowCount
    };
  } catch {
    options?.onCorruptRow?.({ table: 'operational_control_ledger_meta', entityKey: 'meta' });
    return { present: true, value: null, rowRevision, corruptRowCount: corruptRowCount + 1 };
  }
}

// ---------------------------------------------------------------------------
// 3. history (`operational_history_partitions` + `operational_history_entries`)
// ---------------------------------------------------------------------------

export function deleteOperationalHistoryScopeInTx(
  conn: SqliteConnectionPort,
  scopeId: string
): void {
  conn.run(`DELETE FROM operational_history_entries WHERE scope_id = ?`, scopeId);
  conn.run(`DELETE FROM operational_history_partitions WHERE scope_id = ?`, scopeId);
}

export function writeOperationalHistoryMapDiffInTx(
  conn: SqliteConnectionPort,
  scopeId: string,
  prevMap: Readonly<Record<string, readonly unknown[] | undefined>>,
  nextMap: Readonly<Record<string, readonly unknown[] | undefined>>,
  nowMs: number
): EntityDiffCounts {
  let upserted = 0;
  let deleted = 0;

  for (const queueId of Object.keys(prevMap)) {
    if (prevMap[queueId] === undefined) continue;
    if (!Object.hasOwn(nextMap, queueId) || nextMap[queueId] === undefined) {
      conn.run(
        `DELETE FROM operational_history_entries WHERE scope_id = ? AND queue_id = ?`,
        scopeId,
        queueId
      );
      conn.run(
        `DELETE FROM operational_history_partitions WHERE scope_id = ? AND queue_id = ?`,
        scopeId,
        queueId
      );
      deleted += 1;
    }
  }

  for (const queueId of Object.keys(nextMap)) {
    const nextArr = nextMap[queueId];
    if (nextArr === undefined) continue;
    const prevArr = Object.hasOwn(prevMap, queueId) ? prevMap[queueId] : undefined;
    const isNewPartition = prevArr === undefined;
    if (
      !isNewPartition &&
      prevArr.length === nextArr.length &&
      (prevArr === nextArr || prevArr.every((item, idx) => safeEqualJson(item, nextArr.at(idx))))
    ) {
      continue;
    }

    conn.run(
      `INSERT INTO operational_history_partitions (scope_id, queue_id, row_revision, updated_at_ms)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(scope_id, queue_id) DO UPDATE SET
         row_revision = operational_history_partitions.row_revision + 1,
         updated_at_ms = excluded.updated_at_ms`,
      scopeId,
      queueId,
      nowMs
    );

    const prevLen = prevArr?.length ?? 0;
    if (prevLen > nextArr.length) {
      conn.run(
        `DELETE FROM operational_history_entries
         WHERE scope_id = ? AND queue_id = ? AND position >= ?`,
        scopeId,
        queueId,
        nextArr.length
      );
      deleted += prevLen - nextArr.length;
    }

    for (let idx = 0; idx < nextArr.length; idx += 1) {
      const nextItem = nextArr.at(idx);
      if (prevArr !== undefined && idx < prevArr.length && safeEqualJson(prevArr.at(idx), nextItem)) {
        continue;
      }
      const rec = isPlainRecord(nextItem) ? nextItem : null;
      conn.run(
        `INSERT INTO operational_history_entries (
          scope_id, queue_id, position, row_revision, run_id, feature_id, terminal_status,
          started_at_iso, completed_at_iso, updated_at_ms, payload_json
        ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope_id, queue_id, position) DO UPDATE SET
          row_revision = operational_history_entries.row_revision + 1,
          run_id = excluded.run_id,
          feature_id = excluded.feature_id,
          terminal_status = excluded.terminal_status,
          started_at_iso = excluded.started_at_iso,
          completed_at_iso = excluded.completed_at_iso,
          updated_at_ms = excluded.updated_at_ms,
          payload_json = excluded.payload_json`,
        scopeId,
        queueId,
        idx,
        rec ? toStringOrNull(rec.runId) : null,
        rec ? toStringOrNull(rec.featureId) : null,
        rec ? toStringOrNull(rec.terminalStatus) : null,
        rec ? toStringOrNull(rec.startedAt) : null,
        rec ? toStringOrNull(rec.completedAt) : null,
        nowMs,
        JSON.stringify(nextItem === undefined ? null : nextItem)
      );
      upserted += 1;
    }
  }

  return { upserted, deleted };
}

export function readOperationalHistoryMapFromDb(
  conn: SqliteConnectionPort,
  scopeId: string,
  options?: ReadV10EntityOptions
): {
  readonly present: boolean;
  readonly map: Record<string, unknown[]>;
  readonly corruptRowCount: number;
} {
  const partRows = conn.all<{ queue_id: string }>(
    `SELECT queue_id FROM operational_history_partitions WHERE scope_id = ? ORDER BY queue_id ASC`,
    scopeId
  );
  const entryRows = conn.all<{ queue_id: string; position: number; payload_json: string }>(
    `SELECT queue_id, position, payload_json
     FROM operational_history_entries
     WHERE scope_id = ?
     ORDER BY queue_id ASC, position ASC`,
    scopeId
  );
  if (partRows.length === 0 && entryRows.length === 0) {
    return { present: false, map: {}, corruptRowCount: 0 };
  }
  const map: Record<string, unknown[]> = {};
  let corruptRowCount = 0;

  for (const part of partRows) {
    if (!isSafeEntityKey(part.queue_id)) {
      corruptRowCount += 1;
      options?.onCorruptRow?.({ table: 'operational_history_partitions', entityKey: part.queue_id });
      continue;
    }
    setOwnProp(map, part.queue_id, []);
  }
  for (const row of entryRows) {
    if (!isSafeEntityKey(row.queue_id)) {
      corruptRowCount += 1;
      options?.onCorruptRow?.({ table: 'operational_history_entries', entityKey: row.queue_id });
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload_json);
    } catch {
      corruptRowCount += 1;
      options?.onCorruptRow?.({
        table: 'operational_history_entries',
        entityKey: `${row.queue_id}#${row.position}`
      });
      continue;
    }
    let entryValue = parsed;
    if (options?.skipFreeze !== true) {
      try {
        entryValue = deepFreezeValue(parsed, 2);
      } catch {
        corruptRowCount += 1;
        options?.onCorruptRow?.({
          table: 'operational_history_entries',
          entityKey: `${row.queue_id}#${row.position}`
        });
        continue;
      }
    }
    if (!Object.hasOwn(map, row.queue_id)) {
      setOwnProp(map, row.queue_id, []);
    }
    map[row.queue_id]!.push(entryValue);
  }
  if (options?.skipFreeze !== true) {
    for (const queueId of Object.keys(map)) {
      Object.freeze(map[queueId]);
    }
    Object.freeze(map);
  }
  return { present: true, map, corruptRowCount };
}

// ---------------------------------------------------------------------------
// 4. terminalTransitionIntent (`operational_terminal_intents`)
// ---------------------------------------------------------------------------

export function deleteOperationalTerminalIntentsScopeInTx(
  conn: SqliteConnectionPort,
  scopeId: string
): void {
  conn.run(`DELETE FROM operational_terminal_intents WHERE scope_id = ?`, scopeId);
}

export function writeOperationalTerminalIntentMapDiffInTx(
  conn: SqliteConnectionPort,
  scopeId: string,
  prevMap: Readonly<Record<string, unknown>>,
  nextMap: Readonly<Record<string, unknown>>,
  nowMs: number,
  preservedOverDepthKeys?: ReadonlySet<string>
): EntityDiffCounts {
  let upserted = 0;
  let deleted = 0;

  for (const runId of Object.keys(prevMap)) {
    if (prevMap[runId] === undefined) continue;
    if (!Object.hasOwn(nextMap, runId) || nextMap[runId] === undefined) {
      // Never delete an over-depth row implicitly when a caller dropped its in-memory null tombstone.
      if (preservedOverDepthKeys?.has(runId)) continue;
      conn.run(
        `DELETE FROM operational_terminal_intents WHERE scope_id = ? AND run_id = ?`,
        scopeId,
        runId
      );
      deleted += 1;
    }
  }

  for (const runId of Object.keys(nextMap)) {
    const nextVal = nextMap[runId];
    if (nextVal === undefined) continue;
    // Preserve exact raw bytes of over-depth rows when sibling writes pass back the `null` tombstone.
    if (preservedOverDepthKeys?.has(runId) && nextVal === null) {
      continue;
    }
    const prevVal = Object.hasOwn(prevMap, runId) ? prevMap[runId] : undefined;
    if (prevVal !== undefined && safeEqualJson(prevVal, nextVal)) {
      continue;
    }
    const rec = isPlainRecord(nextVal) ? nextVal : null;
    const runRec = rec && isPlainRecord(rec.run) ? rec.run : null;
    conn.run(
      `INSERT INTO operational_terminal_intents (
        scope_id, run_id, row_revision, schema_version, feature_id, terminal_status,
        task_revision, created_at_ms, updated_at_ms, payload_json
      ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_id, run_id) DO UPDATE SET
        row_revision = operational_terminal_intents.row_revision + 1,
        schema_version = excluded.schema_version,
        feature_id = excluded.feature_id,
        terminal_status = excluded.terminal_status,
        task_revision = excluded.task_revision,
        created_at_ms = excluded.created_at_ms,
        updated_at_ms = excluded.updated_at_ms,
        payload_json = excluded.payload_json`,
      scopeId,
      runId,
      rec ? toSafeIntOrNull(rec.schemaVersion) : null,
      runRec ? toStringOrNull(runRec.featureId) : null,
      runRec ? toStringOrNull(runRec.status) : null,
      rec ? toSafeIntOrNull(rec.taskRevision) : null,
      rec ? toSafeIntOrNull(rec.createdAt) : null,
      nowMs,
      JSON.stringify(nextVal)
    );
    upserted += 1;
  }

  return { upserted, deleted };
}

export function readOperationalTerminalIntentMapFromDb(
  conn: SqliteConnectionPort,
  scopeId: string,
  options?: ReadV10EntityOptions
): EntityMapReadResult {
  const rows = conn.all<{ run_id: string; payload_json: string }>(
    `SELECT run_id, payload_json
     FROM operational_terminal_intents
     WHERE scope_id = ?
     ORDER BY run_id ASC`,
    scopeId
  );
  if (rows.length === 0) {
    return { present: false, map: {}, overDepthKeys: [], corruptRowCount: 0 };
  }
  const map: Record<string, unknown> = {};
  const overDepthKeys: string[] = [];
  let corruptRowCount = 0;

  for (const row of rows) {
    if (!isSafeEntityKey(row.run_id)) {
      corruptRowCount += 1;
      options?.onCorruptRow?.({ table: 'operational_terminal_intents', entityKey: row.run_id });
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload_json);
    } catch {
      corruptRowCount += 1;
      options?.onCorruptRow?.({ table: 'operational_terminal_intents', entityKey: row.run_id });
      continue;
    }
    if (options?.skipFreeze === true) {
      setOwnProp(map, row.run_id, parsed);
      continue;
    }
    try {
      setOwnProp(map, row.run_id, deepFreezeValue(parsed, 1));
    } catch {
      // Over-depth entry: track key so sibling writes never overwrite its raw SQLite bytes.
      overDepthKeys.push(row.run_id);
      setOwnProp(map, row.run_id, null);
    }
  }
  if (options?.skipFreeze !== true) {
    Object.freeze(map);
  }
  return { present: true, map, overDepthKeys, corruptRowCount };
}
