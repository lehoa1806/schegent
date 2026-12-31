// Snapshot synchronization, omitted-slice reconstruction, and unchanged-slice
// reference preservation for SnapshotStore (FR-R5-F12).

import {
  SNAPSHOT_RESYNC_REQUEST,
  SUPPRESSIBLE_SNAPSHOT_SLICES,
  type SnapshotResyncRequestMessage,
  type SnapshotSyncMeta
} from '../../../src/contracts/snapshot-bounds.js';
import { SCHEMA_VERSION, type WorkflowSnapshot } from './snapshot-types.js';

export const RECONCILED_SLICE_KEYS = [
  ...SUPPRESSIBLE_SNAPSHOT_SLICES,
  'queues',
  'queue',
  'monitor',
  'generalSettings',
  'queueSettings',
  'availableModels',
  'configuredModels',
  'availableBackends',
  'launchables',
  'connectedRuns',
  'sessionArtifacts',
  'evidenceHealth',
  'telemetry'
] as const;

export type ReconcileSnapshotOutcome =
  | { readonly outcome: 'ignore-malformed' }
  | { readonly outcome: 'unknown-schema'; readonly schemaVersion: unknown }
  | { readonly outcome: 'malformed-queues' }
  | { readonly outcome: 'ignore-stale'; readonly receivedRevision: number }
  | {
      readonly outcome: 'resync-needed';
      readonly request: SnapshotResyncRequestMessage;
    }
  | {
      readonly outcome: 'applied';
      readonly snapshot: WorkflowSnapshot;
      readonly revision: number | null;
    };

/**
 * Round 10 L078 — field-by-field structural equality for JSON-shaped snapshot
 * slices, stopping at the first difference instead of serializing both sides
 * through `JSON.stringify`. Matches `JSON.stringify` semantics by treating
 * own properties with value `undefined` as absent.
 */
function slicesEqual(prev: unknown, next: unknown): boolean {
  if (prev === next) return true;
  if (prev === undefined || next === undefined || prev === null || next === null) {
    return false;
  }
  if (typeof prev !== 'object' || typeof next !== 'object') {
    return false;
  }
  const prevIsArray = Array.isArray(prev);
  if (prevIsArray !== Array.isArray(next)) return false;
  if (prevIsArray) {
    const a = prev as readonly unknown[];
    const b = next as readonly unknown[];
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!slicesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aObj = prev as Record<string, unknown>;
  const bObj = next as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  let aDefined = 0;
  for (let i = 0; i < aKeys.length; i += 1) {
    const key = aKeys[i]!;
    const av = aObj[key];
    if (av === undefined) continue;
    aDefined += 1;
    if (!Object.prototype.hasOwnProperty.call(bObj, key)) return false;
    if (!slicesEqual(av, bObj[key])) return false;
  }
  let bDefined = 0;
  for (let i = 0; i < bKeys.length; i += 1) {
    if (bObj[bKeys[i]!] !== undefined) bDefined += 1;
  }
  return aDefined === bDefined;
}

export function reconcileSnapshotMessage(
  current: WorkflowSnapshot | null,
  lastRevision: number | null,
  // The wire may carry anything; the guard below refuses a payload that is not an object.
  incoming: WorkflowSnapshot | null | undefined,
  sync?: SnapshotSyncMeta
): ReconcileSnapshotOutcome {
  if (!incoming || typeof incoming !== 'object') {
    return { outcome: 'ignore-malformed' };
  }

  if (sync !== undefined) {
    if (lastRevision !== null && sync.revision <= lastRevision) {
      return { outcome: 'ignore-stale', receivedRevision: sync.revision };
    }
    if (
      sync.mode === 'routine' &&
      (current === null || lastRevision === null || sync.baseRevision !== lastRevision)
    ) {
      return {
        outcome: 'resync-needed',
        request: {
          type: SNAPSHOT_RESYNC_REQUEST,
          lastRevision
        }
      };
    }
  }

  const incomingRecord = incoming as unknown as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...incomingRecord };

  if (current !== null && sync?.mode === 'routine' && Array.isArray(sync.omittedSlices)) {
    const currentRecord = current as unknown as Record<string, unknown>;
    for (const slice of sync.omittedSlices) {
      if (Object.hasOwn(currentRecord, slice)) {
        Object.defineProperty(merged, slice, {
          value: currentRecord[slice],
          enumerable: true,
          writable: true,
          configurable: true
        });
      }
    }
  }

  if (merged.schemaVersion !== SCHEMA_VERSION) {
    return { outcome: 'unknown-schema', schemaVersion: merged.schemaVersion };
  }
  if (!Array.isArray(merged.queues)) {
    return { outcome: 'malformed-queues' };
  }

  if (current !== null) {
    const currentRecord = current as unknown as Record<string, unknown>;
    for (const key of RECONCILED_SLICE_KEYS) {
      if (Object.hasOwn(merged, key) && Object.hasOwn(currentRecord, key)) {
        if (slicesEqual(currentRecord[key], merged[key])) {
          merged[key] = currentRecord[key];
        }
      }
    }
  }

  return {
    outcome: 'applied',
    snapshot: merged as unknown as WorkflowSnapshot,
    revision: sync !== undefined ? sync.revision : null
  };
}

