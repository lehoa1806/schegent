/**
 * FR-R9-02 — Migration-10 entity table routing, snapshot loading, and corruption/over-depth
 * tracking helpers extracted from `sqlite-operational-backing.ts` so every module under
 * `src/state/` remains well below `STATE_MAX_FILE_LINES = 1100`.
 *
 * Zero `vscode` imports (state-no-runtime-vscode.test.ts).
 * Zero raw `node:fs` write primitives (docs/hard-rules.md rule 69).
 */

import type { SanitizedLogger } from '../lib/logger';
import {
  hasOwnDefinedEntries,
  isPlainRecord,
  setOwnProp
} from '../lib/operational-value-helpers';
import type { SqliteConnectionPort } from './sqlite-operational-port';
import { ControlLedgerRevisionConflictError } from './workspace-state-types';
import {
  deleteOperationalConnectedRunsScopeInTx,
  deleteOperationalControlLedgerScopeInTx,
  deleteOperationalHistoryScopeInTx,
  deleteOperationalTerminalIntentsScopeInTx,
  hasMigration10EntityTables,
  isOperationalConnectedRunsMap,
  isOperationalControlLedgerV1,
  isOperationalHistoryMap,
  isOperationalTerminalIntentMap,
  readControlLedgerRowRevision,
  readOperationalConnectedRunsMapFromDb,
  readOperationalControlLedgerFromDb,
  readOperationalHistoryMapFromDb,
  readOperationalTerminalIntentMapFromDb,
  writeOperationalConnectedRunsDiffInTx,
  writeOperationalControlLedgerDiffInTx,
  writeOperationalHistoryMapDiffInTx,
  writeOperationalTerminalIntentMapDiffInTx,
  type ReadV10CorruptRowEvent
} from './sqlite-operational-entity-rows-v10';
import { KEYS } from './workspace-state-types';

const QUARANTINED_CONNECTED_SENTINEL_KEY = '__schegentQuarantined';
export const MAX_DIAGNOSTIC_CORRUPT_KV_KEYS = 64;
export const MAX_DIAGNOSTIC_LOG_KEYS = 20;
const MAX_DIAGNOSTIC_KEY_LEN = 128;
const MAX_CORRUPT_ROW_WARNINGS_PER_RELOAD = 20;

export function stripControlCharsAndTruncate(raw: string, maxLen = MAX_DIAGNOSTIC_KEY_LEN): string {
  const limit = Math.min(raw.length, maxLen);
  let out = '';
  for (let i = 0; i < limit; i += 1) {
    const code = raw.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? '?' : raw[i]!;
  }
  return out;
}

export function sanitizeDiagnosticKvKey(raw: string): string {
  if (!raw.startsWith('schegent.')) return '<non-schegent-key>';
  return stripControlCharsAndTruncate(raw, MAX_DIAGNOSTIC_KEY_LEN);
}

export function sanitizeDiagnosticKeyList(
  keys: Iterable<string>,
  maxCount = MAX_DIAGNOSTIC_CORRUPT_KV_KEYS
): readonly string[] {
  const sorted = [...keys].sort();
  const capped = sorted.slice(0, maxCount).map((k) => sanitizeDiagnosticKvKey(k));
  return Object.freeze(capped);
}

export interface V10EntityTrackingState {
  readonly corruptKvKeys: Set<string>;
  readonly overDepthConnectedRunKeys: Set<string>;
  readonly overDepthTerminalIntentKeys: Set<string>;
  controlLedgerRowRevision: number;
}

export function createEmptyV10TrackingState(): V10EntityTrackingState {
  return {
    corruptKvKeys: new Set<string>(),
    overDepthConnectedRunKeys: new Set<string>(),
    overDepthTerminalIntentKeys: new Set<string>(),
    controlLedgerRowRevision: 0
  };
}

export function cloneV10TrackingState(src: V10EntityTrackingState): V10EntityTrackingState {
  return {
    corruptKvKeys: new Set<string>(src.corruptKvKeys),
    overDepthConnectedRunKeys: new Set<string>(src.overDepthConnectedRunKeys),
    overDepthTerminalIntentKeys: new Set<string>(src.overDepthTerminalIntentKeys),
    controlLedgerRowRevision: src.controlLedgerRowRevision
  };
}

export function applyV10TrackingState(
  dst: V10EntityTrackingState,
  src: V10EntityTrackingState
): void {
  dst.corruptKvKeys.clear();
  for (const k of src.corruptKvKeys) dst.corruptKvKeys.add(k);
  dst.overDepthConnectedRunKeys.clear();
  for (const k of src.overDepthConnectedRunKeys) dst.overDepthConnectedRunKeys.add(k);
  dst.overDepthTerminalIntentKeys.clear();
  for (const k of src.overDepthTerminalIntentKeys) dst.overDepthTerminalIntentKeys.add(k);
  dst.controlLedgerRowRevision = src.controlLedgerRowRevision;
}

function isQuarantinedConnectedSentinel(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    Object.keys(value).length === 1 &&
    value[QUARANTINED_CONNECTED_SENTINEL_KEY] === 'unfreezable'
  );
}

export function deleteV10EntityScopeForKeyInTx(
  conn: SqliteConnectionPort,
  scopeId: string,
  key: string,
  tracking?: V10EntityTrackingState,
  expectedControlLedgerRowRevision?: number
): void {
  if (key === KEYS.connectedRuns) {
    deleteOperationalConnectedRunsScopeInTx(conn, scopeId);
    tracking?.overDepthConnectedRunKeys.clear();
  } else if (key === KEYS.controlLedger) {
    if (expectedControlLedgerRowRevision !== undefined) {
      const actual = readControlLedgerRowRevision(conn, scopeId);
      if (actual !== expectedControlLedgerRowRevision) {
        throw new ControlLedgerRevisionConflictError(
          `control-ledger-revision-conflict: expected row_revision=${expectedControlLedgerRowRevision}, actual=${actual}`
        );
      }
    }
    deleteOperationalControlLedgerScopeInTx(conn, scopeId);
    if (tracking) tracking.controlLedgerRowRevision = 0;
  } else if (key === KEYS.history) {
    deleteOperationalHistoryScopeInTx(conn, scopeId);
  } else if (key === KEYS.terminalTransitionIntent) {
    deleteOperationalTerminalIntentsScopeInTx(conn, scopeId);
    tracking?.overDepthTerminalIntentKeys.clear();
  }
}

export interface V10WriteDispatchResult {
  readonly handled: boolean;
  readonly cacheValue: unknown;
}

/**
 * Attempts to persist `key` into its Migration-10 per-entity `STRICT` table(s).
 * Returns `{ handled: true, cacheValue }` when stored as entity rows (caller should
 * remove any prior KV blob row for `key`). Returns `{ handled: false, cacheValue }`
 * when the value belongs in `operational_kv_documents` (explicit `{}`, `null`, legacy shape),
 * after clearing any stale entity rows for `key`.
 */
export function tryWriteV10EntityKeyInTx(
  conn: SqliteConnectionPort,
  scopeId: string,
  key: string,
  prevValue: unknown,
  effectiveValue: unknown,
  fromKv: boolean,
  now: number,
  tracking: V10EntityTrackingState,
  expectedControlLedgerRowRevision?: number
): V10WriteDispatchResult {
  if (key === KEYS.connectedRuns) {
    if (
      isOperationalConnectedRunsMap(effectiveValue) &&
      (hasOwnDefinedEntries(effectiveValue) || tracking.overDepthConnectedRunKeys.size > 0)
    ) {
      const prevValid = !fromKv && isOperationalConnectedRunsMap(prevValue);
      if (!prevValid && tracking.overDepthConnectedRunKeys.size === 0) {
        deleteOperationalConnectedRunsScopeInTx(conn, scopeId);
      }
      writeOperationalConnectedRunsDiffInTx(
        conn,
        scopeId,
        prevValid ? prevValue : {},
        effectiveValue,
        now,
        tracking.overDepthConnectedRunKeys
      );
      let needsSentinelMerge = false;
      for (const odKey of [...tracking.overDepthConnectedRunKeys]) {
        const hasKey = Object.hasOwn(effectiveValue, odKey);
        const nextEntry = hasKey ? effectiveValue[odKey] : undefined;
        if (
          nextEntry !== undefined &&
          nextEntry !== null &&
          !isQuarantinedConnectedSentinel(nextEntry)
        ) {
          tracking.overDepthConnectedRunKeys.delete(odKey);
        } else if (!hasKey || nextEntry === undefined) {
          needsSentinelMerge = true;
        }
      }
      if (needsSentinelMerge) {
        const merged: Record<string, unknown> = { ...effectiveValue };
        for (const odKey of tracking.overDepthConnectedRunKeys) {
          if (!Object.hasOwn(merged, odKey) || merged[odKey] === undefined) {
            setOwnProp(merged, odKey, Object.freeze({ [QUARANTINED_CONNECTED_SENTINEL_KEY]: 'unfreezable' }));
          }
        }
        return { handled: true, cacheValue: Object.freeze(merged) };
      }
      return { handled: true, cacheValue: effectiveValue };
    }
    if (tracking.overDepthConnectedRunKeys.size > 0) {
      throw new Error(
        `connected-run-refused: cannot drop ${tracking.overDepthConnectedRunKeys.size} quarantined over-depth connected run(s) via non-map write.`
      );
    }
    deleteOperationalConnectedRunsScopeInTx(conn, scopeId);
    tracking.overDepthConnectedRunKeys.clear();
    return { handled: false, cacheValue: effectiveValue };
  }

  if (key === KEYS.controlLedger) {
    if (isOperationalControlLedgerV1(effectiveValue)) {
      const prevValid = !fromKv && isOperationalControlLedgerV1(prevValue);
      if (!prevValid) {
        const actualRowRev = readControlLedgerRowRevision(conn, scopeId);
        if (
          expectedControlLedgerRowRevision !== undefined &&
          actualRowRev !== expectedControlLedgerRowRevision
        ) {
          throw new ControlLedgerRevisionConflictError(
            `control-ledger-revision-conflict: expected row_revision=${expectedControlLedgerRowRevision}, actual=${actualRowRev}`
          );
        }
        if (actualRowRev > 0) {
          conn.run(`DELETE FROM operational_control_ledger_records WHERE scope_id = ?`, scopeId);
          conn.run(`DELETE FROM operational_control_ledger_roots WHERE scope_id = ?`, scopeId);
        } else {
          deleteOperationalControlLedgerScopeInTx(conn, scopeId);
        }
      }
      const diff = writeOperationalControlLedgerDiffInTx(
        conn,
        scopeId,
        prevValid ? prevValue : null,
        effectiveValue,
        now,
        expectedControlLedgerRowRevision
      );
      tracking.controlLedgerRowRevision = diff.rowRevision;
      return { handled: true, cacheValue: effectiveValue };
    }
    deleteV10EntityScopeForKeyInTx(conn, scopeId, key, tracking, expectedControlLedgerRowRevision);
    return { handled: false, cacheValue: effectiveValue };
  }

  if (key === KEYS.history) {
    if (isOperationalHistoryMap(effectiveValue) && hasOwnDefinedEntries(effectiveValue)) {
      const prevValid = !fromKv && isOperationalHistoryMap(prevValue);
      if (!prevValid) {
        deleteOperationalHistoryScopeInTx(conn, scopeId);
      }
      writeOperationalHistoryMapDiffInTx(
        conn,
        scopeId,
        prevValid ? prevValue : {},
        effectiveValue,
        now
      );
      return { handled: true, cacheValue: effectiveValue };
    }
    deleteOperationalHistoryScopeInTx(conn, scopeId);
    return { handled: false, cacheValue: effectiveValue };
  }

  if (key === KEYS.terminalTransitionIntent) {
    if (
      isOperationalTerminalIntentMap(effectiveValue) &&
      (hasOwnDefinedEntries(effectiveValue) || tracking.overDepthTerminalIntentKeys.size > 0)
    ) {
      const prevValid = !fromKv && isOperationalTerminalIntentMap(prevValue);
      if (!prevValid && tracking.overDepthTerminalIntentKeys.size === 0) {
        deleteOperationalTerminalIntentsScopeInTx(conn, scopeId);
      }
      writeOperationalTerminalIntentMapDiffInTx(
        conn,
        scopeId,
        prevValid ? prevValue : {},
        effectiveValue,
        now,
        tracking.overDepthTerminalIntentKeys
      );
      let needsTombstoneMerge = false;
      for (const odKey of [...tracking.overDepthTerminalIntentKeys]) {
        const hasKey = Object.hasOwn(effectiveValue, odKey);
        const nextEntry = hasKey ? effectiveValue[odKey] : undefined;
        if (nextEntry !== undefined && nextEntry !== null) {
          tracking.overDepthTerminalIntentKeys.delete(odKey);
        } else if (!hasKey || nextEntry === undefined) {
          needsTombstoneMerge = true;
        }
      }
      if (needsTombstoneMerge) {
        const merged: Record<string, unknown> = { ...effectiveValue };
        for (const odKey of tracking.overDepthTerminalIntentKeys) {
          if (!Object.hasOwn(merged, odKey) || merged[odKey] === undefined) {
            setOwnProp(merged, odKey, null);
          }
        }
        return { handled: true, cacheValue: Object.freeze(merged) };
      }
      return { handled: true, cacheValue: effectiveValue };
    }
    if (tracking.overDepthTerminalIntentKeys.size > 0) {
      throw new Error(
        `terminal-journal-corrupt: cannot drop ${tracking.overDepthTerminalIntentKeys.size} quarantined over-depth terminal intent(s) via non-map write.`
      );
    }
    deleteOperationalTerminalIntentsScopeInTx(conn, scopeId);
    tracking.overDepthTerminalIntentKeys.clear();
    return { handled: false, cacheValue: effectiveValue };
  }

  return { handled: false, cacheValue: effectiveValue };
}

export interface ReadV10EntitiesSummary {
  readonly overDepthConnectedRunKeys: readonly string[];
  readonly overDepthTerminalIntentKeys: readonly string[];
  readonly controlLedgerRowRevision: number;
}

/**
 * Loads all Migration-10 per-entity tables into `target` map when present in `conn`.
 * Shared between primary `reloadCacheFromSqlite()` and secondary read-only snapshot reads.
 */
export function loadV10EntitiesIntoSnapshot(
  conn: SqliteConnectionPort,
  scopeId: string,
  target: Map<string, unknown>,
  logger?: SanitizedLogger
): ReadV10EntitiesSummary {
  if (!hasMigration10EntityTables(conn)) {
    return {
      overDepthConnectedRunKeys: [],
      overDepthTerminalIntentKeys: [],
      controlLedgerRowRevision: 0
    };
  }
  let corruptWarnings = 0;
  const onCorruptRow = (event: ReadV10CorruptRowEvent): void => {
    if (corruptWarnings >= MAX_CORRUPT_ROW_WARNINGS_PER_RELOAD) return;
    corruptWarnings += 1;
    logger?.warn('corrupt operational entity row skipped', {
      table: event.table,
      entityKey: stripControlCharsAndTruncate(event.entityKey)
    });
  };
  const connected = readOperationalConnectedRunsMapFromDb(conn, scopeId, { onCorruptRow });
  if (connected.present) {
    target.set(KEYS.connectedRuns, connected.map);
    if (connected.overDepthKeys.length > 0) {
      logger?.warn('quarantined unfreezable connectedRuns entries on reload', {
        count: connected.overDepthKeys.length,
        keys: connected.overDepthKeys.slice(0, MAX_DIAGNOSTIC_LOG_KEYS).map((k) => stripControlCharsAndTruncate(k))
      });
    }
  }
  const ledger = readOperationalControlLedgerFromDb(conn, scopeId, { onCorruptRow });
  if (ledger.present) {
    target.set(KEYS.controlLedger, ledger.value);
  }
  const history = readOperationalHistoryMapFromDb(conn, scopeId, { onCorruptRow });
  if (history.present) {
    target.set(KEYS.history, history.map);
  }
  const intents = readOperationalTerminalIntentMapFromDb(conn, scopeId, { onCorruptRow });
  if (intents.present) {
    target.set(KEYS.terminalTransitionIntent, intents.map);
    if (intents.overDepthKeys.length > 0) {
      logger?.warn('quarantined unfreezable terminalTransitionIntent entries on reload', {
        count: intents.overDepthKeys.length,
        keys: intents.overDepthKeys.slice(0, MAX_DIAGNOSTIC_LOG_KEYS).map((k) => stripControlCharsAndTruncate(k))
      });
    }
  }
  return {
    overDepthConnectedRunKeys: connected.overDepthKeys,
    overDepthTerminalIntentKeys: intents.overDepthKeys,
    controlLedgerRowRevision: ledger.rowRevision
  };
}

export { readControlLedgerRowRevision };
