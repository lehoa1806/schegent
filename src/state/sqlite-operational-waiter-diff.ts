import { isPlainRecord, isSafeEntityKey } from '../lib/operational-value-helpers';
import type { SqliteConnectionPort } from './sqlite-operational-port';

interface KeyedWaiterEntry {
  readonly key: string;
  readonly position: number;
  readonly item: unknown;
}

export interface WaiterDiffCounts {
  readonly upserted: number;
  readonly deleted: number;
}

const keyedWaiterScopesByConn = new WeakMap<SqliteConnectionPort, Set<string>>();

function safeEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function tryIndexKeyedWaiters(waiters: readonly unknown[]): readonly KeyedWaiterEntry[] | null {
  const out: KeyedWaiterEntry[] = [];
  const seenKeys = new Set<string>();
  let prevSeq = -1;
  for (const item of waiters) {
    if (!isPlainRecord(item)) return null;
    const waiterId = item.waiterId;
    const waitSequence = item.waitSequence;
    if (typeof waiterId !== 'string' || !isSafeEntityKey(waiterId) || seenKeys.has(waiterId)) return null;
    if (
      typeof waitSequence !== 'number' ||
      !Number.isSafeInteger(waitSequence) ||
      waitSequence < 0 ||
      waitSequence <= prevSeq
    ) {
      return null;
    }
    seenKeys.add(waiterId);
    prevSeq = waitSequence;
    out.push({ key: waiterId, position: waitSequence, item });
  }
  return out;
}

function upsertWaiterRecord(
  conn: SqliteConnectionPort,
  scopeId: string,
  recordKey: string,
  position: number,
  nowMs: number,
  item: unknown
): void {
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
    recordKey,
    position,
    nowMs,
    JSON.stringify(item === undefined ? null : item)
  );
}

export function clearOperationalWaiterKeyMode(conn: SqliteConnectionPort, scopeId: string): void {
  keyedWaiterScopesByConn.get(conn)?.delete(scopeId);
}

export function recordOperationalWaiterKeyMode(
  conn: SqliteConnectionPort,
  scopeId: string,
  allRowsKeyed: boolean
): void {
  if (!allRowsKeyed) {
    clearOperationalWaiterKeyMode(conn, scopeId);
    return;
  }
  let scopes = keyedWaiterScopesByConn.get(conn);
  if (scopes === undefined) {
    scopes = new Set<string>();
    keyedWaiterScopesByConn.set(conn, scopes);
  }
  scopes.add(scopeId);
}

export function isKeyedWaiterRow(recordKey: string, parsed: unknown): boolean {
  return isPlainRecord(parsed) && typeof parsed.waiterId === 'string' && parsed.waiterId === recordKey;
}

/**
 * R-20: Keys `waiters` rows by stable `waiterId` (with `position = waitSequence`) whenever all
 * entries carry valid unique `waiterId` + strictly ascending `waitSequence`. Removing the head
 * waiter then performs a single `DELETE` with zero sibling `UPSERT`s, while gracefully migrating
 * legacy positional rows (`'0'`, `'1'`, ...) and preserving positional fallback for unkeyed rows.
 */
export function syncOperationalControlWaitersInTx(
  conn: SqliteConnectionPort,
  scopeId: string,
  prevLedgerPresent: boolean,
  prevWaiters: readonly unknown[],
  nextWaiters: readonly unknown[],
  nowMs: number
): WaiterDiffCounts {
  let upserted = 0;
  let deleted = 0;
  const nextKeyed = tryIndexKeyedWaiters(nextWaiters);
  const prevKeyed = prevLedgerPresent ? tryIndexKeyedWaiters(prevWaiters) : null;
  const scopeVerifiedKeyed = keyedWaiterScopesByConn.get(conn)?.has(scopeId) ?? false;

  if (nextKeyed !== null) {
    const nextByKey = new Map(nextKeyed.map((entry) => [entry.key, entry]));
    const prevByKey = new Map<string, KeyedWaiterEntry>();
    let existingKeys: readonly string[];

    if (prevKeyed !== null && scopeVerifiedKeyed) {
      existingKeys = prevKeyed.map((entry) => {
        prevByKey.set(entry.key, entry);
        return entry.key;
      });
    } else {
      const dbRows = conn.all<{ record_key: string; position: number; payload_json: string }>(
        `SELECT record_key, position, payload_json
         FROM operational_control_ledger_records
         WHERE scope_id = ? AND collection = 'waiters'`,
        scopeId
      );
      existingKeys = dbRows.map((row) => {
        if (nextByKey.has(row.record_key)) {
          try {
            prevByKey.set(row.record_key, {
              key: row.record_key,
              position: row.position,
              item: JSON.parse(row.payload_json)
            });
          } catch {
            // Re-upsert corrupt payload cleanly.
          }
        }
        return row.record_key;
      });
    }

    for (const key of existingKeys) {
      if (!nextByKey.has(key)) {
        conn.run(
          `DELETE FROM operational_control_ledger_records
           WHERE scope_id = ? AND collection = 'waiters' AND record_key = ?`,
          scopeId,
          key
        );
        deleted += 1;
      }
    }
    for (const nextEntry of nextKeyed) {
      const prevEntry = prevByKey.get(nextEntry.key);
      if (
        prevEntry !== undefined &&
        prevEntry.position === nextEntry.position &&
        safeEqualJson(prevEntry.item, nextEntry.item)
      ) {
        continue;
      }
      upsertWaiterRecord(conn, scopeId, nextEntry.key, nextEntry.position, nowMs, nextEntry.item);
      upserted += 1;
    }
    recordOperationalWaiterKeyMode(conn, scopeId, true);
    return { upserted, deleted };
  }

  clearOperationalWaiterKeyMode(conn, scopeId);
  const forceFullReplace = scopeVerifiedKeyed || (prevKeyed !== null && prevWaiters.length > 0);
  if (forceFullReplace) {
    const existingCount = conn.all<{ record_key: string }>(
      `SELECT record_key FROM operational_control_ledger_records WHERE scope_id = ? AND collection = 'waiters'`,
      scopeId
    ).length;
    if (existingCount > 0) {
      conn.run(
        `DELETE FROM operational_control_ledger_records WHERE scope_id = ? AND collection = 'waiters'`,
        scopeId
      );
      deleted += existingCount;
    }
  } else if (prevWaiters.length > nextWaiters.length) {
    conn.run(
      `DELETE FROM operational_control_ledger_records
       WHERE scope_id = ? AND collection = 'waiters' AND position >= ?`,
      scopeId,
      nextWaiters.length
    );
    deleted += prevWaiters.length - nextWaiters.length;
  }

  for (let idx = 0; idx < nextWaiters.length; idx += 1) {
    const nextItem = nextWaiters.at(idx);
    const prevItem = !forceFullReplace && idx < prevWaiters.length ? prevWaiters.at(idx) : undefined;
    if (!forceFullReplace && idx < prevWaiters.length && safeEqualJson(prevItem, nextItem)) continue;
    upsertWaiterRecord(conn, scopeId, String(idx), idx, nowMs, nextItem);
    upserted += 1;
  }

  return { upserted, deleted };
}
