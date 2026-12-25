// Round 10 M056 — safety-net table tests for all 7 `classifyCandidateSettlementOutcome`
// outcomes, `prepareCandidateBlockDispatch` fence/failure/pause exits, and
// `commitCandidateRetryReceipt` replay/conflict/failure paths.

import { describe, expect, it } from 'vitest';
import type { ExecutionFence } from '../../../../src/contracts/control-ledger';
import type { PhaseDefinition } from '../../../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../../../src/contracts/workflow-definitions';
import {
  classifyCandidateSettlementOutcome,
  prepareCandidateBlockDispatch
} from '../../../../src/services/workflow-execution/candidate-block-coordinator';
import type { CandidateBlockExecutor } from '../../../../src/services/workflow-execution/candidate-block-executor';
import { commitCandidateRetryReceipt } from '../../../../src/services/workflow-execution/candidate-retry-receipt';
import { createComposableWorkflowRunSnapshot } from '../../../../src/services/workflow-execution/connected-run-factory';
import {
  appendCommandReceipt,
  type ConnectedWorkflowRun
} from '../../../../src/state/connected-workflow-run';

const FENCE: ExecutionFence = {
  primacyClaim: 'primacy-m056',
  queueClaim: 'queue-m056',
  rootGeneration: 1
};

const PHASE_A: PhaseDefinition = {
  phaseId: 'phase-a',
  name: 'Phase A',
  version: 1,
  instruction: 'Execute A',
  runner: 'claude'
};

const CANDIDATE_WF: WorkflowDefinition = {
  workflowId: 'wf-cb',
  name: 'Candidate Block WF',
  version: 1,
  control: {
    version: 1,
    kind: 'candidate-block',
    availabilityPolicy: 'first-ready',
    candidates: [
      { candidateId: 'cand-1', nodeId: 'n-cand-1', priority: 1, maxAttempts: 2 }
    ]
  },
  startNodeIds: ['n-cand-1'],
  nodes: [{ nodeId: 'n-cand-1', kind: 'phase', phaseId: 'phase-a' }],
  connections: [{ from: { nodeId: 'n-cand-1' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }]
};

function makeCandidateRun(): ConnectedWorkflowRun {
  const snap = createComposableWorkflowRunSnapshot({
    connectedRunId: 'crun-m056',
    workflow: CANDIDATE_WF,
    effectiveWorkflows: [CANDIDATE_WF],
    effectivePhases: [PHASE_A],
    startedAt: 1000,
    queueId: 'q-m056'
  });
  if (snap.outcome !== 'created') throw new Error('snapshot failed');
  return snap.run;
}

describe('Round 10 M056 — candidate settlement classification, dispatch refusals, and retry receipts', () => {
  it.each([
    {
      label: 'completed without fail verdict -> succeeded',
      input: { status: 'completed' as const },
      expected: 'succeeded'
    },
    {
      label: 'completed with explicit fail verdict -> retryable-transient',
      input: { status: 'completed' as const, verdict: 'fail' as const },
      expected: 'retryable-transient'
    },
    {
      label: 'canceled -> canceled',
      input: { status: 'canceled' as const },
      expected: 'canceled'
    },
    {
      label: 'uncertain failure code -> uncertain-effect',
      input: { status: 'failed' as const, failureCode: 'recovery-uncertain-effect' },
      expected: 'uncertain-effect'
    },
    {
      label: 'typed-result prefix -> invalid-output',
      input: { status: 'failed' as const, failureCode: 'typed-result-malformed' },
      expected: 'invalid-output'
    },
    {
      label: 'missing-required-output -> invalid-output',
      input: { status: 'failed' as const, failureCode: 'missing-required-output' },
      expected: 'invalid-output'
    },
    {
      label: 'rate-limit code -> retryable-availability',
      input: { status: 'failed' as const, failureCode: 'provider-rate-limit' },
      expected: 'retryable-availability'
    },
    {
      label: 'topUpRequired flag -> retryable-availability',
      input: { status: 'failed' as const, failureCode: 'generic', extras: { topUpRequired: true } },
      expected: 'retryable-availability'
    },
    {
      label: 'resetsAtMs hint -> retryable-availability',
      input: { status: 'failed' as const, failureCode: 'generic', extras: { resetsAtMs: 99_999 } },
      expected: 'retryable-availability'
    },
    {
      label: 'auth denied -> permanent-failure',
      input: { status: 'failed' as const, failureCode: 'auth-denied' },
      expected: 'permanent-failure'
    },
    {
      label: 'uncontained backend -> permanent-failure',
      input: { status: 'failed' as const, failureCode: 'backend-uncontained' },
      expected: 'permanent-failure'
    },
    {
      label: 'generic error -> retryable-transient',
      input: { status: 'failed' as const, failureCode: 'network-timeout' },
      expected: 'retryable-transient'
    },
    {
      label: 'explicit outcomeOverride wins',
      input: {
        status: 'completed' as const,
        extras: { outcomeOverride: 'permanent-failure' as const }
      },
      expected: 'permanent-failure'
    }
  ])('classifyCandidateSettlementOutcome: $label', ({ input, expected }) => {
    expect(classifyCandidateSettlementOutcome(input)).toBe(expected);
  });

  describe('prepareCandidateBlockDispatch lost-lock & failure exits', () => {
    function buildRunAndFrame() {
      const run = makeCandidateRun();
      const entry = Object.entries(run.invocations ?? {}).at(0);
      if (entry === undefined) throw new Error('missing root invocation');
      return { run, frame: entry[1] };
    }

    it('returns stale-fence when initializeCandidateBlock fails with stale-execution-fence', async () => {
      const { run, frame } = buildRunAndFrame();
      const executor = {
        getLedgerStore: () => ({ getRoot: () => null }),
        initializeCandidateBlock: async () => ({
          ok: false,
          code: 'stale-execution-fence',
          message: 'window lost primacy'
        })
      } as unknown as CandidateBlockExecutor;

      const res = await prepareCandidateBlockDispatch({
        executor,
        run,
        frame,
        workflow: CANDIDATE_WF,
        control: CANDIDATE_WF.control as Extract<typeof CANDIDATE_WF.control, { kind: 'candidate-block' }>,
        fence: FENCE,
        startedAt: 2000
      });
      expect(res.kind).toBe('stale-fence');
    });

    it('returns failed when initializeCandidateBlock fails with non-fence error', async () => {
      const { run, frame } = buildRunAndFrame();
      const executor = {
        getLedgerStore: () => ({ getRoot: () => null }),
        initializeCandidateBlock: async () => ({
          ok: false,
          code: 'ledger-corrupt',
          message: 'ledger unreadable'
        })
      } as unknown as CandidateBlockExecutor;

      const res = await prepareCandidateBlockDispatch({
        executor,
        run,
        frame,
        workflow: CANDIDATE_WF,
        control: CANDIDATE_WF.control as Extract<typeof CANDIDATE_WF.control, { kind: 'candidate-block' }>,
        fence: FENCE,
        startedAt: 2000
      });
      expect(res).toMatchObject({ kind: 'failed', failureCode: 'candidate-block-init-failed' });
    });

    it('returns stale-fence when stepCandidateBlock fails with stale-execution-fence', async () => {
      const { run, frame } = buildRunAndFrame();
      const executor = {
        getLedgerStore: () => ({ getRoot: () => null }),
        initializeCandidateBlock: async () => ({ ok: true }),
        stepCandidateBlock: async () => ({
          ok: false,
          code: 'stale-execution-fence',
          message: 'lease superseded',
          action: { kind: 'fail', reason: 'stale-execution-fence' }
        })
      } as unknown as CandidateBlockExecutor;

      const res = await prepareCandidateBlockDispatch({
        executor,
        run,
        frame,
        workflow: CANDIDATE_WF,
        control: CANDIDATE_WF.control as Extract<typeof CANDIDATE_WF.control, { kind: 'candidate-block' }>,
        fence: FENCE,
        startedAt: 2000
      });
      expect(res.kind).toBe('stale-fence');
    });

    it('returns paused when stepCandidateBlock refuses with spend-limit-reached', async () => {
      const { run, frame } = buildRunAndFrame();
      const executor = {
        getLedgerStore: () => ({ getRoot: () => null }),
        initializeCandidateBlock: async () => ({ ok: true }),
        stepCandidateBlock: async () => ({
          ok: false,
          code: 'spend-limit-reached',
          message: 'budget exceeded',
          action: { kind: 'pause-intervention', pauseCause: 'spend-limit-reached' }
        })
      } as unknown as CandidateBlockExecutor;

      const res = await prepareCandidateBlockDispatch({
        executor,
        run,
        frame,
        workflow: CANDIDATE_WF,
        control: CANDIDATE_WF.control as Extract<typeof CANDIDATE_WF.control, { kind: 'candidate-block' }>,
        fence: FENCE,
        startedAt: 2000
      });
      expect(res.kind).toBe('paused');
      if (res.kind === 'paused') {
        expect(res.pauseCause).toBe('spend-limit-reached');
        expect(res.run.invocations?.[frame.invocationId]?.status).toBe('paused');
      }
    });

    it('treats non-fence refusals whose id or message contains the word fence as normal failures, not stale-fence (L167)', async () => {
      const { run, frame } = buildRunAndFrame();
      const control = CANDIDATE_WF.control as Extract<
        typeof CANDIDATE_WF.control,
        { kind: 'candidate-block' }
      >;

      // 1. initializeCandidateBlock returns non-fence code with 'fence' in message
      const initRes = await prepareCandidateBlockDispatch({
        executor: {
          getLedgerStore: () => ({ getRoot: () => null }),
          initializeCandidateBlock: async () => ({
            ok: false,
            code: 'control-ledger-size-exceeded',
            message: "root 'fence-workflow-1' exceeded ledger byte cap"
          })
        } as never,
        run,
        frame,
        workflow: CANDIDATE_WF,
        control,
        fence: FENCE,
        startedAt: 2000
      });
      expect(initRes.kind).toBe('failed');
      if (initRes.kind === 'failed') {
        expect(initRes.failureCode).toBe('candidate-block-init-failed');
      }

      // 2. stepCandidateBlock returns non-fence code with 'fence' in message
      const stepRes = await prepareCandidateBlockDispatch({
        executor: {
          getLedgerStore: () => ({
            getRoot: () => ({
              framesByKey: { [frame.invocationId]: { kind: 'candidate-block', status: 'in-flight' } }
            })
          }),
          stepCandidateBlock: async () => ({
            ok: false,
            code: 'control-root-not-found',
            message: "root 'fence-workflow-2' not found",
            action: { kind: 'fail-exhausted', failureCode: 'control-root-not-found' }
          })
        } as never,
        run,
        frame,
        workflow: CANDIDATE_WF,
        control,
        fence: FENCE,
        startedAt: 2000
      });
      expect(stepRes.kind).toBe('failed');
    });
  });

  describe('commitCandidateRetryReceipt replay, conflict, retry, and refusal paths', () => {
    it('commits a fresh receipt, replays matching commandId idempotently, and rejects conflicting target', async () => {
      const baseRun = makeCandidateRun();
      const rootId = Object.keys(baseRun.invocations ?? {}).at(0);
      if (rootId === undefined) throw new Error('missing root invocation');

      // 1. Fresh commit
      let stored = baseRun;
      const fresh = await commitCandidateRetryReceipt({
        run: stored,
        request: {
          runId: stored.connectedRunId,
          commandId: 'cmd-1',
          expectedRevision: stored.revision,
          operation: 'retry-phase',
          targetInvocationId: rootId,
          targetNodeId: 'n-cand-1',
          now: 3000
        },
        candidateTargetFrameId: rootId,
        writer: {
          compareAndSetConnectedRun: async (next, expectedRevision) => {
            if (stored.revision !== expectedRevision) {
              return { outcome: 'stale', current: stored };
            }
            stored = { ...next, revision: expectedRevision + 1 };
            return { outcome: 'written', run: stored };
          }
        }
      });
      expect(fresh.accepted).toBe(true);
      if (fresh.accepted) {
        expect(fresh.idempotentReplay).toBe(false);
        expect(fresh.receipt.commandId).toBe('cmd-1');
      }

      // 2. Repeated commandId against stale revision -> idempotent replay
      const replay = await commitCandidateRetryReceipt({
        run: baseRun,
        request: {
          runId: baseRun.connectedRunId,
          commandId: 'cmd-1',
          expectedRevision: baseRun.revision,
          operation: 'retry-phase',
          targetInvocationId: rootId,
          targetNodeId: 'n-cand-1',
          now: 3100
        },
        candidateTargetFrameId: rootId,
        writer: {
          compareAndSetConnectedRun: async () => ({ outcome: 'stale', current: stored })
        }
      });
      expect(replay.accepted).toBe(true);
      if (replay.accepted) {
        expect(replay.idempotentReplay).toBe(true);
      }

      // 3. Same commandId with a conflicting targetNodeId -> invalid-state-for-operation
      const conflict = await commitCandidateRetryReceipt({
        run: baseRun,
        request: {
          runId: baseRun.connectedRunId,
          commandId: 'cmd-1',
          expectedRevision: baseRun.revision,
          operation: 'retry-phase',
          targetInvocationId: rootId,
          targetNodeId: 'n-different',
          now: 3200
        },
        candidateTargetFrameId: rootId,
        writer: {
          compareAndSetConnectedRun: async () => ({ outcome: 'stale', current: stored })
        }
      });
      expect(conflict.accepted).toBe(false);
      if (!conflict.accepted) {
        expect(conflict.refusalCode).toBe('invalid-state-for-operation');
      }
    });

    it('retries once against a newer unrelated revision and maps ownership/immutability/stale refusals', async () => {
      const baseRun = makeCandidateRun();
      const rootId = Object.keys(baseRun.invocations ?? {}).at(0);
      if (rootId === undefined) throw new Error('missing root invocation');
      const advancedRun: ConnectedWorkflowRun = {
        ...appendCommandReceipt(baseRun, {
          commandId: 'cmd-other',
          operation: 'pause',
          targetInvocationId: rootId,
          committedRevision: baseRun.revision + 1,
          committedAt: 2500,
          resultingRunStatus: 'in-flight',
          resultingInvocationStatus: 'in-flight'
        }),
        revision: baseRun.revision + 1
      };

      // Retry succeeds on second CAS against newer revision
      let calls = 0;
      const retried = await commitCandidateRetryReceipt({
        run: baseRun,
        request: {
          runId: baseRun.connectedRunId,
          commandId: 'cmd-retry',
          expectedRevision: baseRun.revision,
          operation: 'retry-phase',
          targetInvocationId: rootId,
          now: 3500
        },
        candidateTargetFrameId: rootId,
        writer: {
          compareAndSetConnectedRun: async (next, expectedRevision) => {
            calls += 1;
            if (calls === 1) return { outcome: 'stale', current: advancedRun };
            return { outcome: 'written', run: { ...next, revision: expectedRevision + 1 } };
          }
        }
      });
      expect(calls).toBe(2);
      expect(retried.accepted).toBe(true);

      // Refusal code mappings
      for (const [reason, expectedCode] of [
        ['ownership-lost', 'fence-lost'],
        ['immutability-violation', 'invalid-state-for-operation'],
        [undefined, 'stale-revision']
      ] as const) {
        const refused = await commitCandidateRetryReceipt({
          run: baseRun,
          request: {
            runId: baseRun.connectedRunId,
            commandId: `cmd-ref-${String(reason)}`,
            expectedRevision: baseRun.revision,
            operation: 'retry-phase',
            targetInvocationId: rootId,
            now: 3600
          },
          candidateTargetFrameId: rootId,
          writer: {
            compareAndSetConnectedRun: async () => ({
              outcome: 'stale',
              current: baseRun,
              ...(reason !== undefined ? { reason } : {})
            })
          }
        });
        expect(refused.accepted).toBe(false);
        if (!refused.accepted) {
          expect(refused.refusalCode).toBe(expectedCode);
        }
      }
    });
  });
});
