// Feature 265 BUG-001 (FR-011), Feature 020 BUG-004 (T091, FR-008), and
// Round 10 M011 (097 FR-005) — single-Phase Task detection and non-executing
// Phase tile derivation for `RunDetailTier.svelte`.

import type { PhaseTile, QueueItem, QueueItemStatus, WorkflowSnapshot } from './snapshot-types';
import { TERMINAL_PHASE_SENTINEL } from './activity-feed-selection.svelte';

const SINGLE_PHASE_TILE_STATE: Record<QueueItemStatus, PhaseTile['state']> = {
  pending: 'not-started',
  'in-flight': 'active',
  paused: 'active',
  completed: 'completed',
  failed: 'completed',
  canceled: 'completed'
};

/**
 * True when `taskId` is either:
 *   1. a Workflow leaf `phase` attempt in `snapshot.connectedRuns` (265 FR-011), or
 *   2. a standalone single-Phase Task whose `currentPipelineId` is listed in
 *      `snapshot.availablePhases` and absent from `snapshot.availablePipelines`
 *      (020 BUG-004 FR-008).
 */
export function isSinglePhaseTask(
  snapshot: WorkflowSnapshot,
  task: QueueItem | null,
  taskId: string
): boolean {
  const runs = snapshot.connectedRuns ?? [];
  const isLeafMember = runs.some((run) =>
    (run.invocations ?? []).some((frame) =>
      frame.attempts.some((attempt) => attempt.nodeKind === 'phase' && attempt.queueItemId === taskId)
    )
  );
  if (isLeafMember) return true;

  const isWorkflowAttempt = runs.some((run) =>
    (run.invocations ?? []).some((frame) =>
      frame.attempts.some((attempt) => attempt.queueItemId === taskId)
    )
  );
  if (isWorkflowAttempt) return false;

  const targetId = task?.currentPipelineId ?? null;
  if (targetId === null) return false;
  if (snapshot.availablePipelines.some((p) => p.id === targetId)) return false;
  return snapshot.availablePhases.some((p) => p.id === targetId);
}

function buildOwnPipelineTiles(
  phaseNames: readonly string[],
  task: QueueItem
): readonly PhaseTile[] {
  const status = task.status;
  const currentPhase =
    task.currentPhase !== null && task.currentPhase !== TERMINAL_PHASE_SENTINEL
      ? task.currentPhase
      : null;
  const currentIdx = currentPhase !== null ? phaseNames.indexOf(currentPhase) : -1;

  return phaseNames.map((name, idx): PhaseTile => {
    let state: PhaseTile['state'];
    let lastResult: PhaseTile['lastResult'] = null;
    if (status === 'pending') {
      state = 'not-started';
    } else if (status === 'completed') {
      state = 'completed';
    } else if (currentIdx >= 0) {
      if (idx < currentIdx) {
        state = 'completed';
      } else if (idx === currentIdx) {
        state = status === 'paused' ? 'active' : 'completed';
        if (status === 'failed') lastResult = 'failed';
      } else {
        state = 'not-started';
      }
    } else {
      state = status === 'paused' && idx === 0 ? 'active' : 'not-started';
    }
    return {
      name,
      order: idx + 1,
      state,
      iteration: 1,
      lastResult,
      elapsedMs: 0,
      subProgress: null
    };
  });
}

export function deriveRunDetailPhases(args: {
  readonly snapshot: WorkflowSnapshot;
  readonly task: QueueItem | null;
  readonly taskId: string;
  readonly isExecuting: boolean;
  /** True when the queue's live/paused `inFlightRun` belongs to this Task. */
  readonly ownsQueueRun?: boolean;
  /** True when the queue's `inFlightRun` belongs to a different sibling Task. */
  readonly hasForeignRun?: boolean;
  readonly runtimePhases: readonly PhaseTile[];
}): readonly PhaseTile[] {
  const {
    snapshot,
    task,
    taskId,
    isExecuting,
    ownsQueueRun = isExecuting,
    hasForeignRun = false,
    runtimePhases
  } = args;
  if (ownsQueueRun || task === null) {
    return runtimePhases;
  }
  const targetId = task.currentPipelineId ?? null;
  if (targetId !== null && isSinglePhaseTask(snapshot, task, taskId)) {
    return [
      {
        name: targetId,
        order: 1,
        state: SINGLE_PHASE_TILE_STATE[task.status],
        iteration: 1,
        lastResult: task.status === 'failed' ? 'failed' : null,
        elapsedMs: 0,
        subProgress: null
      }
    ];
  }
  // Round 10 M011 (097 FR-005) — a non-executing multi-phase Pipeline Task
  // renders tiles from its own Pipeline definition and Task status, never
  // borrowing a sibling Run's live `runtime.phases`.
  if (targetId !== null) {
    const pipeline = snapshot.availablePipelines.find((p) => p.id === targetId);
    if (pipeline !== undefined && pipeline.phases.length > 0) {
      return buildOwnPipelineTiles(pipeline.phases, task);
    }
    if (hasForeignRun) {
      return [];
    }
  }
  return runtimePhases;
}

