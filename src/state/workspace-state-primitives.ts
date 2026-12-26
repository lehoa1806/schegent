/**
 * Feature 352 (`S04`) — Leaf workspace-state primitives (`OwnershipClaim`,
 * `PrimacyClaimSource`, `GuardedWriteOutcome`, `WorkspaceLockStorePort`,
 * `QueueMutationRejected`, `ControlLedgerRevisionConflictError`, and state
 * schema version validators) split out of `workspace-state-types.ts` so
 * `lock.ts`, `execution-lease.ts`, `ownership-claim.ts`, `queue-state-migrator.ts`,
 * and `terminal-transition-journal.ts` sit strictly below `workspace-state-types.ts`
 * and `workspace-state.ts` with zero type-import cycles.
 *
 * `workspace-state-types.ts` and `workspace-state.ts` re-export all public symbols
 * unchanged.
 */

import { STATE_SCHEMA_VERSION } from '../contracts/state-schema';
import type { FenceCheck, OwnershipRegistry } from './ownership-registry';
import type { WorkspaceLock } from './workflow-run';

export interface OwnershipClaim {
  readonly resource: string;
  readonly ownerId: string;
  readonly fence: number;
}

export interface PrimacyClaimSource {
  canCommitConnectedRun(): Promise<boolean>;
  /** FR-R8-01 (01-03) — current window primacy claim with its monotonic generation, or `null` when unheld. */
  primacyClaim?(): OwnershipClaim | null;
}

export type GuardedWriteOutcome =
  | { readonly outcome: 'written' }
  | {
      readonly outcome: 'rejected';
      readonly reason: 'stale-fence' | 'not-holder';
      readonly currentFence: number;
      readonly ownerOfRecord: string | null;
    }
  | { readonly outcome: 'unavailable' };

/** Narrow store surface consumed by `WorkspaceLockManager` (`src/state/lock.ts`). */
export interface WorkspaceLockStorePort {
  readonly ownership: OwnershipRegistry;
  getLock(): WorkspaceLock | null;
  setLock(lock: WorkspaceLock | null): Promise<void>;
  verifyClaim(claim: OwnershipClaim): Promise<FenceCheck>;
  refreshLockMirrorGuarded(
    claim: OwnershipClaim,
    mirror: WorkspaceLock,
    options?: { readonly refreshHeartbeatAt?: number }
  ): Promise<GuardedWriteOutcome>;
  bindPrimacyClaimSource?(source: PrimacyClaimSource): void;
}

export type QueueMutationRejectReason =
  | 'unknown-queue-id'
  | 'position-out-of-range'
  | 'task-cap-reached'
  | 'task-not-found'
  | 'task-not-in-pending-state'
  | 'illegal-source-status'
  | 'in-flight-ownership-conflict'
  | 'phase-not-found'
  | 'phase-already-removed'
  | 'cannot-delete-default-queue'
  | 'invalid-global-concurrency-cap'
  | 'fence-superseded'
  | 'fence-unverifiable'
  | 'fence-wrong-resource'
  | 'ownership-lost'
  | 'stale-run-id'
  | 'run-status-precondition'
  | 'durable-store-unavailable'
  | 'terminal-journal-corrupt'
  | 'control-ledger-revision-conflict';

export class QueueMutationRejected extends Error {
  public readonly reason: QueueMutationRejectReason;

  constructor(reason: QueueMutationRejectReason, message: string) {
    super(message);
    this.name = 'QueueMutationRejected';
    this.reason = reason;
  }
}

/** Round 10 L060 — typed error thrown when a fenced control-ledger SQLite row revision does not match. */
export class ControlLedgerRevisionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ControlLedgerRevisionConflictError';
  }
}

export type StateSchemaVersionErrorCode =
  | 'UNSUPPORTED_NUMERIC_STATE_VERSION'
  | 'MALFORMED_NUMERIC_STATE_VERSION'
  | 'UNSUPPORTED_LEGACY_STATE_VERSION'
  | 'MALFORMED_LEGACY_STATE_VERSION';

export class UnsupportedStateSchemaVersionError extends Error {
  public readonly code: StateSchemaVersionErrorCode;
  public readonly persistedVersion: unknown;
  public readonly supportedVersion: number | string;

  constructor(
    code: StateSchemaVersionErrorCode,
    persistedVersion: unknown,
    supportedVersion: number | string,
    message: string
  ) {
    super(message);
    this.name = 'UnsupportedStateSchemaVersionError';
    this.code = code;
    this.persistedVersion = persistedVersion;
    this.supportedVersion = supportedVersion;
  }
}

export function describeMalformedVersionValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (!Number.isFinite(value)) return 'non-finite number';
    if (value < 0) return 'negative number';
    if (!Number.isInteger(value)) return 'non-integer number';
    return 'number';
  }
  if (typeof value === 'string') return 'malformed string';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

export function assertPersistedStateSchemaVersionSupported(persistedNumeric: unknown): void {
  if (persistedNumeric === undefined) return;
  if (
    typeof persistedNumeric !== 'number'
    || !Number.isInteger(persistedNumeric)
    || persistedNumeric < 0
  ) {
    throw new UnsupportedStateSchemaVersionError(
      'MALFORMED_NUMERIC_STATE_VERSION',
      persistedNumeric,
      STATE_SCHEMA_VERSION,
      `Schegent state schemaVersion (${describeMalformedVersionValue(persistedNumeric)}) is malformed (expected non-negative integer <= ${STATE_SCHEMA_VERSION}). Run "Schegent: Reset Workspace State" to clear.`
    );
  }
  if (persistedNumeric > STATE_SCHEMA_VERSION) {
    throw new UnsupportedStateSchemaVersionError(
      'UNSUPPORTED_NUMERIC_STATE_VERSION',
      persistedNumeric,
      STATE_SCHEMA_VERSION,
      `Schegent state schemaVersion ${persistedNumeric} exceeds runtime ${STATE_SCHEMA_VERSION}. Update the extension before opening this workspace.`
    );
  }
}
