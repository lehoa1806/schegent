/**
 * FR-R5-F29 (SPEC-07, D1, D4, D7; WF-12, WF-17, WF-18; AC-26, AC-28, AC-33, AC-34) —
 * Fair all-or-none shared-quota permit arbiter.
 *
 * Responsibilities:
 * - Validate closed `QuotaWaiter` and `QuotaPermit` shapes at the ledger boundary.
 * - Allocate monotonic `sequence` once per attempt selection in `ControlLedgerStore`,
 *   preserve `sequence` across polling updates and pause/resume, and allocate a new
 *   waiter with a new `sequence` when reselected to a different quota set.
 * - Build the eligible-head view ordered by ascending durable `sequence`, skipping
 *   paused, untrusted, stale-fence, stale-generation, not-due, unready, or
 *   queue-head-blocked waiters without deleting their place, while preventing
 *   later items on the same `queueId` from overtaking their queue head.
 * - Compute fair all-or-none quota permit proposals (`preparePermitGrant`) in sorted
 *   UTF-8 byte order without partial reservations or durable side effects (`D4` /
 *   `ControlAttemptAdmissionService` owns the atomic ledger commit).
 * - Enforce conservative `unknown-local-quota` capacity 1 while preserving
 *   occurrence-scoped readiness (`unknown/<candidateOccurrenceId>`).
 * - Fence permit release and retain `uncertain` permits across restart and virtual
 *   time advances until process evidence resolves them.
 *
 * Zero `vscode` imports.
 */

import {
  MAX_QUOTA_CAPACITY,
  MIN_QUOTA_CAPACITY,
  UNKNOWN_LOCAL_QUOTA_ID,
  isQuotaObservationFreshReady
} from '../../contracts/backend-availability';
import {
  MAX_QUOTA_WAITERS,
  executionFencesEqual,
  isValidExecutionFence,
  type ControlClockPort,
  type ControlLedger,
  type ExecutionFence,
  type ExecutionPermitRecord,
  type QuotaObservationRecord,
  type QuotaWaiterRecord
} from '../../contracts/control-ledger';
import { fromObservationRecord } from '../backend-availability-service';
import { ControlLedgerStore, lookupRecord } from './control-ledger-store';
import {
  compareUtf8Bytes,
  fromPermitRecord,
  fromWaiterRecord,
  quotaIdSetsEqual,
  sortQuotaAndObservationPairs,
  sortQuotaIds,
  toWaiterRecord,
  validateQuotaPermit,
  validateQuotaWaiter,
  type QuotaPermit,
  type QuotaPermitValidationResult,
  type QuotaWaiter,
  type QuotaWaiterValidationResult
} from './quota-permit-validation';

export {
  compareUtf8Bytes,
  fromPermitRecord,
  fromWaiterRecord,
  quotaIdSetsEqual,
  sortQuotaAndObservationPairs,
  sortQuotaIds,
  toWaiterRecord,
  validateQuotaPermit,
  validateQuotaWaiter,
  type QuotaPermit,
  type QuotaPermitValidationResult,
  type QuotaWaiter,
  type QuotaWaiterValidationResult
};

export interface RegisterWaiterInput {
  readonly waiterId?: string | undefined;
  readonly rootRunId: string;
  readonly queueId: string;
  readonly invocationId: string;
  readonly frameKey?: string | undefined;
  readonly nodeId?: string | undefined;
  readonly candidateId?: string | undefined;
  readonly candidateOccurrenceId?: string | undefined;
  readonly generation: number;
  readonly quotaIds: readonly string[];
  readonly observationIds?: readonly string[] | undefined;
  readonly paused?: boolean | undefined;
}

export type RegisterWaiterOutcome =
  | {
      readonly ok: true;
      readonly waiter: QuotaWaiter;
      readonly preservedSequence: boolean;
      readonly ledger: ControlLedger;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'invalid-quota-waiter'
        | 'sequence-overflow'
        | 'control-root-not-found'
        | 'control-waiter-limit-exceeded'
        | 'ledger-error';
      readonly message: string;
    };

export type WaiterSkipReason =
  | 'paused'
  | 'untrusted'
  | 'stale-fence'
  | 'stale-generation'
  | 'not-due'
  | 'budget-exhausted'
  | 'not-ready'
  | 'queue-head-blocked';

export interface EligibleHeadEntry {
  readonly waiter: QuotaWaiter;
  readonly admissible: boolean;
  readonly skipReason?: WaiterSkipReason | undefined;
  readonly skipDetail?: string | undefined;
}

export interface EligibleHeadView {
  readonly evaluatedAtWallMs: number;
  readonly entries: readonly EligibleHeadEntry[];
  readonly admissibleWaiters: readonly QuotaWaiter[];
}

export interface PermitGrantProposal {
  readonly waiter: QuotaWaiter;
  readonly permit: QuotaPermit;
  readonly sortedQuotaIds: readonly string[];
  readonly observationIds: readonly string[];
  readonly requireFreshReady: boolean;
  readonly hostEpoch: string;
  readonly capacitiesByQuotaId: Readonly<Record<string, number>>;
  readonly expectedLedgerRevision: number;
}

export interface PreparePermitGrantInput {
  readonly waiterId?: string | undefined;
  readonly rootRunId?: string | undefined;
  readonly invocationId?: string | undefined;
  readonly attemptId: string;
  readonly executionFence?: ExecutionFence | undefined;
  readonly allowUnverifiedTrialByWaiterId?: Readonly<Record<string, boolean>> | undefined;
  readonly notBeforeByWaiterId?: Readonly<Record<string, number>> | undefined;
  readonly capacitiesOverrideByQuotaId?: Readonly<Record<string, number>> | undefined;
}

export type PreparePermitGrantOutcome =
  | {
      readonly ok: true;
      readonly proposal: PermitGrantProposal;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'waiter-not-found'
        | 'waiter-inadmissible'
        | 'quota-capacity-exhausted'
        | 'preempted-by-older-waiter'
        | 'process-capacity-exhausted'
        | 'duplicate-attempt-permit'
        | 'ledger-error';
      readonly skipReason?: WaiterSkipReason | undefined;
      readonly message: string;
    };

export interface ReleasePermitInput {
  readonly attemptId: string;
  readonly permitId?: string | undefined;
  readonly rootRunId: string;
  readonly fence: ExecutionFence;
  readonly holdUncertain?: boolean | undefined;
  readonly uncertainReason?: string | undefined;
}

export type ReleasePermitOutcome =
  | {
      readonly ok: true;
      readonly alreadyReleased: boolean;
      readonly state: 'released' | 'uncertain';
      readonly ledger: ControlLedger;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'permit-not-found'
        | 'attempt-mismatch'
        | 'stale-execution-fence'
        | 'ledger-error';
      readonly message: string;
    };

export interface QuotaHoldingSummary {
  readonly quotaId: string;
  readonly heldCount: number;
  readonly uncertainCount: number;
  readonly totalActiveCount: number;
  readonly capacity: number;
  readonly activePermitIds: readonly string[];
}

export interface QuotaPermitArbiterClock extends ControlClockPort {
  readonly hostEpoch?: string | undefined;
}

export interface QuotaPermitArbiterDeps {
  readonly ledgerStore: ControlLedgerStore;
  readonly clock: QuotaPermitArbiterClock;
  readonly isWorkspaceTrusted?: (() => boolean) | undefined;
  readonly verifyLiveFence?: (
    fence: ExecutionFence,
    context: { readonly rootRunId: string; readonly queueId: string }
  ) => boolean;
  readonly isQueueHeadEligible?: (
    queueId: string,
    rootRunId: string
  ) => boolean;
  readonly hasProcessCapacity?: (() => boolean) | undefined;
  readonly resolveQuotaCapacity?: (
    quotaId: string,
    observation: QuotaObservationRecord | undefined
  ) => number;
  readonly onCapacityOrWaiterChanged?: ((queueId?: string) => void) | undefined;
}

function clampCapacity(quotaId: string, rawCapacity: number | undefined): number {
  if (quotaId === UNKNOWN_LOCAL_QUOTA_ID) {
    return 1;
  }
  if (
    rawCapacity === undefined ||
    !Number.isSafeInteger(rawCapacity) ||
    rawCapacity < MIN_QUOTA_CAPACITY
  ) {
    return 1;
  }
  return Math.min(MAX_QUOTA_CAPACITY, rawCapacity);
}

function findQuotaObservation(
  ledger: ControlLedger,
  quotaId: string
): QuotaObservationRecord | undefined {
  let best = lookupRecord(ledger.quotaObservations, quotaId);
  for (const obs of Object.values(ledger.quotaObservations)) {
    if ((obs.quotaId ?? obs.quotaKey) !== quotaId) continue;
    if (best === undefined || obs.observedAt > best.observedAt) {
      best = obs;
    }
  }
  return best;
}

function stringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Round 10 L060 — shared message constant for wait-sequence overflow refusal matching. */
const WAIT_SEQUENCE_OVERFLOW_MESSAGE = 'Ledger nextWaitSequence reached MAX_SAFE_INTEGER overflow.';

export class QuotaPermitArbiter {
  private readonly ledgerStore: ControlLedgerStore;
  private readonly clock: QuotaPermitArbiterClock;
  private readonly isWorkspaceTrusted: (() => boolean) | undefined;
  private readonly verifyLiveFence:
    | ((
        fence: ExecutionFence,
        context: { readonly rootRunId: string; readonly queueId: string }
      ) => boolean)
    | undefined;
  private readonly isQueueHeadEligible:
    | ((queueId: string, rootRunId: string) => boolean)
    | undefined;
  private readonly hasProcessCapacity: (() => boolean) | undefined;
  private readonly resolveQuotaCapacity:
    | ((
        quotaId: string,
        observation: QuotaObservationRecord | undefined
      ) => number)
    | undefined;
  private readonly onCapacityOrWaiterChanged:
    | ((queueId?: string) => void)
    | undefined;

  public constructor(deps: QuotaPermitArbiterDeps) {
    this.ledgerStore = deps.ledgerStore;
    this.clock = deps.clock;
    this.isWorkspaceTrusted = deps.isWorkspaceTrusted;
    this.verifyLiveFence = deps.verifyLiveFence;
    this.isQueueHeadEligible = deps.isQueueHeadEligible;
    this.hasProcessCapacity = deps.hasProcessCapacity;
    this.resolveQuotaCapacity = deps.resolveQuotaCapacity;
    this.onCapacityOrWaiterChanged = deps.onCapacityOrWaiterChanged;
  }

  /**
   * Register or update a `QuotaWaiter` in `ControlLedgerStore`.
   * - Sequence is allocated once per attempt selection from `ledger.nextWaitSequence`.
   * - Preserved across polling updates and pause when `(rootRunId, invocationId)` and
   *   sorted `quotaIds` are unchanged.
   * - Reselection to another quota set replaces the prior waiter and allocates a new sequence.
   * - Sequence overflow at `Number.MAX_SAFE_INTEGER` is rejected fail-closed.
   */
  public async registerWaiter(
    input: RegisterWaiterInput
  ): Promise<RegisterWaiterOutcome> {
    // B01-1, B01-2, B01-5: pre-validate full waiter shape & co-sort (quotaIds, observationIds)
    // before mutating the ledger so ledger errors are never misreported as invalid-quota-waiter.
    const precheck = validateQuotaWaiter({
      waiterId: input.waiterId ?? 'precheck-waiter',
      rootRunId: input.rootRunId,
      queueId: input.queueId,
      invocationId: input.invocationId,
      generation: input.generation,
      sequence: 1,
      quotaIds: input.quotaIds,
      registeredAt: 0,
      ...(input.frameKey !== undefined ? { frameKey: input.frameKey } : {}),
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      ...(input.candidateId !== undefined ? { candidateId: input.candidateId } : {}),
      ...(input.candidateOccurrenceId !== undefined
        ? { candidateOccurrenceId: input.candidateOccurrenceId }
        : {}),
      ...(input.observationIds !== undefined ? { observationIds: input.observationIds } : {}),
      ...(input.paused !== undefined ? { paused: input.paused } : {})
    });
    if (!precheck.ok) {
      return {
        ok: false,
        reason: 'invalid-quota-waiter',
        message: precheck.message
      };
    }

    const sortedQuotaIds = precheck.value.quotaIds;
    const sortedObservationIds = precheck.value.observationIds;
    const nowWallMs = this.clock.nowWallMs();

    const mutated = await this.ledgerStore.mutate<{
      readonly waiter: QuotaWaiter;
      readonly preservedSequence: boolean;
      readonly unchanged: boolean;
    }>(
      { targetRootId: input.rootRunId },
      ({ ledger }) => {
        const root = lookupRecord(ledger.roots, input.rootRunId);
        if (root === undefined) {
          return {
            commit: false,
            code: 'control-root-not-found',
            message: `Control root '${input.rootRunId}' not found.`
          };
        }

        // Find any existing active (waiting or paused) waiter for this (rootRunId, invocationId)
        const existingIdx = ledger.waiters.findIndex(
          (w) =>
            (w.rootRunId ?? w.ledgerRunId) === input.rootRunId &&
            w.invocationId === input.invocationId &&
            (w.status === 'waiting' || w.status === 'paused')
        );
        const existingRecord =
          existingIdx >= 0 ? ledger.waiters[existingIdx] : undefined;

        const sameQuotaSet =
          existingRecord !== undefined &&
          quotaIdSetsEqual(
            existingRecord.quotaIds ?? existingRecord.quotaKeys,
            sortedQuotaIds
          );

        let sequence: number;
        let nextWaitSequence = ledger.nextWaitSequence;
        let registeredAt = nowWallMs;
        let waiterId =
          input.waiterId ??
          `waiter:${input.rootRunId}:${input.invocationId}:${nextWaitSequence}`;

        if (sameQuotaSet) {
          sequence = existingRecord.sequence ?? existingRecord.waitSequence;
          registeredAt = existingRecord.registeredAt ?? existingRecord.enqueuedAt;
          waiterId = input.waiterId ?? existingRecord.waiterId;
        } else {
          if (
            !Number.isSafeInteger(nextWaitSequence) ||
            nextWaitSequence >= Number.MAX_SAFE_INTEGER
          ) {
            return {
              commit: false,
              code: 'control-ledger-corrupt',
              message: WAIT_SEQUENCE_OVERFLOW_MESSAGE
            };
          }
          sequence = nextWaitSequence;
          nextWaitSequence = sequence + 1;
        }

        const candidateWaiter = {
          waiterId,
          rootRunId: input.rootRunId,
          queueId: input.queueId,
          invocationId: input.invocationId,
          generation: input.generation,
          sequence,
          quotaIds: sortedQuotaIds,
          registeredAt,
          ...(input.frameKey !== undefined ? { frameKey: input.frameKey } : {}),
          ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
          ...(input.candidateId !== undefined
            ? { candidateId: input.candidateId }
            : {}),
          ...(input.candidateOccurrenceId !== undefined
            ? { candidateOccurrenceId: input.candidateOccurrenceId }
            : {}),
          ...(sortedObservationIds !== undefined
            ? { observationIds: sortedObservationIds }
            : {}),
          ...(input.paused !== undefined
            ? { paused: input.paused }
            : sameQuotaSet
              ? { paused: existingRecord.status === 'paused' }
              : {})
        };

        const validated = validateQuotaWaiter(candidateWaiter);
        if (!validated.ok) {
          return {
            commit: false,
            code: 'control-ledger-corrupt',
            message: validated.message
          };
        }

        const nextRecord = toWaiterRecord(
          validated.value,
          root.connectedRunId,
          nowWallMs
        );

        const unchanged =
          sameQuotaSet &&
          existingRecord.waiterId === nextRecord.waiterId &&
          existingRecord.queueId === nextRecord.queueId &&
          existingRecord.status === nextRecord.status &&
          existingRecord.generation === nextRecord.generation &&
          existingRecord.frameKey === nextRecord.frameKey &&
          existingRecord.nodeId === nextRecord.nodeId &&
          existingRecord.candidateId === nextRecord.candidateId &&
          existingRecord.candidateOccurrenceId === nextRecord.candidateOccurrenceId &&
          stringArraysEqual(existingRecord.observationIds, nextRecord.observationIds);
        if (unchanged) {
          return {
            commit: true,
            noop: true,
            plan: {
              nextLedger: ledger,
              targetRootId: input.rootRunId,
              result: {
                waiter: validated.value,
                preservedSequence: true,
                unchanged: true
              }
            }
          };
        }

        const nextWaiters: QuotaWaiterRecord[] = [];
        let replaced = false;
        for (let i = 0; i < ledger.waiters.length; i += 1) {
          const w = ledger.waiters[i]!;
          if (i === existingIdx) {
            nextWaiters.push(nextRecord);
            replaced = true;
          } else {
            nextWaiters.push(w);
          }
        }
        if (!replaced) {
          const activeCount = nextWaiters.filter(
            (w) => w.status === 'waiting' || w.status === 'paused'
          ).length;
          if (activeCount + 1 > MAX_QUOTA_WAITERS) {
            return {
              commit: false,
              code: 'control-waiter-limit-exceeded',
              message: `Active quota waiters cannot exceed MAX_QUOTA_WAITERS (${MAX_QUOTA_WAITERS}).`
            };
          }
          nextWaiters.push(nextRecord);
        }

        return {
          commit: true,
          plan: {
            nextLedger: {
              ...ledger,
              nextWaitSequence,
              waiters: nextWaiters
            },
            targetRootId: input.rootRunId,
            result: {
              waiter: validated.value,
              preservedSequence: sameQuotaSet,
              unchanged: false
            }
          }
        };
      }
    );

    if (!mutated.ok) {
      if (mutated.message === WAIT_SEQUENCE_OVERFLOW_MESSAGE) {
        return {
          ok: false,
          reason: 'sequence-overflow',
          message: mutated.message
        };
      }
      if (mutated.code === 'control-root-not-found') {
        return {
          ok: false,
          reason: 'control-root-not-found',
          message: mutated.message
        };
      }
      if (mutated.code === 'control-waiter-limit-exceeded') {
        return {
          ok: false,
          reason: 'control-waiter-limit-exceeded',
          message: mutated.message
        };
      }
      return {
        ok: false,
        reason: 'ledger-error',
        message: mutated.message
      };
    }

    if (!mutated.result.unchanged) {
      this.onCapacityOrWaiterChanged?.(input.queueId);
    }
    return {
      ok: true,
      waiter: mutated.result.waiter,
      preservedSequence: mutated.result.preservedSequence,
      ledger: mutated.ledger
    };
  }

  /**
   * Pause or resume a waiter while preserving its durable `sequence`.
   */
  public async setWaiterPaused(input: {
    readonly rootRunId: string;
    readonly invocationId: string;
    readonly paused: boolean;
    readonly generation?: number | undefined;
  }): Promise<QuotaWaiter | undefined> {
    const nowWallMs = this.clock.nowWallMs();
    const mutated = await this.ledgerStore.mutate<{
      readonly waiter: QuotaWaiter | undefined;
      readonly changed: boolean;
    }>(
      { targetRootId: input.rootRunId },
      ({ ledger }) => {
        let updatedWaiter: QuotaWaiter | undefined;
        let changed = false;
        const nextWaiters: QuotaWaiterRecord[] = [];
        for (const w of ledger.waiters) {
          if (
            (w.rootRunId ?? w.ledgerRunId) === input.rootRunId &&
            w.invocationId === input.invocationId &&
            (w.status === 'waiting' || w.status === 'paused')
          ) {
            const nextStatus: QuotaWaiterRecord['status'] = input.paused
              ? 'paused'
              : 'waiting';
            const nextGen = input.generation ?? w.generation ?? 1;
            if (w.status === nextStatus && (w.generation ?? 1) === nextGen) {
              updatedWaiter = fromWaiterRecord(w);
              nextWaiters.push(w);
              continue;
            }
            changed = true;
            const nextRec: QuotaWaiterRecord = Object.freeze({
              ...w,
              generation: nextGen,
              status: nextStatus,
              updatedAt: nowWallMs
            });
            updatedWaiter = fromWaiterRecord(nextRec);
            nextWaiters.push(nextRec);
            continue;
          }
          nextWaiters.push(w);
        }

        // B01-6: no-op pause/resume must not bump ControlLedger.revision.
        if (!changed) {
          return {
            commit: true,
            noop: true,
            plan: {
              nextLedger: ledger,
              targetRootId: input.rootRunId,
              result: { waiter: updatedWaiter, changed: false }
            }
          };
        }

        return {
          commit: true,
          plan: {
            nextLedger: {
              ...ledger,
              waiters: nextWaiters
            },
            targetRootId: input.rootRunId,
            result: { waiter: updatedWaiter, changed: true }
          }
        };
      }
    );

    if (mutated.ok && mutated.result.waiter !== undefined) {
      if (mutated.result.changed) {
        this.onCapacityOrWaiterChanged?.(mutated.result.waiter.queueId);
      }
      return mutated.result.waiter;
    }
    return undefined;
  }

  /**
   * Build the eligible-head view ordered by ascending durable `sequence`.
   * Skips paused, untrusted, stale-fence, stale-generation, not-due, unready,
   * or queue-head-blocked waiters without deleting their place in the ledger.
   */
  public buildEligibleHeadView(options?: {
    readonly allowUnverifiedTrialByWaiterId?: Readonly<Record<string, boolean>> | undefined;
    readonly notBeforeByWaiterId?: Readonly<Record<string, number>> | undefined;
  }): EligibleHeadView {
    const readResult = this.ledgerStore.read();
    if (!readResult.ok) {
      return Object.freeze({
        evaluatedAtWallMs: this.clock.nowWallMs(),
        entries: Object.freeze([]),
        admissibleWaiters: Object.freeze([])
      });
    }
    return this.buildEligibleHeadViewFromLedger(readResult.ledger, options);
  }

  private buildEligibleHeadViewFromLedger(
    ledger: ControlLedger,
    options?: {
      readonly allowUnverifiedTrialByWaiterId?: Readonly<Record<string, boolean>> | undefined;
      readonly notBeforeByWaiterId?: Readonly<Record<string, number>> | undefined;
    }
  ): EligibleHeadView {
    const nowWallMs = this.clock.nowWallMs();
    const hostEpoch = this.clock.hostEpoch ?? 'default-epoch';

    const activeWaiterRecords = ledger.waiters
      .filter((w) => w.status === 'waiting' || w.status === 'paused')
      .sort((a, b) => {
        const seqA = a.sequence ?? a.waitSequence;
        const seqB = b.sequence ?? b.waitSequence;
        return seqA - seqB;
      });

    // Determine which queues already have an active (non-settled) attempt or held/uncertain permit
    const activeRootByQueueId = new Map<string, string>();
    for (const root of Object.values(ledger.roots)) {
      for (const attempt of Object.values(root.attemptsById)) {
        if (attempt.stage !== 'settled') {
          activeRootByQueueId.set(attempt.queueId, root.ledgerRunId);
        }
      }
    }
    for (const permit of Object.values(ledger.permits)) {
      if (permit.status === 'active' || permit.status === 'held-uncertain') {
        activeRootByQueueId.set(
          permit.queueId,
          permit.rootRunId ?? permit.ledgerRunId
        );
      }
    }

    // B01-3: exclude defunct (orphaned, terminal, or stale-generation) waiters from
    // queue-head election while preserving live paused/not-ready/not-due heads for FIFO order.
    const headWaiterIdByQueueId = new Map<string, string>();
    for (const rec of activeWaiterRecords) {
      if (headWaiterIdByQueueId.has(rec.queueId)) continue;
      const rootId = rec.rootRunId ?? rec.ledgerRunId;
      const root = lookupRecord(ledger.roots, rootId);
      if (
        root === undefined ||
        root.linkState !== 'active' ||
        root.status === 'completed' ||
        root.status === 'failed' ||
        root.status === 'canceled'
      ) {
        continue;
      }
      const effectiveFrameKey =
        rec.frameKey.trim().length > 0 ? rec.frameKey : rec.invocationId;
      const frame = lookupRecord(root.framesByKey, effectiveFrameKey);
      if (
        frame !== undefined &&
        (frame.status === 'completed' ||
          frame.status === 'failed' ||
          frame.status === 'canceled')
      ) {
        continue;
      }
      const effectiveGen = frame?.frameGeneration ?? root.fence.rootGeneration;
      if ((rec.generation ?? 1) !== effectiveGen) {
        continue;
      }
      headWaiterIdByQueueId.set(rec.queueId, rec.waiterId);
    }

    const entries: EligibleHeadEntry[] = [];
    const admissibleWaiters: QuotaWaiter[] = [];
    const workspaceTrusted =
      this.isWorkspaceTrusted === undefined || this.isWorkspaceTrusted();

    for (const rec of activeWaiterRecords) {
      const waiter = fromWaiterRecord(rec);
      const root = lookupRecord(ledger.roots, waiter.rootRunId);

      // 1. Check root existence and active status / pause
      if (root === undefined) {
        entries.push(
          Object.freeze({
            waiter,
            admissible: false,
            skipReason: 'stale-fence',
            skipDetail: `Root '${waiter.rootRunId}' not found.`
          })
        );
        continue;
      }

      // B01-1: blank frameKey must fall back to invocationId rather than bypassing frame guards.
      const effectiveFrameKey =
        waiter.frameKey !== undefined && waiter.frameKey.trim().length > 0
          ? waiter.frameKey
          : waiter.invocationId;
      const frame = lookupRecord(root.framesByKey, effectiveFrameKey);

      if (
        waiter.paused === true ||
        root.linkState !== 'active' ||
        root.status !== 'in-flight' ||
        frame?.status === 'paused' ||
        frame?.status === 'intervention-required' ||
        frame?.status === 'monitoring-expired' ||
        frame?.status === 'completed' ||
        frame?.status === 'failed' ||
        frame?.status === 'canceled'
      ) {
        entries.push(
          Object.freeze({
            waiter,
            admissible: false,
            skipReason: 'paused',
            skipDetail: 'Waiter, frame, or root is paused or inactive.'
          })
        );
        continue;
      }

      // 2. Same-queue serial integrity check: cannot overtake queue head or active work on same queue
      const queueHeadWaiterId = headWaiterIdByQueueId.get(waiter.queueId);
      const activeRootOnQueue = activeRootByQueueId.get(waiter.queueId);
      if (
        (queueHeadWaiterId !== undefined &&
          queueHeadWaiterId !== waiter.waiterId) ||
        activeRootOnQueue !== undefined ||
        (this.isQueueHeadEligible !== undefined &&
          !this.isQueueHeadEligible(waiter.queueId, waiter.rootRunId))
      ) {
        entries.push(
          Object.freeze({
            waiter,
            admissible: false,
            skipReason: 'queue-head-blocked',
            skipDetail: `Queue '${waiter.queueId}' has an earlier active head or in-flight attempt.`
          })
        );
        continue;
      }

      // 3. Workspace trust check
      if (!workspaceTrusted) {
        entries.push(
          Object.freeze({
            waiter,
            admissible: false,
            skipReason: 'untrusted',
            skipDetail: 'Workspace is not trusted.'
          })
        );
        continue;
      }

      // 4. Live ownership / fence check
      if (
        this.verifyLiveFence !== undefined &&
        !this.verifyLiveFence(root.fence, {
          rootRunId: waiter.rootRunId,
          queueId: waiter.queueId
        })
      ) {
        entries.push(
          Object.freeze({
            waiter,
            admissible: false,
            skipReason: 'stale-fence',
            skipDetail: 'Live ownership fence verification failed.'
          })
        );
        continue;
      }

      // 5. Generation check
      const effectiveGen =
        frame?.frameGeneration ?? root.fence.rootGeneration;
      if (waiter.generation !== effectiveGen) {
        entries.push(
          Object.freeze({
            waiter,
            admissible: false,
            skipReason: 'stale-generation',
            skipDetail: `Waiter generation (${waiter.generation}) does not match current generation (${effectiveGen}).`
          })
        );
        continue;
      }

      // 6. Remaining budgets check (root, frame, candidate)
      if (root.dispatchedAttempts >= root.rootBudget.maxPhaseAttempts) {
        entries.push(
          Object.freeze({
            waiter,
            admissible: false,
            skipReason: 'budget-exhausted',
            skipDetail: 'Root phase attempt budget exhausted.'
          })
        );
        continue;
      }
      if (
        frame?.maxDispatches !== undefined &&
        frame.dispatchedCount >= frame.maxDispatches
      ) {
        entries.push(
          Object.freeze({
            waiter,
            admissible: false,
            skipReason: 'budget-exhausted',
            skipDetail: 'Frame dispatch budget exhausted.'
          })
        );
        continue;
      }
      const candidateSlot =
        waiter.candidateId !== undefined
          ? frame?.candidateSlots?.find(
              (s) => s.candidateId === waiter.candidateId
            )
          : undefined;
      if (
        candidateSlot !== undefined &&
        (candidateSlot.dispatchedAttempts >= candidateSlot.maxAttempts ||
          candidateSlot.status === 'exhausted' ||
          candidateSlot.status === 'disabled')
      ) {
        entries.push(
          Object.freeze({
            waiter,
            admissible: false,
            skipReason: 'budget-exhausted',
            skipDetail: 'Candidate attempt budget exhausted or candidate retired.'
          })
        );
        continue;
      }

      // 7. Not-before deadlines check (candidate slot + explicit override + observations)
      const explicitNotBefore =
        (options?.notBeforeByWaiterId !== undefined
          ? lookupRecord(options.notBeforeByWaiterId, waiter.waiterId)
          : undefined) ?? candidateSlot?.nextEligibleAt;
      if (explicitNotBefore !== undefined && explicitNotBefore > nowWallMs) {
        entries.push(
          Object.freeze({
            waiter,
            admissible: false,
            skipReason: 'not-due',
            skipDetail: `Waiter notBefore deadline (${explicitNotBefore}) has not elapsed.`
          })
        );
        continue;
      }

      const obsIds =
        waiter.observationIds ??
        waiter.quotaIds.map((qId) =>
          qId === UNKNOWN_LOCAL_QUOTA_ID &&
          waiter.candidateOccurrenceId !== undefined
            ? `unknown/${waiter.candidateOccurrenceId}`
            : qId
        );

      const allowTrial =
        (options?.allowUnverifiedTrialByWaiterId !== undefined
          ? lookupRecord(options.allowUnverifiedTrialByWaiterId, waiter.waiterId)
          : undefined) === true;

      let notDueObs = false;
      let notReadyObs = false;

      for (const obsId of obsIds) {
        const obsRec = lookupRecord(ledger.quotaObservations, obsId);
        const obs = obsRec !== undefined ? fromObservationRecord(obsRec) : undefined;
        if (obs?.notBefore !== undefined && obs.notBefore > nowWallMs) {
          notDueObs = true;
          break;
        }
        if (!isQuotaObservationFreshReady(obs, nowWallMs, hostEpoch)) {
          if (!allowTrial || obs?.status === 'top-up-required') {
            notReadyObs = true;
          }
        }
      }

      if (notDueObs) {
        entries.push(
          Object.freeze({
            waiter,
            admissible: false,
            skipReason: 'not-due',
            skipDetail: 'Quota observation notBefore floor has not elapsed.'
          })
        );
        continue;
      }

      if (notReadyObs) {
        entries.push(
          Object.freeze({
            waiter,
            admissible: false,
            skipReason: 'not-ready',
            skipDetail: 'Required quota observation is not fresh-ready.'
          })
        );
        continue;
      }

      entries.push(
        Object.freeze({
          waiter,
          admissible: true
        })
      );
      admissibleWaiters.push(waiter);
    }

    return Object.freeze({
      evaluatedAtWallMs: nowWallMs,
      entries: Object.freeze(entries),
      admissibleWaiters: Object.freeze(admissibleWaiters)
    });
  }

  /**
   * Compute current quota holdings across all active (`held` and `uncertain`) permits.
   */
  public getQuotaHoldingsSummary(
    capacitiesOverrideByQuotaId?: Readonly<Record<string, number>>
  ): Readonly<Record<string, QuotaHoldingSummary>> {
    const readResult = this.ledgerStore.read();
    if (!readResult.ok) return Object.freeze({});
    const { ledger } = readResult;
    return this.computeQuotaHoldingsFromLedger(
      ledger,
      capacitiesOverrideByQuotaId
    );
  }

  private computeQuotaHoldingsFromLedger(
    ledger: ControlLedger,
    capacitiesOverrideByQuotaId?: Readonly<Record<string, number>>
  ): Readonly<Record<string, QuotaHoldingSummary>> {
    const allQuotaIds = new Set<string>();
    const observationsByQuotaId = new Map<string, QuotaObservationRecord>();
    for (const [key, obs] of Object.entries(ledger.quotaObservations)) {
      const qId = obs.quotaId ?? obs.quotaKey;
      allQuotaIds.add(qId);
      const prev = observationsByQuotaId.get(qId);
      if (prev === undefined || obs.observedAt > prev.observedAt) {
        observationsByQuotaId.set(qId, obs);
      }
      if (key !== qId && !observationsByQuotaId.has(key)) {
        observationsByQuotaId.set(key, obs);
      }
    }
    for (const waiter of ledger.waiters) {
      for (const qId of waiter.quotaIds ?? waiter.quotaKeys) {
        allQuotaIds.add(qId);
      }
    }
    const holdingsByQuotaId = new Map<
      string,
      { heldCount: number; uncertainCount: number; activePermitIds: string[] }
    >();
    for (const permit of Object.values(ledger.permits)) {
      const pQuotas = permit.quotaIds ?? permit.quotaKeys;
      const isReleased = permit.status === 'released' || permit.state === 'released';
      const isUncertain = permit.state === 'uncertain' || permit.status === 'held-uncertain';
      let seenForPermit: Set<string> | undefined;
      for (const qId of pQuotas) {
        allQuotaIds.add(qId);
        if (isReleased) continue;
        if (pQuotas.length > 1) {
          seenForPermit ??= new Set<string>();
          if (seenForPermit.has(qId)) continue;
          seenForPermit.add(qId);
        }
        let bucket = holdingsByQuotaId.get(qId);
        if (bucket === undefined) {
          bucket = { heldCount: 0, uncertainCount: 0, activePermitIds: [] };
          holdingsByQuotaId.set(qId, bucket);
        }
        bucket.activePermitIds.push(permit.permitId);
        if (isUncertain) {
          bucket.uncertainCount += 1;
        } else {
          bucket.heldCount += 1;
        }
      }
    }
    if (capacitiesOverrideByQuotaId !== undefined) {
      for (const qId of Object.keys(capacitiesOverrideByQuotaId)) {
        allQuotaIds.add(qId);
      }
    }

    const summary: Record<string, QuotaHoldingSummary> = {};
    for (const quotaId of allQuotaIds) {
      const bucket = holdingsByQuotaId.get(quotaId);
      const heldCount = bucket?.heldCount ?? 0;
      const uncertainCount = bucket?.uncertainCount ?? 0;
      const activePermitIds = bucket?.activePermitIds ?? [];

      const obsRec = observationsByQuotaId.get(quotaId);
      const rawCap =
        (capacitiesOverrideByQuotaId !== undefined
          ? lookupRecord(capacitiesOverrideByQuotaId, quotaId)
          : undefined) ??
        (this.resolveQuotaCapacity !== undefined
          ? this.resolveQuotaCapacity(quotaId, obsRec)
          : obsRec?.capacity);
      const capacity = clampCapacity(quotaId, rawCap);

      summary[quotaId] = Object.freeze({
        quotaId,
        heldCount,
        uncertainCount,
        totalActiveCount: heldCount + uncertainCount,
        capacity,
        activePermitIds: Object.freeze(activePermitIds)
      });
    }
    return Object.freeze(summary);
  }

  /**
   * Prepare an all-or-none `PermitGrantProposal` without mutating the ledger.
   *
   * Evaluates all currently admissible heads in ascending `sequence` order:
   * - An older admissible waiter whose full sorted quota set is available reserves
   *   its quotas first.
   * - An older waiter that is paused, untrusted, not due, not ready, or whose own
   *   multi-quota set cannot be satisfied in full holds NO partial reservation and
   *   never blocks a later admissible waiter whose required quotas are free.
   */
  public preparePermitGrant(
    input: PreparePermitGrantInput
  ): PreparePermitGrantOutcome {
    if (this.hasProcessCapacity !== undefined && !this.hasProcessCapacity()) {
      return {
        ok: false,
        reason: 'process-capacity-exhausted',
        message: 'Host process capacity is currently full.'
      };
    }

    const readResult = this.ledgerStore.read();
    if (!readResult.ok) {
      return {
        ok: false,
        reason: 'ledger-error',
        message: readResult.message
      };
    }
    const { ledger } = readResult;

    // Refuse duplicate active permit for the same attemptId
    for (const existingPermit of Object.values(ledger.permits)) {
      if (
        existingPermit.attemptId === input.attemptId &&
        existingPermit.status !== 'released' &&
        existingPermit.state !== 'released'
      ) {
        return {
          ok: false,
          reason: 'duplicate-attempt-permit',
          message: `Attempt '${input.attemptId}' already holds active permit '${existingPermit.permitId}'.`
        };
      }
    }

    // B01-6: single atomic ledger read shared across permit checks and eligible-head evaluation.
    const view = this.buildEligibleHeadViewFromLedger(ledger, {
      allowUnverifiedTrialByWaiterId: input.allowUnverifiedTrialByWaiterId,
      notBeforeByWaiterId: input.notBeforeByWaiterId
    });

    const targetEntry =
      input.waiterId !== undefined
        ? view.entries.find((e) => e.waiter.waiterId === input.waiterId)
        : input.rootRunId !== undefined && input.invocationId !== undefined
          ? view.entries.find(
              (e) =>
                e.waiter.rootRunId === input.rootRunId &&
                e.waiter.invocationId === input.invocationId
            )
          : view.entries.find((e) => e.admissible);

    if (targetEntry === undefined) {
      return {
        ok: false,
        reason: 'waiter-not-found',
        message: 'No matching quota waiter found in ledger.'
      };
    }

    if (!targetEntry.admissible) {
      return {
        ok: false,
        reason: 'waiter-inadmissible',
        skipReason: targetEntry.skipReason,
        message:
          targetEntry.skipDetail ??
          `Waiter '${targetEntry.waiter.waiterId}' is not currently admissible.`
      };
    }

    const holdings = this.computeQuotaHoldingsFromLedger(
      ledger,
      input.capacitiesOverrideByQuotaId
    );
    const simulatedHeldCount = new Map<string, number>();
    const capacityByQuota = new Map<string, number>();

    for (const [qId, info] of Object.entries(holdings)) {
      simulatedHeldCount.set(qId, info.totalActiveCount);
      capacityByQuota.set(qId, info.capacity);
    }

    const getCapacity = (qId: string): number => {
      const existing = capacityByQuota.get(qId);
      if (existing !== undefined) return existing;
      const obsRec = findQuotaObservation(ledger, qId);
      const rawCap =
        (input.capacitiesOverrideByQuotaId !== undefined
          ? lookupRecord(input.capacitiesOverrideByQuotaId, qId)
          : undefined) ??
        (this.resolveQuotaCapacity !== undefined
          ? this.resolveQuotaCapacity(qId, obsRec)
          : obsRec?.capacity);
      const cap = clampCapacity(qId, rawCap);
      capacityByQuota.set(qId, cap);
      return cap;
    };

    const getHeld = (qId: string): number => simulatedHeldCount.get(qId) ?? 0;

    // B01-4: track per-quota consumption by older admissible waiters so preemption is
    // attributed only when an older waiter actually filled one of target's blocking quotas.
    const claimedByOlderWaiterByQuota = new Map<string, string>();

    for (const candidateWaiter of view.admissibleWaiters) {
      const sortedQuotas = sortQuotaIds(candidateWaiter.quotaIds);
      const canAcquireAll = sortedQuotas.every(
        (qId) => getHeld(qId) < getCapacity(qId)
      );

      if (candidateWaiter.waiterId === targetEntry.waiter.waiterId) {
        if (!canAcquireAll) {
          const blockingPreemptor = sortedQuotas
            .filter((qId) => getHeld(qId) >= getCapacity(qId))
            .map((qId) => claimedByOlderWaiterByQuota.get(qId))
            .find((id): id is string => id !== undefined);
          return {
            ok: false,
            reason:
              blockingPreemptor !== undefined
                ? 'preempted-by-older-waiter'
                : 'quota-capacity-exhausted',
            message:
              blockingPreemptor !== undefined
                ? `Quota capacity claimed by older admissible waiter '${blockingPreemptor}'.`
                : `Required quota set [${sortedQuotas.join(', ')}] does not have all-or-none capacity available.`
          };
        }

        const root = lookupRecord(ledger.roots, candidateWaiter.rootRunId);
        if (root === undefined) {
          return {
            ok: false,
            reason: 'ledger-error',
            message: `Root '${candidateWaiter.rootRunId}' missing.`
          };
        }

        const fence = input.executionFence ?? root.fence;
        if (!executionFencesEqual(root.fence, fence)) {
          return {
            ok: false,
            reason: 'waiter-inadmissible',
            skipReason: 'stale-fence',
            message: 'Execution fence does not match root fence.'
          };
        }

        const nowWallMs = this.clock.nowWallMs();
        const permitCandidate: QuotaPermit = {
          permitId: `permit:${input.attemptId}`,
          attemptId: input.attemptId,
          rootRunId: candidateWaiter.rootRunId,
          queueId: candidateWaiter.queueId,
          quotaIds: sortedQuotas,
          executionFence: fence,
          grantedAt: nowWallMs,
          state: 'held'
        };
        const validatedPermit = validateQuotaPermit(permitCandidate);
        if (!validatedPermit.ok) {
          return {
            ok: false,
            reason: 'ledger-error',
            message: validatedPermit.message
          };
        }

        const capacitiesRecord: Record<string, number> = {};
        for (const qId of sortedQuotas) {
          capacitiesRecord[qId] = getCapacity(qId);
        }

        const obsIds =
          candidateWaiter.observationIds ??
          sortedQuotas.map((qId) =>
            qId === UNKNOWN_LOCAL_QUOTA_ID &&
            candidateWaiter.candidateOccurrenceId !== undefined
              ? `unknown/${candidateWaiter.candidateOccurrenceId}`
              : qId
          );

        const allowTrial =
          (input.allowUnverifiedTrialByWaiterId !== undefined
            ? lookupRecord(input.allowUnverifiedTrialByWaiterId, candidateWaiter.waiterId)
            : undefined) === true;

        return {
          ok: true,
          proposal: Object.freeze({
            waiter: candidateWaiter,
            permit: validatedPermit.value,
            sortedQuotaIds: sortedQuotas,
            observationIds: Object.freeze(obsIds),
            requireFreshReady: !allowTrial,
            hostEpoch: this.clock.hostEpoch ?? 'default-epoch',
            capacitiesByQuotaId: Object.freeze(capacitiesRecord),
            expectedLedgerRevision: ledger.revision
          })
        };
      }

      // Older admissible waiter: if its full quota set is available, it reserves all of them;
      // otherwise it reserves NONE (all-or-none, no hold-and-wait!).
      if (canAcquireAll) {
        for (const qId of sortedQuotas) {
          if (!claimedByOlderWaiterByQuota.has(qId)) {
            claimedByOlderWaiterByQuota.set(qId, candidateWaiter.waiterId);
          }
          simulatedHeldCount.set(qId, getHeld(qId) + 1);
        }
      }
    }

    return {
      ok: false,
      reason: 'waiter-not-found',
      message: 'Target waiter was not reached in admissible evaluation.'
    };
  }

  /**
   * Read-only capacity preflight used by forced `try-now` trials (`S02` + `S03`) so
   * a quota-contended trial is refused with zero `ControlLedger` writes and without
   * mutating `ledger.waiters` or disarming `ControlWakeupPlanner`.
   */
  public canGrantCapacityReadOnly(input: {
    readonly rootRunId: string;
    readonly invocationId: string;
    readonly quotaIds: readonly string[];
    readonly capacitiesOverrideByQuotaId?: Readonly<Record<string, number>> | undefined;
  }): { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly message: string } {
    if (this.hasProcessCapacity !== undefined && !this.hasProcessCapacity()) {
      return {
        ok: false,
        reason: 'process-capacity-exhausted',
        message: 'Process concurrency cap reached; no permit can be granted.'
      };
    }
    const readRes = this.ledgerStore.read();
    if (!readRes.ok) {
      return { ok: false, reason: 'ledger-error', message: readRes.message };
    }
    const ledger = readRes.ledger;
    const holdings = this.computeQuotaHoldingsFromLedger(ledger, input.capacitiesOverrideByQuotaId);
    for (const qId of sortQuotaIds(input.quotaIds)) {
      const info = Object.prototype.hasOwnProperty.call(holdings, qId) ? holdings[qId] : undefined;
      const obsRec = findQuotaObservation(ledger, qId);
      const rawCap =
        input.capacitiesOverrideByQuotaId?.[qId] ??
        info?.capacity ??
        (this.resolveQuotaCapacity !== undefined ? this.resolveQuotaCapacity(qId, obsRec) : obsRec?.capacity);
      const cap = clampCapacity(qId, rawCap);
      const held = info?.totalActiveCount ?? 0;
      if (held >= cap) {
        return {
          ok: false,
          reason: 'quota-capacity-exhausted',
          message: `Required quota '${qId}' is currently at capacity (${held}/${cap}).`
        };
      }
    }
    return { ok: true };
  }

  /**
   * Release or transition a permit to `uncertain` after fenced teardown/settlement.
   * - Matches release to the immutable `attemptId` and current ownership claims
   *   (`primacyClaim` and `queueClaim`).
   * - Allows current-owner teardown after pause/cancel generation advances while
   *   rejecting releases from a lost primacy/queue claim or for another attempt.
   */
  public async releasePermit(
    input: ReleasePermitInput
  ): Promise<ReleasePermitOutcome> {
    if (!isValidExecutionFence(input.fence)) {
      return {
        ok: false,
        reason: 'stale-execution-fence',
        message: 'Invalid execution fence on releasePermit.'
      };
    }

    const nowWallMs = this.clock.nowWallMs();
    const mutated = await this.ledgerStore.mutate<{
      readonly alreadyReleased: boolean;
      readonly state: 'released' | 'uncertain';
      readonly queueId: string;
    }>(
      {
        targetRootId: input.rootRunId,
        allowSettlementReserve: true
      },
      ({ ledger }) => {
        const root = lookupRecord(ledger.roots, input.rootRunId);
        if (root === undefined) {
          return {
            commit: false,
            code: 'control-root-not-found',
            message: `Control root '${input.rootRunId}' not found.`
          };
        }

        // Verify current ownership claims (primacyClaim + queueClaim).
        // Note: rootGeneration may have incremented on pause/cancel while the same
        // owner finishes tearing down the active child process (F29-T06).
        if (
          root.fence.primacyClaim !== input.fence.primacyClaim ||
          root.fence.queueClaim !== input.fence.queueClaim ||
          (this.verifyLiveFence !== undefined &&
            !this.verifyLiveFence(root.fence, {
              rootRunId: input.rootRunId,
              queueId: root.queueId
            }))
        ) {
          return {
            commit: false,
            code: 'stale-execution-fence',
            message: 'Cannot release permit under stale primacy or queue ownership claim.'
          };
        }

        const permitId = input.permitId ?? `permit:${input.attemptId}`;
        const existingPermit = lookupRecord(ledger.permits, permitId);
        if (existingPermit === undefined) {
          return {
            commit: false,
            code: 'attempt-not-found',
            message: `Permit '${permitId}' not found.`
          };
        }

        if (
          existingPermit.attemptId !== input.attemptId ||
          (existingPermit.rootRunId ?? existingPermit.ledgerRunId) !==
            input.rootRunId
        ) {
          return {
            commit: false,
            code: 'invalid-attempt-stage',
            message: `Permit '${permitId}' belongs to attempt '${existingPermit.attemptId}', not '${input.attemptId}'.`
          };
        }

        if (
          existingPermit.status === 'released' ||
          existingPermit.state === 'released'
        ) {
          // B01-6: idempotent already-released no-op must not bump ControlLedger.revision.
          return {
            commit: true,
            noop: true,
            plan: {
              nextLedger: ledger,
              targetRootId: input.rootRunId,
              allowSettlementReserve: true,
              result: {
                alreadyReleased: true,
                state: 'released',
                queueId: existingPermit.queueId
              }
            }
          };
        }

        const nextState: 'released' | 'uncertain' = input.holdUncertain
          ? 'uncertain'
          : 'released';
        const nextStatus: ExecutionPermitRecord['status'] = input.holdUncertain
          ? 'held-uncertain'
          : 'released';
        const targetUncertainReason =
          input.uncertainReason ?? 'recovery-uncertain-effect';

        if (
          input.holdUncertain &&
          (existingPermit.status === 'held-uncertain' || existingPermit.state === 'uncertain') &&
          existingPermit.uncertainReason === targetUncertainReason
        ) {
          return {
            commit: true,
            noop: true,
            plan: {
              nextLedger: ledger,
              targetRootId: input.rootRunId,
              allowSettlementReserve: true,
              result: {
                alreadyReleased: false,
                state: 'uncertain',
                queueId: existingPermit.queueId
              }
            }
          };
        }

        const updatedPermit: ExecutionPermitRecord = Object.freeze({
          ...existingPermit,
          status: nextStatus,
          state: nextState,
          ...(input.holdUncertain
            ? {
                uncertainReason: targetUncertainReason
              }
            : { releasedAt: nowWallMs })
        });

        return {
          commit: true,
          plan: {
            nextLedger: {
              ...ledger,
              permits: {
                ...ledger.permits,
                [permitId]: updatedPermit
              }
            },
            targetRootId: input.rootRunId,
            allowSettlementReserve: true,
            result: {
              alreadyReleased: false,
              state: nextState,
              queueId: existingPermit.queueId
            }
          }
        };
      }
    );

    if (!mutated.ok) {
      if (mutated.code === 'stale-execution-fence') {
        return {
          ok: false,
          reason: 'stale-execution-fence',
          message: mutated.message
        };
      }
      if (mutated.code === 'invalid-attempt-stage') {
        return {
          ok: false,
          reason: 'attempt-mismatch',
          message: mutated.message
        };
      }
      if (mutated.code === 'attempt-not-found') {
        return {
          ok: false,
          reason: 'permit-not-found',
          message: mutated.message
        };
      }
      return {
        ok: false,
        reason: 'ledger-error',
        message: mutated.message
      };
    }

    if (mutated.result.state === 'released' && !mutated.result.alreadyReleased) {
      this.onCapacityOrWaiterChanged?.(mutated.result.queueId);
    }

    return {
      ok: true,
      alreadyReleased: mutated.result.alreadyReleased,
      state: mutated.result.state,
      ledger: mutated.ledger
    };
  }
}
