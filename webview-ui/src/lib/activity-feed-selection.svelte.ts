import type {
  HistoryEntry,
  PhaseName,
  PhaseTile,
  QueueItem,
  QueueRuntime,
  WorkflowSnapshot
} from './snapshot-types';
import type { PhaseLogSelectionDraft } from './phase-log-store.svelte';
import { defaultQueueId, findQueueInFlightRow, findQueueRuntime } from './queue-runtime-view';

/**
 * Bug "the phase log that asked for a phase named done" (2026-09-02) — the
 * terminal state of the phase state machine, which is NOT a Phase.
 *
 * `src/controller/phase.ts` declares it as such at the `Phase` type itself:
 * nothing imports it as a catalog entry, `availablePhases` never lists it,
 * `phase-projector.ts` gives it no position in a strip, and the phase-log
 * service refuses any tuple naming it with `unknown-tuple`. But it is a
 * legitimate value of `WorkflowRun.currentPhase`, and `QueueItem.currentPhase`
 * is typed `PhaseName | null` — nothing in the type stops it reaching here.
 *
 * Named once because two surfaces read a task's current phase and turn it into
 * a phase-log tuple, and both must treat this value as "no current phase". The
 * host filters it out of the projection as well; this is the second line of
 * defence, at the sites where getting it wrong fails silently.
 */
export const TERMINAL_PHASE_SENTINEL = 'done';

export type ActivityFeedFollowMode = 'live' | 'manual';
export type ActivityFeedManualLevel = 'queue' | 'task' | 'phase' | null;

export interface ActivityFeedSelection extends PhaseLogSelectionDraft {
  readonly followMode: ActivityFeedFollowMode;
  readonly manualLevel: ActivityFeedManualLevel;
}

export interface ActivityFeedTaskOption {
  readonly id: string;
  readonly label: string;
  readonly queueId: string;
  readonly pipelineId: string | null;
  readonly currentPhase: PhaseName | null;
  readonly status: QueueItem['status'] | HistoryEntry['terminalStatus'] | 'history';
  readonly updatedAt: string | null;
}

export interface ActivityFeedPhaseOption {
  readonly id: string;
  readonly name: string;
  readonly order: number;
  readonly state: PhaseTile['state'] | null;
  readonly isCurrent: boolean;
}

export function queueIdForItem(item: Pick<QueueItem, 'queueId'>): string {
  return item.queueId ?? 'default';
}

/**
 * 021 BUG-001 (`FR-004`, `FR-016`, `SC-008`) — scope candidate phases to the
 * task's own `pipelineId` (from `snapshot.availablePipelines`, or single-phase
 * Workflow leaf matching `snapshot.availablePhases`) instead of workspace-wide
 * `availablePhases` so cold-start probes never request unrelated trailing phases.
 */
function indexByKey<T>(
  items: readonly T[],
  keyOf: (item: T) => string
): Partial<Record<string, T>> {
  const byKey = Object.create(null) as Partial<Record<string, T>>;
  for (const item of items) {
    byKey[keyOf(item)] = item;
  }
  return byKey;
}

function resolveScopedPhases(
  snapshot: WorkflowSnapshot,
  task: ActivityFeedTaskOption | null,
  available: readonly WorkflowSnapshot['availablePhases'][number][]
): readonly { readonly id: string; readonly name: string }[] {
  const pipelineId = task?.pipelineId ?? null;
  if (pipelineId !== null && pipelineId.length > 0) {
    const byId = indexByKey(available, (phase) => phase.id);
    const matchedPipeline = snapshot.availablePipelines.find(
      (pipeline) => pipeline.id === pipelineId
    );
    if (matchedPipeline !== undefined && matchedPipeline.phases.length > 0) {
      return matchedPipeline.phases.map((id) => ({ id, name: byId[id]?.name ?? id }));
    }
    const matchedLeafPhase = byId[pipelineId];
    if (matchedLeafPhase !== undefined) {
      return [{ id: matchedLeafPhase.id, name: matchedLeafPhase.name }];
    }
  }
  return available.map((phase) => ({ id: phase.id, name: phase.name ?? phase.id }));
}

export function getPhaseOptions(
  snapshot: WorkflowSnapshot,
  task: ActivityFeedTaskOption | null
): readonly ActivityFeedPhaseOption[] {
  const available = snapshot.availablePhases ?? [];
  const scoped = resolveScopedPhases(snapshot, task, available);
  // Feature 092 — tiles come from the queue that owns the selected task, so a
  // second queue's live run cannot colour this task's phase strip.
  const tiles =
    findQueueRuntime(snapshot, task?.queueId ?? defaultQueueId(snapshot))?.phases ?? [];
  const tilesByName = indexByKey(tiles, (phase) => phase.name);
  if (scoped.length > 0) {
    return scoped.map((phase, index) => {
      const tile = tilesByName[phase.id];
      return {
        id: phase.id,
        name: phase.name,
        order: tile?.order ?? index + 1,
        state: tile?.state ?? null,
        isCurrent: task?.currentPhase === phase.id
      };
    });
  }
  return tiles.map((phase) => ({
    id: phase.name,
    name: phase.name,
    order: phase.order,
    state: phase.state,
    isCurrent: task?.currentPhase === phase.name
  }));
}

/**
 * BUG-002 (FR-021) — the Run "Live" means, chosen among the in-flight row of
 * every queue: the latest `startedAt` wins, a Run with a start time outranks one
 * without, and a tie goes to the queue with the lower `position`, so one
 * snapshot answers the same Run on every call. `null` when no queue has a Run in
 * flight. The row comes back carrying the queue it was found on, because the
 * store keys its identity tuple and its jump on `queueId`.
 */
export function currentInFlightRow(snapshot: Pick<WorkflowSnapshot, 'queues'>): QueueItem | null {
  let best: InFlightCandidate | null = null;
  for (const runtime of snapshot.queues) {
    const row = findQueueInFlightRow(runtime.tasks);
    if (row === null) continue;
    const candidate: InFlightCandidate = { row, runtime };
    if (best === null || outranks(candidate, best)) best = candidate;
  }
  if (best === null) return null;
  const { row, runtime } = best;
  return row.queueId === runtime.queueId ? row : { ...row, queueId: runtime.queueId };
}

/**
 * BUG-002 (FR-022) — the in-flight row of the queue `queueId` names, which is
 * the row a tail check reads. The host's start check reads the same row.
 */
export function queueInFlightRow(
  snapshot: Pick<WorkflowSnapshot, 'queues'>,
  queueId: string | null
): QueueItem | null {
  if (queueId === null) return null;
  return findQueueInFlightRow(findQueueRuntime(snapshot, queueId)?.tasks ?? []);
}

interface InFlightCandidate {
  readonly row: QueueItem;
  readonly runtime: Pick<QueueRuntime, 'queueId' | 'position'>;
}

function outranks(candidate: InFlightCandidate, incumbent: InFlightCandidate): boolean {
  const started = timeValue(candidate.row.startedAt) - timeValue(incumbent.row.startedAt);
  if (started !== 0) return started > 0;
  return candidate.runtime.position < incumbent.runtime.position;
}

export function resolveLiveSelection(snapshot: WorkflowSnapshot): ActivityFeedSelection | null {
  const inFlight = currentInFlightRow(snapshot);
  if (inFlight === null || inFlight.currentPhase === null) return null;
  const queueId = queueIdForItem(inFlight);
  return {
    queueId,
    taskId: inFlight.id,
    pipelineId: inFlight.currentPipelineId ?? fallbackPipelineId(snapshot, queueId),
    phaseId: inFlight.currentPhase,
    iterationN: null,
    followMode: 'live',
    manualLevel: null
  };
}

// Feature 092 — the pipeline a task falls back to is the one in flight on *its
// own* queue, not a workspace-wide "active" pipeline: with concurrent runs there
// is no such thing, and borrowing a neighbour queue's would mislabel the task.
function fallbackPipelineId(snapshot: WorkflowSnapshot, queueId: string): string | null {
  const runtime = findQueueRuntime(snapshot, queueId);
  return runtime?.inFlightRun?.pipeline?.id ?? snapshot.availablePipelines?.[0]?.id ?? null;
}

function timeValue(value: string | null): number {
  if (value === null) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
