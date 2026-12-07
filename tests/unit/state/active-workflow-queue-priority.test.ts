// 261 BUG-003 (T039, FR-009, SC-008) — Pure dequeue-time active-root priority selector
// and `QueueManager.peekNextPending` wiring.

import { describe, expect, it } from 'vitest';
import { DEFAULT_QUEUE_ID } from '../../../src/contracts/queue-identity';
import type { WorkflowDefinition } from '../../../src/contracts/workflow-definitions';
import type { FeatureRequest } from '../../../src/queue/feature-request';
import { QueueManager } from '../../../src/queue/queue-manager';
import {
  isStartedActiveRootWorkflow,
  selectNextPendingForQueue,
  shouldRetainQueueLeaseForConnectedRun
} from '../../../src/state/active-workflow-queue-priority';
import type {
  ConnectedWorkflowRun,
  NodeAttemptRecord,
  WorkflowInvocationFrame,
  WorkflowInvocationStatus
} from '../../../src/state/connected-workflow-run';
import { WorkspaceStateStore, type Memento } from '../../../src/state/workspace-state';

const GRAPH: WorkflowDefinition = {
  workflowId: 'wf-sample',
  name: 'Sample',
  version: 1,
  startNodeIds: ['n1'],
  nodes: [
    { nodeId: 'n1', kind: 'phase', phaseId: 'p1' },
    { nodeId: 'n2', kind: 'phase', phaseId: 'p2' }
  ],
  connections: [
    { from: { nodeId: 'n1' }, to: { kind: 'node', nodeId: 'n2' }, handoff: 'auto', priority: 0 },
    { from: { nodeId: 'n2' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto', priority: 0 }
  ]
};

class FakeMemento implements Memento {
  private readonly data = new Map<string, unknown>();
  public get<T>(key: string, defaultValue?: T): T {
    return (this.data.has(key) ? this.data.get(key) : defaultValue) as T;
  }
  public async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.data.delete(key);
    else this.data.set(key, value);
  }
}

function makeTask(
  id: string,
  position: number,
  status: FeatureRequest['status'],
  rootRunId?: string,
  nodeId = 'n1',
  queueId = DEFAULT_QUEUE_ID
): FeatureRequest {
  return {
    id,
    description: `task ${id}`,
    status,
    position,
    queueId,
    createdAt: 1000 + position,
    enqueuedAt: 1000 + position,
    updatedAt: 1000 + position,
    startedAt: status === 'pending' ? null : 1000 + position,
    completedAt: status === 'completed' || status === 'failed' || status === 'canceled' ? 1050 + position : null,
    retryCount: 0,
    pausedReason: null,
    runId: null,
    lastError: null,
    ...(rootRunId !== undefined
      ? {
          workflowOccurrence: {
            rootRunId,
            invocationId: `${rootRunId}:root`,
            parentInvocationId: null,
            nodePath: nodeId,
            attemptId: `${rootRunId}:${nodeId}:1`,
            attemptIndex: 1
          }
        }
      : {})
  };
}

function makeAttempt(
  rootRunId: string,
  nodeId: string,
  queueItemId: string,
  status: NodeAttemptRecord['status'],
  startedAt: number
): NodeAttemptRecord {
  return {
    attemptId: `${rootRunId}:${nodeId}:1`,
    attemptIndex: 1,
    rootRunId,
    invocationId: `${rootRunId}:root`,
    parentInvocationId: null,
    nodePath: nodeId,
    nodeId,
    nodeKind: 'phase',
    targetDefinitionId: nodeId === 'n1' ? 'p1' : 'p2',
    status,
    startedAt,
    queueItemId,
    inputEnvelope: {
      envelopeId: `env-${rootRunId}-${nodeId}`,
      invocationId: `${rootRunId}:root`,
      targetNodeId: nodeId,
      source: 'launch',
      inputsByPort: {},
      localInputs: [],
      outputTargetOverrides: [],
      acceptedAt: startedAt
    },
    declaredOutputs: {}
  };
}

function makeConnectedRun(
  rootRunId: string,
  options: {
    readonly queueId?: string;
    readonly startedAt?: number;
    readonly status?: WorkflowInvocationStatus;
    readonly attemptsByNodeId: Record<string, readonly NodeAttemptRecord[]>;
    readonly decisionsCount?: number;
    readonly extraFrameStatus?: WorkflowInvocationStatus;
  }
): ConnectedWorkflowRun {
  const queueId = options.queueId ?? DEFAULT_QUEUE_ID;
  const startedAt = options.startedAt ?? 1000;
  const rootFrame: WorkflowInvocationFrame = {
    invocationId: `${rootRunId}:root`,
    rootRunId,
    parentInvocationId: null,
    parentCallNodeId: null,
    parentAttemptId: null,
    workflowId: GRAPH.workflowId,
    depth: 0,
    nodePath: 'root',
    entryNodeId: 'n1',
    activeNodeId: 'n1',
    status: options.status ?? 'in-flight',
    boundInputs: {},
    resolvedOutputs: {},
    attemptsByNodeId: options.attemptsByNodeId,
    decisions: Array.from({ length: options.decisionsCount ?? 0 }, (_, idx) => ({
      nodeId: 'n1',
      attemptIndex: idx,
      decidedAt: startedAt + 10,
      operands: [],
      connections: [],
      defaultApplied: true,
      eligible: [0]
    })),
    startedAt
  };
  const invocations: Record<string, WorkflowInvocationFrame> = {
    [rootFrame.invocationId]: rootFrame
  };
  if (options.extraFrameStatus !== undefined) {
    invocations[`${rootRunId}:child`] = {
      ...rootFrame,
      invocationId: `${rootRunId}:child`,
      parentInvocationId: rootFrame.invocationId,
      parentCallNodeId: 'n1',
      depth: 1,
      status: options.extraFrameStatus,
      attemptsByNodeId: {},
      decisions: []
    };
  }
  return Object.freeze({
    connectedRunId: rootRunId,
    workflowId: GRAPH.workflowId,
    graph: Object.freeze({
      ...GRAPH,
      startNodeIds: Object.freeze([...GRAPH.startNodeIds]),
      nodes: Object.freeze(GRAPH.nodes.map((n) => Object.freeze({ ...n }))),
      connections: Object.freeze(GRAPH.connections.map((c) => Object.freeze({ ...c })))
    }),
    pipelines: Object.freeze({}),
    nodes: Object.freeze({}),
    decisions: Object.freeze([]),
    revision: 1,
    startedAt,
    queueId,
    invocations: Object.freeze(invocations)
  });
}

describe('261 BUG-003: active-workflow dequeue priority selector', () => {
  it('picks a higher-position pending continuation A2 of a started root ahead of unstarted lower-position B1', () => {
    const a1 = makeTask('a1', 0, 'completed', 'wf-a', 'n1');
    const b1 = makeTask('b1', 1, 'pending', 'wf-b', 'n1');
    const a2 = makeTask('a2', 14, 'pending', 'wf-a', 'n2');
    const wfA = makeConnectedRun('wf-a', {
      startedAt: 100,
      status: 'in-flight',
      decisionsCount: 1,
      attemptsByNodeId: {
        n1: [makeAttempt('wf-a', 'n1', 'a1', 'completed', 100)],
        n2: [makeAttempt('wf-a', 'n2', 'a2', 'in-flight', 150)]
      }
    });
    const wfB = makeConnectedRun('wf-b', {
      startedAt: 110,
      status: 'in-flight',
      attemptsByNodeId: {
        n1: [makeAttempt('wf-b', 'n1', 'b1', 'in-flight', 110)]
      }
    });

    const pick = selectNextPendingForQueue(DEFAULT_QUEUE_ID, [a1, b1, a2], {
      'wf-a': wfA,
      'wf-b': wfB
    });
    expect(pick).toEqual({ kind: 'selected', request: a2, activeRootRunId: 'wf-a' });
  });

  it('prefers the earliest-started root when multiple roots on the queue are already started', () => {
    const b1 = makeTask('b1', 0, 'completed', 'wf-b', 'n1');
    const a1 = makeTask('a1', 1, 'completed', 'wf-a', 'n1');
    const b2 = makeTask('b2', 2, 'pending', 'wf-b', 'n2');
    const a2 = makeTask('a2', 10, 'pending', 'wf-a', 'n2');
    const wfA = makeConnectedRun('wf-a', {
      startedAt: 50,
      status: 'in-flight',
      decisionsCount: 1,
      attemptsByNodeId: {
        n1: [makeAttempt('wf-a', 'n1', 'a1', 'completed', 50)],
        n2: [makeAttempt('wf-a', 'n2', 'a2', 'in-flight', 90)]
      }
    });
    const wfB = makeConnectedRun('wf-b', {
      startedAt: 200,
      status: 'in-flight',
      decisionsCount: 1,
      attemptsByNodeId: {
        n1: [makeAttempt('wf-b', 'n1', 'b1', 'completed', 200)],
        n2: [makeAttempt('wf-b', 'n2', 'b2', 'in-flight', 250)]
      }
    });

    const pick = selectNextPendingForQueue(DEFAULT_QUEUE_ID, [b1, a1, b2, a2], {
      'wf-a': wfA,
      'wf-b': wfB
    });
    expect(pick).toEqual({ kind: 'selected', request: a2, activeRootRunId: 'wf-a' });
  });

  it('returns blocked-by-active-workflow when started root A is in waiting-for-handoff or workflow-level paused with no runnable pending row', () => {
    const a1 = makeTask('a1', 0, 'completed', 'wf-a', 'n1');
    const b1 = makeTask('b1', 1, 'pending', 'wf-b', 'n1');
    const wfWaiting = makeConnectedRun('wf-a', {
      startedAt: 100,
      status: 'waiting-for-handoff',
      decisionsCount: 1,
      attemptsByNodeId: {
        n1: [makeAttempt('wf-a', 'n1', 'a1', 'completed', 100)]
      }
    });
    const wfB = makeConnectedRun('wf-b', {
      startedAt: 120,
      status: 'in-flight',
      attemptsByNodeId: {
        n1: [makeAttempt('wf-b', 'n1', 'b1', 'in-flight', 120)]
      }
    });

    expect(
      selectNextPendingForQueue(DEFAULT_QUEUE_ID, [a1, b1], { 'wf-a': wfWaiting, 'wf-b': wfB })
    ).toEqual({
      kind: 'blocked-by-active-workflow',
      rootRunId: 'wf-a',
      reason: 'waiting-for-handoff',
      zeroMemberRows: false
    });

    const wfPaused = makeConnectedRun('wf-a', {
      startedAt: 100,
      status: 'paused',
      attemptsByNodeId: {
        n1: [makeAttempt('wf-a', 'n1', 'a1', 'paused', 100)]
      }
    });
    expect(
      selectNextPendingForQueue(DEFAULT_QUEUE_ID, [a1, b1], { 'wf-a': wfPaused, 'wf-b': wfB })
    ).toEqual({
      kind: 'blocked-by-active-workflow',
      rootRunId: 'wf-a',
      reason: 'paused',
      zeroMemberRows: false
    });
  });

  it('falls back to lowest position when no root is started on that queue, ignoring active roots on sibling queues', () => {
    const b1 = makeTask('b1', 2, 'pending', 'wf-b', 'n1');
    const c1 = makeTask('c1', 0, 'pending', 'wf-c', 'n1');
    const wfB = makeConnectedRun('wf-b', {
      startedAt: 100,
      status: 'in-flight',
      attemptsByNodeId: { n1: [makeAttempt('wf-b', 'n1', 'b1', 'in-flight', 100)] }
    });
    const wfC = makeConnectedRun('wf-c', {
      startedAt: 200,
      status: 'in-flight',
      attemptsByNodeId: { n1: [makeAttempt('wf-c', 'n1', 'c1', 'in-flight', 200)] }
    });
    const wfOtherQueue = makeConnectedRun('wf-q2', {
      queueId: 'queue-2',
      startedAt: 10,
      status: 'waiting-for-handoff',
      decisionsCount: 1,
      attemptsByNodeId: { n1: [makeAttempt('wf-q2', 'n1', 'q2-a1', 'completed', 10)] }
    });

    expect(isStartedActiveRootWorkflow(wfB, new Map([['b1', b1]]))).toBe(false);
    expect(
      selectNextPendingForQueue(DEFAULT_QUEUE_ID, [b1, c1], {
        'wf-b': wfB,
        'wf-c': wfC,
        'wf-q2': wfOtherQueue
      })
    ).toEqual({ kind: 'selected', request: c1, activeRootRunId: null });
  });

  it('retains queue lease only while root invocation frame is non-terminal', () => {
    const active = makeConnectedRun('wf-a', {
      status: 'waiting-for-handoff',
      attemptsByNodeId: { n1: [makeAttempt('wf-a', 'n1', 'a1', 'completed', 100)] }
    });
    const paused = makeConnectedRun('wf-a', {
      status: 'paused',
      attemptsByNodeId: { n1: [makeAttempt('wf-a', 'n1', 'a1', 'paused', 100)] }
    });
    const done = makeConnectedRun('wf-a', {
      status: 'completed',
      attemptsByNodeId: { n1: [makeAttempt('wf-a', 'n1', 'a1', 'completed', 100)] }
    });
    const failed = makeConnectedRun('wf-a', {
      status: 'failed',
      attemptsByNodeId: { n1: [makeAttempt('wf-a', 'n1', 'a1', 'failed', 100)] }
    });
    const canceled = makeConnectedRun('wf-a', {
      status: 'canceled',
      attemptsByNodeId: { n1: [makeAttempt('wf-a', 'n1', 'a1', 'canceled', 100)] }
    });

    expect(shouldRetainQueueLeaseForConnectedRun(active)).toBe(true);
    expect(shouldRetainQueueLeaseForConnectedRun(paused)).toBe(true);
    expect(shouldRetainQueueLeaseForConnectedRun(done)).toBe(false);
    expect(shouldRetainQueueLeaseForConnectedRun(failed)).toBe(false);
    expect(shouldRetainQueueLeaseForConnectedRun(canceled)).toBe(false);
    expect(shouldRetainQueueLeaseForConnectedRun(null)).toBe(false);
  });

  it('wires QueueManager.peekNextPending to prioritize active-root continuations and return null when blocked', async () => {
    const store = new WorkspaceStateStore(new FakeMemento());
    await store.initialize();
    const queue = new QueueManager(store);

    const a1 = await queue.enqueue('A1', { queueId: DEFAULT_QUEUE_ID });
    const b1 = await queue.enqueue('B1', { queueId: DEFAULT_QUEUE_ID });
    const a2 = await queue.enqueue('A2', { queueId: DEFAULT_QUEUE_ID });
    await queue.markInFlight(a1.id, 'run-a1');
    await queue.finish(a1.id, 'completed');

    const wfA = makeConnectedRun('wf-a', {
      startedAt: 100,
      status: 'in-flight',
      decisionsCount: 1,
      attemptsByNodeId: {
        n1: [makeAttempt('wf-a', 'n1', a1.id, 'completed', 100)],
        n2: [makeAttempt('wf-a', 'n2', a2.id, 'in-flight', 150)]
      }
    });
    const wfB = makeConnectedRun('wf-b', {
      startedAt: 120,
      status: 'in-flight',
      attemptsByNodeId: {
        n1: [makeAttempt('wf-b', 'n1', b1.id, 'in-flight', 120)]
      }
    });
    await store.compareAndSetConnectedRun(wfA, 0);
    await store.compareAndSetConnectedRun(wfB, 0);

    // Even though B1 sits at a lower position than A2, peekNextPending returns A2.
    expect(queue.peekNextPending(DEFAULT_QUEUE_ID)?.id).toBe(a2.id);

    // When wfA pauses for manual handoff with no runnable pending row, B1 stays blocked.
    const wfWaiting = makeConnectedRun('wf-a', {
      startedAt: 100,
      status: 'waiting-for-handoff',
      decisionsCount: 1,
      attemptsByNodeId: {
        n1: [makeAttempt('wf-a', 'n1', a1.id, 'completed', 100)]
      }
    });
    await store.compareAndSetConnectedRun({ ...wfWaiting, revision: 2 }, 1);
    expect(queue.peekNextPending(DEFAULT_QUEUE_ID)).toBeNull();
  });

  it('261 BUG-004: reports zeroMemberRows=true when a paused root has zero rows in queue.requests and preserves structured pick in QueueManager.peekNextPendingPick', async () => {
    const b1 = makeTask('b1', 0, 'pending', 'wf-b', 'n1');
    const wfGhost = makeConnectedRun('wf-88aa', {
      startedAt: 10,
      status: 'paused',
      attemptsByNodeId: {
        n1: [makeAttempt('wf-88aa', 'n1', 'cleared-task-id', 'paused', 10)]
      }
    });
    const wfB = makeConnectedRun('wf-b', {
      startedAt: 200,
      status: 'in-flight',
      attemptsByNodeId: {
        n1: [makeAttempt('wf-b', 'n1', 'b1', 'pending', 200)]
      }
    });

    expect(
      selectNextPendingForQueue(DEFAULT_QUEUE_ID, [b1], { 'wf-88aa': wfGhost, 'wf-b': wfB })
    ).toEqual({
      kind: 'blocked-by-active-workflow',
      rootRunId: 'wf-88aa',
      reason: 'paused',
      zeroMemberRows: true
    });

    const store = new WorkspaceStateStore(new FakeMemento());
    await store.initialize();
    const queue = new QueueManager(store);
    await queue.enqueue('B1', { queueId: DEFAULT_QUEUE_ID });
    await store.compareAndSetConnectedRun(wfGhost, 0);

    expect(queue.peekNextPendingPick(DEFAULT_QUEUE_ID)).toEqual({
      kind: 'blocked-by-active-workflow',
      rootRunId: 'wf-88aa',
      reason: 'paused',
      zeroMemberRows: true
    });
    expect(queue.peekNextPending(DEFAULT_QUEUE_ID)).toBeNull();
  });

  it('261 BUG-004: prioritizes a matching resumableOccupant row ahead of an earlier-started root pending continuation (Case B alignment with 192 FR-009a)', () => {
    const b1Resumable: FeatureRequest = {
      ...makeTask('b1', 0, 'pending', 'wf-b', 'n1'),
      retryCount: 1,
      runId: 'run-paused-b1'
    };
    const a1Done = makeTask('a1', 1, 'completed', 'wf-a', 'n1');
    const a2Pending = makeTask('a2', 4, 'pending', 'wf-a', 'n2');

    const wfA = makeConnectedRun('wf-a', {
      startedAt: 100,
      status: 'in-flight',
      decisionsCount: 1,
      attemptsByNodeId: {
        n1: [makeAttempt('wf-a', 'n1', 'a1', 'completed', 100)],
        n2: [makeAttempt('wf-a', 'n2', 'a2', 'pending', 150)]
      }
    });
    const wfB = makeConnectedRun('wf-b', {
      startedAt: 200,
      status: 'in-flight',
      attemptsByNodeId: {
        n1: [makeAttempt('wf-b', 'n1', 'b1', 'in-flight', 200)]
      }
    });

    // Without resumableOccupant, earliest-started root wf-a wins (BUG-003).
    expect(
      selectNextPendingForQueue(DEFAULT_QUEUE_ID, [b1Resumable, a1Done, a2Pending], {
        'wf-a': wfA,
        'wf-b': wfB
      })
    ).toEqual({ kind: 'selected', request: a2Pending, activeRootRunId: 'wf-a' });

    // With resumableOccupant matching b1, Step 5 picks the exact same row Step 3 admitted.
    expect(
      selectNextPendingForQueue(
        DEFAULT_QUEUE_ID,
        [b1Resumable, a1Done, a2Pending],
        { 'wf-a': wfA, 'wf-b': wfB },
        { resumableOccupant: { featureId: 'b1', runId: 'run-paused-b1' } }
      )
    ).toEqual({ kind: 'selected', request: b1Resumable, activeRootRunId: 'wf-b' });
  });
});
