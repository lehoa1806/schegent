// Round 10 H23 — Repeat and ForEach over a candidate-block child workflow
// must run all iterations/items (both live settlement and restart recovery)
// instead of stopping after pass 1 / item 1 and falsely reporting success.

import { describe, expect, it } from 'vitest';
import type { ExecutionFence } from '../../src/contracts/control-ledger';
import type { PhaseDefinition } from '../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../src/contracts/workflow-definitions';
import {
  completeComposableNodeAttempt,
  dispatchComposableNode
} from '../../src/services/workflow-execution/connected-run-coordinator';
import {
  createChildWorkflowInvocationFrame,
  createComposableWorkflowRunSnapshot,
  createNodeAttemptRecord
} from '../../src/services/workflow-execution/connected-run-factory';
import { createProductionWorkflowComposition } from '../../src/services/workflow-execution/production-workflow-composition';
import {
  recordNodeAttempt,
  upsertInvocationFrame,
  type ConnectedWorkflowRun
} from '../../src/state/connected-workflow-run';
import type { Memento } from '../../src/state/workspace-state';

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

function makeConnectedRunStore(initial: ConnectedWorkflowRun) {
  let current = initial;
  const memento = makeMemoryMemento();
  return {
    get: (id: string) => (id === current.connectedRunId ? current : null),
    list: () => [current],
    set: (next: ConnectedWorkflowRun) => {
      current = next;
    },
    memento,
    get current() {
      return current;
    },
    async compareAndSetConnectedRun(next: ConnectedWorkflowRun, expectedRevision: number) {
      if (current.revision !== expectedRevision) {
        return { outcome: 'stale' as const, current };
      }
      current = { ...next, revision: expectedRevision + 1 };
      return { outcome: 'written' as const, run: current };
    }
  };
}

const FENCE: ExecutionFence = {
  primacyClaim: 'primacy-h23',
  queueClaim: 'queue-h23',
  rootGeneration: 1
};

const PHASE_WORK: PhaseDefinition = {
  phaseId: 'phase-work',
  name: 'Work Phase',
  version: 1,
  instruction: 'Do work',
  runner: 'claude'
};

const CANDIDATE_REPEAT_CHILD: WorkflowDefinition = {
  workflowId: 'wf-cb-repeat-child',
  name: 'Candidate Block Repeat Body',
  version: 1,
  control: {
    version: 1,
    kind: 'candidate-block',
    availabilityPolicy: 'first-ready',
    candidates: [{ candidateId: 'cand-claude', nodeId: 'cb-work', priority: 1, maxAttempts: 2 }]
  },
  decisionResults: {
    version: 1,
    fields: [{ fieldId: 'approved', type: 'boolean', required: true }],
    bindings: [{ fieldId: 'approved', source: { kind: 'selected-candidate', fieldId: 'approved' } }]
  },
  startNodeIds: ['cb-work'],
  nodes: [{ nodeId: 'cb-work', kind: 'phase', phaseId: 'phase-work' }],
  connections: [{ from: { nodeId: 'cb-work' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }]
};

const REPEAT_OVER_CANDIDATE_ROOT: WorkflowDefinition = {
  workflowId: 'wf-repeat-over-cb',
  name: 'Repeat Over Candidate Block',
  version: 1,
  startNodeIds: ['rep-cb'],
  nodes: [
    {
      nodeId: 'rep-cb',
      kind: 'workflow',
      workflowId: 'wf-cb-repeat-child',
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
        carry: [],
        onExhausted: 'fail'
      }
    }
  ],
  connections: [{ from: { nodeId: 'rep-cb' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }]
};

const CANDIDATE_FOREACH_CHILD: WorkflowDefinition = {
  workflowId: 'wf-cb-fe-child',
  name: 'Candidate Block ForEach Body',
  version: 1,
  inputs: [{ portId: 'item', label: 'Item', type: 'text', required: true }],
  control: {
    version: 1,
    kind: 'candidate-block',
    availabilityPolicy: 'first-ready',
    candidates: [{ candidateId: 'cand-claude', nodeId: 'cb-item', priority: 1, maxAttempts: 2 }]
  },
  startNodeIds: ['cb-item'],
  nodes: [{ nodeId: 'cb-item', kind: 'phase', phaseId: 'phase-work' }],
  connections: [{ from: { nodeId: 'cb-item' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }]
};

const FOREACH_OVER_CANDIDATE_ROOT: WorkflowDefinition = {
  workflowId: 'wf-foreach-over-cb',
  name: 'ForEach Over Candidate Block',
  version: 1,
  inputs: [{ portId: 'items', label: 'Items', type: 'local-file', required: true }],
  startNodeIds: ['fe-cb'],
  nodes: [
    {
      nodeId: 'fe-cb',
      kind: 'workflow',
      workflowId: 'wf-cb-fe-child',
      control: {
        version: 1,
        kind: 'for-each',
        collection: { source: 'workflow-input', portId: 'items' },
        itemKeyField: 'id',
        itemInputPortId: 'item'
      }
    }
  ],
  connections: [{ from: { nodeId: 'fe-cb' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }]
};

describe('Round 10 H23 — Repeat and ForEach over candidate blocks', () => {
  it('runs all 3 Repeat passes over a candidate block when approved is false, then fails with repeat-exhausted', async () => {
    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-h23-repeat',
      workflow: REPEAT_OVER_CANDIDATE_ROOT,
      effectiveWorkflows: [REPEAT_OVER_CANDIDATE_ROOT, CANDIDATE_REPEAT_CHILD],
      effectivePhases: [PHASE_WORK],
      startedAt: 1000,
      queueId: 'q-h23'
    });
    if (snap.outcome !== 'created') throw new Error('snapshot failed');

    const store = makeConnectedRunStore({
      ...snap.run,
      controlState: Object.freeze({ version: 1 as const, ledgerRunId: 'crun-h23-repeat' })
    });
    const composition = createProductionWorkflowComposition({
      store: store.memento,
      resolveExecutionFence: () => FENCE
    });
    try {
      await composition.controlAdmission.prepareRootLink({
        ledgerRunId: 'crun-h23-repeat',
        connectedRunId: 'crun-h23-repeat',
        rootWorkflowId: REPEAT_OVER_CANDIDATE_ROOT.workflowId,
        queueId: 'q-h23',
        fence: FENCE
      });
      await composition.controlAdmission.activateRootLink({
        ledgerRunId: 'crun-h23-repeat',
        connectedRunId: 'crun-h23-repeat',
        fence: FENCE
      });

      const dispatched: Array<{ invocationId: string; nodeId: string }> = [];
      let seq = 0;
      const coordinatorDeps = composition.createCoordinatorDeps({
        connectedRuns: store,
        dispatchPhase: async (inp) => {
          seq += 1;
          dispatched.push({ invocationId: inp.frame.invocationId, nodeId: inp.node.nodeId });
          return { outcome: 'dispatched', queueItemId: `qi-rep-${seq}` };
        }
      });

      let step = await dispatchComposableNode(coordinatorDeps, {
        run: store.current,
        invocationId: snap.rootInvocationId,
        nodeId: 'rep-cb',
        startedAt: 1010
      });
      expect(step.outcome).toBe('phase-dispatched');

      for (let pass = 1; pass <= 3; pass += 1) {
        if (step.outcome !== 'phase-dispatched') {
          throw new Error(`Pass ${pass} expected phase-dispatched, got ${step.outcome}`);
        }
        step = await completeComposableNodeAttempt(coordinatorDeps, {
          run: step.run,
          invocationId: step.invocationId,
          nodeId: step.nodeId,
          attemptIndex: 1,
          status: 'completed',
          completedAt: 1010 + pass * 100,
          decisionResults: { approved: false }
        });
        if (pass < 3) {
          expect(step.outcome).toBe('phase-dispatched');
        }
      }

      expect(dispatched).toHaveLength(3);
      expect(step.outcome).toBe('workflow-failed');
      if (step.outcome === 'workflow-failed') {
        expect(step.failureCode).toBe('repeat-exhausted');
      }
    } finally {
      composition.dispose();
    }
  });

  it('runs all 3 ForEach items over a candidate block before completing the parent workflow', async () => {
    const itemsPayload = JSON.stringify({
      version: 1,
      items: [{ id: 'alpha' }, { id: 'beta' }, { id: 'gamma' }]
    });
    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-h23-foreach',
      workflow: FOREACH_OVER_CANDIDATE_ROOT,
      effectiveWorkflows: [FOREACH_OVER_CANDIDATE_ROOT, CANDIDATE_FOREACH_CHILD],
      effectivePhases: [PHASE_WORK],
      boundInputs: { items: { portId: 'items', type: 'local-file', value: itemsPayload } },
      startedAt: 1000,
      queueId: 'q-h23-fe'
    });
    if (snap.outcome !== 'created') throw new Error('snapshot failed');

    const store = makeConnectedRunStore({
      ...snap.run,
      controlState: Object.freeze({ version: 1 as const, ledgerRunId: 'crun-h23-foreach' })
    });
    const composition = createProductionWorkflowComposition({
      store: store.memento,
      resolveExecutionFence: () => FENCE
    });
    try {
      await composition.controlAdmission.prepareRootLink({
        ledgerRunId: 'crun-h23-foreach',
        connectedRunId: 'crun-h23-foreach',
        rootWorkflowId: FOREACH_OVER_CANDIDATE_ROOT.workflowId,
        queueId: 'q-h23-fe',
        fence: FENCE
      });
      await composition.controlAdmission.activateRootLink({
        ledgerRunId: 'crun-h23-foreach',
        connectedRunId: 'crun-h23-foreach',
        fence: FENCE
      });

      const seenItems: string[] = [];
      let seq = 0;
      const coordinatorDeps = composition.createCoordinatorDeps({
        connectedRuns: store,
        dispatchPhase: async (inp) => {
          seq += 1;
          const itemInput = Object.entries(inp.frame.boundInputs).find(([k]) => k === 'item');
          seenItems.push(itemInput?.[1].value ?? '');
          return { outcome: 'dispatched', queueItemId: `qi-fe-${seq}` };
        }
      });

      let step = await dispatchComposableNode(coordinatorDeps, {
        run: store.current,
        invocationId: snap.rootInvocationId,
        nodeId: 'fe-cb',
        startedAt: 1010
      });
      expect(step.outcome).toBe('phase-dispatched');

      for (let idx = 0; idx < 3; idx += 1) {
        if (step.outcome !== 'phase-dispatched') {
          throw new Error(`Item ${idx} expected phase-dispatched, got ${step.outcome}`);
        }
        step = await completeComposableNodeAttempt(coordinatorDeps, {
          run: step.run,
          invocationId: step.invocationId,
          nodeId: step.nodeId,
          attemptIndex: 1,
          status: 'completed',
          completedAt: 1100 + idx * 100
        });
        if (idx < 2) {
          expect(step.outcome).toBe('phase-dispatched');
        }
      }

      expect(seenItems).toHaveLength(3);
      expect(seenItems[0]).toContain('alpha');
      expect(seenItems[1]).toContain('beta');
      expect(seenItems[2]).toContain('gamma');
      expect(step.outcome).toBe('workflow-completed');
    } finally {
      composition.dispose();
    }
  });

  it('restart recovery advances Repeat to pass 2 after a candidate-block pass-1 winner already committed in the ledger', async () => {
    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-h23-rec-repeat',
      workflow: REPEAT_OVER_CANDIDATE_ROOT,
      effectiveWorkflows: [REPEAT_OVER_CANDIDATE_ROOT, CANDIDATE_REPEAT_CHILD],
      effectivePhases: [PHASE_WORK],
      startedAt: 1000,
      queueId: 'q-h23-rec'
    });
    if (snap.outcome !== 'created') throw new Error('snapshot failed');

    const rootFrame = snap.run.invocations![snap.rootInvocationId]!;
    const pass1ParentAttempt = createNodeAttemptRecord({
      frame: rootFrame,
      nodeId: 'rep-cb',
      nodeKind: 'workflow',
      targetDefinitionId: CANDIDATE_REPEAT_CHILD.workflowId,
      attemptIndex: 1,
      inputEnvelope: {
        envelopeId: 'env-rec-rep-1',
        invocationId: snap.rootInvocationId,
        targetNodeId: 'rep-cb',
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
      callNodeId: 'rep-cb',
      parentAttemptId: pass1ParentAttempt.attemptId,
      childWorkflow: CANDIDATE_REPEAT_CHILD,
      boundInputs: {},
      startedAt: 1010
    });
    const withParentAttempt = recordNodeAttempt(rootFrame, {
      ...pass1ParentAttempt,
      childInvocationId: cbChildFrame.invocationId
    });
    let seeded: ConnectedWorkflowRun = upsertInvocationFrame(snap.run, withParentAttempt);
    seeded = upsertInvocationFrame(seeded, { ...cbChildFrame, activeNodeId: null });
    seeded = {
      ...seeded,
      controlState: Object.freeze({ version: 1 as const, ledgerRunId: 'crun-h23-rec-repeat' })
    };

    const store = makeConnectedRunStore(seeded);
    const composition = createProductionWorkflowComposition({
      store: store.memento,
      resolveExecutionFence: () => FENCE
    });
    try {
      await composition.controlAdmission.prepareRootLink({
        ledgerRunId: 'crun-h23-rec-repeat',
        connectedRunId: 'crun-h23-rec-repeat',
        rootWorkflowId: REPEAT_OVER_CANDIDATE_ROOT.workflowId,
        queueId: 'q-h23-rec',
        fence: FENCE
      });
      await composition.controlAdmission.activateRootLink({
        ledgerRunId: 'crun-h23-rec-repeat',
        connectedRunId: 'crun-h23-rec-repeat',
        fence: FENCE
      });
      await composition.candidateBlockExecutor.initializeCandidateBlock({
        rootRunId: 'crun-h23-rec-repeat',
        workflowId: CANDIDATE_REPEAT_CHILD.workflowId,
        frameKey: cbChildFrame.invocationId,
        parentFrameKey: snap.rootInvocationId,
        invocationId: cbChildFrame.invocationId,
        nodeId: 'rep-cb',
        selectionPolicy: 'first-ready',
        maxBlockAttempts: 2,
        candidates: [
          {
            candidateId: 'cand-claude',
            nodeId: 'cb-work',
            backend: 'claude',
            priority: 1,
            authoredOrder: 0,
            maxAttempts: 2
          }
        ],
        fence: FENCE
      });
      const stepped = await composition.candidateBlockExecutor.stepCandidateBlock({
        rootRunId: 'crun-h23-rec-repeat',
        frameKey: cbChildFrame.invocationId,
        fence: FENCE
      });
      if (!stepped.ok || stepped.action.kind !== 'dispatch-candidate' || stepped.attempt === undefined) {
        throw new Error('expected candidate dispatch');
      }
      const settledRes = await composition.candidateBlockExecutor.settleCandidateAttempt({
        rootRunId: 'crun-h23-rec-repeat',
        frameKey: cbChildFrame.invocationId,
        attemptId: stepped.attempt.attemptId,
        candidateId: 'cand-claude',
        fence: FENCE,
        outcome: 'succeeded',
        decisionResults: { approved: false }
      });
      expect(settledRes.ok).toBe(true);
      expect(settledRes.returnCommitted).toBe(true);

      const dispatchedInvocations: string[] = [];
      let seq = 0;
      const recovery = composition.createRecoveryService({
        connectedRuns: store,
        dispatchPhase: async (inp) => {
          seq += 1;
          dispatchedInvocations.push(inp.frame.invocationId);
          return { outcome: 'dispatched', queueItemId: `qi-rec-pass2-${seq}` };
        }
      });

      const reconciled = await recovery.reconcileRun('crun-h23-rec-repeat', 2000);
      expect(reconciled?.mutated).toBe(true);
      expect(dispatchedInvocations).toHaveLength(1);
      // Pass 1 completed, parent Repeat stays in-flight, and pass 2 candidate-block child was dispatched!
      expect(reconciled?.run.invocations?.[cbChildFrame.invocationId]?.status).toBe('completed');
      expect(reconciled?.run.invocations?.[snap.rootInvocationId]?.status).toBe('in-flight');
      expect(dispatchedInvocations[0]).not.toBe(cbChildFrame.invocationId);
    } finally {
      composition.dispose();
    }
  });
});
