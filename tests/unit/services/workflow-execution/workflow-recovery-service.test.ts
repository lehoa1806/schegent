import { describe, expect, it } from 'vitest';
import type { PhaseDefinition } from '../../../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../../../src/contracts/workflow-definitions';
import {
  attemptsForNode,
  type ConnectedWorkflowRun
} from '../../../../src/state/connected-workflow-run';
import {
  createChildWorkflowInvocationFrame,
  createComposableWorkflowRunSnapshot,
  createNodeAttemptRecord
} from '../../../../src/services/workflow-execution/connected-run-factory';
import {
  completeComposableNodeAttempt,
  dispatchComposableNode
} from '../../../../src/services/workflow-execution/connected-run-coordinator';
import { continueWaitingHandoff } from '../../../../src/services/workflow-execution/continuation-service';
import {
  WorkflowRecoveryService,
  type WorkflowRecoveryStore
} from '../../../../src/services/workflow-execution/workflow-recovery-service';
import { isQueueOrTaskLive } from '../../../../src/services/workflow-execution/recovery-liveness-sync';
import {
  pauseInvocationControlMarkers,
  recordNodeAttempt,
  upsertInvocationFrame
} from '../../../../src/state/connected-workflow-run';

const phases: readonly PhaseDefinition[] = [
  { phaseId: 'p1', name: 'Phase 1', version: 1, instruction: 'Do P1' },
  { phaseId: 'p2', name: 'Phase 2', version: 1, instruction: 'Do P2' }
];

const workflowWithManualHandoff: WorkflowDefinition = {
  workflowId: 'wf-recovery',
  name: 'Recovery Workflow',
  version: 1,
  startNodeIds: ['n1'],
  nodes: [
    { nodeId: 'n1', kind: 'phase', phaseId: 'p1' },
    { nodeId: 'n2', kind: 'phase', phaseId: 'p2' }
  ],
  connections: [
    {
      from: { nodeId: 'n1' },
      to: { kind: 'node', nodeId: 'n2' },
      handoff: 'manual'
    }
  ]
};

function createStore(): WorkflowRecoveryStore & {
  readonly seed: (run: ConnectedWorkflowRun) => void;
} {
  const map = new Map<string, ConnectedWorkflowRun>();
  return {
    get(id: string) {
      return map.get(id) ?? null;
    },
    list() {
      return Array.from(map.values());
    },
    seed(run: ConnectedWorkflowRun) {
      map.set(run.connectedRunId, run);
    },
    async compareAndSetConnectedRun(next: ConnectedWorkflowRun, expectedRevision: number) {
      const current = map.get(next.connectedRunId) ?? null;
      if (current === null || current.revision !== expectedRevision) {
        return { outcome: 'stale' as const, current };
      }
      map.set(next.connectedRunId, next);
      return { outcome: 'written' as const, run: next };
    }
  };
}

async function createStartedRun(
  store: WorkflowRecoveryStore & { readonly seed: (run: ConnectedWorkflowRun) => void },
  runId = 'run-rec-1',
  queueId = 'q-1'
) {
  let seq = 0;
  const dispatchPhase = async () => {
    seq += 1;
    return { outcome: 'dispatched' as const, queueItemId: `qi-${seq}` };
  };
  const snap = createComposableWorkflowRunSnapshot({
    connectedRunId: runId,
    workflow: workflowWithManualHandoff,
    effectiveWorkflows: [workflowWithManualHandoff],
    effectivePhases: phases,
    startedAt: 1000,
    queueId
  });
  if (snap.outcome !== 'created') throw new Error('Snapshot failed');
  store.seed(snap.run);
  await dispatchComposableNode(
    { connectedRuns: store, dispatchPhase },
    {
      run: snap.run,
      invocationId: snap.rootInvocationId,
      nodeId: 'n1',
      startedAt: 1010
    }
  );
  return { dispatchPhase, rootInvocationId: snap.rootInvocationId };
}

describe('WorkflowRecoveryService — US3: Deterministic Restart Recovery (FR-R5-F03-T06)', () => {
  it('preserves waiting-for-handoff frames without synthesizing a continuation (clean-handoff)', async () => {
    const store = createStore();
    const { dispatchPhase, rootInvocationId } = await createStartedRun(store);

    // Complete n1 -> enters waiting-for-handoff before n2
    await completeComposableNodeAttempt(
      { connectedRuns: store, dispatchPhase },
      {
        run: store.get('run-rec-1')!,
        invocationId: rootInvocationId,
        nodeId: 'n1',
        status: 'completed',
        completedAt: 1050
      }
    );

    const recovery = new WorkflowRecoveryService({
      connectedRuns: store,
      dispatchPhase
    });

    const reconciled = await recovery.reconcileRun('run-rec-1', 2000);
    expect(reconciled).toBeDefined();
    expect(reconciled?.disposition?.status).toBe('clean-handoff');
    const rootFrame = reconciled!.run.invocations![rootInvocationId]!;
    expect(rootFrame.status).toBe('waiting-for-handoff');
    expect(rootFrame.attemptsByNodeId['n2']).toBeUndefined();
  });

  it('recovers a persisted InvocationInputEnvelope after a post-acceptance pre-dispatch crash (pending-dispatch-recovered)', async () => {
    const store = createStore();
    const { dispatchPhase, rootInvocationId } = await createStartedRun(store);

    await completeComposableNodeAttempt(
      { connectedRuns: store, dispatchPhase },
      {
        run: store.get('run-rec-1')!,
        invocationId: rootInvocationId,
        nodeId: 'n1',
        status: 'completed',
        completedAt: 1050
      }
    );

    // Accept handoff with deferDispatch: true (simulating crash after acceptance & before dispatch)
    const waitingRun = store.get('run-rec-1')!;
    const accepted = await continueWaitingHandoff(
      { connectedRuns: store },
      {
        run: waitingRun,
        expectedRevision: waitingRun.revision,
        invocationId: rootInvocationId,
        targetNodeId: 'n2',
        request: {
          pipelineId: 'n2',
          workflowId: 'wf-recovery',
          inputs: [{ portId: 'promptOverride', type: 'text', value: 'use-persisted-envelope' }],
          supplemental: [],
          outputs: []
        },
        acceptedAt: 1100,
        deferDispatch: true
      }
    );
    expect(accepted.outcome).toBe('accepted');

    const recovery = new WorkflowRecoveryService({
      connectedRuns: store,
      dispatchPhase
    });

    const reconciled = await recovery.reconcileRun('run-rec-1', 2000);
    expect(reconciled?.disposition?.status).toBe('pending-dispatch-recovered');
    const rootFrame = reconciled!.run.invocations![rootInvocationId]!;
    expect(rootFrame.status).toBe('in-flight');
    expect(rootFrame.activeNodeId).toBe('n2');
    expect(rootFrame.attemptsByNodeId['n2']).toHaveLength(1);
    expect(rootFrame.attemptsByNodeId['n2']?.[0]?.inputEnvelope.inputsByPort['promptOverride']?.value).toBe(
      'use-persisted-envelope'
    );
  });

  it('leaves the Workflow public inputs alone when it recovers an accepted hand-off (FR-R5-F02)', async () => {
    const store = createStore();
    const { dispatchPhase, rootInvocationId } = await createStartedRun(store);

    await completeComposableNodeAttempt(
      { connectedRuns: store, dispatchPhase },
      {
        run: store.get('run-rec-1')!,
        invocationId: rootInvocationId,
        nodeId: 'n1',
        status: 'completed',
        completedAt: 1050
      }
    );

    // The crash lands after the operator's hand-off was accepted and before n2 was dispatched.
    const waitingRun = store.get('run-rec-1')!;
    await continueWaitingHandoff(
      { connectedRuns: store },
      {
        run: waitingRun,
        expectedRevision: waitingRun.revision,
        invocationId: rootInvocationId,
        targetNodeId: 'n2',
        request: {
          pipelineId: 'n2',
          workflowId: 'wf-recovery',
          inputs: [{ portId: 'promptOverride', type: 'text', value: 'operator-edit' }],
          supplemental: [],
          outputs: []
        },
        acceptedAt: 1100,
        deferDispatch: true
      }
    );

    const recovery = new WorkflowRecoveryService({ connectedRuns: store, dispatchPhase });
    const reconciled = await recovery.reconcileRun('run-rec-1', 2000);

    expect(reconciled?.disposition?.status).toBe('pending-dispatch-recovered');
    const recoveredFrame = reconciled?.run.invocations?.[rootInvocationId];
    expect(recoveredFrame?.attemptsByNodeId['n2']).toHaveLength(1);
    // The edit reaches n2 through the persisted envelope. The frame's `boundInputs` are the
    // Workflow's public inputs, which a later node's `workflow-input` binding reads, so the edit
    // must not be merged into them: the launch supplied none, and none may appear.
    expect(recoveredFrame?.boundInputs).toEqual({});
  });

  it('settles an in-flight Phase attempt forward when durable completion evidence exists (settled-from-evidence)', async () => {
    const store = createStore();
    const { dispatchPhase, rootInvocationId } = await createStartedRun(store);

    const recovery = new WorkflowRecoveryService({
      connectedRuns: store,
      dispatchPhase,
      checkDurableAttemptEvidence: () => ({
        completed: true,
        status: 'completed',
        completedAt: 1500
      })
    });

    const reconciled = await recovery.reconcileRun('run-rec-1', 2000);
    expect(reconciled?.disposition?.status).toBe('settled-from-evidence');
    const rootFrame = reconciled!.run.invocations![rootInvocationId]!;
    // n1 settled as completed and transitioned to waiting-for-handoff on n2
    expect(rootFrame.attemptsByNodeId['n1']?.[0]?.status).toBe('completed');
    expect(rootFrame.status).toBe('waiting-for-handoff');
  });

  it('pauses an interrupted in-flight Phase attempt as recovery-uncertain-effect when completion evidence is missing (uncertain-effect-paused)', async () => {
    const store = createStore();
    const { dispatchPhase, rootInvocationId } = await createStartedRun(store);

    const recovery = new WorkflowRecoveryService({
      connectedRuns: store,
      dispatchPhase,
      checkDurableAttemptEvidence: () => ({ completed: false })
    });

    const reconciled = await recovery.reconcileRun('run-rec-1', 2000);
    expect(reconciled?.disposition?.status).toBe('uncertain-effect-paused');
    const rootFrame = reconciled!.run.invocations![rootInvocationId]!;
    expect(rootFrame.status).toBe('paused');
    expect(rootFrame.controlMarkers?.manualPauseCause).toBe('recovery-uncertain-effect');
    expect(rootFrame.controlMarkers?.manualPauseAt).toBe(2000);
    expect(rootFrame.attemptsByNodeId['n1']?.[0]?.status).toBe('paused');
    expect(reconciled?.projection.rootAllowedActions).toContain('retry-phase');
    expect(reconciled?.projection.rootAllowedActions).toContain('resume');
    expect(reconciled?.projection.rootAllowedActions).toContain('cancel');
  });

  it('cancels only the orphaned run when its bound queue or task was deleted without touching sibling queues (orphaned-canceled)', async () => {
    const store = createStore();
    const { dispatchPhase } = await createStartedRun(store, 'run-orphan', 'q-deleted');
    await createStartedRun(store, 'run-sibling', 'q-active');

    const releasedLeases: string[] = [];
    const recovery = new WorkflowRecoveryService({
      connectedRuns: store,
      dispatchPhase,
      isQueueOrTaskPresent: (queueId) => queueId !== 'q-deleted',
      releaseQueueLease: (queueId, runId) => {
        releasedLeases.push(`${queueId}:${runId}`);
      }
    });

    const orphanResult = await recovery.reconcileRun('run-orphan', 3000);
    expect(orphanResult?.disposition?.status).toBe('orphaned-canceled');
    expect(orphanResult?.projection.status).toBe('canceled');
    expect(releasedLeases).toEqual(['q-deleted:run-orphan']);

    // Sibling queue run is unaffected by q-deleted's deletion
    const siblingRun = store.get('run-sibling')!;
    expect(siblingRun.invocations!['run-sibling:root']!.status).toBe('in-flight');
  });

  it('recovers a pending-dispatch Phase attempt by binding an existing enqueued task or re-dispatching (FR-R5-F08)', async () => {
    const store = createStore();
    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'run-pending-disp',
      workflow: workflowWithManualHandoff,
      effectiveWorkflows: [workflowWithManualHandoff],
      effectivePhases: phases,
      startedAt: 1000,
      queueId: 'q-1'
    });
    if (snap.outcome !== 'created') throw new Error('Snapshot failed');
    store.seed(snap.run);

    // Simulate crash inside dispatchPhase after pending-dispatch was persisted
    await expect(
      dispatchComposableNode(
        {
          connectedRuns: store,
          dispatchPhase: async () => {
            throw new Error('crash-mid-dispatch');
          }
        },
        {
          run: snap.run,
          invocationId: snap.rootInvocationId,
          nodeId: 'n1',
          startedAt: 1010
        }
      )
    ).rejects.toThrow('crash-mid-dispatch');

    const crashedRun = store.get('run-pending-disp')!;
    expect(crashedRun.invocations![snap.rootInvocationId]!.attemptsByNodeId['n1']![0]!.status).toBe(
      'pending-dispatch'
    );

    const recovery = new WorkflowRecoveryService({
      connectedRuns: store,
      dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-recovered-1' })
    });

    const reconciled = await recovery.reconcileRun('run-pending-disp', 2000);
    expect(reconciled!.disposition!.status).toBe('pending-dispatch-recovered');
    const recoveredAttempt =
      reconciled!.run.invocations![snap.rootInvocationId]!.attemptsByNodeId['n1']![0]!;
    expect(recoveredAttempt.status).toBe('in-flight');
    expect(recoveredAttempt.queueItemId).toBe('qi-recovered-1');
  });

  it('falls back to paused with recovery-uncertain-effect when accepted-handoff redispatch fails (FR-R5-F08)', async () => {
    const store = createStore();
    const { dispatchPhase, rootInvocationId } = await createStartedRun(store);

    await completeComposableNodeAttempt(
      { connectedRuns: store, dispatchPhase },
      {
        run: store.get('run-rec-1')!,
        invocationId: rootInvocationId,
        nodeId: 'n1',
        status: 'completed',
        completedAt: 1050
      }
    );

    const waitingRun = store.get('run-rec-1')!;
    await continueWaitingHandoff(
      { connectedRuns: store },
      {
        run: waitingRun,
        expectedRevision: waitingRun.revision,
        invocationId: rootInvocationId,
        targetNodeId: 'n2',
        request: {
          pipelineId: 'n2',
          workflowId: 'wf-recovery',
          inputs: [{ portId: 'promptOverride', type: 'text', value: 'use-persisted-envelope' }],
          supplemental: [],
          outputs: []
        },
        acceptedAt: 1100,
        deferDispatch: true
      }
    );

    const recovery = new WorkflowRecoveryService({
      connectedRuns: store,
      dispatchPhase: async () => ({ outcome: 'rejected', reason: 'launcher-unavailable' })
    });

    const reconciled = await recovery.reconcileRun('run-rec-1', 2000);
    expect(reconciled!.disposition!.status).toBe('uncertain-effect-paused');
    expect(reconciled!.disposition!.reasonCode).toBe('handoff-redispatch-failed');
    const rootFrame = reconciled!.run.invocations![rootInvocationId]!;
    expect(rootFrame.status).toBe('paused');
    expect(rootFrame.controlMarkers?.manualPauseCause).toBe('recovery-uncertain-effect');
  });

  it('preserves an in-flight leaf Phase attempt as in-flight (mutated: false) when its backing queue item is still unstarted pending (BUG-001, FR-008)', async () => {
    const store = createStore();
    const { dispatchPhase, rootInvocationId } = await createStartedRun(store, 'run-pending-keep', 'q-1');
    const before = store.get('run-pending-keep')!;

    const recovery = new WorkflowRecoveryService({
      connectedRuns: store,
      dispatchPhase,
      isQueueOrTaskPresent: () => true,
      isAttemptPendingInQueue: (_queueId, _run, _frame, attempt) => attempt.queueItemId === 'qi-1',
      checkDurableAttemptEvidence: () => ({ completed: false })
    });

    const reconciled = await recovery.reconcileRun('run-pending-keep', 2000);
    expect(reconciled).toBeDefined();
    expect(reconciled?.mutated).toBe(false);
    expect(reconciled?.disposition).toBeNull();
    expect(reconciled?.run.revision).toBe(before.revision);
    const rootFrame = reconciled!.run.invocations![rootInvocationId]!;
    expect(rootFrame.status).toBe('in-flight');
    expect(rootFrame.controlMarkers?.manualPauseCause ?? null).toBeNull();
    // 265 BUG-003 (FR-015): unstarted pending leaf attempt stays 'pending'.
    expect(attemptsForNode(rootFrame, 'n1').at(0)?.status).toBe('pending');
  });

  it('cancels a run as orphaned-canceled when its backing task row is missing or canceled (BUG-001, FR-008)', async () => {
    const store = createStore();
    const { dispatchPhase, rootInvocationId } = await createStartedRun(store, 'run-missing-row', 'q-1');

    const recovery = new WorkflowRecoveryService({
      connectedRuns: store,
      dispatchPhase,
      isQueueOrTaskPresent: () => false,
      isAttemptPendingInQueue: () => false,
      checkDurableAttemptEvidence: () => ({ completed: false })
    });

    const reconciled = await recovery.reconcileRun('run-missing-row', 2000);
    expect(reconciled?.mutated).toBe(true);
    expect(reconciled?.disposition?.status).toBe('orphaned-canceled');
    expect(reconciled?.run.invocations?.[rootInvocationId]?.status).toBe('canceled');
  });

  it('still pauses an already-started interrupted leaf attempt as recovery-uncertain-effect when isAttemptPendingInQueue is false (BUG-001, 262 FR-006)', async () => {
    const store = createStore();
    const { dispatchPhase, rootInvocationId } = await createStartedRun(store, 'run-started-crash', 'q-1');

    const recovery = new WorkflowRecoveryService({
      connectedRuns: store,
      dispatchPhase,
      isQueueOrTaskPresent: () => true,
      isAttemptPendingInQueue: () => false,
      checkDurableAttemptEvidence: () => ({ completed: false })
    });

    const reconciled = await recovery.reconcileRun('run-started-crash', 2000);
    expect(reconciled?.mutated).toBe(true);
    expect(reconciled?.disposition?.status).toBe('uncertain-effect-paused');
    const rootFrame = reconciled!.run.invocations![rootInvocationId]!;
    expect(rootFrame.status).toBe('paused');
    expect(rootFrame.controlMarkers?.manualPauseCause).toBe('recovery-uncertain-effect');
    expect(attemptsForNode(rootFrame, 'n1').at(0)?.status).toBe('paused');
  });

  it('returns isQueueOrTaskLive === false for a paused root whose cleared task completed in history, while preserving in-flight durable history and paused live rows (267 BUG-002, FR-008, SC-007)', async () => {
    const store = createStore();
    const { dispatchPhase, rootInvocationId } = await createStartedRun(store, 'run-88aa', 'q-1');
    const started = store.get('run-88aa')!;
    const rootFrame = started.invocations![rootInvocationId]!;
    const activeAttempt = attemptsForNode(rootFrame, 'n1').at(0)!;
    const historyStore = {
      list: () => [
        { featureId: activeAttempt.queueItemId!, terminalStatus: 'completed' as const }
      ]
    };

    // (b) in-flight frame with missing queue row and durable completed history remains live
    //     so Step 4 can settle forward.
    expect(
      isQueueOrTaskLive({
        store: {
          getConnectedRuns: () => ({ 'run-88aa': started }),
          getRunMap: () => ({}),
          getQueue: (_queueId: string) => ({ requests: [] }),
          getQueueRegistry: () => ({ entries: [{ id: 'q-1' }] })
        },
        historyStore,
        queueId: 'q-1',
        rootRunId: 'run-88aa'
      })
    ).toBe(true);

    // Pause root & leaf attempt under recovery-uncertain-effect (88aa5a9e shape).
    const pausedFrame = {
      ...recordNodeAttempt(rootFrame, { ...activeAttempt, status: 'paused', completedAt: 1500 }),
      status: 'paused' as const,
      controlMarkers: pauseInvocationControlMarkers(
        rootFrame.controlMarkers,
        1500,
        'recovery-uncertain-effect'
      )
    };
    const pausedRun = upsertInvocationFrame(started, pausedFrame);
    store.seed(pausedRun);

    // (a) paused root with missing/cleared queue row returns false despite completed history
    //     and reconciles to orphaned-canceled via Step 2 without dispatching any successor.
    const liveStore = {
      getConnectedRuns: () => ({ 'run-88aa': store.get('run-88aa')! }),
      getRunMap: () => ({}),
      getQueue: (_queueId: string) => ({ requests: [] }),
      getQueueRegistry: () => ({ entries: [{ id: 'q-1' }] })
    };
    expect(
      isQueueOrTaskLive({
        store: liveStore,
        historyStore,
        queueId: 'q-1',
        rootRunId: 'run-88aa'
      })
    ).toBe(false);

    const terminalMarks: string[] = [];
    const releasedLeases: string[] = [];
    const recovery = new WorkflowRecoveryService({
      connectedRuns: store,
      dispatchPhase,
      isQueueOrTaskPresent: (queueId, rootRunId) =>
        isQueueOrTaskLive({ store: liveStore, historyStore, queueId, rootRunId }),
      isAttemptPendingInQueue: () => false,
      checkDurableAttemptEvidence: () => ({ completed: true, status: 'completed' }),
      controlAdmission: {
        reconcileControlRoot: async () => ({ mutated: false, ledger: { permits: {} } }),
        markRootTerminal: async (inp: { ledgerRunId: string; status: string }) => {
          terminalMarks.push(`${inp.ledgerRunId}:${inp.status}`);
          return true;
        }
      } as never,
      releaseQueueLease: async (qId, rId) => {
        releasedLeases.push(`${qId}:${rId}`);
      }
    });
    const pausedWithLink: ConnectedWorkflowRun = {
      ...pausedRun,
      controlState: Object.freeze({
        version: 1,
        ledgerRunId: 'run-88aa'
      }) as NonNullable<ConnectedWorkflowRun['controlState']>
    };
    store.seed(pausedWithLink);

    const reconciled = await recovery.reconcileRun('run-88aa', 2500);
    expect(reconciled?.mutated).toBe(true);
    expect(reconciled?.disposition?.status).toBe('orphaned-canceled');
    expect(reconciled?.run.invocations?.[rootInvocationId]?.status).toBe('canceled');
    expect(terminalMarks).toEqual(['run-88aa:canceled']);
    expect(releasedLeases).toEqual(['q-1:run-88aa']);

    // (c) explicit operator-pause / spend-bound-exceeded / credit-exhausted roots whose queue
    //     row is still present and non-canceled remain live.
    for (const cause of ['operator-pause', 'spend-bound-exceeded', 'credit-exhausted'] as const) {
      const explicitPaused = upsertInvocationFrame(started, {
        ...pausedFrame,
        controlMarkers: pauseInvocationControlMarkers(rootFrame.controlMarkers, 1500, cause)
      });
      expect(
        isQueueOrTaskLive({
          store: {
            getConnectedRuns: () => ({ 'run-88aa': explicitPaused }),
            getRunMap: () => ({}),
            getQueue: (_queueId: string) => ({
              requests: [{ id: activeAttempt.queueItemId!, status: 'paused' }]
            }),
            getQueueRegistry: () => ({ entries: [{ id: 'q-1' }] })
          },
          historyStore,
          queueId: 'q-1',
          rootRunId: 'run-88aa'
        })
      ).toBe(true);
    }
  });
});

describe('Round 10 M055 — idempotent double-restart recovery safety net', () => {
  it('pauses both nested child and ancestor root when accepted-handoff redispatch fails, and is idempotent on second restart', async () => {
    const childWf: WorkflowDefinition = {
      workflowId: 'wf-m055-child',
      name: 'Child Manual Handoff',
      version: 1,
      startNodeIds: ['c1'],
      nodes: [
        { nodeId: 'c1', kind: 'phase', phaseId: 'p1' },
        { nodeId: 'c2', kind: 'phase', phaseId: 'p2' }
      ],
      connections: [{ from: { nodeId: 'c1' }, to: { kind: 'node', nodeId: 'c2' }, handoff: 'manual' }]
    };
    const rootWf: WorkflowDefinition = {
      workflowId: 'wf-m055-root',
      name: 'Root Calling Child',
      version: 1,
      startNodeIds: ['call-child'],
      nodes: [{ nodeId: 'call-child', kind: 'workflow', workflowId: 'wf-m055-child' }],
      connections: [{ from: { nodeId: 'call-child' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }]
    };

    const store = createStore();
    let dispatchCalls = 0;
    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'run-m055-nested-pause',
      workflow: rootWf,
      effectiveWorkflows: [rootWf, childWf],
      effectivePhases: phases,
      startedAt: 1000,
      queueId: 'q-m055'
    });
    if (snap.outcome !== 'created') throw new Error('snapshot failed');
    store.seed(snap.run);

    const step1 = await dispatchComposableNode(
      {
        connectedRuns: store,
        dispatchPhase: async () => {
          dispatchCalls += 1;
          return { outcome: 'dispatched', queueItemId: `qi-${dispatchCalls}` };
        }
      },
      { run: snap.run, invocationId: snap.rootInvocationId, nodeId: 'call-child', startedAt: 1010 }
    );
    if (step1.outcome !== 'phase-dispatched') throw new Error('expected child dispatch');
    const childInvocationId = step1.invocationId;

    await completeComposableNodeAttempt(
      {
        connectedRuns: store,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-unused' })
      },
      {
        run: store.get('run-m055-nested-pause')!,
        invocationId: childInvocationId,
        nodeId: 'c1',
        status: 'completed',
        completedAt: 1050
      }
    );

    // Accept manual handoff on child with deferDispatch so child holds an accepted envelope
    const waitingRun = store.get('run-m055-nested-pause')!;
    const accepted = await continueWaitingHandoff(
      { connectedRuns: store },
      {
        run: waitingRun,
        expectedRevision: waitingRun.revision,
        invocationId: childInvocationId,
        targetNodeId: 'c2',
        request: {
          pipelineId: 'c2',
          workflowId: 'wf-m055-child',
          inputs: [{ portId: 'note', type: 'text', value: 'resume-child' }],
          supplemental: [],
          outputs: []
        },
        acceptedAt: 1100,
        deferDispatch: true
      }
    );
    expect(accepted.outcome).toBe('accepted');

    // Recovery attempts redispatch, which rejects -> pauses BOTH child and root ancestor!
    let recoveryDispatchCalls = 0;
    const recovery = new WorkflowRecoveryService({
      connectedRuns: store,
      dispatchPhase: async () => {
        recoveryDispatchCalls += 1;
        return { outcome: 'rejected', reason: 'queue-full', detail: 'simulated redispatch failure' };
      }
    });

    const first = await recovery.reconcileRun('run-m055-nested-pause', 2000);
    expect(first?.mutated).toBe(true);
    expect(first?.disposition?.status).toBe('uncertain-effect-paused');
    expect(first?.disposition?.reasonCode).toBe('handoff-redispatch-failed');
    expect(first?.run.invocations?.[childInvocationId]?.status).toBe('paused');
    expect(first?.run.invocations?.[snap.rootInvocationId]?.status).toBe('paused');
    expect(first?.run.invocations?.[snap.rootInvocationId]?.controlMarkers?.manualPauseCause).toBe(
      'recovery-uncertain-effect'
    );
    expect(recoveryDispatchCalls).toBe(1);

    // Second restart is idempotent: zero mutations and zero duplicate dispatches
    const second = await recovery.reconcileRun('run-m055-nested-pause', 2100);
    expect(second?.mutated).toBe(false);
    expect(recoveryDispatchCalls).toBe(1);
    expect(second?.run.invocations?.[snap.rootInvocationId]?.status).toBe('paused');
  });

  it('recovers a Repeat post-pass advance to the next iteration and is idempotent on second restart', async () => {
    const bodyWf: WorkflowDefinition = {
      workflowId: 'wf-m055-repeat-body',
      name: 'Repeat Body',
      version: 1,
      startNodeIds: ['b1'],
      nodes: [{ nodeId: 'b1', kind: 'phase', phaseId: 'p1' }],
      connections: [{ from: { nodeId: 'b1' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }],
      decisionResults: {
        version: 1,
        fields: [{ fieldId: 'approved', type: 'boolean', required: true }],
        bindings: [{ fieldId: 'approved', source: { kind: 'node-result', nodeId: 'b1', fieldId: 'approved' } }]
      }
    };
    const rootWf: WorkflowDefinition = {
      workflowId: 'wf-m055-repeat-root',
      name: 'Repeat Root',
      version: 1,
      startNodeIds: ['rep'],
      nodes: [
        {
          nodeId: 'rep',
          kind: 'workflow',
          workflowId: 'wf-m055-repeat-body',
          control: {
            version: 1,
            kind: 'repeat',
            maxIterations: 3,
            until: {
              version: 1,
              kind: 'typed',
              test: {
                left: { source: 'result-field', fieldId: 'approved' },
                operator: 'equals',
                right: true
              }
            },
            carry: []
          }
        }
      ],
      connections: [{ from: { nodeId: 'rep' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }]
    };

    const store = createStore();
    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'run-m055-repeat-adv',
      workflow: rootWf,
      effectiveWorkflows: [rootWf, bodyWf],
      effectivePhases: phases,
      startedAt: 1000,
      queueId: 'q-m055-rep'
    });
    if (snap.outcome !== 'created') throw new Error('snapshot failed');

    // Simulate crash right after pass-1 child completed, before parent Repeat advanced to pass 2
    const rootFrame = snap.run.invocations![snap.rootInvocationId]!;
    const pass1ParentAttempt = createNodeAttemptRecord({
      frame: rootFrame,
      nodeId: 'rep',
      nodeKind: 'workflow',
      targetDefinitionId: 'wf-m055-repeat-body',
      attemptIndex: 1,
      inputEnvelope: {
        envelopeId: 'env-rep-1',
        invocationId: snap.rootInvocationId,
        targetNodeId: 'rep',
        source: 'binding',
        inputsByPort: {},
        localInputs: [],
        outputTargetOverrides: [],
        acceptedAt: 1010
      },
      startedAt: 1010
    });
    const pass1ChildFrame = createChildWorkflowInvocationFrame({
      parentFrame: rootFrame,
      callNodeId: 'rep',
      parentAttemptId: pass1ParentAttempt.attemptId,
      childWorkflow: bodyWf,
      boundInputs: {},
      startedAt: 1010
    });
    const pass1LeafAttempt = createNodeAttemptRecord({
      frame: pass1ChildFrame,
      nodeId: 'b1',
      nodeKind: 'phase',
      targetDefinitionId: 'p1',
      attemptIndex: 1,
      inputEnvelope: {
        envelopeId: 'env-b1-1',
        invocationId: pass1ChildFrame.invocationId,
        targetNodeId: 'b1',
        source: 'binding',
        inputsByPort: {},
        localInputs: [],
        outputTargetOverrides: [],
        acceptedAt: 1010
      },
      startedAt: 1010
    });
    const completedPass1Child = recordNodeAttempt(pass1ChildFrame, {
      ...pass1LeafAttempt,
      status: 'completed',
      completedAt: 1050,
      declaredOutputs: Object.freeze({
        approved: Object.freeze({ portId: 'approved', type: 'text', value: 'false' })
      })
    });
    const pass1ChildId = pass1ChildFrame.invocationId;
    const withParentAttempt = recordNodeAttempt(rootFrame, {
      ...pass1ParentAttempt,
      childInvocationId: pass1ChildId
    });
    let seeded = upsertInvocationFrame(snap.run, withParentAttempt);
    seeded = upsertInvocationFrame(seeded, {
      ...completedPass1Child,
      activeNodeId: null,
      status: 'completed',
      completedAt: 1050
    });
    store.seed(seeded);

    let dispatchCount = 0;
    const recovery = new WorkflowRecoveryService({
      connectedRuns: store,
      dispatchPhase: async () => {
        dispatchCount += 1;
        return { outcome: 'dispatched', queueItemId: `qi-pass2-${dispatchCount}` };
      },
      isAttemptPendingInQueue: () => true,
      repeatExecutor: {
        initializeRepeatFrame: async () => ({ ok: true }),
        settleRepeatPass: async () => ({ ok: true, action: { kind: 'advance' } })
      } as never
    });

    const first = await recovery.reconcileRun('run-m055-repeat-adv', 2000);
    expect(first?.mutated).toBe(true);
    expect(first?.disposition?.reasonCode).toBe('repeat-post-pass-reconciled');
    expect(dispatchCount).toBe(1);
    const parentAfter = first?.run.invocations?.[snap.rootInvocationId];
    const pass2ChildId = attemptsForNode(parentAfter, 'rep').at(-1)?.childInvocationId ?? '';
    expect(pass2ChildId.length).toBeGreaterThan(0);
    expect(first?.run.invocations?.[pass2ChildId]?.status).toBe('in-flight');

    // Second restart sees pass 2 pending in queue -> zero duplicate dispatches
    const second = await recovery.reconcileRun('run-m055-repeat-adv', 2100);
    expect(dispatchCount).toBe(1);
    expect(second?.run.invocations?.[pass2ChildId]?.status).toBe('in-flight');
  });

  it('completes a parent workflow after a candidate-block child already committed its winner, and is idempotent on second restart', async () => {
    const cbWf: WorkflowDefinition = {
      workflowId: 'wf-m055-cb',
      name: 'Candidate Block Child',
      version: 1,
      control: {
        version: 1,
        kind: 'candidate-block',
        availabilityPolicy: 'first-ready',
        candidates: [{ candidateId: 'cand-1', nodeId: 'cb-p1', priority: 1, maxAttempts: 2 }]
      },
      startNodeIds: ['cb-p1'],
      nodes: [{ nodeId: 'cb-p1', kind: 'phase', phaseId: 'p1' }],
      connections: [{ from: { nodeId: 'cb-p1' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }]
    };
    const rootWf: WorkflowDefinition = {
      workflowId: 'wf-m055-cb-root',
      name: 'Root Calling Candidate Block',
      version: 1,
      startNodeIds: ['call-cb'],
      nodes: [{ nodeId: 'call-cb', kind: 'workflow', workflowId: 'wf-m055-cb' }],
      connections: [{ from: { nodeId: 'call-cb' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }]
    };

    const store = createStore();
    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'run-m055-cb-parent',
      workflow: rootWf,
      effectiveWorkflows: [rootWf, cbWf],
      effectivePhases: phases,
      startedAt: 1000,
      queueId: 'q-m055-cb'
    });
    if (snap.outcome !== 'created') throw new Error('snapshot failed');

    const rootFrame = snap.run.invocations![snap.rootInvocationId]!;
    const parentAttempt = createNodeAttemptRecord({
      frame: rootFrame,
      nodeId: 'call-cb',
      nodeKind: 'workflow',
      targetDefinitionId: 'wf-m055-cb',
      attemptIndex: 1,
      inputEnvelope: {
        envelopeId: 'env-call-cb-1',
        invocationId: snap.rootInvocationId,
        targetNodeId: 'call-cb',
        source: 'binding',
        inputsByPort: {},
        localInputs: [],
        outputTargetOverrides: [],
        acceptedAt: 1010
      },
      startedAt: 1010
    });
    const cbChildFrame = createChildWorkflowInvocationFrame({
      parentFrame: rootFrame,
      callNodeId: 'call-cb',
      parentAttemptId: parentAttempt.attemptId,
      childWorkflow: cbWf,
      boundInputs: {},
      startedAt: 1010
    });
    const cbChildId = cbChildFrame.invocationId;
    const withParentAttempt = recordNodeAttempt(rootFrame, {
      ...parentAttempt,
      childInvocationId: cbChildId
    });
    let seeded = upsertInvocationFrame(snap.run, withParentAttempt);
    seeded = upsertInvocationFrame(seeded, {
      ...cbChildFrame,
      activeNodeId: null
    });
    store.seed(seeded);

    const fakeCandidateBlockExecutor = {
      getLedgerStore: () => ({
        getRoot: () => ({
          framesByKey: {
            [cbChildId]: {
              kind: 'candidate-block',
              status: 'completed',
              returnCommitId: 'rc-1',
              winningCandidateId: 'cand-1',
              winningAttemptId: 'att-win-1',
              candidateSlots: [{ candidateId: 'cand-1', nodeId: 'cb-p1', status: 'succeeded' }]
            }
          },
          attemptsById: {
            'att-win-1': {
              attemptId: 'att-win-1',
              stage: 'settled',
              terminalStatus: 'completed'
            }
          }
        })
      })
    };

    const recovery = new WorkflowRecoveryService({
      connectedRuns: store,
      dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-never' }),
      candidateBlockExecutor: fakeCandidateBlockExecutor as never
    });

    const first = await recovery.reconcileRun('run-m055-cb-parent', 2000);
    expect(first?.mutated).toBe(true);
    expect(first?.run.invocations?.[cbChildId]?.status).toBe('completed');
    expect(first?.run.invocations?.[snap.rootInvocationId]?.status).toBe('completed');

    // Second restart sees completed run -> idempotent no-op
    const second = await recovery.reconcileRun('run-m055-cb-parent', 2100);
    expect(second?.mutated).toBe(false);
    expect(second?.run.invocations?.[snap.rootInvocationId]?.status).toBe('completed');
  });

  it('handles Repeat failed and paused last-iteration outcomes on recovery, honoring on-failure connections (L188)', async () => {
    const bodyWf: WorkflowDefinition = {
      workflowId: 'wf-l188-body',
      name: 'Repeat Body L188',
      version: 1,
      startNodeIds: ['b1'],
      nodes: [{ nodeId: 'b1', kind: 'phase', phaseId: 'p1' }],
      connections: [{ from: { nodeId: 'b1' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }],
      decisionResults: {
        version: 1,
        fields: [{ fieldId: 'approved', type: 'boolean', required: true }],
        bindings: [{ fieldId: 'approved', source: { kind: 'node-result', nodeId: 'b1', fieldId: 'approved' } }]
      }
    };

    const runCase = async (onExhausted: 'fail' | 'pause') => {
      const rootWf: WorkflowDefinition = {
        workflowId: `wf-l188-root-${onExhausted}`,
        name: `Repeat Root ${onExhausted}`,
        version: 1,
        startNodeIds: ['rep'],
        nodes: [
          {
            nodeId: 'rep',
            kind: 'workflow',
            workflowId: 'wf-l188-body',
            control: {
              version: 1,
              kind: 'repeat',
              maxIterations: 2,
              onExhausted,
              until: {
                version: 1,
                kind: 'typed',
                test: {
                  left: { source: 'result-field', fieldId: 'approved' },
                  operator: 'equals',
                  right: true
                }
              },
              carry: []
            }
          },
          { nodeId: 'recover-fail', kind: 'phase', phaseId: 'p2' }
        ],
        connections: [
          {
            from: { nodeId: 'rep' },
            to: { kind: 'node', nodeId: 'recover-fail' },
            condition: {
              left: { source: 'node-status', nodeId: 'rep' },
              operator: 'equals',
              right: 'failed'
            }
          },
          { from: { nodeId: 'recover-fail' }, to: { nodeId: '', kind: 'return' } }
        ]
      };

      const store = createStore();
      const snap = createComposableWorkflowRunSnapshot({
        connectedRunId: `run-l188-${onExhausted}`,
        workflow: rootWf,
        effectiveWorkflows: [rootWf, bodyWf],
        effectivePhases: phases,
        startedAt: 1000,
        queueId: 'q-l188'
      });
      if (snap.outcome !== 'created') throw new Error('snapshot failed');

      const rootFrame = snap.run.invocations![snap.rootInvocationId]!;
      const parentAttempt = createNodeAttemptRecord({
        frame: rootFrame,
        nodeId: 'rep',
        nodeKind: 'workflow',
        targetDefinitionId: 'wf-l188-body',
        attemptIndex: 2,
        inputEnvelope: {
          envelopeId: 'env-rep-2',
          invocationId: snap.rootInvocationId,
          targetNodeId: 'rep',
          source: 'binding',
          inputsByPort: {},
          localInputs: [],
          outputTargetOverrides: [],
          acceptedAt: 1010
        },
        startedAt: 1010
      });
      const childFrame = createChildWorkflowInvocationFrame({
        parentFrame: rootFrame,
        callNodeId: 'rep',
        parentAttemptId: parentAttempt.attemptId,
        childWorkflow: bodyWf,
        boundInputs: {},
        startedAt: 1010
      });
      const leafAtt = createNodeAttemptRecord({
        frame: childFrame,
        nodeId: 'b1',
        nodeKind: 'phase',
        targetDefinitionId: 'p1',
        attemptIndex: 1,
        inputEnvelope: {
          envelopeId: 'env-b1-1',
          invocationId: childFrame.invocationId,
          targetNodeId: 'b1',
          source: 'binding',
          inputsByPort: {},
          localInputs: [],
          outputTargetOverrides: [],
          acceptedAt: 1010
        },
        startedAt: 1010
      });
      const completedChild = {
        ...recordNodeAttempt(childFrame, {
          ...leafAtt,
          status: 'completed' as const,
          completedAt: 1050,
          declaredOutputs: Object.freeze({
            approved: Object.freeze({ portId: 'approved', type: 'text', value: 'false' })
          })
        }),
        status: 'completed' as const,
        activeNodeId: null,
        completedAt: 1050
      };
      let seeded = upsertInvocationFrame(
        snap.run,
        recordNodeAttempt(rootFrame, { ...parentAttempt, childInvocationId: childFrame.invocationId })
      );
      seeded = upsertInvocationFrame(seeded, completedChild);
      store.seed(seeded);

      const dispatchedNodes: string[] = [];
      const recovery = new WorkflowRecoveryService({
        connectedRuns: store,
        dispatchPhase: async (d) => {
          dispatchedNodes.push(d.node.nodeId);
          return { outcome: 'dispatched', queueItemId: `qi-${dispatchedNodes.length}` };
        }
      });

      const res = await recovery.reconcileRun(`run-l188-${onExhausted}`, 2000);
      return { res, dispatchedNodes, rootInvocationId: snap.rootInvocationId };
    };

    // Case 1: onExhausted='fail' -> routes along on-failure connection to 'recover-fail'!
    const failedCase = await runCase('fail');
    expect(failedCase.res?.mutated).toBe(true);
    expect(failedCase.dispatchedNodes).toEqual(['recover-fail']);
    expect(failedCase.res?.run.invocations?.[failedCase.rootInvocationId]?.activeNodeId).toBe(
      'recover-fail'
    );

    // Case 2: onExhausted='pause' -> pauses root cleanly without dispatching anything
    const pausedCase = await runCase('pause');
    expect(pausedCase.res?.mutated).toBe(true);
    expect(pausedCase.dispatchedNodes).toEqual([]);
    expect(pausedCase.res?.run.invocations?.[pausedCase.rootInvocationId]?.status).toBe('paused');
  });
});
