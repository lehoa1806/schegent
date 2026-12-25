import { describe, expect, it } from 'vitest';
import { createConnectedRunService } from '../../../../src/activation/ui-wiring';
import { CONTROL_LEDGER_VERSION, type ControlLedger, type RootControlState } from '../../../../src/contracts/control-ledger';
import type { PhaseDefinition } from '../../../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../../../src/contracts/workflow-definitions';
import type { ConnectedWorkflowRun } from '../../../../src/state/connected-workflow-run';
import { createComposableWorkflowRunSnapshot } from '../../../../src/services/workflow-execution/connected-run-factory';
import { buildForEachFrameKey } from '../../../../src/services/workflow-execution/foreach-executor';
import { buildRepeatFrameKey } from '../../../../src/services/workflow-execution/repeat-executor';
import {
  completeComposableNodeAttempt,
  dispatchComposableNode
} from '../../../../src/services/workflow-execution/connected-run-coordinator';
import {
  buildAncestryEvidenceMetadata,
  buildWorkflowRunControlProjection,
  describeWorkflowPauseCause
} from '../../../../src/services/workflow-execution/workflow-control-projector';
import { isNodeStartable, projectConnectedRun } from '../../../../src/ui/sidebar/connected-run-projector';

const phases: readonly PhaseDefinition[] = [
  { phaseId: 'p-verify', name: 'Verify', version: 1, instruction: 'Run verification' }
];

const sharedChildWorkflow: WorkflowDefinition = {
  workflowId: 'wf-shared-child',
  name: 'Shared Child',
  version: 1,
  startNodeIds: ['v1'],
  nodes: [{ nodeId: 'v1', kind: 'phase', phaseId: 'p-verify' }],
  connections: []
};

const rootCallingSameChildTwice: WorkflowDefinition = {
  workflowId: 'wf-root-twice',
  name: 'Root Calling Same Child Twice',
  version: 1,
  startNodeIds: ['call-a'],
  nodes: [
    { nodeId: 'call-a', kind: 'workflow', workflowId: 'wf-shared-child' },
    { nodeId: 'call-b', kind: 'workflow', workflowId: 'wf-shared-child' }
  ],
  connections: [{ from: { nodeId: 'call-a' }, to: { kind: 'node', nodeId: 'call-b' } }]
};

describe('the node actions of a composable Workflow run', () => {
  const twoPhases: WorkflowDefinition = {
    workflowId: 'wf-two-phases',
    name: 'Two Phases',
    version: 1,
    startNodeIds: ['first'],
    nodes: [
      { nodeId: 'first', kind: 'phase', phaseId: 'p-verify' },
      { nodeId: 'second', kind: 'phase', phaseId: 'p-verify' }
    ],
    connections: [{ from: { nodeId: 'first' }, to: { kind: 'node', nodeId: 'second' } }]
  };

  async function runWithFirstNode(status: 'completed' | 'failed'): Promise<ConnectedWorkflowRun> {
    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'run-node-actions',
      workflow: twoPhases,
      effectiveWorkflows: [twoPhases],
      effectivePhases: phases,
      startedAt: 1000,
      queueId: 'q-proj'
    });
    if (snap.outcome !== 'created') throw new Error('Failed snapshot');
    let current: ConnectedWorkflowRun = snap.run;
    let rows = 0;
    const deps = {
      connectedRuns: {
        async compareAndSetConnectedRun(next: ConnectedWorkflowRun) {
          current = next;
          return { outcome: 'written' as const, run: next };
        }
      },
      dispatchPhase: async () => {
        rows += 1;
        return { outcome: 'dispatched' as const, queueItemId: `qi-${rows}` };
      }
    };
    await dispatchComposableNode(deps, {
      run: current,
      invocationId: snap.rootInvocationId,
      nodeId: 'first',
      startedAt: 1010
    });
    await completeComposableNodeAttempt(deps, {
      run: current,
      invocationId: snap.rootInvocationId,
      nodeId: 'first',
      status,
      completedAt: 1020
    });
    return current;
  }

  it('offers no node start on an ended attempt: the Retry is on the invocation, and only there', async () => {
    const run = await runWithFirstNode('failed');
    const failedRow = () => 'failed' as const;

    const projection = projectConnectedRun(run, failedRow);

    expect(projection.nodes.map((node) => [node.nodeId, node.state, node.actions])).toEqual([
      ['first', 'failed', []],
      ['second', 'unvisited', []]
    ]);
    expect(isNodeStartable(run, 'first', failedRow)).toBe(false);
    expect(projection.invocations?.at(0)?.allowedActions).toContain('retry-phase');
  });

  it('offers no node start on a finished node while the next one is in flight', async () => {
    const run = await runWithFirstNode('completed');

    const projection = projectConnectedRun(run, (row) => (row === 'qi-1' ? 'completed' : 'in-flight'));

    expect(projection.nodes.map((node) => [node.nodeId, node.state, node.attemptCount, node.actions])).toEqual([
      ['first', 'completed', 1, []],
      ['second', 'in-flight', 1, []]
    ]);
    expect(projection.invocations?.at(0)?.allowedActions).toContain('pause');
  });
});

describe('workflow-control-projector — US4: Bounded Ancestry Evidence & Control Projections (FR-R5-F03-T08, T09)', () => {
  it('assigns distinct invocationId and nodePath when the same child workflow is invoked from two parent nodes (/call-a vs /call-b)', async () => {
    let currentRun: ConnectedWorkflowRun | null = null;
    let seq = 0;
    const writer = {
      async compareAndSetConnectedRun(next: ConnectedWorkflowRun) {
        currentRun = next;
        return { outcome: 'written' as const, run: next };
      }
    };
    const dispatchPhase = async () => {
      seq += 1;
      return { outcome: 'dispatched' as const, queueItemId: `qi-${seq}` };
    };

    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'run-proj-1',
      workflow: rootCallingSameChildTwice,
      effectiveWorkflows: [rootCallingSameChildTwice, sharedChildWorkflow],
      effectivePhases: phases,
      startedAt: 1000,
      queueId: 'q-proj'
    });
    if (snap.outcome !== 'created') throw new Error('Failed snapshot');
    currentRun = snap.run;

    // 1. Dispatch call-a -> spawns first child invocation
    await dispatchComposableNode(
      { connectedRuns: writer, dispatchPhase },
      {
        run: currentRun,
        invocationId: snap.rootInvocationId,
        nodeId: 'call-a',
        startedAt: 1010
      }
    );

    const childAId = Object.keys(currentRun.invocations ?? {}).find(
      (id) => id !== snap.rootInvocationId
    )!;
    const evidenceA = buildAncestryEvidenceMetadata(currentRun, childAId, 'v1');
    expect(evidenceA).toEqual({
      rootRunId: 'run-proj-1',
      invocationId: childAId,
      parentInvocationId: snap.rootInvocationId,
      nodePath: '/call-a/v1',
      attemptId: `${childAId}:v1:attempt-1`,
      attemptIndex: 1,
      queueId: 'q-proj'
    });

    // 2. Complete child A -> advances parent to call-b -> spawns second child invocation
    await completeComposableNodeAttempt(
      { connectedRuns: writer, dispatchPhase },
      {
        run: currentRun,
        invocationId: childAId,
        nodeId: 'v1',
        status: 'completed',
        completedAt: 1020
      }
    );

    const childBId = Object.keys(currentRun.invocations ?? {}).find(
      (id) => id !== snap.rootInvocationId && id !== childAId
    )!;
    expect(childBId).toBeDefined();
    expect(childBId).not.toBe(childAId);

    const evidenceB = buildAncestryEvidenceMetadata(currentRun, childBId, 'v1');
    expect(evidenceB).toEqual({
      rootRunId: 'run-proj-1',
      invocationId: childBId,
      parentInvocationId: snap.rootInvocationId,
      nodePath: '/call-b/v1',
      attemptId: `${childBId}:v1:attempt-1`,
      attemptIndex: 1,
      queueId: 'q-proj'
    });

    // 3. Projection exposes both child invocations with accurate statuses and legal actions
    const projection = buildWorkflowRunControlProjection(currentRun);
    expect(projection.runId).toBe('run-proj-1');
    expect(projection.queueId).toBe('q-proj');
    expect(projection.activeInvocationId).toBe(childBId);
    expect(projection.invocations[childAId]?.status).toBe('completed');
    expect(projection.invocations[childAId]?.nodePath).toBe('/call-a/v1');
    expect(projection.invocations[childBId]?.status).toBe('in-flight');
    expect(projection.invocations[childBId]?.nodePath).toBe('/call-b/v1');
    expect(projection.invocations[childBId]?.allowedActions).toEqual(['pause', 'cancel']);
  });

  it('projects a node whose id is an Object.prototype member as not yet started, not as an error', () => {
    // `constructor` satisfies the id grammar. Before the node has run, a plain index read of
    // the attempts record answers with `Object`, which has no `.at`, so the projection threw.
    const prototypeNamedWorkflow: WorkflowDefinition = {
      workflowId: 'wf-prototype-named',
      name: 'Prototype Named Node',
      version: 1,
      startNodeIds: ['constructor'],
      nodes: [{ nodeId: 'constructor', kind: 'phase', phaseId: 'p-verify' }],
      connections: []
    };
    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'run-proj-2',
      workflow: prototypeNamedWorkflow,
      effectiveWorkflows: [prototypeNamedWorkflow],
      effectivePhases: phases,
      startedAt: 1000,
      queueId: 'q-proj'
    });
    if (snap.outcome !== 'created') throw new Error('Failed snapshot');

    const projection = projectConnectedRun(snap.run, () => null);

    expect(projection.nodes.map((node) => [node.nodeId, node.state, node.attemptCount])).toEqual([
      ['constructor', 'available', 0]
    ]);
  });

  it('describes recovery-uncertain-effect as an interrupted attempt with unconfirmed completion (BUG-001, FR-006)', () => {
    const desc = describeWorkflowPauseCause('recovery-uncertain-effect');
    expect(desc).not.toBeNull();
    expect(desc!.explanation).toContain('interrupted Phase attempt');
    expect(desc!.explanation).toContain('unconfirmed completion');
    expect(desc!.explanation).not.toContain('no live queue task');
  });

  it('passes control-ledger root to ForEach and Repeat node projections in sidebar listProjections (M018)', () => {
    const itemChildWf: WorkflowDefinition = {
      workflowId: 'wf-fe-item',
      name: 'Item Child',
      version: 1,
      inputs: [{ portId: 'item', label: 'Item', type: 'text', required: true }],
      startNodeIds: ['v1'],
      nodes: [{ nodeId: 'v1', kind: 'phase', phaseId: 'p-verify' }],
      connections: []
    };
    const parentWf: WorkflowDefinition = {
      workflowId: 'wf-fe-parent',
      name: 'ForEach Parent',
      version: 1,
      inputs: [{ portId: 'items', label: 'Items', type: 'local-file', required: true }],
      startNodeIds: ['fe-node'],
      nodes: [
        {
          nodeId: 'fe-node',
          kind: 'workflow',
          workflowId: 'wf-fe-item',
          control: {
            version: 1,
            kind: 'for-each',
            collection: { source: 'workflow-input', portId: 'items' },
            itemInputPortId: 'item',
            onItemError: 'stop'
          }
        },
        {
          nodeId: 'rep-node',
          kind: 'workflow',
          workflowId: 'wf-shared-child',
          control: {
            version: 1,
            kind: 'repeat',
            maxIterations: 3,
            until: {
              version: 1,
              kind: 'typed',
              test: { left: { source: 'result-field', fieldId: 'ok' }, operator: 'equals', right: true }
            },
            carry: []
          }
        }
      ],
      connections: [{ from: { nodeId: 'fe-node' }, to: { kind: 'node', nodeId: 'rep-node' } }]
    };
    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'run-fe-m018',
      workflow: parentWf,
      effectiveWorkflows: [parentWf, itemChildWf, sharedChildWorkflow],
      effectivePhases: phases,
      startedAt: 1000,
      queueId: 'default'
    });
    if (snap.outcome !== 'created') throw new Error('snapshot failed');

    const runWithControl: ConnectedWorkflowRun = {
      ...snap.run,
      controlState: Object.freeze({ version: 1 as const, ledgerRunId: 'run-fe-m018' })
    };
    const feFrameKey = buildForEachFrameKey(snap.rootInvocationId, 'fe-node');
    const repFrameKey = buildRepeatFrameKey(snap.rootInvocationId, 'rep-node');
    const ledgerRoot: RootControlState = {
      version: CONTROL_LEDGER_VERSION,
      ledgerRunId: 'run-fe-m018',
      connectedRunId: 'run-fe-m018',
      rootWorkflowId: 'wf-fe-parent',
      queueId: 'default',
      linkState: 'active',
      status: 'in-flight',
      fence: { primacyClaim: 'p1', queueClaim: 'q1', rootGeneration: 1 },
      rootBudget: { version: 1, maxPhaseAttempts: 20, budgetMode: 'count-only' },
      dispatchedAttempts: 2,
      settledMicrousd: 0,
      reservedMicrousd: 0,
      attemptsById: {},
      framesByKey: {
        [feFrameKey]: {
          frameKey: feFrameKey,
          parentFrameKey: snap.rootInvocationId,
          invocationId: `${snap.rootInvocationId}:fe-node`,
          kind: 'for-each',
          workflowId: 'wf-fe-parent',
          nodeId: 'fe-node',
          status: 'executing',
          dispatchedCount: 1,
          createdAt: 1000,
          updatedAt: 1001,
          forEachState: {
            collectionRef: 'items.json',
            collectionSha256: 'abc',
            totalItems: 3,
            itemCount: 3,
            currentIndex: 0,
            onItemError: 'stop',
            hasErrors: false,
            errorCount: 0,
            slots: [
              { index: 0, itemIndex: 0, itemKey: 'a', state: 'executing', status: 'in-flight', invocationId: 'inv-a', childInvocationId: 'inv-a' },
              { index: 1, itemIndex: 1, itemKey: 'b', state: 'pending', status: 'pending' },
              { index: 2, itemIndex: 2, itemKey: 'c', state: 'pending', status: 'pending' }
            ]
          }
        },
        [repFrameKey]: {
          frameKey: repFrameKey,
          parentFrameKey: snap.rootInvocationId,
          invocationId: `${snap.rootInvocationId}:rep-node`,
          kind: 'repeat',
          workflowId: 'wf-fe-parent',
          nodeId: 'rep-node',
          status: 'executing',
          dispatchedCount: 1,
          createdAt: 1000,
          updatedAt: 1001,
          repeatState: {
            iteration: 2,
            currentPass: 2,
            maxIterations: 3,
            conditionResult: 'false',
            carryValues: { note: 'pass-1-carry' },
            completedPasses: []
          }
        }
      },
      notificationsById: {},
      createdAt: 1000,
      updatedAt: 1001
    };
    const ledger: ControlLedger = {
      version: CONTROL_LEDGER_VERSION,
      revision: 3,
      nextWaitSequence: 1,
      roots: { 'run-fe-m018': ledgerRoot },
      quotaObservations: {},
      checks: {},
      waiters: [],
      permits: {}
    };

    const service = createConnectedRunService(
      {
        getConnectedRun: (id) => (id === 'run-fe-m018' ? runWithControl : null),
        getConnectedRuns: () => ({ 'run-fe-m018': runWithControl }),
        compareAndSetConnectedRun: async () => ({ outcome: 'written', run: runWithControl }),
        getRequest: () => null,
        getRawControlLedger: () => ledger
      },
      { list: () => [] }
    );

    const projected = service.listProjections().at(0);
    expect(projected).toBeDefined();
    const feNode = projected?.nodes.find((n) => n.nodeId === 'fe-node');
    expect(feNode?.forEachProjection?.itemCount).toBe(3);
    expect(feNode?.forEachProjection?.slots.map((s) => s.itemKey)).toEqual(['a', 'b', 'c']);
    expect(feNode?.forEachProjection?.slots.map((s) => s.state)).toEqual(['executing', 'pending', 'pending']);
    expect(feNode?.forEachProjection?.rootDispatchesUsed).toBe(2);
    expect(feNode?.forEachProjection?.rootMaxDispatches).toBe(20);

    const repNode = projected?.nodes.find((n) => n.nodeId === 'rep-node');
    expect(repNode?.repeatProjection?.iteration).toBe(2);
    expect(repNode?.repeatProjection?.conditionResult).toBe('false');
    expect(repNode?.repeatProjection?.carryValues).toEqual({ note: 'pass-1-carry' });
  });

  it('compares sidebar availability observations against production-epoch so ready observations project as fresh (O15)', () => {
    const nowMs = Date.now();
    const graph: WorkflowDefinition = {
      workflowId: 'wf-o15',
      name: 'WF O15',
      version: 1,
      nodes: [
        {
          nodeId: 'cand-node',
          kind: 'phase',
          phaseId: 'p-verify'
        }
      ],
      connections: [],
      startNodeIds: ['cand-node']
    };
    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'run-o15',
      workflow: graph,
      effectiveWorkflows: [graph],
      effectivePhases: phases,
      startedAt: nowMs - 1_000,
      queueId: 'default'
    });
    if (snap.outcome !== 'created') throw new Error('snapshot failed');

    const runWithControl: ConnectedWorkflowRun = {
      ...snap.run,
      controlState: Object.freeze({ version: 1 as const, ledgerRunId: 'run-o15' })
    };
    const ledgerRoot: RootControlState = {
      version: CONTROL_LEDGER_VERSION,
      ledgerRunId: 'run-o15',
      connectedRunId: 'run-o15',
      rootWorkflowId: 'wf-o15',
      queueId: 'default',
      linkState: 'active',
      status: 'in-flight',
      fence: { primacyClaim: 'p1', queueClaim: 'q1', rootGeneration: 1 },
      rootBudget: { version: 1, maxPhaseAttempts: 20, budgetMode: 'count-only' },
      dispatchedAttempts: 0,
      settledMicrousd: 0,
      reservedMicrousd: 0,
      attemptsById: {},
      framesByKey: {
        [`${snap.rootInvocationId}:cand-node`]: {
          frameKey: `${snap.rootInvocationId}:cand-node`,
          parentFrameKey: null,
          invocationId: snap.rootInvocationId,
          workflowId: 'wf-o15',
          nodeId: 'cand-node',
          kind: 'candidate-block',
          status: 'waiting-availability',
          frameGeneration: 1,
          dispatchedCount: 0,
          candidateSlots: [
            {
              candidateId: 'cand-1',
              nodeId: 'p-verify',
              backend: 'claude',
              priority: 1,
              authoredOrder: 0,
              dispatchedAttempts: 0,
              maxAttempts: 2,
              status: 'eligible',
              observationIds: ['quota:claude-main']
            }
          ],
          createdAt: nowMs - 1_000,
          updatedAt: nowMs - 500
        }
      },
      notificationsById: {},
      createdAt: nowMs - 1_000,
      updatedAt: nowMs - 500
    };
    const ledger: ControlLedger = {
      version: CONTROL_LEDGER_VERSION,
      revision: 2,
      nextWaitSequence: 1,
      roots: { 'run-o15': ledgerRoot },
      quotaObservations: {
        'quota:claude-main': {
          observationId: 'quota:claude-main',
          quotaKey: 'quota:claude-main',
          quotaId: 'quota:claude-main',
          backend: 'claude',
          generation: 1,
          status: 'ready',
          source: 'qualified-status',
          observedAt: nowMs - 5_000,
          hostEpoch: 'production-epoch',
          pollIndex: 0,
          checkAttempts: 1,
          capacity: 1
        }
      },
      checks: {},
      waiters: [],
      permits: {}
    };

    const service = createConnectedRunService(
      {
        getConnectedRun: (id) => (id === 'run-o15' ? runWithControl : null),
        getConnectedRuns: () => ({ 'run-o15': runWithControl }),
        compareAndSetConnectedRun: async () => ({ outcome: 'written', run: runWithControl }),
        getRequest: () => null,
        getRawControlLedger: () => ledger
      },
      { list: () => [] }
    );

    const projected = service.listProjections().at(0);
    expect(projected?.controlProjection?.candidates?.at(0)?.availabilityStatus).toBe('ready');
    expect(projected?.controlProjection?.candidates?.at(0)?.fresh).toBe(true);
  });
});
