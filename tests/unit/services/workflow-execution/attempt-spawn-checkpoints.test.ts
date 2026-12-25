// Round 10 M053 — unit safety net for every refusal exit of `withAttemptSpawnCheckpoints`
// (before entry, `onBeforeSpawn`, and `onAfterSpawn`), asserting both error code and `postSpawn`.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CONTROL_LEDGER_VERSION,
  type ControlAttemptRecord,
  type ExecutionFence,
  type RootControlState
} from '../../../../src/contracts/control-ledger';
import type { FeatureRequest } from '../../../../src/queue/feature-request';
import { policyRequestFields } from '../../../../src/runner/spawn-env';
import {
  AttemptSpawnFenceError,
  handleAttemptSpawnFenceLoss,
  isAttemptSpawnFenceLoss,
  withAttemptSpawnCheckpoints
} from '../../../../src/services/workflow-execution/attempt-spawn-checkpoints';
import {
  registerProductionWorkflowComposition,
  unregisterProductionWorkflowComposition,
  type ProductionWorkflowComposition
} from '../../../../src/services/workflow-execution/production-workflow-composition';

const FENCE: ExecutionFence = {
  primacyClaim: 'primacy-1',
  queueClaim: 'queue-1',
  rootGeneration: 1
};

function makeAttempt(stage: ControlAttemptRecord['stage'] = 'pending-dispatch'): ControlAttemptRecord {
  return {
    attemptId: 'att-1',
    ledgerRunId: 'root-1',
    connectedRunId: 'root-1',
    queueId: 'q-1',
    invocationId: 'inv-1',
    frameKey: 'inv-1',
    nodeId: 'n1',
    attemptIndex: 1,
    backend: 'claude',
    stage,
    reservedMicrousd: 0,
    hasSideEffects: true,
    committedAt: 1000,
    fence: FENCE
  };
}

function makeRoot(overrides: Partial<RootControlState> = {}): RootControlState {
  return {
    version: CONTROL_LEDGER_VERSION,
    ledgerRunId: 'root-1',
    connectedRunId: 'root-1',
    rootWorkflowId: 'wf-1',
    queueId: 'q-1',
    linkState: 'active',
    status: 'in-flight',
    fence: FENCE,
    rootBudget: { version: 1, maxPhaseAttempts: 5 },
    dispatchedAttempts: 1,
    reservedMicrousd: 0,
    settledMicrousd: 0,
    createdAt: 1000,
    updatedAt: 1000,
    framesByKey: {},
    attemptsById: { 'att-1': makeAttempt('pending-dispatch') },
    ...overrides
  };
}

interface MockHarness {
  readonly store: {
    getConnectedRun: () => null;
    canCommitConnectedRun: () => Promise<boolean>;
    markRunClaimLost: ReturnType<typeof vi.fn>;
  };
  readonly queue: {
    findById: () => FeatureRequest | null;
    queueIdForTask: () => string;
  };
  readonly run: { readonly id: string; readonly featureId: string };
  currentRoot: RootControlState | null;
  liveFenceOk: boolean;
  canCommit: boolean;
  recordSpawnIntentResult: { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string };
  recordAttemptStartedResult: { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string };
  readonly recordSpawnIntentSpy: ReturnType<typeof vi.fn>;
  readonly recordAttemptStartedSpy: ReturnType<typeof vi.fn>;
  readonly verifyLiveFenceSpy: ReturnType<typeof vi.fn>;
  readonly cleanup: () => void;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

function createHarness(options: { readonly register?: boolean } = {}): MockHarness {
  const harness: MockHarness = {
    currentRoot: makeRoot(),
    liveFenceOk: true,
    canCommit: true,
    recordSpawnIntentResult: { ok: true },
    recordAttemptStartedResult: { ok: true },
    recordSpawnIntentSpy: vi.fn(async () => harness.recordSpawnIntentResult),
    recordAttemptStartedSpy: vi.fn(async () => harness.recordAttemptStartedResult),
    verifyLiveFenceSpy: vi.fn(async () => harness.liveFenceOk),
    store: {
      getConnectedRun: () => null,
      canCommitConnectedRun: async () => harness.canCommit,
      markRunClaimLost: vi.fn()
    },
    queue: {
      findById: () =>
        ({
          id: 'task-1',
          workflowOccurrence: {
            rootRunId: 'root-1',
            invocationId: 'inv-1',
            nodeId: 'n1',
            attemptId: 'att-1',
            attemptIndex: 1
          }
        }) as unknown as FeatureRequest,
      queueIdForTask: () => 'q-1'
    },
    run: { id: 'run-1', featureId: 'task-1' },
    cleanup: () => {
      unregisterProductionWorkflowComposition(harness.store);
    }
  };

  if (options.register !== false) {
    const fakeComposition = {
      ledgerStore: {
        getRoot: () => harness.currentRoot
      },
      verifyLiveFence: harness.verifyLiveFenceSpy,
      controlAdmission: {
        recordSpawnIntent: harness.recordSpawnIntentSpy,
        recordAttemptStarted: harness.recordAttemptStartedSpy
      },
      dispose: () => undefined
    } as unknown as ProductionWorkflowComposition;
    registerProductionWorkflowComposition(harness.store, fakeComposition);
    cleanups.push(harness.cleanup);
  }

  return harness;
}

async function expectFenceError(
  promise: Promise<unknown>,
  expectedCode: string,
  expectedPostSpawn: boolean
): Promise<void> {
  try {
    await promise;
    expect.fail(`Expected AttemptSpawnFenceError(${expectedCode}), but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(AttemptSpawnFenceError);
    const fenceErr = err as AttemptSpawnFenceError;
    expect(fenceErr.code).toBe(expectedCode);
    expect(fenceErr.postSpawn).toBe(expectedPostSpawn);
  }
}

describe('Round 10 M053 — attempt-spawn-checkpoints refusal safety net', () => {
  it('passes through directly when the queued task has no workflowOccurrence', async () => {
    const h = createHarness({ register: false });
    const result = await withAttemptSpawnCheckpoints(
      {
        store: h.store,
        queue: { findById: () => null },
        run: h.run
      },
      async () => 'direct-ok'
    );
    expect(result).toBe('direct-ok');
  });

  describe('pre-entry refusals (postSpawn = false)', () => {
    it('refuses when production workflow composition is unregistered', async () => {
      const h = createHarness({ register: false });
      await expectFenceError(
        withAttemptSpawnCheckpoints({ store: h.store, queue: h.queue, run: h.run }, async () => 'never'),
        'stale-execution-fence',
        false
      );
    });

    it.each([
      { label: 'missing root while primacy held', canCommit: true, expectedCode: 'control-root-not-found' },
      { label: 'missing root while primacy lost', canCommit: false, expectedCode: 'stale-execution-fence' }
    ])('refuses $label', async ({ canCommit, expectedCode }) => {
      const h = createHarness();
      h.currentRoot = null;
      h.canCommit = canCommit;
      await expectFenceError(
        withAttemptSpawnCheckpoints({ store: h.store, queue: h.queue, run: h.run }, async () => 'never'),
        expectedCode,
        false
      );
    });

    it('refuses when initial verifyLiveFence returns false', async () => {
      const h = createHarness();
      h.liveFenceOk = false;
      await expectFenceError(
        withAttemptSpawnCheckpoints({ store: h.store, queue: h.queue, run: h.run }, async () => 'never'),
        'stale-execution-fence',
        false
      );
    });

    it.each([
      { label: 'linkState not active', patch: { linkState: 'prepared' as const } },
      { label: 'status not in-flight', patch: { status: 'paused' as const } }
    ])('refuses when control root has $label', async ({ patch }) => {
      const h = createHarness();
      h.currentRoot = makeRoot(patch);
      await expectFenceError(
        withAttemptSpawnCheckpoints({ store: h.store, queue: h.queue, run: h.run }, async () => 'never'),
        'control-root-not-active',
        false
      );
    });

    it('refuses when attempt is missing before phase execution', async () => {
      const h = createHarness();
      h.currentRoot = makeRoot({ attemptsById: {} });
      await expectFenceError(
        withAttemptSpawnCheckpoints({ store: h.store, queue: h.queue, run: h.run }, async () => 'never'),
        'attempt-not-found',
        false
      );
    });

    it.each(['settled', 'uncertain'] as const)(
      'refuses when attempt is in non-spawnable stage %s',
      async (stage) => {
        const h = createHarness();
        h.currentRoot = makeRoot({ attemptsById: { 'att-1': makeAttempt(stage) } });
        await expectFenceError(
          withAttemptSpawnCheckpoints({ store: h.store, queue: h.queue, run: h.run }, async () => 'never'),
          'invalid-attempt-stage',
          false
        );
      }
    );
  });

  describe('onBeforeSpawn refusals (postSpawn = false)', () => {
    it.each([
      {
        label: 'root missing with live fence',
        mutate: (h: MockHarness) => {
          h.currentRoot = null;
        },
        liveAfterEntry: true,
        expectedCode: 'control-root-not-found'
      },
      {
        label: 'root missing with lost fence',
        mutate: (h: MockHarness) => {
          h.currentRoot = null;
        },
        liveAfterEntry: false,
        expectedCode: 'stale-execution-fence'
      },
      {
        label: 'root paused with live fence',
        mutate: (h: MockHarness) => {
          h.currentRoot = makeRoot({ status: 'paused' });
        },
        liveAfterEntry: true,
        expectedCode: 'control-root-not-active'
      },
      {
        label: 'attempt missing with live fence',
        mutate: (h: MockHarness) => {
          h.currentRoot = makeRoot({ attemptsById: {} });
        },
        liveAfterEntry: true,
        expectedCode: 'attempt-not-found'
      },
      {
        label: 'attempt settled with live fence',
        mutate: (h: MockHarness) => {
          h.currentRoot = makeRoot({ attemptsById: { 'att-1': makeAttempt('settled') } });
        },
        liveAfterEntry: true,
        expectedCode: 'invalid-attempt-stage'
      },
      {
        label: 'recordSpawnIntent returns stale-execution-fence',
        mutate: (h: MockHarness) => {
          h.recordSpawnIntentResult = {
            ok: false,
            code: 'stale-execution-fence',
            message: 'stale'
          };
        },
        liveAfterEntry: true,
        expectedCode: 'stale-execution-fence'
      },
      {
        label: 'recordSpawnIntent fails with non-fence error while fence holds',
        mutate: (h: MockHarness) => {
          h.recordSpawnIntentResult = {
            ok: false,
            code: 'ledger-error',
            message: 'write refused'
          };
        },
        liveAfterEntry: true,
        expectedCode: 'ledger-error'
      },
      {
        label: 'recordSpawnIntent fails with non-fence error after fence drops',
        mutate: (h: MockHarness) => {
          h.recordSpawnIntentResult = {
            ok: false,
            code: 'ledger-error',
            message: 'write refused'
          };
        },
        liveAfterEntry: false,
        expectedCode: 'stale-execution-fence'
      }
    ])('refuses $label', async ({ mutate, liveAfterEntry, expectedCode }) => {
      const h = createHarness();
      await expectFenceError(
        withAttemptSpawnCheckpoints({ store: h.store, queue: h.queue, run: h.run }, async () => {
          mutate(h);
          h.liveFenceOk = liveAfterEntry;
          const hooks = policyRequestFields({ runId: h.run.id });
          await hooks.onBeforeSpawn?.();
        }),
        expectedCode,
        false
      );
    });

    it('checks live fence for helperInvocation without advancing spawn intent', async () => {
      const h = createHarness();
      await withAttemptSpawnCheckpoints({ store: h.store, queue: h.queue, run: h.run }, async () => {
        const hooks = policyRequestFields({ runId: h.run.id });
        await hooks.onBeforeSpawn?.({ helperInvocation: true });
      });
      expect(h.recordSpawnIntentSpy).not.toHaveBeenCalled();

      await expectFenceError(
        withAttemptSpawnCheckpoints({ store: h.store, queue: h.queue, run: h.run }, async () => {
          h.liveFenceOk = false;
          const hooks = policyRequestFields({ runId: h.run.id });
          await hooks.onBeforeSpawn?.({ helperInvocation: true });
        }),
        'stale-execution-fence',
        false
      );
    });

    it('verifies live fence on resumed turn when stage is already started', async () => {
      const h = createHarness();
      h.currentRoot = makeRoot({ attemptsById: { 'att-1': makeAttempt('started') } });
      await expectFenceError(
        withAttemptSpawnCheckpoints({ store: h.store, queue: h.queue, run: h.run }, async () => {
          h.liveFenceOk = false;
          const hooks = policyRequestFields({ runId: h.run.id });
          await hooks.onBeforeSpawn?.();
        }),
        'stale-execution-fence',
        false
      );
      expect(h.recordSpawnIntentSpy).not.toHaveBeenCalled();
    });
  });

  describe('onAfterSpawn refusals (postSpawn = true)', () => {
    it.each([
      {
        label: 'root disappeared with live fence',
        mutate: (h: MockHarness) => {
          h.currentRoot = null;
        },
        liveAfterSpawn: true,
        expectedCode: 'control-root-not-found'
      },
      {
        label: 'root disappeared with lost fence',
        mutate: (h: MockHarness) => {
          h.currentRoot = null;
        },
        liveAfterSpawn: false,
        expectedCode: 'stale-execution-fence'
      },
      {
        label: 'root canceled with live fence',
        mutate: (h: MockHarness) => {
          h.currentRoot = makeRoot({ status: 'canceled' });
        },
        liveAfterSpawn: true,
        expectedCode: 'control-root-not-active'
      },
      {
        label: 'attempt disappeared with live fence',
        mutate: (h: MockHarness) => {
          h.currentRoot = makeRoot({ attemptsById: {} });
        },
        liveAfterSpawn: true,
        expectedCode: 'attempt-not-found'
      },
      {
        label: 'attempt transitioned to settled with live fence',
        mutate: (h: MockHarness) => {
          h.currentRoot = makeRoot({ attemptsById: { 'att-1': makeAttempt('settled') } });
        },
        liveAfterSpawn: true,
        expectedCode: 'invalid-attempt-stage'
      },
      {
        label: 'recordAttemptStarted returns stale-execution-fence',
        mutate: (h: MockHarness) => {
          h.recordAttemptStartedResult = {
            ok: false,
            code: 'stale-execution-fence',
            message: 'stale post-spawn'
          };
        },
        liveAfterSpawn: true,
        expectedCode: 'stale-execution-fence'
      },
      {
        label: 'recordAttemptStarted fails with non-fence error while fence holds',
        mutate: (h: MockHarness) => {
          h.recordAttemptStartedResult = {
            ok: false,
            code: 'ledger-error',
            message: 'disk full'
          };
        },
        liveAfterSpawn: true,
        expectedCode: 'ledger-error'
      },
      {
        label: 'recordAttemptStarted fails with non-fence error after fence drops',
        mutate: (h: MockHarness) => {
          h.recordAttemptStartedResult = {
            ok: false,
            code: 'ledger-error',
            message: 'disk full'
          };
        },
        liveAfterSpawn: false,
        expectedCode: 'stale-execution-fence'
      }
    ])('refuses $label with postSpawn = true', async ({ mutate, liveAfterSpawn, expectedCode }) => {
      const h = createHarness();
      await expectFenceError(
        withAttemptSpawnCheckpoints({ store: h.store, queue: h.queue, run: h.run }, async () => {
          const hooks = policyRequestFields({ runId: h.run.id });
          await hooks.onBeforeSpawn?.();
          mutate(h);
          h.liveFenceOk = liveAfterSpawn;
          await hooks.onAfterSpawn?.(4321);
        }),
        expectedCode,
        true
      );
    });
  });

  it('handleAttemptSpawnFenceLoss marks queue claim lost only on stale-execution-fence', () => {
    const h = createHarness({ register: false });
    const warnings: string[] = [];
    const logger = { warn: (msg: string) => warnings.push(msg) };

    const nonFence = new AttemptSpawnFenceError('ledger-error', 'other', false);
    expect(isAttemptSpawnFenceLoss(nonFence)).toBe(false);
    expect(handleAttemptSpawnFenceLoss(nonFence, h.store, h.queue, h.run, logger)).toBe(false);
    expect(h.store.markRunClaimLost).not.toHaveBeenCalled();

    const fenceLoss = new AttemptSpawnFenceError('stale-execution-fence', 'lost', true);
    expect(isAttemptSpawnFenceLoss(fenceLoss)).toBe(true);
    expect(handleAttemptSpawnFenceLoss(fenceLoss, h.store, h.queue, h.run, logger)).toBe(true);
    expect(h.store.markRunClaimLost).toHaveBeenCalledWith('q-1', 'superseded');
    expect(warnings).toHaveLength(1);
  });
});
