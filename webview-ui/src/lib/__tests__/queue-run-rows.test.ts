// Feature 092 (T109, FR-047) — a connected run is ONE row on the Queue Detail
// tier, not N rows, one per node.
//
// The collapse is derived, never published: membership comes from each node's
// `latestQueueItemId`, which the connected-run projection already carries so the
// existing Run surfaces can be reused. Nothing new is added to the wire for it,
// and a Task that belongs to no connected run keeps its own row.

import { describe, expect, it } from 'vitest';

import { buildQueueRunRows } from '../queue-run-rows';
import type { ConnectedRunProjection, QueueItem } from '../snapshot-types';

function task(id: string, overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    id,
    label: `task ${id}`,
    enqueuedAt: '2026-08-12T00:00:00.000Z',
    startedAt: null,
    updatedAt: '2026-08-12T00:00:00.000Z',
    completedAt: null,
    status: 'pending',
    retryCount: 0,
    lastErrorSummary: null,
    pausedReason: null,
    currentPhase: null,
    position: 0,
    phaseProgress: null,
    ...overrides
  };
}

function connectedRun(
  connectedRunId: string,
  queueItemIds: readonly (string | undefined)[],
  overrides: Partial<ConnectedRunProjection> = {}
): ConnectedRunProjection {
  return {
    connectedRunId,
    workflowId: `wf-${connectedRunId}`,
    revision: 1,
    hydrating: false,
    nodes: queueItemIds.map((queueItemId, index) => ({
      nodeId: `n${index}`,
      pipelineId: `p${index}`,
      state: 'unvisited' as const,
      actions: [],
      attemptCount: queueItemId === undefined ? 0 : 1,
      ...(queueItemId === undefined ? {} : { latestQueueItemId: queueItemId })
    })),
    ...overrides
  };
}

describe('buildQueueRunRows — a connected run occupies one row (FR-047)', () => {
  it('collapses every member Task of a connected run into a single row', () => {
    const tasks = [task('a', { position: 0 }), task('b', { position: 1 }), task('c', { position: 2 })];
    const runs = [connectedRun('cr-1', ['a', 'b', 'c'])];

    const { rows, standaloneTasks } = buildQueueRunRows(tasks, runs);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.connectedRunId).toBe('cr-1');
    expect(rows[0]?.memberTaskIds).toEqual(['a', 'b', 'c']);
    expect(standaloneTasks).toEqual([]);
  });

  it('excludes member Tasks from the standalone list so nothing is listed twice', () => {
    const tasks = [task('a', { position: 0 }), task('solo', { position: 1 }), task('b', { position: 2 })];
    const runs = [connectedRun('cr-1', ['a', 'b'])];

    const { rows, standaloneTasks } = buildQueueRunRows(tasks, runs);

    expect(rows).toHaveLength(1);
    expect(standaloneTasks.map((item) => item.id)).toEqual(['solo']);
  });

  it('keeps a Task that belongs to no connected run as its own row', () => {
    const tasks = [task('solo-1', { position: 0 }), task('solo-2', { position: 1 })];

    const { rows, standaloneTasks } = buildQueueRunRows(tasks, []);

    expect(rows).toEqual([]);
    expect(standaloneTasks.map((item) => item.id)).toEqual(['solo-1', 'solo-2']);
  });

  it('drops a connected run whose nodes name none of this queue’s Tasks', () => {
    // The run belongs to another queue. It is not this queue's row, and it does
    // not fabricate one from ids the queue does not hold.
    const tasks = [task('mine', { position: 0 })];
    const runs = [connectedRun('cr-elsewhere', ['theirs-1', 'theirs-2'])];

    const { rows, standaloneTasks } = buildQueueRunRows(tasks, runs);

    expect(rows).toEqual([]);
    expect(standaloneTasks.map((item) => item.id)).toEqual(['mine']);
  });

  it('ignores nodes that have not run yet rather than treating them as members', () => {
    const tasks = [task('a', { position: 0 })];
    const runs = [connectedRun('cr-1', ['a', undefined, undefined])];

    const { rows } = buildQueueRunRows(tasks, runs);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.memberTaskIds).toEqual(['a']);
    expect(rows[0]?.nodeCount).toBe(3);
  });

  it('orders rows by their earliest member position, interleaved with standalone Tasks', () => {
    const tasks = [
      task('early-solo', { position: 0 }),
      task('cr-member-late', { position: 5 }),
      task('cr-member-early', { position: 2 }),
      task('late-solo', { position: 9 })
    ];
    const runs = [connectedRun('cr-1', ['cr-member-late', 'cr-member-early'])];

    const { rows, standaloneTasks } = buildQueueRunRows(tasks, runs);

    expect(rows[0]?.position).toBe(2);
    expect(standaloneTasks.map((item) => item.position)).toEqual([0, 9]);
  });

  it('summarises the row from its member Tasks so the row can be rendered without a second read', () => {
    const tasks = [
      task('a', { position: 0, status: 'completed', label: 'first node task' }),
      task('b', { position: 1, status: 'in-flight', currentPhase: 'implement' })
    ];
    const runs = [connectedRun('cr-1', ['a', 'b'])];

    const { rows } = buildQueueRunRows(tasks, runs);

    expect(rows[0]?.label).toBe('first node task');
    expect(rows[0]?.status).toBe('in-flight');
    expect(rows[0]?.completedNodeCount).toBe(1);
  });

  it('reports a hydrating run as hydrating rather than inventing a status', () => {
    const tasks = [task('a', { position: 0, status: 'pending' })];
    const runs = [connectedRun('cr-1', ['a'], { hydrating: true })];

    const { rows } = buildQueueRunRows(tasks, runs);

    expect(rows[0]?.hydrating).toBe(true);
  });

  it('assigns a Task claimed by two connected runs to the first run only', () => {
    // Not a shape the host should publish, but the helper must not emit the same
    // Task under two rows if it ever does.
    const tasks = [task('shared', { position: 0 })];
    const runs = [connectedRun('cr-1', ['shared']), connectedRun('cr-2', ['shared'])];

    const { rows, standaloneTasks } = buildQueueRunRows(tasks, runs);

    expect(rows.map((row) => row.connectedRunId)).toEqual(['cr-1']);
    expect(standaloneTasks).toEqual([]);
  });

  it('returns frozen results so a consumer cannot mutate the derived view', () => {
    const { rows, standaloneTasks } = buildQueueRunRows([task('a')], [connectedRun('cr-1', ['a'])]);

    expect(Object.isFrozen(rows)).toBe(true);
    expect(Object.isFrozen(standaloneTasks)).toBe(true);
    expect(Object.isFrozen(rows[0])).toBe(true);
  });

  it('handles an absent connected-run list as no connected runs', () => {
    const { rows, standaloneTasks } = buildQueueRunRows([task('a')], undefined);

    expect(rows).toEqual([]);
    expect(standaloneTasks.map((item) => item.id)).toEqual(['a']);
  });
});

// Feature 265 BUG-001 (FR-013, SC-007, T017) — every attempt's Task belongs to the run's one row.
//
// Membership read only the root nodes' `latestQueueItemId`, so a retried node's earlier attempt and
// a nested child Workflow's leaf each fell out as a standalone row. Status and the node count still
// read latest attempts only: `failed` outranks `completed`, so a superseded failure would otherwise
// turn a recovered run's row red, and a retry would push the count past `nodeCount`.
describe('buildQueueRunRows — every attempt of a Workflow run is one row (Feature 265 BUG-001)', () => {
  type Attempt = { readonly attemptId: string; readonly attemptIndex: number; readonly nodeId: string; readonly nodeKind: 'phase' | 'workflow'; readonly status: string; readonly queueItemId?: string; readonly childInvocationId?: string };

  function frame(invocationId: string, parentInvocationId: string | null, attempts: readonly Attempt[]) {
    return {
      invocationId,
      parentInvocationId,
      workflowId: `wf-${invocationId}`,
      workflowName: invocationId,
      depth: parentInvocationId === null ? 0 : 1,
      nodePath: '',
      status: 'in-flight',
      currentNodeId: null,
      activeAttemptId: null,
      activeAttemptIndex: null,
      allowedActions: [],
      waitingReason: null,
      pauseCause: null,
      failureReason: null,
      pendingRetryAt: null,
      pendingRetryCause: null,
      outputPortIds: [],
      attempts: attempts.map((attempt) => ({ startedAt: attempt.attemptIndex, ...attempt }))
    };
  }

  const RETRIED_ATTEMPTS: readonly Attempt[] = [
    { attemptId: 'a1', attemptIndex: 1, nodeId: 'specify', nodeKind: 'phase', status: 'failed', queueItemId: 'm-a1' },
    { attemptId: 'a2', attemptIndex: 2, nodeId: 'specify', nodeKind: 'phase', status: 'completed', queueItemId: 'm-a2' }
  ];

  function retriedRun(extraNodes: ConnectedRunProjection['nodes'] = [], extraFrames: readonly ReturnType<typeof frame>[] = [], rootExtra: readonly Attempt[] = []): ConnectedRunProjection {
    return {
      ...connectedRun('cr-1', ['m-a2']),
      nodes: [
        { nodeId: 'specify', pipelineId: 'specify', nodeKind: 'phase', state: 'completed', actions: [], attemptCount: 2, latestQueueItemId: 'm-a2' },
        { nodeId: 'plan', pipelineId: 'plan', nodeKind: 'phase', state: 'unvisited', actions: [], attemptCount: 0 },
        ...extraNodes
      ],
      invocations: [frame('inv-root', null, [...RETRIED_ATTEMPTS, ...rootExtra]), ...extraFrames]
    } as unknown as ConnectedRunProjection;
  }

  it('a failed attempt followed by a completed one is one row: badge 2, completed 1, not failed', () => {
    const tasks = [
      task('m-a1', { position: 0, status: 'failed' }),
      task('m-a2', { position: 1, status: 'completed' }),
      task('solo', { position: 2 })
    ];

    const { rows, standaloneTasks } = buildQueueRunRows(tasks, [retriedRun()]);

    expect(rows).toHaveLength(1);
    const row = rows.at(0);
    expect(row?.memberTaskIds).toEqual(['m-a1', 'm-a2']);
    expect(row?.completedNodeCount).toBe(1);
    expect(row?.nodeCount).toBe(2);
    expect(row?.status).toBe('completed');
    expect(standaloneTasks.map((item) => item.id)).toEqual(['solo']);
  });

  it('a live retry reads in-flight, and a failed latest attempt still reads failed', () => {
    const live = buildQueueRunRows(
      [task('m-a1', { position: 0, status: 'failed' }), task('m-a2', { position: 1, status: 'in-flight' })],
      [retriedRun()]
    );
    expect(live.rows.at(0)?.status).toBe('in-flight');

    const failed = buildQueueRunRows(
      [task('m-a1', { position: 0, status: 'completed' }), task('m-a2', { position: 1, status: 'failed' })],
      [retriedRun()]
    );
    expect(failed.rows.at(0)?.status).toBe('failed');
  });

  it('a nested child Workflow’s leaf joins the run’s row, and is not a root node in the count', () => {
    const tasks = [
      task('m-a1', { position: 0, status: 'failed' }),
      task('m-a2', { position: 1, status: 'completed' }),
      task('m-child', { position: 2, status: 'completed' })
    ];
    const run = retriedRun(
      [{ nodeId: 'call', pipelineId: 'call', nodeKind: 'workflow', state: 'in-flight', actions: [], attemptCount: 1 }] as unknown as ConnectedRunProjection['nodes'],
      [frame('inv-child', 'inv-root', [{ attemptId: 'c1', attemptIndex: 1, nodeId: 'leaf', nodeKind: 'phase', status: 'completed', queueItemId: 'm-child' }])],
      [{ attemptId: 'a-call', attemptIndex: 1, nodeId: 'call', nodeKind: 'workflow', status: 'in-flight', childInvocationId: 'inv-child' }]
    );

    const { rows, standaloneTasks } = buildQueueRunRows(tasks, [run]);

    expect(standaloneTasks).toEqual([]);
    expect(rows).toHaveLength(1);
    const row = rows.at(0);
    expect(row?.memberTaskIds).toEqual(['m-a1', 'm-a2', 'm-child']);
    expect(row?.completedNodeCount).toBe(1);
    expect(row?.nodeCount).toBe(3);
  });
});

describe('buildQueueRunRows — zero-member non-terminal connected runs (097 BUG-002, FR-019a, SC-012)', () => {
  it('surfaces zero-member non-terminal runs bound to the active queueId (paused, waiting-for-handoff, in-flight, pending)', () => {
    const runs: ConnectedRunProjection[] = [
      { ...connectedRun('cr-paused', ['gone-1']), queueId: 'q-1', status: 'paused' },
      { ...connectedRun('cr-handoff', ['gone-2']), queueId: 'q-1', status: 'waiting-for-handoff' },
      { ...connectedRun('cr-live', ['gone-3']), queueId: 'q-1', status: 'in-flight' },
      { ...connectedRun('cr-pending', ['gone-4']), queueId: 'q-1', status: 'pending' }
    ];
    const { rows, standaloneTasks } = buildQueueRunRows([task('t-1', { position: 0 })], runs, 'q-1');
    expect(standaloneTasks.map((t) => t.id)).toEqual(['t-1']);
    expect(rows.map((r) => [r.connectedRunId, r.status, r.memberTaskIds.length])).toEqual([
      ['cr-paused', 'paused', 0],
      ['cr-handoff', 'paused', 0],
      ['cr-live', 'in-flight', 0],
      ['cr-pending', 'pending', 0]
    ]);
  });

  it('keeps zero-member terminal runs and runs bound to other queues hidden', () => {
    const runs: ConnectedRunProjection[] = [
      { ...connectedRun('cr-done', ['g1']), queueId: 'q-1', status: 'completed' },
      { ...connectedRun('cr-fail', ['g2']), queueId: 'q-1', status: 'failed' },
      { ...connectedRun('cr-cancel', ['g3']), queueId: 'q-1', status: 'canceled' },
      { ...connectedRun('cr-other', ['g4']), queueId: 'q-2', status: 'paused' }
    ];
    const { rows } = buildQueueRunRows([], runs, 'q-1');
    expect(rows).toEqual([]);
  });
});
