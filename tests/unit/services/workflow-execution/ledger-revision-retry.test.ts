// Round 10 H22 — Deterministic tests proving optimistic 3-try retry on
// `stale-ledger-revision` for both plain Phases and candidate blocks,
// readiness re-evaluation after interleaved commits, bound exhaustion,
// stale token eviction, and no-op revision preservation.

import { describe, expect, it } from 'vitest';
import type { ExecutionFence } from '../../../../src/contracts/control-ledger';
import type { PhaseDefinition } from '../../../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../../../src/contracts/workflow-definitions';
import { CandidateBlockExecutor } from '../../../../src/services/workflow-execution/candidate-block-executor';
import { dispatchComposableNode } from '../../../../src/services/workflow-execution/connected-run-coordinator';
import { createComposableWorkflowRunSnapshot } from '../../../../src/services/workflow-execution/connected-run-factory';
import { ControlAttemptAdmissionService } from '../../../../src/services/workflow-execution/control-attempt-admission';
import { ControlLedgerStore } from '../../../../src/services/workflow-execution/control-ledger-store';
import { ControlNotificationService } from '../../../../src/services/workflow-execution/control-notification-service';
import type { ConnectedWorkflowRun } from '../../../../src/state/connected-workflow-run';
import type { Memento } from '../../../../src/state/workspace-state';

function makeMemoryMemento(): Memento {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string, defaultValue?: T): T | undefined {
      return map.has(key) ? (map.get(key) as T) : defaultValue;
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) map.delete(key);
      else map.set(key, structuredClone(value));
    }
  };
}

function makeClock(initialWall = 10_000_000) {
  let wall = initialWall;
  let mono = 10_000;
  return {
    nowWallMs: () => wall,
    nowMonotonicMs: () => mono,
    hostEpoch: 'epoch-h22',
    advance(ms: number) {
      wall += ms;
      mono += ms;
    }
  };
}

const FENCE_A: ExecutionFence = {
  primacyClaim: 'primacy-1',
  queueClaim: 'queue-a',
  rootGeneration: 1
};

const FENCE_B: ExecutionFence = {
  primacyClaim: 'primacy-1',
  queueClaim: 'queue-b',
  rootGeneration: 1
};

const PHASE_SPEC: PhaseDefinition = {
  phaseId: 'phase-spec',
  name: 'Spec Phase',
  version: 1,
  instruction: 'Run specify',
  runner: 'claude'
};

const SIMPLE_WF: WorkflowDefinition = {
  workflowId: 'wf-h22',
  name: 'H22 Simple WF',
  version: 1,
  startNodeIds: ['n1'],
  nodes: [{ nodeId: 'n1', kind: 'phase', phaseId: 'phase-spec' }],
  connections: [{ from: { nodeId: 'n1' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }]
};

describe('Round 10 H22 — stale-ledger-revision optimistic retry and no-op revision preservation', () => {
  it('retries plain-phase admission when another root commits between prepareAttempt and commitAttempt, recording exactly one attempt', async () => {
    const memento = makeMemoryMemento();
    const clock = makeClock();
    const ledgerStore = new ControlLedgerStore(memento);
    const admission = new ControlAttemptAdmissionService({ ledgerStore, clock });

    await admission.prepareRootLink({
      ledgerRunId: 'root-a',
      connectedRunId: 'root-a',
      rootWorkflowId: 'wf-h22',
      queueId: 'queue-a',
      fence: FENCE_A
    });
    await admission.activateRootLink({ ledgerRunId: 'root-a', connectedRunId: 'root-a', fence: FENCE_A });

    // Interleave a sibling root write right after the first prepareAttempt
    let prepareCalls = 0;
    const origPrepare = admission.prepareAttempt.bind(admission);
    admission.prepareAttempt = async (inp) => {
      prepareCalls += 1;
      const res = await origPrepare(inp);
      if (prepareCalls === 1 && res.ok) {
        await admission.prepareRootLink({
          ledgerRunId: 'root-b',
          connectedRunId: 'root-b',
          rootWorkflowId: 'wf-other',
          queueId: 'queue-b',
          fence: FENCE_B
        });
      }
      return res;
    };

    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'root-a',
      workflow: SIMPLE_WF,
      effectiveWorkflows: [SIMPLE_WF],
      effectivePhases: [PHASE_SPEC],
      startedAt: 1000,
      queueId: 'queue-a'
    });
    if (snap.outcome !== 'created') throw new Error('snapshot failed');
    let currentRun: ConnectedWorkflowRun = {
      ...snap.run,
      controlState: Object.freeze({ version: 1 as const, ledgerRunId: 'root-a' })
    };

    const res = await dispatchComposableNode(
      {
        connectedRuns: {
          compareAndSetConnectedRun: async (next, expectedRev) => {
            if (currentRun.revision !== expectedRev) return { outcome: 'stale', current: currentRun };
            currentRun = { ...next, revision: expectedRev + 1 };
            return { outcome: 'written', run: currentRun };
          }
        },
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-a-1' }),
        controlAdmission: admission,
        resolveExecutionFence: () => FENCE_A
      },
      { run: currentRun, invocationId: snap.rootInvocationId, nodeId: 'n1', startedAt: 1010 }
    );

    expect(res.outcome).toBe('phase-dispatched');
    expect(prepareCalls).toBe(2);
    const rootA = ledgerStore.getRoot('root-a');
    expect(rootA?.dispatchedAttempts).toBe(1);
    expect(Object.keys(rootA?.attemptsById ?? {})).toHaveLength(1);
  });

  it('retries candidate-block stepCandidateBlock on sibling commit, and refuses to dispatch a candidate invalidated by the interleaved commit', async () => {
    const memento = makeMemoryMemento();
    const clock = makeClock();
    const ledgerStore = new ControlLedgerStore(memento);
    const admission = new ControlAttemptAdmissionService({ ledgerStore, clock });
    const notifications = new ControlNotificationService({ ledgerStore, clock });
    const executor = new CandidateBlockExecutor({
      ledgerStore,
      admissionService: admission,
      notificationService: notifications,
      clock
    });

    await admission.prepareRootLink({
      ledgerRunId: 'root-cb',
      connectedRunId: 'root-cb',
      rootWorkflowId: 'wf-cb',
      queueId: 'queue-a',
      fence: FENCE_A
    });
    await admission.activateRootLink({ ledgerRunId: 'root-cb', connectedRunId: 'root-cb', fence: FENCE_A });

    await executor.initializeCandidateBlock({
      rootRunId: 'root-cb',
      workflowId: 'wf-cb',
      frameKey: 'frame:cb',
      invocationId: 'inv-cb',
      nodeId: 'cb-node',
      selectionPolicy: 'first-ready',
      candidates: [
        {
          candidateId: 'cand-1',
          nodeId: 'p1',
          backend: 'claude',
          priority: 1,
          authoredOrder: 0,
          maxAttempts: 2,
          quotaIds: ['obs-cand-1']
        }
      ],
      fence: FENCE_A
    });

    // Seed obs-cand-1 as ready initially
    await ledgerStore.mutate({}, ({ ledger }) => ({
      commit: true,
      plan: {
        nextLedger: {
          ...ledger,
          quotaObservations: {
            ...ledger.quotaObservations,
            'obs-cand-1': {
              observationId: 'obs-cand-1',
              quotaId: 'obs-cand-1',
              quotaKey: 'obs-cand-1',
              backend: 'claude',
              status: 'ready',
              observedAt: clock.nowWallMs(),
              checkAttempts: 1,
              hostEpoch: clock.hostEpoch
            }
          }
        },
        result: undefined
      }
    }));

    // Interleave a sibling write that marks obs-cand-1 unavailable right after prepareAttempt #1
    let prepareCount = 0;
    const origPrepare = admission.prepareAttempt.bind(admission);
    admission.prepareAttempt = async (inp) => {
      prepareCount += 1;
      const out = await origPrepare(inp);
      if (prepareCount === 1 && out.ok) {
        await ledgerStore.mutate({}, ({ ledger }) => ({
          commit: true,
          plan: {
            nextLedger: {
              ...ledger,
              quotaObservations: {
                ...ledger.quotaObservations,
                'obs-cand-1': {
                  observationId: 'obs-cand-1',
                  quotaId: 'obs-cand-1',
                  quotaKey: 'obs-cand-1',
                  backend: 'claude',
                  status: 'rate-limited',
                  observedAt: clock.nowWallMs(),
                  nextCheckAt: clock.nowWallMs() + 60_000,
                  checkAttempts: 2,
                  hostEpoch: clock.hostEpoch
                }
              }
            },
            result: undefined
          }
        }));
      }
      return out;
    };

    const stepped = await executor.stepCandidateBlock({
      rootRunId: 'root-cb',
      frameKey: 'frame:cb',
      fence: FENCE_A
    });

    expect(prepareCount).toBe(1);
    expect(stepped.ok).toBe(true);
    expect(stepped.action.kind).toBe('wait-availability');
    // Must NOT have dispatched the now-unavailable candidate!
    const rootAfter = ledgerStore.getRoot('root-cb');
    expect(rootAfter?.dispatchedAttempts).toBe(0);
    expect(Object.keys(rootAfter?.attemptsById ?? {})).toHaveLength(0);
  });

  it('retries candidate-block stepCandidateBlock and succeeds with 1 attempt when an unrelated sibling root commits', async () => {
    const memento = makeMemoryMemento();
    const clock = makeClock();
    const ledgerStore = new ControlLedgerStore(memento);
    const admission = new ControlAttemptAdmissionService({ ledgerStore, clock });
    const notifications = new ControlNotificationService({ ledgerStore, clock });
    const executor = new CandidateBlockExecutor({
      ledgerStore,
      admissionService: admission,
      notificationService: notifications,
      clock
    });

    await admission.prepareRootLink({
      ledgerRunId: 'root-cb-ok',
      connectedRunId: 'root-cb-ok',
      rootWorkflowId: 'wf-cb',
      queueId: 'queue-a',
      fence: FENCE_A
    });
    await admission.activateRootLink({
      ledgerRunId: 'root-cb-ok',
      connectedRunId: 'root-cb-ok',
      fence: FENCE_A
    });
    await executor.initializeCandidateBlock({
      rootRunId: 'root-cb-ok',
      workflowId: 'wf-cb',
      frameKey: 'frame:cb',
      invocationId: 'inv-cb',
      nodeId: 'cb-node',
      selectionPolicy: 'first-ready',
      candidates: [
        { candidateId: 'cand-1', nodeId: 'p1', backend: 'claude', priority: 1, authoredOrder: 0, maxAttempts: 2 }
      ],
      fence: FENCE_A
    });

    let prepareCalls = 0;
    const origPrepare = admission.prepareAttempt.bind(admission);
    admission.prepareAttempt = async (inp) => {
      prepareCalls += 1;
      const res = await origPrepare(inp);
      if (prepareCalls === 1 && res.ok) {
        await admission.prepareRootLink({
          ledgerRunId: 'root-sibling',
          connectedRunId: 'root-sibling',
          rootWorkflowId: 'wf-other',
          queueId: 'queue-b',
          fence: FENCE_B
        });
      }
      return res;
    };

    const stepped = await executor.stepCandidateBlock({
      rootRunId: 'root-cb-ok',
      frameKey: 'frame:cb',
      fence: FENCE_A
    });

    expect(prepareCalls).toBe(2);
    expect(stepped.ok).toBe(true);
    expect(stepped.action.kind).toBe('dispatch-candidate');
    expect(ledgerStore.getRoot('root-cb-ok')?.dispatchedAttempts).toBe(1);
    expect(Object.keys(ledgerStore.getRoot('root-cb-ok')?.attemptsById ?? {})).toHaveLength(1);
  });

  it('stops after 3 retries when stale-ledger-revision persists on every attempt', async () => {
    const memento = makeMemoryMemento();
    const clock = makeClock();
    const ledgerStore = new ControlLedgerStore(memento);
    const admission = new ControlAttemptAdmissionService({ ledgerStore, clock });
    const notifications = new ControlNotificationService({ ledgerStore, clock });
    const executor = new CandidateBlockExecutor({
      ledgerStore,
      admissionService: admission,
      notificationService: notifications,
      clock
    });

    await admission.prepareRootLink({
      ledgerRunId: 'root-exhaust',
      connectedRunId: 'root-exhaust',
      rootWorkflowId: 'wf-cb',
      queueId: 'queue-a',
      fence: FENCE_A
    });
    await admission.activateRootLink({
      ledgerRunId: 'root-exhaust',
      connectedRunId: 'root-exhaust',
      fence: FENCE_A
    });
    await executor.initializeCandidateBlock({
      rootRunId: 'root-exhaust',
      workflowId: 'wf-cb',
      frameKey: 'frame:cb',
      invocationId: 'inv-cb',
      nodeId: 'cb-node',
      selectionPolicy: 'first-ready',
      candidates: [
        { candidateId: 'cand-1', nodeId: 'p1', backend: 'claude', priority: 1, authoredOrder: 0, maxAttempts: 2 }
      ],
      fence: FENCE_A
    });

    let prepareCalls = 0;
    const origPrepare = admission.prepareAttempt.bind(admission);
    admission.prepareAttempt = async (inp) => {
      prepareCalls += 1;
      const res = await origPrepare(inp);
      // Always advance global ledger revision before commitAttempt runs
      await ledgerStore.mutate({}, ({ ledger }) => ({
        commit: true,
        plan: { nextLedger: { ...ledger }, result: undefined }
      }));
      return res;
    };

    const stepped = await executor.stepCandidateBlock({
      rootRunId: 'root-exhaust',
      frameKey: 'frame:cb',
      fence: FENCE_A
    });

    expect(prepareCalls).toBe(3);
    expect(stepped.ok).toBe(false);
    expect(stepped.code).toBe('stale-ledger-revision');
  });

  it('does not bump global ledger revision on idempotent no-op settleAttempt, recordNotification, or markNotificationClaimed', async () => {
    const memento = makeMemoryMemento();
    const clock = makeClock();
    const ledgerStore = new ControlLedgerStore(memento);
    const admission = new ControlAttemptAdmissionService({ ledgerStore, clock });
    const notifications = new ControlNotificationService({ ledgerStore, clock });

    await admission.prepareRootLink({
      ledgerRunId: 'root-noop',
      connectedRunId: 'root-noop',
      rootWorkflowId: 'wf-h22',
      queueId: 'queue-a',
      fence: FENCE_A
    });
    await admission.activateRootLink({
      ledgerRunId: 'root-noop',
      connectedRunId: 'root-noop',
      fence: FENCE_A
    });

    const prep = await admission.prepareAttempt({
      ledgerRunId: 'root-noop',
      connectedRunId: 'root-noop',
      queueId: 'queue-a',
      frameKey: 'root',
      frameKind: 'root-workflow',
      workflowId: 'wf-h22',
      invocationId: 'inv-1',
      nodeId: 'n1',
      attemptId: 'att-1',
      attemptIndex: 1,
      backend: 'claude',
      hasSideEffects: false,
      fence: FENCE_A
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    expect((await admission.commitAttempt(prep.token)).ok).toBe(true);

    // First settle bumps revision; duplicate settle is a no-op with unchanged revision
    const s1 = await admission.settleAttempt({
      ledgerRunId: 'root-noop',
      attemptId: 'att-1',
      fence: FENCE_A,
      terminalStatus: 'completed'
    });
    expect(s1.ok).toBe(true);
    const revAfterFirstSettle = ledgerStore.read().ok ? (ledgerStore.read() as { ok: true; ledger: { revision: number } }).ledger.revision : -1;

    const s2 = await admission.settleAttempt({
      ledgerRunId: 'root-noop',
      attemptId: 'att-1',
      fence: FENCE_A,
      terminalStatus: 'completed'
    });
    expect(s2.ok).toBe(true);
    const revAfterSecondSettle = ledgerStore.read().ok ? (ledgerStore.read() as { ok: true; ledger: { revision: number } }).ledger.revision : -1;
    expect(revAfterSecondSettle).toBe(revAfterFirstSettle);

    // First notice bumps revision; duplicate notice does not
    const n1 = await notifications.recordNotification({
      rootRunId: 'root-noop',
      invocationId: 'inv-1',
      frameKey: 'root',
      generation: 1,
      reason: 'candidate-switched',
      summary: 'switched'
    });
    expect(n1.ok).toBe(true);
    if (!n1.ok || n1.ledger === undefined || n1.notification === undefined) return;
    const revAfterFirstNotice = n1.ledger.revision;

    const n2 = await notifications.recordNotification({
      rootRunId: 'root-noop',
      invocationId: 'inv-1',
      frameKey: 'root',
      generation: 1,
      reason: 'candidate-switched',
      summary: 'switched'
    });
    expect(n2.ok).toBe(true);
    if (!n2.ok || n2.ledger === undefined) return;
    expect(n2.newlyCreated).toBe(false);
    expect(n2.ledger.revision).toBe(revAfterFirstNotice);

    // Calling claimAndEmitNotification on an already-claimed notice does not bump revision
    const c1 = await notifications.claimAndEmitNotification('root-noop', n1.notification.notificationId);
    expect(c1.ok).toBe(true);
    expect(c1.notification?.delivery).toBe('claimed');
    const revAfterFirstClaim = c1.ledger?.revision;

    const c2 = await notifications.claimAndEmitNotification('root-noop', n1.notification.notificationId);
    expect(c2.ok).toBe(true);
    expect(c2.notification?.delivery).toBe('claimed');
    expect(c2.ledger?.revision).toBe(revAfterFirstClaim);
  });
});
