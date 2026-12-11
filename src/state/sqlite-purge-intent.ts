/**
 * FR-R9-04 (Wave 2.2) — Durable purge-intent journal and post-purge legacy Memento cleanup.
 *
 * Stored in the raw VS Code workspace Memento (`schegent.sqlitePurgeIntent`) before closing
 * SQLite handles or removing files so an interrupted purge can be retried cleanly without
 * losing the workspace's owned `runId` and legacy flat telemetry-spool inventory.
 *
 * Zero `vscode` imports (state-no-runtime-vscode.test.ts).
 */

import {
  ACCEPTANCE_BINDINGS_KEY,
  SCANNER_ACCEPTANCE_BINDINGS_KEY
} from '../contracts/containment-qualification';
import { readCutoverAuthorityTombstone } from './sqlite-cutover-authority';
import { KEYS, RESET_CLEARED_KEYS, type Memento } from './workspace-state-types';

const PURGE_PRESERVED_OWNERSHIP_KEYS: ReadonlySet<string> = new Set([
  KEYS.lock,
  KEYS.executionLeases
]);
const PURGE_EXTRA_CLEARED_KEYS: readonly string[] = Object.freeze([
  ACCEPTANCE_BINDINGS_KEY,
  SCANNER_ACCEPTANCE_BINDINGS_KEY
]);

export const SQLITE_PURGE_INTENT_KEY = 'schegent.sqlitePurgeIntent';
const SAFE_SCOPE_ID = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_JOURNAL_ENTRIES = 10_000;

export interface GlobalStoragePurgeIntent {
  readonly schemaVersion: 1;
  readonly scopeId: string;
  readonly startedAtMs: number;
  readonly ownedRunIds: readonly string[];
  readonly ownedLegacySpoolRelPaths: readonly string[];
}

function dedupeBoundedStrings(values: readonly unknown[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string' || item.length === 0 || item.length > 256 || item.includes('\0')) {
      continue;
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
      if (out.length >= MAX_JOURNAL_ENTRIES) break;
    }
  }
  return Object.freeze(out);
}

export function parsePurgeIntent(raw: unknown): GlobalStoragePurgeIntent | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  if (
    typeof obj.scopeId !== 'string' ||
    !SAFE_SCOPE_ID.test(obj.scopeId) ||
    obj.scopeId === '.' ||
    obj.scopeId === '..' ||
    obj.scopeId.includes('..')
  ) {
    return null;
  }
  if (typeof obj.startedAtMs !== 'number' || !Number.isFinite(obj.startedAtMs) || obj.startedAtMs < 0) {
    return null;
  }
  if (!Array.isArray(obj.ownedRunIds) || !Array.isArray(obj.ownedLegacySpoolRelPaths)) {
    return null;
  }
  return Object.freeze({
    schemaVersion: 1,
    scopeId: obj.scopeId,
    startedAtMs: obj.startedAtMs,
    ownedRunIds: dedupeBoundedStrings(obj.ownedRunIds),
    ownedLegacySpoolRelPaths: dedupeBoundedStrings(obj.ownedLegacySpoolRelPaths)
  });
}

export function readPurgeIntentFromMemento(legacyMemento: Memento): GlobalStoragePurgeIntent | null {
  return parsePurgeIntent(legacyMemento.get<unknown>(SQLITE_PURGE_INTENT_KEY));
}

export function resolveActivePurgeFence(
  legacyMemento: Memento,
  purgedScopeId: string | null,
  expectedScopeId: string | null,
  unavailableReason: string | null
): { readonly scopeId: string; readonly reason: string } | null {
  if (purgedScopeId !== null) {
    return { scopeId: purgedScopeId, reason: unavailableReason ?? 'workspace-store-purged' };
  }
  const intent = readPurgeIntentFromMemento(legacyMemento);
  if (intent !== null && (expectedScopeId === null || intent.scopeId === expectedScopeId)) {
    return { scopeId: intent.scopeId, reason: unavailableReason ?? 'interrupted-workspace-store-purge' };
  }
  return null;
}

export async function writePurgeIntentToMemento(
  legacyMemento: Memento,
  intent: GlobalStoragePurgeIntent
): Promise<void> {
  const normalized = parsePurgeIntent(intent);
  if (normalized === null) {
    throw new RangeError('invalid global storage purge intent');
  }
  await legacyMemento.update(SQLITE_PURGE_INTENT_KEY, normalized);
}

export async function clearPurgeIntentFromMemento(legacyMemento: Memento): Promise<void> {
  await legacyMemento.update(SQLITE_PURGE_INTENT_KEY, undefined);
}

/**
 * Clears all stale pre-cutover operational keys (`RESET_CLEARED_KEYS`) and releases the
 * durable `KEYS.sqliteCutoverAuthority` tombstone after an operator-authorized purge has
 * removed all on-disk SQLite directories, ensuring reopening initializes an empty, writable
 * database without resurrecting stale Memento state. Preserves `operatorPseudonym` and
 * schema-version keys.
 */
export async function clearLegacyOperationalStateAfterPurge(
  legacyMemento: Memento,
  expectedScopeId: string
): Promise<void> {
  if (
    !SAFE_SCOPE_ID.test(expectedScopeId) ||
    expectedScopeId === '.' ||
    expectedScopeId === '..' ||
    expectedScopeId.includes('..')
  ) {
    throw new RangeError('invalid purge scopeId');
  }
  const tombstone = readCutoverAuthorityTombstone(legacyMemento);
  if (tombstone !== null && tombstone.scopeId !== expectedScopeId) {
    throw new Error('cutover authority scope mismatch during purge');
  }
  for (const key of RESET_CLEARED_KEYS) {
    if (PURGE_PRESERVED_OWNERSHIP_KEYS.has(key)) continue;
    await legacyMemento.update(key, undefined);
  }
  for (const key of PURGE_EXTRA_CLEARED_KEYS) {
    await legacyMemento.update(key, undefined);
  }
  await legacyMemento.update(KEYS.sqliteCutoverAuthority, undefined);
}
