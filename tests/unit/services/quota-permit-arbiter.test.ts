import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UNKNOWN_LOCAL_QUOTA_ID } from '../../../src/contracts/backend-availability';
import {
  type ExecutionFence,
  type QuotaObservationRecord,
  type RootControlState
} from '../../../src/contracts/control-ledger';
import type { Memento } from '../../../src/state/workspace-state';
import { ControlLedgerStore } from '../../../src/services/workflow-execution/control-ledger-store';
import {
  QuotaPermitArbiter,
  quotaIdSetsEqual,
  sortQuotaIds,
  validateQuotaPermit,
  validateQuotaWaiter
} from '../../../src/services/workflow-execution/quota-permit-arbiter';

function makeMemoryMemento(): Memento {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string, defaultValue?: T): T | undefined {
      return map.has(key) ? (map.get(key) as T) : defaultValue;
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) {
        map.delete(key);
      } else {
        map.set(key, structuredClone(value));
      }
    }
  };
}

function makeFence(overrides?: Partial<ExecutionFence>): ExecutionFence {
  return {
    primacyClaim: 'window-1:epoch-1',
    queueClaim: 'queue-claim-1',
    rootGeneration: 1,
    ...overrides
  };
}

function makeRoot(
  rootRunId: string,
  queueId = `queue:${rootRunId}`,
  fenceOverrides?: Partial<ExecutionFence>
): RootControlState {
  const fence = makeFence(fenceOverrides);
  return {
    version: 1,
    ledgerRunId: rootRunId,
    connectedRunId: `conn:${rootRunId}`,
    rootWorkflowId: 'wf-1',
    queueId,
    status: 'in-flight',
    linkState: 'active',
    fence,
    rootBudget: {
      version: 1,
      maxPhaseAttempts: 20
    },
    dispatchedAttempts: 0,
    settledMicrousd: 0,
    reservedMicrousd: 0,
    framesByKey: {
      'frame:main': {
        frameKey: 'frame:main',
        parentFrameKey: null,
        invocationId: 'frame:main',
        workflowId: 'wf-1',
        kind: 'candidate-block',
        nodeId: 'node-1',
        frameGeneration: fence.rootGeneration,
        status: 'in-flight',
        createdAt: 1_000,
        updatedAt: 1_000,
        dispatchedCount: 0,
        maxDispatches: 10
      }
    },
    attemptsById: {},
    createdAt: 1_000,
    updatedAt: 1_000
  };
}

function makeReadyObservation(
  quotaId: string,
  capacity = 1,
  observedAt = 1_000,
  hostEpoch = 'epoch-1'
): QuotaObservationRecord {
  return {
    quotaKey: quotaId,
    quotaId,
    backend: 'claude',
    status: 'ready',
    observedAt,
    capacity,
    checkAttempts: 1,
    hostEpoch
  };
}

describe('QuotaPermitArbiter unit tests (FR-R5-F29 / SPEC-07)', () => {
  let nowWallMs: number;
  let nowMonoMs: number;
  let store: ControlLedgerStore;

  beforeEach(() => {
    nowWallMs = 10_000;
    nowMonoMs = 1_000;
    store = new ControlLedgerStore(makeMemoryMemento());
  });

  afterEach(() => {
    // in-memory store cleanup
  });

  function createArbiter(
    onCapacityOrWaiterChanged?: (queueId?: string) => void
  ): QuotaPermitArbiter {
    return new QuotaPermitArbiter({
      ledgerStore: store,
      clock: {
        nowWallMs: () => nowWallMs,
        nowMonotonicMs: () => nowMonoMs,
        hostEpoch: 'epoch-1'
      },
      ...(onCapacityOrWaiterChanged !== undefined
        ? { onCapacityOrWaiterChanged }
        : {})
    });
  }

  async function seedSingleRootArbiter(): Promise<QuotaPermitArbiter> {
    await store.mutate({ targetRootId: 'root-1' }, ({ ledger }) => ({
      commit: true,
      plan: {
        nextLedger: {
          ...ledger,
          roots: { 'root-1': makeRoot('root-1', 'q-1') }
        },
        targetRootId: 'root-1',
        result: undefined
      }
    }));
    return createArbiter();
  }

  function makeValidWaiterInput(
    overrides?: Record<string, unknown>
  ): Record<string, unknown> {
    return {
      waiterId: 'w-1',
      rootRunId: 'root-1',
      queueId: 'q-1',
      invocationId: 'inv-1',
      generation: 1,
      sequence: 1,
      quotaIds: ['quota-a'],
      registeredAt: 1_000,
      ...overrides
    };
  }

  function makeValidPermitInput(
    overrides?: Record<string, unknown>
  ): Record<string, unknown> {
    return {
      permitId: 'permit:att-1',
      attemptId: 'att-1',
      rootRunId: 'root-1',
      queueId: 'q-1',
      quotaIds: ['quota-a'],
      executionFence: makeFence(),
      grantedAt: 1_000,
      state: 'held',
      ...overrides
    };
  }

  describe('closed-shape validation (D7)', () => {
    it('accepts a valid QuotaWaiter and normalizes quotaIds into UTF-8 order', () => {
      const valid = validateQuotaWaiter(
        makeValidWaiterInput({ quotaIds: ['quota-b', 'quota-a'] })
      );
      expect(valid.ok).toBe(true);
      if (valid.ok) {
        expect(valid.value.quotaIds).toEqual(['quota-a', 'quota-b']);
      }
    });

    it('rejects QuotaWaiter payloads containing unknown fields', () => {
      expect(
        validateQuotaWaiter(makeValidWaiterInput({ extraField: true })).ok
      ).toBe(false);
    });

    it('rejects QuotaWaiter payloads with duplicate quotaIds', () => {
      expect(
        validateQuotaWaiter(
          makeValidWaiterInput({ quotaIds: ['quota-a', 'quota-a'] })
        ).ok
      ).toBe(false);
    });

    it('rejects QuotaWaiter payloads with more than 4 quotaIds', () => {
      expect(
        validateQuotaWaiter(
          makeValidWaiterInput({ quotaIds: ['q1', 'q2', 'q3', 'q4', 'q5'] })
        ).ok
      ).toBe(false);
    });

    it('rejects QuotaWaiter payloads with sequence <= 0', () => {
      expect(
        validateQuotaWaiter(
          makeValidWaiterInput({ sequence: 0, quotaIds: ['q1'] })
        ).ok
      ).toBe(false);
    });

    it('accepts a valid QuotaPermit and normalizes quotaIds into UTF-8 order', () => {
      const valid = validateQuotaPermit(
        makeValidPermitInput({ quotaIds: ['quota-z', 'quota-a'] })
      );
      expect(valid.ok).toBe(true);
      if (valid.ok) {
        expect(valid.value.quotaIds).toEqual(['quota-a', 'quota-z']);
      }
    });

    it('rejects QuotaPermit payloads with invalid terminal state', () => {
      expect(
        validateQuotaPermit(makeValidPermitInput({ state: 'released' })).ok
      ).toBe(false);
    });

    it('rejects QuotaPermit payloads containing unknown fields', () => {
      expect(
        validateQuotaPermit(
          makeValidPermitInput({ state: 'uncertain', unexpected: 'field' })
        ).ok
      ).toBe(false);
    });

    it('sorts quotaIds by UTF-8 byte order and compares sets independent of input order', () => {
      expect(sortQuotaIds(['quota-b', 'quota-a', 'quota-1'])).toEqual([
        'quota-1',
        'quota-a',
        'quota-b'
      ]);
      expect(quotaIdSetsEqual(['quota-b', 'quota-a'], ['quota-a', 'quota-b'])).toBe(true);
      expect(quotaIdSetsEqual(['quota-a'], ['quota-a', 'quota-b'])).toBe(false);
    });
  });

  describe('monotonic sequence allocation, preservation, reselection, and overflow', () => {
    it('allocates sequence 1 once for a newly registered waiter selection', async () => {
      const arbiter = await seedSingleRootArbiter();

      const first = await arbiter.registerWaiter({
        rootRunId: 'root-1',
        queueId: 'q-1',
        invocationId: 'frame:main',
        frameKey: 'frame:main',
        generation: 1,
        quotaIds: ['quota-b', 'quota-a']
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.waiter.sequence).toBe(1);
      expect(first.preservedSequence).toBe(false);
    });

    it('preserves existing waiter sequence across polling updates with the same quota set in any order', async () => {
      const arbiter = await seedSingleRootArbiter();

      const first = await arbiter.registerWaiter({
        rootRunId: 'root-1',
        queueId: 'q-1',
        invocationId: 'frame:main',
        frameKey: 'frame:main',
        generation: 1,
        quotaIds: ['quota-b', 'quota-a']
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.waiter.sequence).toBe(1);

      nowWallMs += 500;
      const polled = await arbiter.registerWaiter({
        rootRunId: 'root-1',
        queueId: 'q-1',
        invocationId: 'frame:main',
        frameKey: 'frame:main',
        generation: 1,
        quotaIds: ['quota-a', 'quota-b']
      });
      expect(polled.ok).toBe(true);
      if (!polled.ok) return;
      expect(polled.waiter.sequence).toBe(1);
      expect(polled.preservedSequence).toBe(true);
    });

    it('preserves existing waiter sequence across pause and resume transitions', async () => {
      const arbiter = await seedSingleRootArbiter();

      const first = await arbiter.registerWaiter({
        rootRunId: 'root-1',
        queueId: 'q-1',
        invocationId: 'frame:main',
        frameKey: 'frame:main',
        generation: 1,
        quotaIds: ['quota-b', 'quota-a']
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;

      const paused = await arbiter.setWaiterPaused({
        rootRunId: 'root-1',
        invocationId: 'frame:main',
        paused: true
      });
      expect(paused?.sequence).toBe(1);
      expect(paused?.paused).toBe(true);

      const resumed = await arbiter.setWaiterPaused({
        rootRunId: 'root-1',
        invocationId: 'frame:main',
        paused: false
      });
      expect(resumed?.sequence).toBe(1);
      expect(resumed?.paused).toBe(false);
    });

    it('allocates a new monotonic sequence when a waiter reselects a different quota set', async () => {
      const arbiter = await seedSingleRootArbiter();

      const first = await arbiter.registerWaiter({
        rootRunId: 'root-1',
        queueId: 'q-1',
        invocationId: 'frame:main',
        frameKey: 'frame:main',
        generation: 1,
        quotaIds: ['quota-b', 'quota-a']
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.waiter.sequence).toBe(1);

      const reselected = await arbiter.registerWaiter({
        rootRunId: 'root-1',
        queueId: 'q-1',
        invocationId: 'frame:main',
        frameKey: 'frame:main',
        generation: 1,
        quotaIds: ['quota-c']
      });
      expect(reselected.ok).toBe(true);
      if (!reselected.ok) return;
      expect(reselected.waiter.sequence).toBe(2);
      expect(reselected.preservedSequence).toBe(false);
    });

    it('fails closed when nextWaitSequence reaches Number.MAX_SAFE_INTEGER', async () => {
      await store.mutate({ targetRootId: 'root-1' }, ({ ledger }) => ({
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            nextWaitSequence: Number.MAX_SAFE_INTEGER,
            roots: { 'root-1': makeRoot('root-1', 'q-1') }
          },
          targetRootId: 'root-1',
          result: undefined
        }
      }));

      const arbiter = new QuotaPermitArbiter({
        ledgerStore: store,
        clock: {
          nowWallMs: () => nowWallMs,
          nowMonotonicMs: () => nowMonoMs,
          hostEpoch: 'epoch-1'
        }
      });

      const res = await arbiter.registerWaiter({
        rootRunId: 'root-1',
        queueId: 'q-1',
        invocationId: 'frame:main',
        generation: 1,
        quotaIds: ['quota-a']
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('sequence-overflow');
      }
    });
  });

  describe('all-or-none multi-quota reservation and non-blocking skip semantics', () => {
    it('prevents hold-and-wait deadlock under reverse quota order and lets an independent quota proceed', async () => {
      await store.mutate({ targetRootId: 'root-1' }, ({ ledger }) => ({
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            roots: {
              'root-1': makeRoot('root-1', 'q-1'),
              'root-2': makeRoot('root-2', 'q-2'),
              'root-3': makeRoot('root-3', 'q-3')
            },
            quotaObservations: {
              'quota-a': makeReadyObservation('quota-a', 1, nowWallMs, 'epoch-1'),
              'quota-b': makeReadyObservation('quota-b', 1, nowWallMs, 'epoch-1'),
              'quota-c': makeReadyObservation('quota-c', 1, nowWallMs, 'epoch-1')
            },
            permits: {
              // quota-b is currently held by an external active permit
              'permit:active-b': {
                permitId: 'permit:active-b',
                attemptId: 'active-b',
                ledgerRunId: 'root-1',
                rootRunId: 'root-1',
                connectedRunId: 'conn:root-1',
                queueId: 'q-ext',
                quotaKeys: ['quota-b'],
                quotaIds: ['quota-b'],
                executionFence: makeFence(),
                status: 'active',
                state: 'held',
                grantedAt: nowWallMs
              }
            }
          },
          targetRootId: 'root-1',
          result: undefined
        }
      }));

      const arbiter = new QuotaPermitArbiter({
        ledgerStore: store,
        clock: {
          nowWallMs: () => nowWallMs,
          nowMonotonicMs: () => nowMonoMs,
          hostEpoch: 'epoch-1'
        }
      });

      // Waiter 1 (seq 1) requests [quota-b, quota-a] -> quota-b is full, so it must NOT hold quota-a!
      const w1 = await arbiter.registerWaiter({
        rootRunId: 'root-1',
        queueId: 'q-1',
        invocationId: 'frame:main',
        frameKey: 'frame:main',
        generation: 1,
        quotaIds: ['quota-b', 'quota-a']
      });
      // Waiter 2 (seq 2) requests [quota-a] -> because Waiter 1 could not acquire all of [quota-a, quota-b], Waiter 1 holds NO partial lock on quota-a, so Waiter 2 CAN acquire quota-a!
      const w2 = await arbiter.registerWaiter({
        rootRunId: 'root-2',
        queueId: 'q-2',
        invocationId: 'frame:main',
        frameKey: 'frame:main',
        generation: 1,
        quotaIds: ['quota-a']
      });
      // Waiter 3 (seq 3) requests [quota-c] -> completely independent quota
      const w3 = await arbiter.registerWaiter({
        rootRunId: 'root-3',
        queueId: 'q-3',
        invocationId: 'frame:main',
        frameKey: 'frame:main',
        generation: 1,
        quotaIds: ['quota-c']
      });

      expect(w1.ok && w2.ok && w3.ok).toBe(true);
      if (!w1.ok || !w2.ok || !w3.ok) return;

      const grant1 = arbiter.preparePermitGrant({
        waiterId: w1.waiter.waiterId,
        attemptId: 'att-1'
      });
      expect(grant1.ok).toBe(false);
      if (!grant1.ok) {
        expect(grant1.reason).toBe('quota-capacity-exhausted');
      }

      const grant2 = arbiter.preparePermitGrant({
        waiterId: w2.waiter.waiterId,
        attemptId: 'att-2'
      });
      expect(grant2.ok).toBe(true);
      if (grant2.ok) {
        expect(grant2.proposal.sortedQuotaIds).toEqual(['quota-a']);
      }

      const grant3 = arbiter.preparePermitGrant({
        waiterId: w3.waiter.waiterId,
        attemptId: 'att-3'
      });
      expect(grant3.ok).toBe(true);
    });
  });

  describe('unknown-local-quota capacity 1 with occurrence-scoped readiness', () => {
    it('shares capacity 1 on unknown-local-quota while keeping readiness isolated per unknown/<candidateOccurrenceId>', async () => {
      await store.mutate({ targetRootId: 'root-1' }, ({ ledger }) => ({
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            roots: {
              'root-1': makeRoot('root-1', 'q-1'),
              'root-2': makeRoot('root-2', 'q-2')
            },
            quotaObservations: {
              'unknown/occ-1': makeReadyObservation(
                'unknown/occ-1',
                4, // even if observation says 4, unknown-local-quota clamps to 1
                nowWallMs,
                'epoch-1'
              )
              // 'unknown/occ-2' has no fresh-ready observation
            }
          },
          targetRootId: 'root-1',
          result: undefined
        }
      }));

      const arbiter = new QuotaPermitArbiter({
        ledgerStore: store,
        clock: {
          nowWallMs: () => nowWallMs,
          nowMonotonicMs: () => nowMonoMs,
          hostEpoch: 'epoch-1'
        }
      });

      const w1 = await arbiter.registerWaiter({
        rootRunId: 'root-1',
        queueId: 'q-1',
        invocationId: 'frame:main',
        frameKey: 'frame:main',
        candidateOccurrenceId: 'occ-1',
        generation: 1,
        quotaIds: [UNKNOWN_LOCAL_QUOTA_ID]
      });
      const w2 = await arbiter.registerWaiter({
        rootRunId: 'root-2',
        queueId: 'q-2',
        invocationId: 'frame:main',
        frameKey: 'frame:main',
        candidateOccurrenceId: 'occ-2',
        generation: 1,
        quotaIds: [UNKNOWN_LOCAL_QUOTA_ID]
      });
      expect(w1.ok && w2.ok).toBe(true);
      if (!w1.ok || !w2.ok) return;

      // Without trial flag, w1 is admissible (unknown/occ-1 is ready), while w2 is not-ready (unknown/occ-2 is unknown)
      const view = arbiter.buildEligibleHeadView();
      const e1 = view.entries.find((e) => e.waiter.waiterId === w1.waiter.waiterId);
      const e2 = view.entries.find((e) => e.waiter.waiterId === w2.waiter.waiterId);
      expect(e1?.admissible).toBe(true);
      expect(e2?.admissible).toBe(false);
      expect(e2?.skipReason).toBe('not-ready');

      // Even if w2 is granted an unverified trial flag, w1 (lower sequence) claims the single unknown-local-quota slot (capacity 1)
      const grant2 = arbiter.preparePermitGrant({
        waiterId: w2.waiter.waiterId,
        attemptId: 'att-2',
        allowUnverifiedTrialByWaiterId: {
          [w2.waiter.waiterId]: true
        }
      });
      expect(grant2.ok).toBe(false);
      if (!grant2.ok) {
        expect(grant2.reason).toBe('preempted-by-older-waiter');
      }
    });
  });

  describe('capacity downgrade and fenced release semantics', () => {
    it('blocks new grants when capacity is downgraded from 2 to 1 while 2 permits are held, without terminating running attempts', async () => {
      await store.mutate({ targetRootId: 'root-1' }, ({ ledger }) => ({
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            roots: {
              'root-1': makeRoot('root-1', 'q-1'),
              'root-2': makeRoot('root-2', 'q-2'),
              'root-3': makeRoot('root-3', 'q-3')
            },
            quotaObservations: {
              'quota-shared': makeReadyObservation(
                'quota-shared',
                1, // downgraded from 2 to 1
                nowWallMs,
                'epoch-1'
              )
            },
            permits: {
              'permit:att-1': {
                permitId: 'permit:att-1',
                attemptId: 'att-1',
                ledgerRunId: 'root-1',
                rootRunId: 'root-1',
                connectedRunId: 'conn:root-1',
                queueId: 'q-1',
                quotaKeys: ['quota-shared'],
                quotaIds: ['quota-shared'],
                executionFence: makeFence(),
                status: 'active',
                state: 'held',
                grantedAt: nowWallMs
              },
              'permit:att-2': {
                permitId: 'permit:att-2',
                attemptId: 'att-2',
                ledgerRunId: 'root-2',
                rootRunId: 'root-2',
                connectedRunId: 'conn:root-2',
                queueId: 'q-2',
                quotaKeys: ['quota-shared'],
                quotaIds: ['quota-shared'],
                executionFence: makeFence(),
                status: 'active',
                state: 'held',
                grantedAt: nowWallMs
              }
            }
          },
          targetRootId: 'root-1',
          result: undefined
        }
      }));

      const arbiter = new QuotaPermitArbiter({
        ledgerStore: store,
        clock: {
          nowWallMs: () => nowWallMs,
          nowMonotonicMs: () => nowMonoMs,
          hostEpoch: 'epoch-1'
        }
      });

      const holdings = arbiter.getQuotaHoldingsSummary();
      const sharedHoldings = Object.entries(holdings).find(([k]) => k === 'quota-shared')?.[1];
      expect(sharedHoldings?.heldCount).toBe(2);
      expect(sharedHoldings?.capacity).toBe(1);

      const w3 = await arbiter.registerWaiter({
        rootRunId: 'root-3',
        queueId: 'q-3',
        invocationId: 'frame:main',
        frameKey: 'frame:main',
        generation: 1,
        quotaIds: ['quota-shared']
      });
      expect(w3.ok).toBe(true);
      if (!w3.ok) return;

      const grant3 = arbiter.preparePermitGrant({
        waiterId: w3.waiter.waiterId,
        attemptId: 'att-3'
      });
      expect(grant3.ok).toBe(false);
      if (!grant3.ok) {
        expect(grant3.reason).toBe('quota-capacity-exhausted');
      }
    });

    async function seedHeldPermitAfterGenerationAdvance(): Promise<{
      readonly arbiter: QuotaPermitArbiter;
      getNotifiedQueueId: () => string | undefined;
      resetNotifiedQueueId: () => void;
    }> {
      // Root generation advanced from 1 to 2 due to pause/cancel while att-1 was running
      const root = makeRoot('root-1', 'q-1', {
        primacyClaim: 'window-1:epoch-1',
        queueClaim: 'queue-claim-1',
        rootGeneration: 2
      });
      await store.mutate({ targetRootId: 'root-1' }, ({ ledger }) => ({
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            roots: { 'root-1': root },
            permits: {
              'permit:att-1': {
                permitId: 'permit:att-1',
                attemptId: 'att-1',
                ledgerRunId: 'root-1',
                rootRunId: 'root-1',
                connectedRunId: 'conn:root-1',
                queueId: 'q-1',
                quotaKeys: ['quota-a'],
                quotaIds: ['quota-a'],
                executionFence: makeFence({
                  primacyClaim: 'window-1:epoch-1',
                  queueClaim: 'queue-claim-1',
                  rootGeneration: 1
                }),
                status: 'active',
                state: 'held',
                grantedAt: nowWallMs
              }
            }
          },
          targetRootId: 'root-1',
          result: undefined
        }
      }));

      let notifiedQueueId: string | undefined;
      const arbiter = createArbiter((qId) => {
        notifiedQueueId = qId;
      });
      return {
        arbiter,
        getNotifiedQueueId: () => notifiedQueueId,
        resetNotifiedQueueId: () => {
          notifiedQueueId = undefined;
        }
      };
    }

    it('rejects permit release when ownership primacyClaim is stale', async () => {
      const { arbiter, getNotifiedQueueId } =
        await seedHeldPermitAfterGenerationAdvance();

      const staleClaim = await arbiter.releasePermit({
        attemptId: 'att-1',
        rootRunId: 'root-1',
        fence: makeFence({
          primacyClaim: 'stale-window:epoch-0',
          queueClaim: 'queue-claim-1'
        })
      });
      expect(staleClaim.ok).toBe(false);
      if (!staleClaim.ok) {
        expect(staleClaim.reason).toBe('stale-execution-fence');
      }
      expect(getNotifiedQueueId()).toBeUndefined();
    });

    it('rejects permit release when attemptId does not match the held permit', async () => {
      const { arbiter, getNotifiedQueueId } =
        await seedHeldPermitAfterGenerationAdvance();

      const wrongAttempt = await arbiter.releasePermit({
        permitId: 'permit:att-1',
        attemptId: 'att-other',
        rootRunId: 'root-1',
        fence: makeFence()
      });
      expect(wrongAttempt.ok).toBe(false);
      if (!wrongAttempt.ok) {
        expect(wrongAttempt.reason).toBe('attempt-mismatch');
      }
      expect(getNotifiedQueueId()).toBeUndefined();
    });

    it('allows current owner to release a held permit using its original attempt generation after rootGeneration advances', async () => {
      const { arbiter, getNotifiedQueueId } =
        await seedHeldPermitAfterGenerationAdvance();

      const validRelease = await arbiter.releasePermit({
        attemptId: 'att-1',
        rootRunId: 'root-1',
        fence: makeFence({
          primacyClaim: 'window-1:epoch-1',
          queueClaim: 'queue-claim-1',
          rootGeneration: 1
        })
      });
      expect(validRelease.ok).toBe(true);
      if (validRelease.ok) {
        expect(validRelease.alreadyReleased).toBe(false);
        expect(validRelease.state).toBe('released');
      }
      expect(getNotifiedQueueId()).toBe('q-1');
    });

    it('treats duplicate permit release as idempotent without re-notifying waiters', async () => {
      const { arbiter, getNotifiedQueueId, resetNotifiedQueueId } =
        await seedHeldPermitAfterGenerationAdvance();

      const initialRelease = await arbiter.releasePermit({
        attemptId: 'att-1',
        rootRunId: 'root-1',
        fence: makeFence({
          primacyClaim: 'window-1:epoch-1',
          queueClaim: 'queue-claim-1',
          rootGeneration: 1
        })
      });
      expect(initialRelease.ok).toBe(true);

      resetNotifiedQueueId();
      const duplicateRelease = await arbiter.releasePermit({
        attemptId: 'att-1',
        rootRunId: 'root-1',
        fence: makeFence()
      });
      expect(duplicateRelease.ok).toBe(true);
      if (duplicateRelease.ok) {
        expect(duplicateRelease.alreadyReleased).toBe(true);
      }
      expect(getNotifiedQueueId()).toBeUndefined();
    });
  });

  describe('Feature 351 (S03 — B01-1..B01-6) arbiter hygiene regressions', () => {
    it('B01-1: rejects mistyped paused and empty optional IDs, and falls back blank frameKey to invocationId', async () => {
      expect(
        validateQuotaWaiter({
          waiterId: 'w-bad-paused',
          rootRunId: 'r-1',
          queueId: 'q-1',
          invocationId: 'inv-1',
          generation: 1,
          sequence: 1,
          quotaIds: ['claude/default'],
          registeredAt: 100,
          paused: 'yes'
        }).ok
      ).toBe(false);

      for (const field of ['frameKey', 'nodeId', 'candidateId', 'candidateOccurrenceId'] as const) {
        expect(
          validateQuotaWaiter({
            waiterId: `w-empty-${field}`,
            rootRunId: 'r-1',
            queueId: 'q-1',
            invocationId: 'inv-1',
            generation: 1,
            sequence: 1,
            quotaIds: ['claude/default'],
            registeredAt: 100,
            [field]: '   '
          }).ok
        ).toBe(false);
      }

      // Legacy/corrupt persisted waiter with empty frameKey must still resolve frame via invocationId
      const rootPaused = makeRoot('root-blank-fk', 'q-blank');
      const pausedFrame = { ...rootPaused.framesByKey['frame:main']!, status: 'paused' as const };
      await store.mutate({}, ({ ledger }) => ({
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            roots: {
              ...ledger.roots,
              'root-blank-fk': { ...rootPaused, framesByKey: { 'frame:main': pausedFrame } }
            },
            waiters: [
              {
                waiterId: 'w-blank-fk',
                waitSequence: 1,
                sequence: 1,
                ledgerRunId: 'root-blank-fk',
                rootRunId: 'root-blank-fk',
                connectedRunId: 'conn:root-blank-fk',
                queueId: 'q-blank',
                frameKey: '   ',
                invocationId: 'frame:main',
                generation: 1,
                nodeId: 'node-1',
                quotaKeys: ['claude/default'],
                quotaIds: ['claude/default'],
                status: 'waiting',
                enqueuedAt: 100,
                registeredAt: 100,
                updatedAt: 100
              }
            ]
          },
          result: undefined
        }
      }));
      const arbiter = createArbiter();
      const view = arbiter.buildEligibleHeadView();
      expect(view.entries[0]?.admissible).toBe(false);
      expect(view.entries[0]?.skipReason).toBe('paused');
    });

    it('B01-2: co-sorts observationIds alongside quotaIds and rejects duplicate observationIds', async () => {
      const res = validateQuotaWaiter({
        waiterId: 'w-cosort',
        rootRunId: 'r-1',
        queueId: 'q-1',
        invocationId: 'inv-1',
        generation: 1,
        sequence: 1,
        quotaIds: ['quota:z', 'quota:a'],
        observationIds: ['obs:z', 'obs:a'],
        registeredAt: 100
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value.quotaIds).toEqual(['quota:a', 'quota:z']);
        expect(res.value.observationIds).toEqual(['obs:a', 'obs:z']);
      }

      const dup = validateQuotaWaiter({
        waiterId: 'w-dup-obs',
        rootRunId: 'r-1',
        queueId: 'q-1',
        invocationId: 'inv-1',
        generation: 1,
        sequence: 1,
        quotaIds: ['quota:a', 'quota:b'],
        observationIds: ['obs:same', 'obs:same'],
        registeredAt: 100
      });
      expect(dup.ok).toBe(false);
    });

    it('B01-3: excludes defunct (orphaned, terminal, stale-generation) waiters from blocking queue head', async () => {
      const rootAlive = makeRoot('root-alive', 'q-shared');
      const rootCanceled = { ...makeRoot('root-canceled', 'q-shared'), status: 'canceled' as const };
      await store.mutate({}, ({ ledger }) => ({
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            roots: {
              ...ledger.roots,
              'root-canceled': rootCanceled,
              'root-alive': rootAlive
            },
            quotaObservations: {
              'quota:a': makeReadyObservation('quota:a', 1, nowWallMs)
            },
            waiters: [
              {
                waiterId: 'w-defunct-orphan',
                waitSequence: 1,
                sequence: 1,
                ledgerRunId: 'root-missing',
                rootRunId: 'root-missing',
                connectedRunId: 'conn:missing',
                queueId: 'q-shared',
                frameKey: 'frame:main',
                invocationId: 'frame:main',
                generation: 1,
                nodeId: 'n1',
                quotaKeys: ['quota:a'],
                quotaIds: ['quota:a'],
                status: 'waiting',
                enqueuedAt: 100,
                registeredAt: 100,
                updatedAt: 100
              },
              {
                waiterId: 'w-defunct-canceled',
                waitSequence: 2,
                sequence: 2,
                ledgerRunId: 'root-canceled',
                rootRunId: 'root-canceled',
                connectedRunId: 'conn:root-canceled',
                queueId: 'q-shared',
                frameKey: 'frame:main',
                invocationId: 'frame:main',
                generation: 1,
                nodeId: 'n1',
                quotaKeys: ['quota:a'],
                quotaIds: ['quota:a'],
                status: 'waiting',
                enqueuedAt: 101,
                registeredAt: 101,
                updatedAt: 101
              },
              {
                waiterId: 'w-live',
                waitSequence: 3,
                sequence: 3,
                ledgerRunId: 'root-alive',
                rootRunId: 'root-alive',
                connectedRunId: 'conn:root-alive',
                queueId: 'q-shared',
                frameKey: 'frame:main',
                invocationId: 'frame:main',
                generation: 1,
                nodeId: 'n1',
                quotaKeys: ['quota:a'],
                quotaIds: ['quota:a'],
                status: 'waiting',
                enqueuedAt: 102,
                registeredAt: 102,
                updatedAt: 102
              }
            ]
          },
          result: undefined
        }
      }));

      const arbiter = createArbiter();
      const proposal = arbiter.preparePermitGrant({
        waiterId: 'w-live',
        attemptId: 'att-live'
      });
      expect(proposal.ok).toBe(true);
    });

    it('B01-4: attributes quota-capacity-exhausted vs preempted-by-older-waiter per blocking quota', async () => {
      const root1 = makeRoot('r-1', 'q-1');
      const root2 = makeRoot('r-2', 'q-2');
      await store.mutate({}, ({ ledger }) => ({
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            roots: { 'r-1': root1, 'r-2': root2 },
            quotaObservations: {
              'quota:a': makeReadyObservation('quota:a', 2, nowWallMs),
              'quota:b': makeReadyObservation('quota:b', 1, nowWallMs)
            },
            permits: {
              'permit:existing-b': {
                permitId: 'permit:existing-b',
                attemptId: 'att-existing-b',
                ledgerRunId: 'r-other',
                rootRunId: 'r-other',
                connectedRunId: 'conn:other',
                queueId: 'q-other',
                quotaKeys: ['quota:b'],
                quotaIds: ['quota:b'],
                status: 'active',
                state: 'held',
                grantedAt: nowWallMs - 100
              }
            }
          },
          result: undefined
        }
      }));

      const arbiter = createArbiter();
      // Older waiter r-1 needs quota:a (capacity 2 -> 1 slot left after r-1 takes 1).
      await arbiter.registerWaiter({
        waiterId: 'w-1',
        rootRunId: 'r-1',
        queueId: 'q-1',
        invocationId: 'frame:main',
        generation: 1,
        quotaIds: ['quota:a']
      });
      // Younger waiter r-2 needs [quota:a, quota:b]: quota:a STILL has capacity, only quota:b is exhausted by an already-held permit (NOT by w-1!).
      await arbiter.registerWaiter({
        waiterId: 'w-2',
        rootRunId: 'r-2',
        queueId: 'q-2',
        invocationId: 'frame:main',
        generation: 1,
        quotaIds: ['quota:a', 'quota:b']
      });
      const res = arbiter.preparePermitGrant({ waiterId: 'w-2', attemptId: 'att-2' });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('quota-capacity-exhausted');
      }
    });

    it('B01-5: pre-validates registerWaiter inputs and maps ledger mutation failures to ledger-error', async () => {
      const arbiter = createArbiter();
      const badInput = await arbiter.registerWaiter({
        rootRunId: 'r-1',
        queueId: 'q-1',
        invocationId: 'inv-1',
        frameKey: '   ',
        generation: 1,
        quotaIds: ['quota:a']
      });
      expect(badInput.ok).toBe(false);
      if (!badInput.ok) {
        expect(badInput.reason).toBe('invalid-quota-waiter');
      }

      // Corrupt ledger version -> must report 'ledger-error', never 'invalid-quota-waiter'
      const corruptMemento = makeMemoryMemento();
      await corruptMemento.update('schegent.controlLedger', { version: 999, roots: {} });
      const corruptArbiter = new QuotaPermitArbiter({
        ledgerStore: new ControlLedgerStore(corruptMemento),
        clock: {
          nowWallMs: () => nowWallMs,
          nowMonotonicMs: () => nowMonoMs,
          hostEpoch: 'epoch-1'
        }
      });
      const corruptRes = await corruptArbiter.registerWaiter({
        rootRunId: 'r-1',
        queueId: 'q-1',
        invocationId: 'inv-1',
        generation: 1,
        quotaIds: ['quota:a']
      });
      expect(corruptRes.ok).toBe(false);
      if (!corruptRes.ok) {
        expect(corruptRes.reason).toBe('ledger-error');
      }
    });

    it('B01-6: preserves ControlLedger.revision on no-op setWaiterPaused/releasePermit and uses resolveQuotaCapacity consistently', async () => {
      const root1 = makeRoot('r-b016', 'q-b016');
      await store.mutate({}, ({ ledger }) => ({
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            roots: { 'r-b016': root1 },
            quotaObservations: {
              'obs:custom-key': {
                ...makeReadyObservation('quota:cap2', 1, nowWallMs),
                quotaKey: 'obs:custom-key',
                observationId: 'quota:cap2',
                quotaId: 'quota:cap2'
              }
            }
          },
          result: undefined
        }
      }));

      const arbiter = new QuotaPermitArbiter({
        ledgerStore: store,
        clock: {
          nowWallMs: () => nowWallMs,
          nowMonotonicMs: () => nowMonoMs,
          hostEpoch: 'epoch-1'
        },
        resolveQuotaCapacity: (qId) => (qId === 'quota:cap2' ? 2 : 1)
      });
      await arbiter.registerWaiter({
        waiterId: 'w-b016',
        rootRunId: 'r-b016',
        queueId: 'q-b016',
        invocationId: 'frame:main',
        generation: 1,
        quotaIds: ['quota:cap2'],
        observationIds: ['obs:custom-key']
      });

      const grant = arbiter.preparePermitGrant({ waiterId: 'w-b016', attemptId: 'att-b016' });
      expect(grant.ok).toBe(true);
      if (grant.ok) {
        expect(grant.proposal.capacitiesByQuotaId['quota:cap2']).toBe(2);
      }

      // No-op setWaiterPaused (missing waiter and already-paused waiter) must NOT bump revision
      const revBeforeMissing = (store.read() as { ok: true; ledger: { revision: number } }).ledger.revision;
      await arbiter.setWaiterPaused({ rootRunId: 'r-b016', invocationId: 'inv-missing', paused: true });
      const revAfterMissing = (store.read() as { ok: true; ledger: { revision: number } }).ledger.revision;
      expect(revAfterMissing).toBe(revBeforeMissing);

      await arbiter.setWaiterPaused({ rootRunId: 'r-b016', invocationId: 'frame:main', paused: true });
      const revAfterFirstPause = (store.read() as { ok: true; ledger: { revision: number } }).ledger.revision;
      await arbiter.setWaiterPaused({ rootRunId: 'r-b016', invocationId: 'frame:main', paused: true });
      const revAfterSecondPause = (store.read() as { ok: true; ledger: { revision: number } }).ledger.revision;
      expect(revAfterSecondPause).toBe(revAfterFirstPause);

      // No-op duplicate releasePermit must NOT bump revision
      await store.mutate({}, ({ ledger }) => ({
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            permits: {
              ...ledger.permits,
              'permit:att-b016-rel': {
                permitId: 'permit:att-b016-rel',
                attemptId: 'att-b016-rel',
                ledgerRunId: 'r-b016',
                rootRunId: 'r-b016',
                connectedRunId: 'conn:r-b016',
                queueId: 'q-b016',
                quotaKeys: ['quota:cap2'],
                quotaIds: ['quota:cap2'],
                executionFence: makeFence(),
                status: 'active',
                state: 'held',
                grantedAt: nowWallMs
              }
            }
          },
          result: undefined
        }
      }));
      await arbiter.releasePermit({ attemptId: 'att-b016-rel', rootRunId: 'r-b016', fence: makeFence() });
      const revAfterRelease1 = (store.read() as { ok: true; ledger: { revision: number } }).ledger.revision;
      const dupRel = await arbiter.releasePermit({ attemptId: 'att-b016-rel', rootRunId: 'r-b016', fence: makeFence() });
      expect(dupRel.ok && dupRel.alreadyReleased).toBe(true);
      const revAfterRelease2 = (store.read() as { ok: true; ledger: { revision: number } }).ledger.revision;
      expect(revAfterRelease2).toBe(revAfterRelease1);

      // Post-Wave-7 B01: unchanged registerWaiter must be a no-op (no revision bump or callback).
      let capacityNotified = 0;
      const arbiterNoop = new QuotaPermitArbiter({
        ledgerStore: store,
        clock: { nowWallMs: () => nowWallMs, nowMonotonicMs: () => 500, hostEpoch: 'epoch-1' },
        onCapacityOrWaiterChanged: () => {
          capacityNotified += 1;
        }
      });
      await arbiterNoop.setWaiterPaused({ rootRunId: 'r-b016', invocationId: 'frame:main', paused: false });
      const revBeforeDupReg = (store.read() as { ok: true; ledger: { revision: number } }).ledger.revision;
      const countBeforeDupReg = capacityNotified;
      await arbiterNoop.registerWaiter({
        waiterId: 'w-b016',
        rootRunId: 'r-b016',
        queueId: 'q-b016',
        invocationId: 'frame:main',
        frameKey: 'frame:main',
        generation: 1,
        quotaIds: ['quota:cap2'],
        observationIds: ['obs:custom-key']
      });
      const revAfterDupReg = (store.read() as { ok: true; ledger: { revision: number } }).ledger.revision;
      expect(revAfterDupReg).toBe(revBeforeDupReg);
      expect(capacityNotified).toBe(countBeforeDupReg);

      // Idempotent holdUncertain releasePermit with matching reason must NOT bump revision.
      await store.mutate({}, ({ ledger }) => ({
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            permits: {
              ...ledger.permits,
              'permit:att-b016-unc': {
                permitId: 'permit:att-b016-unc',
                attemptId: 'att-b016-unc',
                ledgerRunId: 'r-b016',
                rootRunId: 'r-b016',
                connectedRunId: 'conn:r-b016',
                queueId: 'q-b016',
                quotaKeys: ['quota:cap2'],
                quotaIds: ['quota:cap2'],
                executionFence: makeFence(),
                status: 'active',
                state: 'held',
                grantedAt: nowWallMs
              }
            }
          },
          result: undefined
        }
      }));
      await arbiterNoop.releasePermit({
        attemptId: 'att-b016-unc',
        rootRunId: 'r-b016',
        fence: makeFence(),
        holdUncertain: true,
        uncertainReason: 'recovery-uncertain-effect'
      });
      const revAfterUnc1 = (store.read() as { ok: true; ledger: { revision: number } }).ledger.revision;
      await arbiterNoop.releasePermit({
        attemptId: 'att-b016-unc',
        rootRunId: 'r-b016',
        fence: makeFence(),
        holdUncertain: true,
        uncertainReason: 'recovery-uncertain-effect'
      });
      const revAfterUnc2 = (store.read() as { ok: true; ledger: { revision: number } }).ledger.revision;
      expect(revAfterUnc2).toBe(revAfterUnc1);
    });
  });
});
