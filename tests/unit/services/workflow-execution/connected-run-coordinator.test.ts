import { describe, expect, it } from 'vitest';
import type { ExecutionFence } from '../../../../src/contracts/control-ledger';
import { createComposableWorkflowRunSnapshot } from '../../../../src/services/workflow-execution/connected-run-factory';
import {
  completeComposableNodeAttempt,
  dispatchComposableNode
} from '../../../../src/services/workflow-execution/connected-run-coordinator';
import { ControlAttemptAdmissionService } from '../../../../src/services/workflow-execution/control-attempt-admission';
import { ControlLedgerStore } from '../../../../src/services/workflow-execution/control-ledger-store';
import {
  buildRepeatFrameKey,
  RepeatExecutor
} from '../../../../src/services/workflow-execution/repeat-executor';
import { ForEachExecutor } from '../../../../src/services/workflow-execution/foreach-executor';
import type { Memento } from '../../../../src/state/workspace-state';
import type { ConnectedWorkflowRun } from '../../../../src/state/connected-workflow-run';
import {
  clearInvocationControlMarkers,
  pauseInvocationControlMarkers,
  upsertInvocationFrame
} from '../../../../src/state/connected-workflow-run';
import type { PhaseDefinition } from '../../../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../../../src/contracts/workflow-definitions';

const PHASE_SPEC: PhaseDefinition = {
  phaseId: 'phase-spec',
  name: 'Spec Phase',
  version: 1,
  instruction: 'Run specify'
};

const CHILD_WF: WorkflowDefinition = {
  workflowId: 'wf-child',
  name: 'Child Workflow',
  version: 1,
  inputs: [{ portId: 'featureDescription', label: 'Feature', type: 'text', required: true }],
  outputs: [{ portId: 'childSpec', label: 'Child Spec', type: 'file-set', required: true }],
  startNodeIds: ['child-entry', 'child-alt'],
  nodes: [
    {
      nodeId: 'child-entry',
      kind: 'phase',
      phaseId: 'phase-spec'
    },
    {
      nodeId: 'child-alt',
      kind: 'phase',
      phaseId: 'phase-spec'
    }
  ],
  connections: [
    {
      from: { nodeId: 'child-entry' },
      to: { nodeId: '', kind: 'return' },
      handoff: 'auto',
      priority: 0
    }
  ],
  bindings: [
    {
      kind: 'input',
      nodeId: 'child-entry',
      inputKey: 'featureDescription',
      source: { from: 'workflow-input', portId: 'featureDescription' }
    },
    {
      kind: 'output',
      portId: 'childSpec',
      nodeId: 'child-entry',
      outputKey: 'specDir'
    }
  ]
};

const ROOT_WF: WorkflowDefinition = {
  workflowId: 'wf-root',
  name: 'Root Workflow',
  version: 1,
  inputs: [{ portId: 'featureDescription', label: 'Feature', type: 'text', required: true }],
  outputs: [{ portId: 'finalSpec', label: 'Final Spec', type: 'file-set', required: true }],
  startNodeIds: ['node-call-child'],
  nodes: [
    {
      nodeId: 'node-call-child',
      kind: 'workflow',
      workflowId: 'wf-child'
    },
    {
      nodeId: 'node-after-child',
      kind: 'phase',
      phaseId: 'phase-spec'
    }
  ],
  connections: [
    {
      from: { nodeId: 'node-call-child' },
      to: { kind: 'node', nodeId: 'node-after-child' },
      handoff: 'auto',
      priority: 0
    }
  ],
  bindings: [
    {
      kind: 'input',
      nodeId: 'node-call-child',
      inputKey: 'featureDescription',
      source: { from: 'workflow-input', portId: 'featureDescription' }
    },
    {
      kind: 'input',
      nodeId: 'node-after-child',
      inputKey: 'featureDescription',
      source: { from: 'node-output', nodeId: 'node-call-child', portId: 'childSpec' }
    },
    {
      kind: 'output',
      portId: 'finalSpec',
      nodeId: 'node-after-child',
      outputKey: 'specDir'
    }
  ]
};

/**
 * `constructor` satisfies the id grammar (`^[a-z][a-z0-9-]{0,63}$`) and is also a member of
 * `Object.prototype`, so it is the one author-chosen node id a plain index read answers for
 * before the node has run.
 */
const PROTOTYPE_NAMED_NODE_WF: WorkflowDefinition = {
  workflowId: 'wf-prototype-named',
  name: 'Prototype Named Node Workflow',
  version: 1,
  startNodeIds: ['constructor'],
  nodes: [{ nodeId: 'constructor', kind: 'phase', phaseId: 'phase-spec' }],
  connections: [
    {
      from: { nodeId: 'constructor' },
      to: { nodeId: '', kind: 'return' },
      handoff: 'auto',
      priority: 0
    }
  ]
};

describe('connected-run-coordinator — composable nested Workflow call/return (FR-R5-F02)', () => {
  it('pushes child WorkflowInvocationFrame at startNodeIds[0], dispatches within the root queueId, and returns declared outputs to parent', async () => {
    const created = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-1',
      workflow: ROOT_WF,
      entryNodeId: 'node-call-child',
      effectiveWorkflows: [ROOT_WF, CHILD_WF],
      effectivePhases: [PHASE_SPEC],
      boundInputs: {
        featureDescription: {
          portId: 'featureDescription',
          type: 'text',
          value: 'Nested feature'
        }
      },
      startedAt: 1000,
      queueId: 'q-serial-1'
    });
    expect(created.outcome).toBe('created');
    if (created.outcome !== 'created') return;

    let currentRun = created.run;
    const rootInvocationId = created.rootInvocationId;

    const dispatchedQueueIds: string[] = [];
    let qCounter = 0;
    const deps = {
      connectedRuns: {
        compareAndSetConnectedRun: async (next: ConnectedWorkflowRun, expectedRevision: number) => {
          if (currentRun.revision !== expectedRevision) {
            return { outcome: 'stale' as const, current: currentRun };
          }
          currentRun = next;
          return { outcome: 'written' as const, run: next };
        }
      },
      dispatchPhase: async (input: { readonly queueId: string }) => {
        dispatchedQueueIds.push(input.queueId);
        qCounter += 1;
        return { outcome: 'dispatched' as const, queueItemId: `qitem-${qCounter}` };
      }
    };

    // 1. Dispatch root entry node (`node-call-child`), which calls `wf-child` at `startNodeIds[0]` (`child-entry`)
    const step1 = await dispatchComposableNode(deps, {
      run: currentRun,
      invocationId: rootInvocationId,
      nodeId: 'node-call-child',
      startedAt: 1000
    });

    expect(step1.outcome).toBe('phase-dispatched');
    if (step1.outcome !== 'phase-dispatched') return;
    expect(step1.nodeId).toBe('child-entry');
    expect(dispatchedQueueIds).toEqual(['q-serial-1']);

    // 2. Complete `child-entry` in child frame -> returns to parent and auto-dispatches `node-after-child`
    const step2 = await completeComposableNodeAttempt(deps, {
      run: step1.run,
      invocationId: step1.invocationId,
      nodeId: 'child-entry',
      attemptIndex: 1,
      status: 'completed',
      completedAt: 2000,
      declaredOutputs: {
        specDir: { portId: 'specDir', type: 'file-set', value: 'specs/261-child' }
      }
    });

    expect(step2.outcome).toBe('phase-dispatched');
    if (step2.outcome !== 'phase-dispatched') return;
    expect(step2.invocationId).toBe(rootInvocationId);
    expect(step2.nodeId).toBe('node-after-child');
    expect(dispatchedQueueIds).toEqual(['q-serial-1', 'q-serial-1']);
    expect(step2.run.invocations?.[step1.invocationId]?.status).toBe('completed');
    expect(step2.run.invocations?.[step1.invocationId]?.resolvedOutputs.childSpec?.value).toBe(
      'specs/261-child'
    );

    // 3. Complete `node-after-child` (terminal sink) -> completes root workflow
    const step3 = await completeComposableNodeAttempt(deps, {
      run: step2.run,
      invocationId: rootInvocationId,
      nodeId: 'node-after-child',
      attemptIndex: 1,
      status: 'completed',
      completedAt: 3000,
      declaredOutputs: {
        specDir: { portId: 'specDir', type: 'file-set', value: 'specs/261-final' }
      }
    });

    expect(step3.outcome).toBe('workflow-completed');
    if (step3.outcome !== 'workflow-completed') return;
    expect(step3.outputs.finalSpec?.value).toBe('specs/261-final');
    expect(step3.run.invocations?.[rootInvocationId]?.status).toBe('completed');
  });

  it('fails the calling attempt and every ancestor when a child Workflow cannot dispatch its entry Phase (FR-005)', async () => {
    const created = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-2',
      workflow: ROOT_WF,
      entryNodeId: 'node-call-child',
      effectiveWorkflows: [ROOT_WF, CHILD_WF],
      effectivePhases: [PHASE_SPEC],
      boundInputs: {
        featureDescription: { portId: 'featureDescription', type: 'text', value: 'Nested feature' }
      },
      startedAt: 1000,
      queueId: 'q-serial-2'
    });
    expect(created.outcome).toBe('created');
    if (created.outcome !== 'created') return;

    let currentRun = created.run;
    const rootInvocationId = created.rootInvocationId;
    const deps = {
      connectedRuns: {
        compareAndSetConnectedRun: async (next: ConnectedWorkflowRun, expectedRevision: number) => {
          if (currentRun.revision !== expectedRevision) {
            return { outcome: 'stale' as const, current: currentRun };
          }
          currentRun = next;
          return { outcome: 'written' as const, run: next };
        }
      },
      dispatchPhase: async () => ({ outcome: 'rejected' as const, reason: 'queue-paused' })
    };

    const result = await dispatchComposableNode(deps, {
      run: currentRun,
      invocationId: rootInvocationId,
      nodeId: 'node-call-child',
      startedAt: 1000
    });

    expect(result.outcome).toBe('workflow-failed');
    if (result.outcome !== 'workflow-failed') return;
    // The failure ends at the root, not at the child frame that hit it: a child left
    // failed beside a root still in flight would be a run nothing can finish or cancel.
    expect(result.invocationId).toBe(rootInvocationId);
    expect(result.failureCode).toBe('unhandled-node-failure');

    const frames = new Map(Object.entries(currentRun.invocations ?? {}));
    const child = [...frames.values()].find(
      (frame) => frame.parentInvocationId === rootInvocationId
    );
    const rootFrame = frames.get(rootInvocationId);
    const callAttempt = new Map(Object.entries(rootFrame?.attemptsByNodeId ?? {}))
      .get('node-call-child')
      ?.at(-1);
    // The cause stays on the frame that hit it, and on the call attempt that carried it up.
    expect(child?.status).toBe('failed');
    expect(child?.failureCode).toBe('queue-paused');
    expect(rootFrame?.status).toBe('failed');
    expect(callAttempt?.status).toBe('failed');
    expect(callAttempt?.failureCode).toBe('queue-paused');
  });

  it('runs a node whose id is an Object.prototype member as its first attempt, then settles it', async () => {
    const created = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-3',
      workflow: PROTOTYPE_NAMED_NODE_WF,
      entryNodeId: 'constructor',
      effectiveWorkflows: [PROTOTYPE_NAMED_NODE_WF],
      effectivePhases: [PHASE_SPEC],
      boundInputs: {},
      startedAt: 1000,
      queueId: 'q-serial-3'
    });
    expect(created.outcome).toBe('created');
    if (created.outcome !== 'created') return;

    let currentRun = created.run;
    const rootInvocationId = created.rootInvocationId;
    const dispatchedAttempts: { attemptId: string; attemptIndex: number }[] = [];
    const deps = {
      connectedRuns: {
        compareAndSetConnectedRun: async (next: ConnectedWorkflowRun, expectedRevision: number) => {
          if (currentRun.revision !== expectedRevision) {
            return { outcome: 'stale' as const, current: currentRun };
          }
          currentRun = next;
          return { outcome: 'written' as const, run: next };
        }
      },
      dispatchPhase: async (input: { readonly attemptId: string; readonly attemptIndex: number }) => {
        dispatchedAttempts.push({ attemptId: input.attemptId, attemptIndex: input.attemptIndex });
        return { outcome: 'dispatched' as const, queueItemId: 'qitem-1' };
      }
    };

    // Before the node has run its record is absent. A plain index read answered with `Object`
    // there: the first attempt was numbered 2, and recording it threw after the Phase had
    // already been enqueued, leaving a queue item no run recorded.
    const dispatched = await dispatchComposableNode(deps, {
      run: currentRun,
      invocationId: rootInvocationId,
      nodeId: 'constructor',
      startedAt: 1000
    });

    expect(dispatched.outcome).toBe('phase-dispatched');
    expect(dispatchedAttempts).toEqual([
      { attemptId: `${rootInvocationId}:constructor:attempt-1`, attemptIndex: 1 }
    ]);
    if (dispatched.outcome !== 'phase-dispatched') return;
    const recorded = new Map(
      Object.entries(dispatched.run.invocations?.[rootInvocationId]?.attemptsByNodeId ?? {})
    ).get('constructor');
    expect(recorded?.map((attempt) => attempt.attemptIndex)).toEqual([1]);

    const settled = await completeComposableNodeAttempt(deps, {
      run: dispatched.run,
      invocationId: rootInvocationId,
      nodeId: 'constructor',
      attemptIndex: 1,
      status: 'completed',
      completedAt: 2000
    });
    expect(settled.outcome).toBe('workflow-completed');
  });

  it('persists pending-dispatch attempt before dispatchPhase and reconciles queueItemId when a concurrent pause advances revision during dispatch (FR-R5-F08)', async () => {
    const created = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-f08-pause',
      workflow: PROTOTYPE_NAMED_NODE_WF,
      entryNodeId: 'constructor',
      effectiveWorkflows: [PROTOTYPE_NAMED_NODE_WF],
      effectivePhases: [PHASE_SPEC],
      boundInputs: {},
      startedAt: 1000,
      queueId: 'q-f08'
    });
    expect(created.outcome).toBe('created');
    if (created.outcome !== 'created') return;

    let currentRun = created.run;
    const rootInvocationId = created.rootInvocationId;
    let statusObservedDuringDispatch: string | undefined;
    const canceledOrphans: Array<{ queueItemId: string; queueId: string }> = [];

    const deps = {
      connectedRuns: {
        compareAndSetConnectedRun: async (next: ConnectedWorkflowRun, expectedRevision: number) => {
          if (currentRun.revision !== expectedRevision) {
            return { outcome: 'stale' as const, current: currentRun };
          }
          currentRun = next;
          return { outcome: 'written' as const, run: next };
        }
      },
      dispatchPhase: async () => {
        const latestAttempt =
          currentRun.invocations?.[rootInvocationId]?.attemptsByNodeId['constructor']?.at(-1);
        statusObservedDuringDispatch = latestAttempt?.status;
        // Simulate a concurrent pause command landing while dispatchPhase is awaiting
        const rootFrame = currentRun.invocations![rootInvocationId]!;
        currentRun = upsertInvocationFrame(currentRun, {
          ...rootFrame,
          status: 'paused',
          controlMarkers: pauseInvocationControlMarkers(
            rootFrame.controlMarkers,
            1500,
            'operator-pause'
          )
        });
        return { outcome: 'dispatched' as const, queueItemId: 'qitem-paused-race' };
      },
      cancelOrphanedQueueItem: async (target: { readonly queueId: string; readonly taskId: string }) => {
        canceledOrphans.push({ queueItemId: target.taskId, queueId: target.queueId });
      }
    };

    const result = await dispatchComposableNode(deps, {
      run: currentRun,
      invocationId: rootInvocationId,
      nodeId: 'constructor',
      startedAt: 1000
    });

    expect(statusObservedDuringDispatch).toBe('pending-dispatch');
    expect(result.outcome).toBe('phase-dispatched');
    expect(canceledOrphans).toEqual([]);
    const finalAttempt =
      currentRun.invocations?.[rootInvocationId]?.attemptsByNodeId['constructor']?.at(-1);
    expect(finalAttempt?.queueItemId).toBe('qitem-paused-race');
    expect(finalAttempt?.status).toBe('paused');
  });

  it('cancels newly enqueued orphan queue item when a concurrent cancel advances revision while dispatchPhase is awaiting (FR-R5-F08)', async () => {
    const created = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-f08-cancel',
      workflow: PROTOTYPE_NAMED_NODE_WF,
      entryNodeId: 'constructor',
      effectiveWorkflows: [PROTOTYPE_NAMED_NODE_WF],
      effectivePhases: [PHASE_SPEC],
      boundInputs: {},
      startedAt: 1000,
      queueId: 'q-f08'
    });
    expect(created.outcome).toBe('created');
    if (created.outcome !== 'created') return;

    let currentRun = created.run;
    const rootInvocationId = created.rootInvocationId;
    const canceledOrphans: Array<{ queueItemId: string; queueId: string }> = [];

    const deps = {
      connectedRuns: {
        compareAndSetConnectedRun: async (next: ConnectedWorkflowRun, expectedRevision: number) => {
          if (currentRun.revision !== expectedRevision) {
            return { outcome: 'stale' as const, current: currentRun };
          }
          currentRun = next;
          return { outcome: 'written' as const, run: next };
        }
      },
      dispatchPhase: async () => {
        // Simulate a concurrent cancel command landing while dispatchPhase is awaiting
        const rootFrame = currentRun.invocations![rootInvocationId]!;
        currentRun = upsertInvocationFrame(currentRun, {
          ...rootFrame,
          activeNodeId: null,
          status: 'canceled',
          completedAt: 1600,
          controlMarkers: clearInvocationControlMarkers(rootFrame.controlMarkers)
        });
        return { outcome: 'dispatched' as const, queueItemId: 'qitem-canceled-race' };
      },
      cancelOrphanedQueueItem: async (target: { readonly queueId: string; readonly taskId: string }) => {
        canceledOrphans.push({ queueItemId: target.taskId, queueId: target.queueId });
      }
    };

    const result = await dispatchComposableNode(deps, {
      run: currentRun,
      invocationId: rootInvocationId,
      nodeId: 'constructor',
      startedAt: 1000
    });

    expect(result.outcome).toBe('rejected-stale');
    expect(canceledOrphans).toEqual([{ queueItemId: 'qitem-canceled-race', queueId: 'q-f08' }]);
  });
});

describe('Round 10 M054 — coordinator refusal, ForEach, Repeat, and nested child cancel safety net', () => {
  function makeInMemoryWriter(initial: ConnectedWorkflowRun) {
    let current = initial;
    return {
      get current() {
        return current;
      },
      writer: {
        compareAndSetConnectedRun: async (next: ConnectedWorkflowRun, expectedRevision: number) => {
          if (current.revision !== expectedRevision) {
            return { outcome: 'stale' as const, current };
          }
          current = { ...next, revision: expectedRevision + 1 };
          return { outcome: 'written' as const, run: current };
        }
      }
    };
  }

  function makeSinglePhaseRun(connectedRunId: string, withControlState = true) {
    const created = createComposableWorkflowRunSnapshot({
      connectedRunId,
      workflow: PROTOTYPE_NAMED_NODE_WF,
      entryNodeId: 'constructor',
      effectiveWorkflows: [PROTOTYPE_NAMED_NODE_WF],
      effectivePhases: [PHASE_SPEC],
      boundInputs: {},
      startedAt: 1000,
      queueId: 'q-m054'
    });
    if (created.outcome !== 'created') throw new Error('snapshot failed');
    const run: ConnectedWorkflowRun = withControlState
      ? {
          ...created.run,
          controlState: Object.freeze({ version: 1 as const, ledgerRunId: connectedRunId })
        }
      : created.run;
    return { run, rootInvocationId: created.rootInvocationId };
  }

  it.each([
    {
      label: 'prepareAttempt returns stale-execution-fence -> rejected-stale',
      admission: {
        prepareAttempt: async () => ({
          ok: false as const,
          code: 'stale-execution-fence',
          message: 'stale prepare'
        }),
        commitAttempt: async () => ({ ok: true as const })
      },
      expectedOutcome: 'rejected-stale',
      expectedReason: 'stale-fence'
    },
    {
      label: 'prepareAttempt returns non-fence refusal -> workflow-failed',
      admission: {
        prepareAttempt: async () => ({
          ok: false as const,
          code: 'attempt-cap-reached',
          message: 'budget full'
        }),
        commitAttempt: async () => ({ ok: true as const })
      },
      expectedOutcome: 'workflow-failed',
      expectedReason: undefined
    },
    {
      label: 'commitAttempt returns stale-execution-fence -> rejected-stale',
      admission: {
        prepareAttempt: async () => ({ ok: true as const, token: { id: 'tok-1' } }),
        commitAttempt: async () => ({
          ok: false as const,
          code: 'stale-execution-fence',
          message: 'stale commit'
        })
      },
      expectedOutcome: 'rejected-stale',
      expectedReason: 'stale-fence'
    },
    {
      label: 'commitAttempt returns non-fence refusal -> workflow-failed',
      admission: {
        prepareAttempt: async () => ({ ok: true as const, token: { id: 'tok-2' } }),
        commitAttempt: async () => ({
          ok: false as const,
          code: 'stale-ledger-revision',
          message: 'ledger advanced'
        })
      },
      expectedOutcome: 'workflow-failed',
      expectedReason: undefined
    }
  ])('handles controlAdmission refusal: $label', async ({ admission, expectedOutcome, expectedReason }) => {
    const { run, rootInvocationId } = makeSinglePhaseRun(`crun-adm-${expectedOutcome}`);
    const state = makeInMemoryWriter(run);
    const res = await dispatchComposableNode(
      {
        connectedRuns: state.writer,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-never' }),
        controlAdmission: admission as never
      },
      { run, invocationId: rootInvocationId, nodeId: 'constructor', startedAt: 1100 }
    );
    expect(res.outcome).toBe(expectedOutcome);
    if (res.outcome === 'rejected-stale' && expectedReason !== undefined) {
      expect(res.reason).toBe(expectedReason);
    }
  });

  it('returns rejected-stale on pre-dispatch CAS conflict and on rejected-foreign-lock', async () => {
    const { run, rootInvocationId } = makeSinglePhaseRun('crun-pre-stale', false);
    const preStale = await dispatchComposableNode(
      {
        connectedRuns: {
          compareAndSetConnectedRun: async () => ({ outcome: 'stale', current: run })
        },
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-unused' })
      },
      { run, invocationId: rootInvocationId, nodeId: 'constructor', startedAt: 1200 }
    );
    expect(preStale.outcome).toBe('rejected-stale');

    const foreignState = makeInMemoryWriter(run);
    const foreignLock = await dispatchComposableNode(
      {
        connectedRuns: foreignState.writer,
        dispatchPhase: async () => ({ outcome: 'rejected', reason: 'rejected-foreign-lock' })
      },
      { run, invocationId: rootInvocationId, nodeId: 'constructor', startedAt: 1200 }
    );
    expect(foreignLock).toMatchObject({ outcome: 'rejected-stale', reason: 'stale-fence' });
  });

  it('fails cleanly when phaseHandoffCoordinator refuses delivery preparation', async () => {
    const simpleWf: WorkflowDefinition = {
      workflowId: 'wf-m054-handoff',
      name: 'Simple Handoff WF',
      version: 1,
      startNodeIds: ['n1'],
      nodes: [{ nodeId: 'n1', kind: 'phase', phaseId: 'phase-spec' }],
      connections: [{ from: { nodeId: 'n1' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }]
    };
    const created = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-handoff-fail',
      workflow: simpleWf,
      entryNodeId: 'n1',
      effectiveWorkflows: [simpleWf],
      effectivePhases: [PHASE_SPEC],
      boundInputs: {},
      startedAt: 1000,
      queueId: 'q-m054'
    });
    if (created.outcome !== 'created') throw new Error('snapshot failed');
    const state = makeInMemoryWriter(created.run);
    const res = await dispatchComposableNode(
      {
        connectedRuns: state.writer,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-never' }),
        phaseHandoffCoordinator: {
          resolvePendingHandoffForTarget: () => 'handoff-1',
          planAndAuthorizeAttemptDelivery: async () => ({
            ok: false,
            failure: 'handoff-source-missing',
            detail: 'missing source artifact'
          }),
          releaseTerminalRunPins: () => undefined
        } as never
      },
      { run: created.run, invocationId: created.rootInvocationId, nodeId: 'n1', startedAt: 1300 }
    );
    expect(res.outcome).toBe('workflow-failed');
  });

  it('covers ForEach invalid collection, empty-collection completion, empty-init refusal, and non-empty init refusal', async () => {
    const itemChildWf: WorkflowDefinition = {
      workflowId: 'wf-fe-item',
      name: 'Item Child',
      version: 1,
      inputs: [{ portId: 'item', label: 'Item', type: 'text', required: true }],
      startNodeIds: ['p-item'],
      nodes: [{ nodeId: 'p-item', kind: 'phase', phaseId: 'phase-spec' }],
      connections: [{ from: { nodeId: 'p-item' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }]
    };
    const forEachRootWf: WorkflowDefinition = {
      workflowId: 'wf-fe-root',
      name: 'ForEach Root',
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
            itemInputPortId: 'item'
          }
        }
      ],
      connections: [{ from: { nodeId: 'fe-node' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }]
    };

    const makeFeRun = (id: string, itemsValue: string) => {
      const snap = createComposableWorkflowRunSnapshot({
        connectedRunId: id,
        workflow: forEachRootWf,
        entryNodeId: 'fe-node',
        effectiveWorkflows: [forEachRootWf, itemChildWf],
        effectivePhases: [PHASE_SPEC],
        boundInputs: { items: { portId: 'items', type: 'local-file', value: itemsValue } },
        startedAt: 1000,
        queueId: 'q-fe'
      });
      if (snap.outcome !== 'created') throw new Error('fe snapshot failed');
      return snap;
    };

    // 1. Invalid collection (malformed JSON)
    const bad = makeFeRun('crun-fe-bad', '{not-an-array');
    const badState = makeInMemoryWriter(bad.run);
    const badRes = await dispatchComposableNode(
      {
        connectedRuns: badState.writer,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-never' })
      },
      { run: bad.run, invocationId: bad.rootInvocationId, nodeId: 'fe-node', startedAt: 1010 }
    );
    expect(badRes.outcome).toBe('workflow-failed');

    // 2. Empty collection with failing initializeForEachFrame
    const emptyFail = makeFeRun('crun-fe-empty-fail', JSON.stringify({ version: 1, items: [] }));
    const emptyFailState = makeInMemoryWriter(emptyFail.run);
    const emptyFailRes = await dispatchComposableNode(
      {
        connectedRuns: emptyFailState.writer,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-never' }),
        forEachExecutor: {
          initializeForEachFrame: async () => ({
            ok: false,
            code: 'foreach-init-failed',
            message: 'ledger refused empty init'
          })
        } as never
      },
      { run: emptyFail.run, invocationId: emptyFail.rootInvocationId, nodeId: 'fe-node', startedAt: 1020 }
    );
    expect(emptyFailRes.outcome).toBe('workflow-failed');

    // 3. Empty collection succeeds immediately without dispatching a phase
    const emptyOk = makeFeRun('crun-fe-empty-ok', JSON.stringify({ version: 1, items: [] }));
    const emptyOkState = makeInMemoryWriter(emptyOk.run);
    const emptyOkRes = await dispatchComposableNode(
      {
        connectedRuns: emptyOkState.writer,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-never' })
      },
      { run: emptyOk.run, invocationId: emptyOk.rootInvocationId, nodeId: 'fe-node', startedAt: 1030 }
    );
    expect(emptyOkRes.outcome).toBe('workflow-completed');

    // 4. Non-empty collection with failing initializeForEachFrame
    const nonEmptyFail = makeFeRun(
      'crun-fe-nonempty-fail',
      JSON.stringify({ version: 1, items: [{ name: 'a' }, { name: 'b' }] })
    );
    const nonEmptyFailState = makeInMemoryWriter(nonEmptyFail.run);
    const nonEmptyFailRes = await dispatchComposableNode(
      {
        connectedRuns: nonEmptyFailState.writer,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-never' }),
        forEachExecutor: {
          initializeForEachFrame: async () => ({
            ok: false,
            code: 'foreach-init-failed',
            message: 'ledger refused non-empty init'
          })
        } as never
      },
      {
        run: nonEmptyFail.run,
        invocationId: nonEmptyFail.rootInvocationId,
        nodeId: 'fe-node',
        startedAt: 1040
      }
    );
    expect(nonEmptyFailRes.outcome).toBe('workflow-failed');
  });

  it('fails cleanly on Repeat initialization refusal and propagates nested child cancel up to root', async () => {
    const repeatRootWf: WorkflowDefinition = {
      workflowId: 'wf-rep-root',
      name: 'Repeat Root',
      version: 1,
      inputs: [{ portId: 'featureDescription', label: 'Feature', type: 'text', required: true }],
      startNodeIds: ['rep-node'],
      nodes: [
        {
          nodeId: 'rep-node',
          kind: 'workflow',
          workflowId: 'wf-child',
          control: {
            version: 1,
            kind: 'repeat',
            maxIterations: 0,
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
      connections: [{ from: { nodeId: 'rep-node' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }],
      bindings: [
        {
          kind: 'input',
          nodeId: 'rep-node',
          inputKey: 'featureDescription',
          source: { from: 'workflow-input', portId: 'featureDescription' }
        }
      ]
    };

    const repSnap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-rep-fail',
      workflow: repeatRootWf,
      entryNodeId: 'rep-node',
      effectiveWorkflows: [repeatRootWf, CHILD_WF],
      effectivePhases: [PHASE_SPEC],
      boundInputs: { featureDescription: { portId: 'featureDescription', type: 'text', value: 'loop' } },
      startedAt: 1000,
      queueId: 'q-rep'
    });
    if (repSnap.outcome !== 'created') throw new Error('repeat snapshot failed');
    const repState = makeInMemoryWriter(repSnap.run);
    const repFail = await dispatchComposableNode(
      {
        connectedRuns: repState.writer,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-never' })
      },
      { run: repSnap.run, invocationId: repSnap.rootInvocationId, nodeId: 'rep-node', startedAt: 1050 }
    );
    expect(repFail.outcome).toBe('workflow-failed');

    // Nested child cancel propagates up through parent to workflow-canceled
    const nestedSnap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-nested-cancel',
      workflow: ROOT_WF,
      entryNodeId: 'node-call-child',
      effectiveWorkflows: [ROOT_WF, CHILD_WF],
      effectivePhases: [PHASE_SPEC],
      boundInputs: { featureDescription: { portId: 'featureDescription', type: 'text', value: 'cancel me' } },
      startedAt: 1000,
      queueId: 'q-cancel'
    });
    if (nestedSnap.outcome !== 'created') throw new Error('nested snapshot failed');
    const nestedState = makeInMemoryWriter(nestedSnap.run);
    const dispatched = await dispatchComposableNode(
      {
        connectedRuns: nestedState.writer,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-child-1' })
      },
      {
        run: nestedSnap.run,
        invocationId: nestedSnap.rootInvocationId,
        nodeId: 'node-call-child',
        startedAt: 1060
      }
    );
    expect(dispatched.outcome).toBe('phase-dispatched');
    if (dispatched.outcome !== 'phase-dispatched') return;

    const canceled = await completeComposableNodeAttempt(
      {
        connectedRuns: nestedState.writer,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-never' })
      },
      {
        run: dispatched.run,
        invocationId: dispatched.invocationId,
        nodeId: dispatched.nodeId,
        attemptIndex: 1,
        status: 'canceled',
        completedAt: 1200
      }
    );
    expect(canceled.outcome).toBe('workflow-canceled');
    if (canceled.outcome === 'workflow-canceled') {
      expect(canceled.run.invocations?.[dispatched.invocationId]?.status).toBe('canceled');
      expect(canceled.run.invocations?.[nestedSnap.rootInvocationId]?.status).toBe('canceled');
    }
  });

  it.each(['failed', 'canceled'] as const)(
    'passes real execution fence when a Repeat child ends with %s so the control ledger frame closes (L028)',
    async (terminalStatus) => {
      const map = new Map<string, unknown>();
      const memento: Memento = {
        get<T>(key: string, defaultValue?: T): T | undefined {
          return map.has(key) ? (map.get(key) as T) : defaultValue;
        },
        async update(key: string, value: unknown): Promise<void> {
          if (value === undefined) map.delete(key);
          else map.set(key, structuredClone(value));
        }
      };
      const clock = { nowWallMs: () => 50_000, nowMonotonicMs: () => 5_000, hostEpoch: 'ep-l028' };
      const ledgerStore = new ControlLedgerStore(memento);
      const admission = new ControlAttemptAdmissionService({ ledgerStore, clock });
      const repeatExecutor = new RepeatExecutor({ ledgerStore, clock });
      const desktopFence: ExecutionFence = {
        primacyClaim: 'desktop-owner-42:gen-9',
        queueClaim: 'queue:q-rep-l028:tenure-7',
        rootGeneration: 3
      };
      const runId = `crun-l028-${terminalStatus}`;
      await admission.prepareRootLink({
        ledgerRunId: runId,
        connectedRunId: runId,
        rootWorkflowId: 'wf-rep-l028',
        queueId: 'q-rep-l028',
        fence: desktopFence
      });
      await admission.activateRootLink({ ledgerRunId: runId, connectedRunId: runId, fence: desktopFence });

      const repChildWf: WorkflowDefinition = {
        workflowId: 'wf-rep-child-l028',
        name: 'Repeat Child L028',
        version: 1,
        decisionResults: {
          version: 1,
          fields: [{ fieldId: 'approved', type: 'boolean', required: true }],
          bindings: []
        },
        startNodeIds: ['c1'],
        nodes: [{ nodeId: 'c1', kind: 'phase', phaseId: 'phase-spec' }],
        connections: [{ from: { nodeId: 'c1' }, to: { nodeId: '', kind: 'return' } }]
      };
      const repParentWf: WorkflowDefinition = {
        workflowId: 'wf-rep-l028',
        name: 'Repeat Parent L028',
        version: 1,
        startNodeIds: ['rep-node'],
        nodes: [
          {
            nodeId: 'rep-node',
            kind: 'workflow',
            workflowId: 'wf-rep-child-l028',
            control: {
              version: 1,
              kind: 'repeat',
              maxIterations: 3,
              until: {
                version: 1,
                kind: 'typed',
                test: { left: { source: 'result-field', fieldId: 'approved' }, operator: 'equals', right: true }
              },
              carry: []
            }
          }
        ],
        connections: [{ from: { nodeId: 'rep-node' }, to: { nodeId: '', kind: 'return' } }]
      };

      const snap = createComposableWorkflowRunSnapshot({
        connectedRunId: runId,
        workflow: repParentWf,
        effectiveWorkflows: [repParentWf, repChildWf],
        effectivePhases: [PHASE_SPEC],
        startedAt: 1000,
        queueId: 'q-rep-l028'
      });
      if (snap.outcome !== 'created') throw new Error('snapshot failed');
      const runWithControl: ConnectedWorkflowRun = {
        ...snap.run,
        controlState: Object.freeze({ version: 1 as const, ledgerRunId: runId })
      };
      const state = makeInMemoryWriter(runWithControl);
      const deps = {
        connectedRuns: state.writer,
        dispatchPhase: async () => ({ outcome: 'dispatched' as const, queueItemId: 'qi-rep-1' }),
        controlAdmission: admission,
        repeatExecutor,
        resolveExecutionFence: () => desktopFence
      };

      const dispatched = await dispatchComposableNode(deps, {
        run: runWithControl,
        invocationId: snap.rootInvocationId,
        nodeId: 'rep-node',
        startedAt: 1010
      });
      expect(dispatched.outcome).toBe('phase-dispatched');
      if (dispatched.outcome !== 'phase-dispatched') return;

      const settled = await completeComposableNodeAttempt(deps, {
        run: dispatched.run,
        invocationId: dispatched.invocationId,
        nodeId: dispatched.nodeId,
        attemptIndex: 1,
        status: terminalStatus,
        completedAt: 1100,
        ...(terminalStatus === 'failed' ? { failureCode: 'phase-failed' } : {})
      });
      expect(settled.outcome).toBe(terminalStatus === 'failed' ? 'workflow-failed' : 'workflow-canceled');

      const rootAfter = ledgerStore.getRoot(runId);
      const frameKey = buildRepeatFrameKey(snap.rootInvocationId, 'rep-node');
      expect(rootAfter?.framesByKey[frameKey]?.status).toBe(terminalStatus);
    }
  );

  it('honors on-failure connections when a ForEach fails after its last child completes (O03, L179)', async () => {
    const map = new Map<string, unknown>();
    const memento: Memento = {
      get<T>(key: string, defaultValue?: T): T | undefined {
        return map.has(key) ? (map.get(key) as T) : defaultValue;
      },
      async update(key: string, value: unknown): Promise<void> {
        if (value === undefined) map.delete(key);
        else map.set(key, structuredClone(value));
      }
    };
    const clock = { nowWallMs: () => 50_000, nowMonotonicMs: () => 5_000, hostEpoch: 'ep-o03' };
    const ledgerStore = new ControlLedgerStore(memento);
    const admission = new ControlAttemptAdmissionService({ ledgerStore, clock });
    const forEachExecutor = new ForEachExecutor({ ledgerStore, clock });
    const fence: ExecutionFence = {
      primacyClaim: 'primacy:crun-o03',
      queueClaim: 'queue:q-o03',
      rootGeneration: 1
    };
    await admission.prepareRootLink({
      ledgerRunId: 'crun-o03',
      connectedRunId: 'crun-o03',
      rootWorkflowId: 'wf-fe-o03',
      queueId: 'q-o03',
      fence
    });
    await admission.activateRootLink({ ledgerRunId: 'crun-o03', connectedRunId: 'crun-o03', fence });

    // Child declares a required decisionResults field (`approved`) that the completed child omits,
    // causing ForEach settlement to return `action: 'failed'` (`invalid-child-result`) AFTER the child completed.
    const itemChildWf: WorkflowDefinition = {
      workflowId: 'wf-item-o03',
      name: 'Item Child O03',
      version: 1,
      inputs: [{ portId: 'item', label: 'Item', type: 'text', required: true }],
      decisionResults: {
        version: 1,
        fields: [{ fieldId: 'approved', type: 'boolean', required: true }],
        bindings: []
      },
      startNodeIds: ['p1'],
      nodes: [{ nodeId: 'p1', kind: 'phase', phaseId: 'phase-spec' }],
      connections: [{ from: { nodeId: 'p1' }, to: { nodeId: '', kind: 'return' } }]
    };
    const parentWf: WorkflowDefinition = {
      workflowId: 'wf-fe-o03',
      name: 'ForEach O03 Parent',
      version: 1,
      inputs: [{ portId: 'items', label: 'Items', type: 'local-file', required: true }],
      startNodeIds: ['fe-node'],
      nodes: [
        {
          nodeId: 'fe-node',
          kind: 'workflow',
          workflowId: 'wf-item-o03',
          control: {
            version: 1,
            kind: 'for-each',
            collection: { source: 'workflow-input', portId: 'items' },
            itemInputPortId: 'item',
            onItemError: 'stop'
          }
        },
        { nodeId: 'on-fail-handler', kind: 'phase', phaseId: 'phase-spec' }
      ],
      connections: [
        {
          from: { nodeId: 'fe-node' },
          to: { kind: 'node', nodeId: 'on-fail-handler' },
          condition: {
            left: { source: 'node-status', nodeId: 'fe-node' },
            operator: 'equals',
            right: 'failed'
          }
        },
        { from: { nodeId: 'on-fail-handler' }, to: { nodeId: '', kind: 'return' } }
      ]
    };

    const snap = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-o03',
      workflow: parentWf,
      effectiveWorkflows: [parentWf, itemChildWf],
      effectivePhases: [PHASE_SPEC],
      boundInputs: {
        items: {
          portId: 'items',
          type: 'local-file',
          value: JSON.stringify({ version: 1, items: [{ id: 'a' }] })
        }
      },
      startedAt: 1000,
      queueId: 'q-o03'
    });
    if (snap.outcome !== 'created') throw new Error('snapshot failed');
    const runWithControl: ConnectedWorkflowRun = {
      ...snap.run,
      controlState: Object.freeze({ version: 1 as const, ledgerRunId: 'crun-o03' })
    };
    const state = makeInMemoryWriter(runWithControl);
    const dispatchedNodes: string[] = [];
    const deps = {
      connectedRuns: state.writer,
      dispatchPhase: async (d: { readonly node: { readonly nodeId: string } }) => {
        dispatchedNodes.push(d.node.nodeId);
        return { outcome: 'dispatched' as const, queueItemId: `qi-${dispatchedNodes.length}` };
      },
      controlAdmission: admission,
      forEachExecutor,
      resolveExecutionFence: () => fence
    };

    const first = await dispatchComposableNode(deps, {
      run: runWithControl,
      invocationId: snap.rootInvocationId,
      nodeId: 'fe-node',
      startedAt: 1010
    });
    expect(first.outcome).toBe('phase-dispatched');
    if (first.outcome !== 'phase-dispatched') return;

    const afterItem = await completeComposableNodeAttempt(deps, {
      run: first.run,
      invocationId: first.invocationId,
      nodeId: first.nodeId,
      attemptIndex: 1,
      status: 'completed',
      completedAt: 1050
    });
    // Must route along the `fe-node` on-failure connection to `on-fail-handler` instead of failing parent directly!
    expect(afterItem.outcome).toBe('phase-dispatched');
    if (afterItem.outcome === 'phase-dispatched') {
      expect(afterItem.nodeId).toBe('on-fail-handler');
    }
    expect(dispatchedNodes).toEqual(['p1', 'on-fail-handler']);
  });
});
