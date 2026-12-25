import { describe, expect, it } from 'vitest';
import {
  getPhaseOptions,
  resolveLiveSelection
} from '../activity-feed-selection.svelte';
import type {
  BackendRunnerKind,
  HistoryEntry,
  PhaseTile,
  PipelineDefinition,
  QueueItem,
  QueueProjection,
  QueueRuntime,
  QueueSummary,
  WorkflowSnapshot
} from '../snapshot-types';
import { buildQueueRuntime, foldLegacyRun } from './queue-runtime-fixture';

function phase(name: string, order: number, state: PhaseTile['state']): PhaseTile {
  return Object.freeze({
    name,
    order,
    state,
    iteration: 1,
    lastResult: null,
    elapsedMs: 0,
    subProgress: null
  });
}

function item(overrides: Partial<QueueItem> & { id: string; status: QueueItem['status'] }): QueueItem {
  const { id, status, ...rest } = overrides;
  return Object.freeze({
    id,
    label: id,
    enqueuedAt: '2026-05-10T10:00:00.000Z',
    startedAt: null,
    updatedAt: '2026-05-10T10:00:00.000Z',
    completedAt: null,
    retryCount: 0,
    lastErrorSummary: null,
    pausedReason: null,
    currentPhase: null,
    status,
    position: 0,
    ...rest,
    phaseProgress: null
  });
}

function queueSummary(id: string): QueueSummary {
  return Object.freeze({
    id,
    name: id,
    position: 0,
    state: 'active',
    pauseSource: null,
    schedule: null,
    taskCount: 1,
    failurePolicy: 'halt-on-failure',
    failurePolicyOverride: null
  });
}

// BUG-002 (T076) — the host lists each queue's rows in that queue's runtime
// `tasks`, which is where the helpers read a queue's Tasks (FR-018). A case
// names bucket rows; this files each under the runtime of its own queue.
function tasksOf(queueId: string, queue: Partial<QueueProjection>): readonly QueueItem[] {
  const rows = [...(queue.inFlight ? [queue.inFlight] : []), ...(queue.pending ?? []), ...(queue.recent ?? [])];
  return Object.freeze(rows.filter((row) => (row.queueId ?? 'default') === queueId));
}

/** `snap` with `runtime` in place of the runtime of the same queue. */
function withRuntime(snap: WorkflowSnapshot, runtime: QueueRuntime): WorkflowSnapshot {
  return Object.freeze({
    ...snap,
    queues: Object.freeze([...snap.queues.filter((candidate) => candidate.queueId !== runtime.queueId), runtime])
  });
}

function snapshot(queue: Partial<QueueProjection>): WorkflowSnapshot {
  return Object.freeze({
    schemaVersion: 4,
    isPrimary: true,
    // Feature 092 — the v3 root run singulars now hang off the queue that owns
    // the Run. `foldLegacyRun` performs that fold, so the call sites below keep
    // their v3 wording. BUG-002 — each runtime also lists its own queue's rows.
    queues: Object.freeze([
      ...foldLegacyRun({
        status: 'running',
        activeFeature: null,
        phases: Object.freeze([
        phase('speckit-specify', 1, 'completed'),
        phase('speckit-plan', 2, 'active'),
        phase('speckit-tasks', 3, 'not-started')
        ]),
        liveActivity: Object.freeze({
        summary: null,
        category: null,
        lastEventAt: null,
        freshness: 'idle',
        staleSeconds: 0
        }),
        workflowElapsedMs: 0,
        activePipeline: Object.freeze({ id: 'standard', name: 'Standard' })
      }).map((runtime) => Object.freeze({ ...runtime, tasks: tasksOf(runtime.queueId, queue) })),
      buildQueueRuntime({ queueId: 'work', name: 'work', position: 1, tasks: tasksOf('work', queue) })
    ]),
    queue: Object.freeze({
      inFlight: null,
      pending: Object.freeze([]) as readonly QueueItem[],
      recent: Object.freeze([]) as readonly QueueItem[],
      paused: false,
      queues: Object.freeze([queueSummary('default'), queueSummary('work')]),
      ...queue
    }),
    auditTail: Object.freeze([]),
    monitor: null,
    history: Object.freeze([]) as readonly HistoryEntry[],
    producedAt: '2026-05-10T12:00:00.000Z',
    availablePipelines: Object.freeze([
      Object.freeze({
        id: 'standard',
        name: 'Standard',
        phases: Object.freeze(['speckit-specify', 'speckit-plan', 'speckit-tasks'])
      }) as PipelineDefinition
    ]),
    availablePhases: Object.freeze([
      Object.freeze({ id: 'speckit-specify', name: 'Specify', instruction: '', loopable: false }),
      Object.freeze({ id: 'speckit-plan', name: 'Plan', instruction: '', loopable: false }),
      Object.freeze({ id: 'speckit-tasks', name: 'Tasks', instruction: '', loopable: false })
    ]),
    availableModels: Object.freeze({ claude: [], codex: [], agy: [] }) as Record<BackendRunnerKind, readonly string[]>,
    availableBackends: Object.freeze(['claude']) as readonly BackendRunnerKind[]
  } as WorkflowSnapshot);
}

describe('activity-feed-selection helpers', () => {
  it('live selection resolves to the in-flight task/current phase', () => {
    const snap = snapshot({
      inFlight: item({
        id: 'run-live',
        status: 'in-flight',
        queueId: 'default',
        currentPhase: 'speckit-tasks',
        currentPipelineId: 'standard'
      })
    });

    expect(resolveLiveSelection(snap)).toMatchObject({
      queueId: 'default',
      taskId: 'run-live',
      phaseId: 'speckit-tasks',
      followMode: 'live'
    });
  });
});

// Feature 020 BUG-002 (T076) — the helpers read every queue, not the default
// queue's projection alone. `snapshot.queue` carries only the default queue's
// rows, so a Task on any other queue had no Live selection.
describe('BUG-002 — Live selection and phase options cover every queue', () => {
  it('live selection follows the latest-started in-flight Run across every queue (FR-021)', () => {
    const snap = withRuntime(
      snapshot({
        inFlight: item({
          id: 'default-live',
          status: 'in-flight',
          queueId: 'default',
          currentPhase: 'speckit-plan',
          currentPipelineId: 'standard',
          startedAt: '2026-05-10T11:00:00.000Z'
        })
      }),
      buildQueueRuntime({
        queueId: 'work',
        name: 'work',
        position: 1,
        tasks: [
          item({
            id: 'work-live',
            status: 'in-flight',
            queueId: 'work',
            currentPhase: 'speckit-tasks',
            currentPipelineId: 'standard',
            startedAt: '2026-05-10T11:30:00.000Z'
          })
        ]
      })
    );

    expect(resolveLiveSelection(snap)).toMatchObject({
      queueId: 'work',
      taskId: 'work-live',
      phaseId: 'speckit-tasks',
      followMode: 'live'
    });
  });

  it('picks the same Run on every call when start times tie or are missing (FR-021)', () => {
    const tied = '2026-05-10T11:00:00.000Z';
    const live = (queueId: string, startedAt: string | null): QueueItem =>
      item({
        id: `${queueId}-live`,
        status: 'in-flight',
        queueId,
        currentPhase: 'speckit-plan',
        currentPipelineId: 'standard',
        startedAt
      });
    // The array order runs against the position order, so a chooser that took
    // the first or the last in-flight row would land on alpha or gamma. Beta
    // wins: it ties alpha on start time and sits at the lower position, and
    // gamma, with no start time, ranks below both.
    const snap: WorkflowSnapshot = Object.freeze({
      ...snapshot({}),
      queues: Object.freeze([
        buildQueueRuntime({ queueId: 'alpha', name: 'alpha', position: 2, tasks: [live('alpha', tied)] }),
        buildQueueRuntime({ queueId: 'beta', name: 'beta', position: 1, tasks: [live('beta', tied)] }),
        buildQueueRuntime({ queueId: 'gamma', name: 'gamma', position: 0, tasks: [live('gamma', null)] })
      ])
    });

    const first = resolveLiveSelection(snap);
    expect(first).toMatchObject({ queueId: 'beta', taskId: 'beta-live' });
    expect(resolveLiveSelection(snap)).toEqual(first);
  });

  it('021 BUG-001 (FR-004, FR-016, SC-008): scopes getPhaseOptions to the task pipeline phases or single-phase Workflow leaf ID instead of workspace-wide availablePhases', () => {
    const snap: WorkflowSnapshot = Object.freeze({
      ...snapshot({}),
      availablePipelines: Object.freeze([
        { id: 'standard', name: 'Standard', phases: ['speckit-specify', 'speckit-plan'] }
      ]),
      availablePhases: Object.freeze([
        { id: 'speckit-specify', name: 'Specify' },
        { id: 'speckit-plan', name: 'Plan' },
        { id: 'claude-finalize', name: 'Claude Finalize' }
      ])
    });

    // Single-phase composable Workflow leaf task (`pipelineId === 'speckit-specify'`, absent from availablePipelines).
    const leafOpts = getPhaseOptions(snap, {
      id: 't-leaf',
      label: 'Leaf task',
      queueId: 'default',
      pipelineId: 'speckit-specify',
      currentPhase: null,
      status: 'completed',
      updatedAt: '2026-12-06T17:22:00.000Z'
    });
    expect(leafOpts.map((p) => p.id)).toEqual(['speckit-specify']);

    // Multi-phase pipeline scopes to its own `phases`, excluding unrelated trailing `claude-finalize`.
    const multiOpts = getPhaseOptions(snap, {
      id: 't-std',
      label: 'Standard task',
      queueId: 'default',
      pipelineId: 'standard',
      currentPhase: null,
      status: 'completed',
      updatedAt: '2026-12-06T17:22:00.000Z'
    });
    expect(multiOpts.map((p) => p.id)).toEqual(['speckit-specify', 'speckit-plan']);
  });
});
