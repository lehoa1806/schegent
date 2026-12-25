// FR-R5-F23 (SPEC-01, F23-T05, F23-T07) — Integration test for durable
// `ExecutionDecisionObservation` storage on `ConnectedWorkflowRun` and
// projection through `projectConnectedRun`.

import { describe, expect, it } from 'vitest';
import { validateExecutionDecisionObservation } from '../../src/contracts/execution-decision-observation';
import type { PhaseDefinition } from '../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../src/contracts/workflow-definitions';
import { buildConditionContext } from '../../src/services/workflow-execution/condition-context';
import {
  completeComposableNodeAttempt,
  recordChildTerminal
} from '../../src/services/workflow-execution/connected-run-coordinator';
import {
  createChildWorkflowInvocationFrame,
  createComposableWorkflowRunSnapshot,
  createNodeAttemptRecord
} from '../../src/services/workflow-execution/connected-run-factory';
import {
  buildRoutingDecisionObservation,
  selectNextNodes
} from '../../src/services/workflow-execution/next-node-selector';
import { assertConnectedRunStructure } from '../../src/state/connected-run-invariants';
import {
  appendAttempt,
  appendDecision,
  appendDecisionObservation,
  createConnectedRun,
  recordNodeAttempt,
  upsertInvocationFrame,
  type ConnectedWorkflowRun
} from '../../src/state/connected-workflow-run';
import { projectConnectedRun } from '../../src/ui/sidebar/connected-run-projector';

describe('Workflow decision observation persistence and projection (FR-R5-F23)', () => {
  const graph: WorkflowDefinition = {
    workflowId: 'wf-obs-integration',
    name: 'Observation Integration',
    version: 1,
    nodes: [
      { nodeId: 'analyze', pipelineId: 'p-analyze' },
      { nodeId: 'fix', pipelineId: 'p-fix' },
      { nodeId: 'ship', pipelineId: 'p-ship' }
    ],
    connections: [
      {
        from: { nodeId: 'analyze', portId: 'verdict' },
        to: { nodeId: 'fix', portId: 'brief' },
        priority: 1,
        condition: {
          left: { source: 'node-output', nodeId: 'analyze', field: 'verdict' },
          operator: 'equals',
          right: 'needs-fix'
        }
      },
      {
        from: { nodeId: 'analyze', portId: 'verdict' },
        to: { nodeId: 'ship', portId: 'brief' },
        isDefault: true
      }
    ],
    startNodeIds: ['analyze']
  };

  const pipelines = {
    'p-analyze': {
      id: 'p-analyze',
      name: 'Analyze',
      phases: [{ id: 'analyze', name: 'Analyze' }]
    },
    'p-fix': {
      id: 'p-fix',
      name: 'Fix',
      phases: [{ id: 'fix', name: 'Fix' }]
    },
    'p-ship': {
      id: 'p-ship',
      name: 'Ship',
      phases: [{ id: 'ship', name: 'Ship' }]
    }
  };

  it('persists ExecutionDecisionObservation on ConnectedWorkflowRun and projects per-node and run-level observations', () => {
    const initial = createConnectedRun({
      connectedRunId: 'cr-obs-1',
      workflowId: 'wf-obs-integration',
      graph,
      pipelines,
      startedAt: 1_700_000_000_000
    });
    const withAttempt = appendAttempt(initial, 'analyze', {
      queueItemId: 'q-analyze-1',
      startedAt: 1_700_000_001_000
    });

    const context = buildConditionContext([
      {
        nodeId: 'analyze',
        status: 'completed',
        outputs: [{ name: 'verdict', status: 'resolved', reference: 'clean' }]
      }
    ]);

    const decision = selectNextNodes({
      graph,
      nodeId: 'analyze',
      attemptIndex: 0,
      decidedAt: 1_700_000_002_000,
      context
    });
    const observation = buildRoutingDecisionObservation(
      {
        runId: withAttempt.connectedRunId,
        graph,
        nodeId: 'analyze',
        attemptIndex: 0,
        decidedAt: 1_700_000_002_000,
        iteration: 2,
        maxIterations: 3,
        retryCondition: 'issues > 0',
        capOutcome: 'continue-degraded',
        context
      },
      decision
    );

    const recorded = appendDecision(withAttempt, decision, observation);
    expect(recorded.decisionObservations).toHaveLength(1);
    expect(recorded.decisionObservations?.[0]?.exitReason).toBe('condition-cleared');
    expect(recorded.decisionObservations?.[0]?.branches.map((b) => b.disposition)).toEqual([
      'condition-false',
      'fallback'
    ]);

    const projected = projectConnectedRun(recorded, () => 'completed');
    expect(projected.decisionObservations).toHaveLength(1);
    const analyzeNode = projected.nodes.find((n) => n.nodeId === 'analyze');
    expect(analyzeNode?.decisionObservation?.decisionId).toBe(observation.decisionId);
    expect(analyzeNode?.decisionObservation?.branches[0]?.disposition).toBe('condition-false');
    expect(analyzeNode?.decisionObservation?.branches[1]?.disposition).toBe('fallback');
  });

  it('remains backward-compatible when ConnectedWorkflowRun has no decisionObservations', () => {
    const initial = createConnectedRun({
      connectedRunId: 'cr-obs-legacy',
      workflowId: 'wf-obs-integration',
      graph,
      pipelines,
      startedAt: 1_700_000_000_000
    });
    const projected = projectConnectedRun(initial, () => 'completed');
    expect(projected.decisionObservations).toBeUndefined();
    expect(projected.nodes.every((n) => n.decisionObservation === undefined)).toBe(true);

    const obs = buildRoutingDecisionObservation({
      runId: initial.connectedRunId,
      graph,
      nodeId: 'analyze',
      attemptIndex: 0,
      decidedAt: 1_700_000_005_000,
      context: buildConditionContext([])
    });
    const updated = appendDecisionObservation(initial, obs);
    expect(updated.decisionObservations).toHaveLength(1);
  });

  it('bounds and redacts routing observations across 3-level UUID nesting, long in-list conditions, long result values, and legacy child terminals (H29)', async () => {
    const uuidRunId = '550e8400-e29b-41d4-a716-446655440000';
    const longInValues = Array.from({ length: 40 }, (_, i) => `candidate-route-value-${String(i).padStart(2, '0')}`);
    const secretNearBoundary = ['sk', 'ant', 'abcdefghij1234567890ABCDEFGH'].join('-');
    // Put a secret right across byte 245..280 and astral emojis near byte 255 to test
    // redaction-before-truncation and surrogate-pair-safe UTF-8 slicing.
    const longObservedText = `${'x'.repeat(235)} ${secretNearBoundary} ${'🚀'.repeat(20)} ${'y'.repeat(700)}`;
    const longFieldKey = `very_long_output_field_name_${'k'.repeat(130)}`;

    const leafPhase: PhaseDefinition = {
      phaseId: 'p-leaf',
      name: 'Leaf Phase',
      version: 1,
      instruction: 'Run leaf',
      runner: 'claude'
    };
    const wfLevel3: WorkflowDefinition = {
      workflowId: 'wf-level-three-nested',
      name: 'Level 3',
      version: 1,
      startNodeIds: ['leaf-node-identifier'],
      nodes: [
        { nodeId: 'leaf-node-identifier', kind: 'phase', phaseId: 'p-leaf' },
        { nodeId: 'after-leaf', kind: 'phase', phaseId: 'p-leaf' }
      ],
      connections: [
        {
          from: { nodeId: 'leaf-node-identifier' },
          to: { kind: 'node', nodeId: 'after-leaf' },
          priority: 1,
          condition: {
            left: { source: 'node-output', nodeId: 'leaf-node-identifier', field: longFieldKey },
            operator: 'in',
            right: longInValues
          }
        },
        {
          from: { nodeId: 'leaf-node-identifier' },
          to: { kind: 'return', nodeId: '' },
          isDefault: true
        }
      ]
    };
    const wfLevel2: WorkflowDefinition = {
      workflowId: 'wf-level-two-nested',
      name: 'Level 2',
      version: 1,
      startNodeIds: ['call-level-three-node'],
      nodes: [{ nodeId: 'call-level-three-node', kind: 'workflow', workflowId: 'wf-level-three-nested' }],
      connections: [{ from: { nodeId: 'call-level-three-node' }, to: { kind: 'return', nodeId: '' } }]
    };
    const wfLevel1: WorkflowDefinition = {
      workflowId: 'wf-level-one-root',
      name: 'Level 1',
      version: 1,
      startNodeIds: ['call-level-two-node'],
      nodes: [{ nodeId: 'call-level-two-node', kind: 'workflow', workflowId: 'wf-level-two-nested' }],
      connections: [{ from: { nodeId: 'call-level-two-node' }, to: { kind: 'return', nodeId: '' } }]
    };

    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: uuidRunId,
      workflow: wfLevel1,
      effectiveWorkflows: [wfLevel1, wfLevel2, wfLevel3],
      effectivePhases: [leafPhase],
      startedAt: 1_700_000_000_000,
      queueId: 'default'
    });
    expect(snap.outcome).toBe('created');
    if (snap.outcome !== 'created') return;

    // Build 3 levels of nested invocation frames using the real factory (IDs grow > 256 bytes).
    const makeEnv = (invocationId: string, targetNodeId: string) =>
      Object.freeze({
        envelopeId: `env:${targetNodeId}`,
        invocationId,
        targetNodeId,
        source: 'binding' as const,
        inputsByPort: Object.freeze({}),
        localInputs: Object.freeze([]),
        outputTargetOverrides: Object.freeze([]),
        acceptedAt: 1_700_000_000_000
      });
    const rootFrame = snap.run.invocations![snap.rootInvocationId]!;
    const att1 = createNodeAttemptRecord({
      frame: rootFrame,
      nodeId: 'call-level-two-node',
      nodeKind: 'workflow',
      targetDefinitionId: 'wf-level-two-nested',
      inputEnvelope: makeEnv(rootFrame.invocationId, 'call-level-two-node'),
      attemptIndex: 1,
      startedAt: 1_700_000_001_000
    });
    const frame2 = createChildWorkflowInvocationFrame({
      parentFrame: rootFrame,
      callNodeId: 'call-level-two-node',
      parentAttemptId: att1.attemptId,
      childWorkflow: wfLevel2,
      boundInputs: {},
      startedAt: 1_700_000_001_000
    });
    const att2 = createNodeAttemptRecord({
      frame: frame2,
      nodeId: 'call-level-three-node',
      nodeKind: 'workflow',
      targetDefinitionId: 'wf-level-three-nested',
      inputEnvelope: makeEnv(frame2.invocationId, 'call-level-three-node'),
      attemptIndex: 1,
      startedAt: 1_700_000_002_000
    });
    const frame3 = createChildWorkflowInvocationFrame({
      parentFrame: frame2,
      callNodeId: 'call-level-three-node',
      parentAttemptId: att2.attemptId,
      childWorkflow: wfLevel3,
      boundInputs: {},
      startedAt: 1_700_000_002_000
    });
    const leafAttempt = createNodeAttemptRecord({
      frame: frame3,
      nodeId: 'leaf-node-identifier',
      nodeKind: 'phase',
      targetDefinitionId: 'p-leaf',
      inputEnvelope: makeEnv(frame3.invocationId, 'leaf-node-identifier'),
      attemptIndex: 1,
      startedAt: 1_700_000_003_000,
      queueItemId: 'q-leaf-1'
    });
    // Confirm the raw nested attemptId really exceeds 256 bytes!
    expect(Buffer.byteLength(leafAttempt.attemptId, 'utf8')).toBeGreaterThan(256);

    const frame3WithLeaf = recordNodeAttempt(frame3, leafAttempt);
    let currentRun: ConnectedWorkflowRun = upsertInvocationFrame(
      upsertInvocationFrame(
        upsertInvocationFrame(snap.run, recordNodeAttempt(rootFrame, { ...att1, childInvocationId: frame2.invocationId })),
        recordNodeAttempt(frame2, { ...att2, childInvocationId: frame3.invocationId })
      ),
      frame3WithLeaf
    );

    const completed = await completeComposableNodeAttempt(
      {
        connectedRuns: {
          compareAndSetConnectedRun: async (next, expectedRev) => {
            if (currentRun.revision !== expectedRev) return { outcome: 'stale', current: currentRun };
            assertConnectedRunStructure(next, { requireFrozen: true, maxCommandReceipts: 256 });
            currentRun = { ...next, revision: expectedRev + 1 };
            return { outcome: 'written', run: currentRun };
          }
        },
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'q-after' })
      },
      {
        run: currentRun,
        invocationId: frame3.invocationId,
        nodeId: 'leaf-node-identifier',
        attemptIndex: 1,
        status: 'completed',
        completedAt: 1_700_000_004_000,
        declaredOutputs: {
          [longFieldKey]: {
            portId: longFieldKey,
            type: 'text',
            value: longObservedText
          }
        }
      }
    );

    expect(completed.outcome).not.toBe('rejected-stale');
    expect(completed.outcome).not.toBe('ignored');
    expect(() => assertConnectedRunStructure(currentRun, { requireFrozen: true, maxCommandReceipts: 256 })).not.toThrow();
    expect(currentRun.decisionObservations?.length).toBeGreaterThanOrEqual(3);
    for (const entry of currentRun.decisionObservations ?? []) {
      expect(validateExecutionDecisionObservation(entry).valid).toBe(true);
    }
    const obs = currentRun.decisionObservations?.find((o) => o.nodeId === 'leaf-node-identifier');
    expect(obs).toBeDefined();
    expect(validateExecutionDecisionObservation(obs).valid).toBe(true);
    expect(obs?.attemptId).toBeUndefined();
    expect(Buffer.byteLength(obs!.decisionId, 'utf8')).toBeLessThanOrEqual(256);
    expect(JSON.stringify(obs)).not.toContain(secretNearBoundary);
    expect(JSON.stringify(obs)).not.toContain('sk-ant-');
    expect(obs?.branches[0]?.observedValue).toContain('[REDACTED]');
    expect(Buffer.byteLength(obs!.branches[0]!.summary, 'utf8')).toBeLessThanOrEqual(256);
    for (const key of Object.keys(obs!.observedValues)) {
      expect(Buffer.byteLength(key, 'utf8')).toBeLessThanOrEqual(128);
    }

    // Legacy recordChildTerminal path (legacy-child-terminal.ts) must also bound & redact.
    const legacyGraph: WorkflowDefinition = {
      ...graph,
      connections: [
        {
          from: { nodeId: 'analyze', portId: 'verdict' },
          to: { nodeId: 'fix', portId: 'brief' },
          priority: 1,
          condition: {
            left: { source: 'node-output', nodeId: 'analyze', field: longFieldKey },
            operator: 'in',
            right: longInValues
          }
        },
        {
          from: { nodeId: 'analyze', portId: 'verdict' },
          to: { nodeId: 'ship', portId: 'brief' },
          isDefault: true
        }
      ]
    };
    let legacyRun = appendAttempt(
      createConnectedRun({
        connectedRunId: uuidRunId,
        workflowId: 'wf-legacy-h29',
        graph: legacyGraph,
        pipelines,
        startedAt: 1_700_000_000_000
      }),
      'analyze',
      { queueItemId: 'q-leg-1', startedAt: 1_700_000_001_000 }
    );
    const legacyRes = await recordChildTerminal(
      {
        connectedRuns: {
          compareAndSetConnectedRun: async (next, expectedRev) => {
            assertConnectedRunStructure(next, { requireFrozen: true, maxCommandReceipts: 256 });
            legacyRun = { ...next, revision: expectedRev + 1 };
            return { outcome: 'written', run: legacyRun };
          }
        },
        readChildFacts: () => ({
          status: 'completed',
          outputs: [{ name: longFieldKey, status: 'resolved', reference: longObservedText }]
        }),
        logger: { warn: () => {} }
      },
      { run: legacyRun, nodeId: 'analyze', attemptIndex: 0, decidedAt: 1_700_000_002_000 }
    );
    expect(legacyRes.outcome).toBe('recorded');
    const legacyObs = legacyRun.decisionObservations?.at(-1);
    expect(validateExecutionDecisionObservation(legacyObs).valid).toBe(true);
    expect(JSON.stringify(legacyObs)).not.toContain(secretNearBoundary);
    expect(JSON.stringify(legacyObs)).not.toContain('sk-ant-');
  });
});

