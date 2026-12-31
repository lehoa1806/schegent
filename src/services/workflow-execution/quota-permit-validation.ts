/**
 * Feature 351 (`FR-R10-08` `S03` — `B01-1`, `B01-2`) — Pure validation,
 * co-sorting, and record conversion helpers for `QuotaPermitArbiter`.
 *
 * Factored out of `quota-permit-arbiter.ts` so validation fixes stay cohesive
 * and keep the arbiter comfortably under its `source-loc-budget` ceiling.
 * Zero `vscode` imports.
 */

import {
  MAX_QUOTA_IDS_PER_CANDIDATE,
  isValidObservationId,
  isValidQuotaId
} from '../../contracts/backend-availability';
import {
  isValidExecutionFence,
  type ExecutionFence,
  type ExecutionPermitRecord,
  type QuotaWaiterRecord
} from '../../contracts/control-ledger';

export interface QuotaWaiter {
  readonly waiterId: string;
  readonly rootRunId: string;
  readonly queueId: string;
  readonly invocationId: string;
  readonly generation: number;
  readonly sequence: number;
  readonly quotaIds: readonly string[];
  readonly registeredAt: number;
  readonly frameKey?: string | undefined;
  readonly nodeId?: string | undefined;
  readonly candidateId?: string | undefined;
  readonly candidateOccurrenceId?: string | undefined;
  readonly observationIds?: readonly string[] | undefined;
  readonly paused?: boolean | undefined;
}

export interface QuotaPermit {
  readonly permitId: string;
  readonly attemptId: string;
  readonly rootRunId: string;
  readonly queueId: string;
  readonly quotaIds: readonly string[];
  readonly executionFence: ExecutionFence;
  readonly grantedAt: number;
  readonly state: 'held' | 'uncertain';
}

export type QuotaWaiterValidationResult =
  | { readonly ok: true; readonly value: QuotaWaiter }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type QuotaPermitValidationResult =
  | { readonly ok: true; readonly value: QuotaPermit }
  | { readonly ok: false; readonly code: string; readonly message: string };

const ALLOWED_WAITER_KEYS = new Set<string>([
  'waiterId',
  'rootRunId',
  'queueId',
  'invocationId',
  'generation',
  'sequence',
  'quotaIds',
  'registeredAt',
  'frameKey',
  'nodeId',
  'candidateId',
  'candidateOccurrenceId',
  'observationIds',
  'paused'
]);

const ALLOWED_PERMIT_KEYS = new Set<string>([
  'permitId',
  'attemptId',
  'rootRunId',
  'queueId',
  'quotaIds',
  'executionFence',
  'grantedAt',
  'state'
]);

const OPTIONAL_NON_EMPTY_STRING_FIELDS = [
  'frameKey',
  'nodeId',
  'candidateId',
  'candidateOccurrenceId'
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>
): string | undefined {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return key;
    }
  }
  return undefined;
}

export function compareUtf8Bytes(a: string, b: string): number {
  if (a === b) return 0;
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i += 1) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca !== cb) {
      if (ca < 0xd800 && cb < 0xd800) return ca < cb ? -1 : 1;
      return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
    }
  }
  if (minLen > 0 && a.charCodeAt(minLen - 1) >= 0xd800) {
    return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  }
  return a.length < b.length ? -1 : 1;
}

export function sortQuotaIds(quotaIds: readonly string[]): readonly string[] {
  return Object.freeze([...quotaIds].sort(compareUtf8Bytes));
}

/**
 * B01-2: Co-sort `quotaIds` and paired `observationIds` by UTF-8 byte order of
 * `quotaId` so positional correspondence `observationIds[i] ↔ quotaIds[i]` is
 * preserved after canonicalization.
 */
export function sortQuotaAndObservationPairs(
  quotaIds: readonly string[],
  observationIds?: readonly string[]
): {
  readonly quotaIds: readonly string[];
  readonly observationIds?: readonly string[] | undefined;
} {
  if (observationIds === undefined) {
    return { quotaIds: sortQuotaIds(quotaIds) };
  }
  const pairs = quotaIds.map((quotaId, index) => ({
    quotaId,
    observationId: observationIds[index]!
  }));
  pairs.sort((a, b) => compareUtf8Bytes(a.quotaId, b.quotaId));
  return {
    quotaIds: Object.freeze(pairs.map((p) => p.quotaId)),
    observationIds: Object.freeze(pairs.map((p) => p.observationId))
  };
}

export function quotaIdSetsEqual(
  a: readonly string[],
  b: readonly string[]
): boolean {
  const sortedA = sortQuotaIds(a);
  const sortedB = sortQuotaIds(b);
  if (sortedA.length !== sortedB.length) return false;
  for (let i = 0; i < sortedA.length; i += 1) {
    if (sortedA[i] !== sortedB[i]) return false;
  }
  return true;
}

export function validateQuotaWaiter(raw: unknown): QuotaWaiterValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'invalid-quota-waiter', message: 'QuotaWaiter must be a plain object.' };
  }
  const unknownKey = hasUnknownKeys(raw, ALLOWED_WAITER_KEYS);
  if (unknownKey !== undefined) {
    return { ok: false, code: 'invalid-quota-waiter', message: `Unknown field '${unknownKey}' in QuotaWaiter.` };
  }
  if (typeof raw.waiterId !== 'string' || raw.waiterId.trim().length === 0) {
    return { ok: false, code: 'invalid-quota-waiter', message: 'QuotaWaiter.waiterId must be a non-empty string.' };
  }
  if (typeof raw.rootRunId !== 'string' || raw.rootRunId.trim().length === 0) {
    return { ok: false, code: 'invalid-quota-waiter', message: 'QuotaWaiter.rootRunId must be a non-empty string.' };
  }
  if (typeof raw.queueId !== 'string' || raw.queueId.trim().length === 0) {
    return { ok: false, code: 'invalid-quota-waiter', message: 'QuotaWaiter.queueId must be a non-empty string.' };
  }
  if (typeof raw.invocationId !== 'string' || raw.invocationId.trim().length === 0) {
    return { ok: false, code: 'invalid-quota-waiter', message: 'QuotaWaiter.invocationId must be a non-empty string.' };
  }
  if (typeof raw.generation !== 'number' || !Number.isSafeInteger(raw.generation) || raw.generation < 0) {
    return { ok: false, code: 'invalid-quota-waiter', message: 'QuotaWaiter.generation must be a nonnegative safe integer.' };
  }
  if (typeof raw.sequence !== 'number' || !Number.isSafeInteger(raw.sequence) || raw.sequence < 1) {
    return { ok: false, code: 'invalid-quota-waiter', message: 'QuotaWaiter.sequence must be a positive safe integer.' };
  }
  if (typeof raw.registeredAt !== 'number' || !Number.isSafeInteger(raw.registeredAt) || raw.registeredAt < 0) {
    return { ok: false, code: 'invalid-quota-waiter', message: 'QuotaWaiter.registeredAt must be a nonnegative safe integer.' };
  }
  // B01-1: reject mistyped `paused` and empty/whitespace/mistyped optional identifier fields fail-closed.
  if (raw.paused !== undefined && typeof raw.paused !== 'boolean') {
    return { ok: false, code: 'invalid-quota-waiter', message: 'QuotaWaiter.paused must be a boolean when provided.' };
  }
  for (const field of OPTIONAL_NON_EMPTY_STRING_FIELDS) {
    const val = raw[field];
    if (val !== undefined && (typeof val !== 'string' || val.trim().length === 0)) {
      return { ok: false, code: 'invalid-quota-waiter', message: `QuotaWaiter.${field} must be a non-empty string when provided.` };
    }
  }
  if (!Array.isArray(raw.quotaIds) || raw.quotaIds.length < 1 || raw.quotaIds.length > MAX_QUOTA_IDS_PER_CANDIDATE) {
    return { ok: false, code: 'invalid-quota-waiter', message: `QuotaWaiter.quotaIds must contain 1..${MAX_QUOTA_IDS_PER_CANDIDATE} quota IDs.` };
  }
  const seenQuotaIds = new Set<string>();
  for (const item of raw.quotaIds) {
    if (!isValidQuotaId(item)) {
      return { ok: false, code: 'invalid-quota-waiter', message: 'Every QuotaWaiter.quotaIds entry must be a valid non-secret ASCII quota token.' };
    }
    if (seenQuotaIds.has(item)) {
      return { ok: false, code: 'invalid-quota-waiter', message: `Duplicate quotaId '${item}' in QuotaWaiter.quotaIds.` };
    }
    seenQuotaIds.add(item);
  }

  let validatedObservationIds: readonly string[] | undefined;
  if (raw.observationIds !== undefined) {
    if (!Array.isArray(raw.observationIds) || raw.observationIds.length !== raw.quotaIds.length) {
      return { ok: false, code: 'invalid-quota-waiter', message: 'QuotaWaiter.observationIds must match quotaIds length when provided.' };
    }
    const seenObsIds = new Set<string>();
    for (const obsId of raw.observationIds) {
      if (!isValidObservationId(obsId)) {
        return { ok: false, code: 'invalid-quota-waiter', message: 'Every QuotaWaiter.observationIds entry must be a valid token.' };
      }
      if (seenObsIds.has(obsId)) {
        return { ok: false, code: 'invalid-quota-waiter', message: `Duplicate observationId '${obsId}' in QuotaWaiter.observationIds.` };
      }
      seenObsIds.add(obsId);
    }
    validatedObservationIds = raw.observationIds as string[];
  }

  const coSorted = sortQuotaAndObservationPairs(raw.quotaIds as string[], validatedObservationIds);
  return {
    ok: true,
    value: Object.freeze({
      waiterId: raw.waiterId,
      rootRunId: raw.rootRunId,
      queueId: raw.queueId,
      invocationId: raw.invocationId,
      generation: raw.generation,
      sequence: raw.sequence,
      quotaIds: coSorted.quotaIds,
      registeredAt: raw.registeredAt,
      ...(typeof raw.frameKey === 'string' ? { frameKey: raw.frameKey } : {}),
      ...(typeof raw.nodeId === 'string' ? { nodeId: raw.nodeId } : {}),
      ...(typeof raw.candidateId === 'string' ? { candidateId: raw.candidateId } : {}),
      ...(typeof raw.candidateOccurrenceId === 'string' ? { candidateOccurrenceId: raw.candidateOccurrenceId } : {}),
      ...(coSorted.observationIds !== undefined ? { observationIds: coSorted.observationIds } : {}),
      ...(typeof raw.paused === 'boolean' ? { paused: raw.paused } : {})
    })
  };
}

export function validateQuotaPermit(raw: unknown): QuotaPermitValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'invalid-quota-permit', message: 'QuotaPermit must be a plain object.' };
  }
  const unknownKey = hasUnknownKeys(raw, ALLOWED_PERMIT_KEYS);
  if (unknownKey !== undefined) {
    return { ok: false, code: 'invalid-quota-permit', message: `Unknown field '${unknownKey}' in QuotaPermit.` };
  }
  if (typeof raw.permitId !== 'string' || raw.permitId.trim().length === 0) {
    return { ok: false, code: 'invalid-quota-permit', message: 'QuotaPermit.permitId must be a non-empty string.' };
  }
  if (typeof raw.attemptId !== 'string' || raw.attemptId.trim().length === 0) {
    return { ok: false, code: 'invalid-quota-permit', message: 'QuotaPermit.attemptId must be a non-empty string.' };
  }
  if (typeof raw.rootRunId !== 'string' || raw.rootRunId.trim().length === 0) {
    return { ok: false, code: 'invalid-quota-permit', message: 'QuotaPermit.rootRunId must be a non-empty string.' };
  }
  if (typeof raw.queueId !== 'string' || raw.queueId.trim().length === 0) {
    return { ok: false, code: 'invalid-quota-permit', message: 'QuotaPermit.queueId must be a non-empty string.' };
  }
  if (!isValidExecutionFence(raw.executionFence)) {
    return { ok: false, code: 'invalid-quota-permit', message: 'QuotaPermit.executionFence must be a valid ExecutionFence.' };
  }
  if (typeof raw.grantedAt !== 'number' || !Number.isSafeInteger(raw.grantedAt) || raw.grantedAt < 0) {
    return { ok: false, code: 'invalid-quota-permit', message: 'QuotaPermit.grantedAt must be a nonnegative safe integer.' };
  }
  if (raw.state !== 'held' && raw.state !== 'uncertain') {
    return { ok: false, code: 'invalid-quota-permit', message: "QuotaPermit.state must be 'held' or 'uncertain'." };
  }
  if (!Array.isArray(raw.quotaIds) || raw.quotaIds.length < 1 || raw.quotaIds.length > MAX_QUOTA_IDS_PER_CANDIDATE) {
    return { ok: false, code: 'invalid-quota-permit', message: `QuotaPermit.quotaIds must contain 1..${MAX_QUOTA_IDS_PER_CANDIDATE} quota IDs.` };
  }
  const seenQuotaIds = new Set<string>();
  for (const item of raw.quotaIds) {
    if (!isValidQuotaId(item) || seenQuotaIds.has(item)) {
      return { ok: false, code: 'invalid-quota-permit', message: 'Every QuotaPermit.quotaIds entry must be a unique valid quota token.' };
    }
    seenQuotaIds.add(item);
  }
  return {
    ok: true,
    value: Object.freeze({
      permitId: raw.permitId,
      attemptId: raw.attemptId,
      rootRunId: raw.rootRunId,
      queueId: raw.queueId,
      quotaIds: sortQuotaIds(raw.quotaIds as string[]),
      executionFence: Object.freeze({ ...raw.executionFence }),
      grantedAt: raw.grantedAt,
      state: raw.state
    })
  };
}

export function fromWaiterRecord(record: QuotaWaiterRecord): QuotaWaiter {
  const rawQuotas = record.quotaIds ?? record.quotaKeys;
  const coSorted =
    record.observationIds !== undefined && record.observationIds.length === rawQuotas.length
      ? sortQuotaAndObservationPairs(rawQuotas, record.observationIds)
      : { quotaIds: sortQuotaIds(rawQuotas), observationIds: record.observationIds };
  return Object.freeze({
    waiterId: record.waiterId,
    rootRunId: record.rootRunId ?? record.ledgerRunId,
    queueId: record.queueId,
    invocationId: record.invocationId,
    generation: record.generation ?? 1,
    sequence: record.sequence ?? record.waitSequence,
    quotaIds: coSorted.quotaIds,
    registeredAt: record.registeredAt ?? record.enqueuedAt,
    frameKey: record.frameKey,
    nodeId: record.nodeId,
    ...(record.candidateId !== undefined ? { candidateId: record.candidateId } : {}),
    ...(record.candidateOccurrenceId !== undefined ? { candidateOccurrenceId: record.candidateOccurrenceId } : {}),
    ...(coSorted.observationIds !== undefined ? { observationIds: Object.freeze([...coSorted.observationIds]) } : {}),
    paused: record.status === 'paused'
  });
}

export function toWaiterRecord(
  waiter: QuotaWaiter,
  connectedRunId: string,
  updatedAt: number,
  status: QuotaWaiterRecord['status'] = waiter.paused ? 'paused' : 'waiting'
): QuotaWaiterRecord {
  const coSorted =
    waiter.observationIds !== undefined && waiter.observationIds.length === waiter.quotaIds.length
      ? sortQuotaAndObservationPairs(waiter.quotaIds, waiter.observationIds)
      : { quotaIds: sortQuotaIds(waiter.quotaIds), observationIds: waiter.observationIds };
  return Object.freeze({
    waiterId: waiter.waiterId,
    waitSequence: waiter.sequence,
    sequence: waiter.sequence,
    ledgerRunId: waiter.rootRunId,
    rootRunId: waiter.rootRunId,
    connectedRunId,
    queueId: waiter.queueId,
    frameKey: waiter.frameKey !== undefined && waiter.frameKey.trim().length > 0 ? waiter.frameKey : waiter.invocationId,
    invocationId: waiter.invocationId,
    generation: waiter.generation,
    nodeId: waiter.nodeId ?? waiter.candidateId ?? 'node',
    ...(waiter.candidateId !== undefined ? { candidateId: waiter.candidateId } : {}),
    ...(waiter.candidateOccurrenceId !== undefined ? { candidateOccurrenceId: waiter.candidateOccurrenceId } : {}),
    quotaKeys: coSorted.quotaIds,
    quotaIds: coSorted.quotaIds,
    ...(coSorted.observationIds !== undefined ? { observationIds: coSorted.observationIds } : {}),
    status,
    enqueuedAt: waiter.registeredAt,
    registeredAt: waiter.registeredAt,
    updatedAt
  });
}

export function fromPermitRecord(
  record: ExecutionPermitRecord,
  fallbackFence?: ExecutionFence
): QuotaPermit | undefined {
  if (record.status === 'released' || record.state === 'released') {
    return undefined;
  }
  const fence = record.executionFence ?? fallbackFence;
  if (fence === undefined) {
    return undefined;
  }
  const state: 'held' | 'uncertain' =
    record.state === 'uncertain' || record.status === 'held-uncertain' ? 'uncertain' : 'held';
  return Object.freeze({
    permitId: record.permitId,
    attemptId: record.attemptId,
    rootRunId: record.rootRunId ?? record.ledgerRunId,
    queueId: record.queueId,
    quotaIds: sortQuotaIds(record.quotaIds ?? record.quotaKeys),
    executionFence: fence,
    grantedAt: record.grantedAt,
    state
  });
}
