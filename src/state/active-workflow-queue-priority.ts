// 261 BUG-003 (T041, FR-009, SC-008) — Pure dequeue-time active-root priority
// selector and bound-slot lease-retention predicate.
//
// Enforces the serial same-queue, serial same-workflow, parallel multi-queue
// concurrency contract at dequeue time (complementing `pending-insert-placement`
// at enqueue time):
//   - Once a root composable Workflow on `queueId` has started, its own pending
//     continuations are selected ahead of every unstarted Task on `queueId`,
//     regardless of stored `position` (pre-existing tail rows, explicit inserts,
//     or manual reorder).
//   - If multiple roots on `queueId` are already started, the earliest-started
//     root (`startedAt` ascending, then lowest pending `position`, then id) wins.
//   - If that active root is in `waiting-for-handoff`, workflow-level `paused`,
//     or otherwise non-terminal with zero runnable `pending` rows on `queueId`,
//     dequeue returns `blocked-by-active-workflow` so no unrelated Task starts
//     on the same queue (while sibling queues remain unaffected).
//   - When no root is started on `queueId`, lowest `position` pending Task wins.
//
// Zero `vscode` imports: shared by `QueueManager`, `AutoDrainCoordinator`,
// `execution-lease-release`, and `workflow-leaf-control`.

import type { FeatureRequest } from '../queue/feature-request';
import {
  connectedRunOwnsQueueItem,
  resolveBoundQueueId,
  resolveRootInvocationId,
  type ConnectedWorkflowRun,
  type WorkflowInvocationFrame,
  type WorkflowInvocationStatus
} from './connected-workflow-run';

export type ActiveWorkflowBlockReason =
  | 'waiting-for-handoff'
  | 'paused'
  | 'active-without-pending';

export interface ResumableOccupantRef {
  readonly featureId: string;
  readonly runId: string;
}

export type PendingQueuePick =
  | {
      readonly kind: 'selected';
      readonly request: FeatureRequest;
      readonly activeRootRunId: string | null;
    }
  | {
      readonly kind: 'blocked-by-active-workflow';
      readonly rootRunId: string;
      readonly reason: ActiveWorkflowBlockReason;
      readonly zeroMemberRows: boolean;
    }
  | { readonly kind: 'empty' };

function isTerminalStatus(status: WorkflowInvocationStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

function rootFrameOf(run: ConnectedWorkflowRun): WorkflowInvocationFrame | undefined {
  const invocations = run.invocations;
  if (invocations === undefined) return undefined;
  const rootId = resolveRootInvocationId(run);
  return Object.hasOwn(invocations, rootId) ? invocations[rootId] : undefined;
}

/**
 * Hard Rule 4 (Feature 262 amendment, 261 BUG-003): retain the bound
 * `queue:<queueId>` execution lease whenever a composable root Workflow's root
 * invocation frame is still non-terminal (`in-flight`, `waiting-for-handoff`,
 * or `paused`). Release once the root frame is `completed`, `failed`, or
 * `canceled` (or when no composable root record exists).
 */
export function shouldRetainQueueLeaseForConnectedRun(
  run: ConnectedWorkflowRun | null | undefined
): boolean {
  if (run === null || run === undefined) return false;
  const root = rootFrameOf(run);
  if (root === undefined) return false;
  return !isTerminalStatus(root.status);
}

/**
 * True when `run` is a non-terminal composable Workflow whose execution has
 * already begun on its bound queue — distinct from a newly launched root whose
 * single entry attempt is still waiting untouched in `status === 'pending'`.
 */
export function isStartedActiveRootWorkflow(
  run: ConnectedWorkflowRun,
  requestsById: ReadonlyMap<string, FeatureRequest>
): boolean {
  const root = rootFrameOf(run);
  if (root === undefined || isTerminalStatus(root.status)) return false;
  const frames = Object.values(run.invocations ?? {});
  if (frames.length > 1) return true;

  let totalAttempts = 0;
  for (const frame of frames) {
    if (frame.status === 'waiting-for-handoff' || frame.status === 'paused') {
      return true;
    }
    if (frame.decisions.length > 0) return true;
    for (const attempts of Object.values(frame.attemptsByNodeId)) {
      for (const att of attempts) {
        totalAttempts += 1;
        if (totalAttempts > 1) return true;
        if (
          att.status === 'completed' ||
          att.status === 'failed' ||
          att.status === 'canceled' ||
          att.status === 'paused'
        ) {
          return true;
        }
        if (att.queueItemId !== undefined) {
          const row = requestsById.get(att.queueItemId);
          if (row === undefined || row.status !== 'pending' || row.runId !== null) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function lowestPositionRequest(
  requests: readonly FeatureRequest[]
): FeatureRequest | null {
  let best: FeatureRequest | null = null;
  for (const req of requests) {
    if (best === null || req.position < best.position) {
      best = req;
    }
  }
  return best;
}

function pendingRowsOwnedByRoot(
  root: ConnectedWorkflowRun,
  pending: readonly FeatureRequest[]
): FeatureRequest[] {
  return pending.filter(
    (req) =>
      req.workflowOccurrence?.rootRunId === root.connectedRunId ||
      connectedRunOwnsQueueItem(root, req.id)
  );
}

function blockReasonForActiveRoot(run: ConnectedWorkflowRun): ActiveWorkflowBlockReason | null {
  const root = rootFrameOf(run);
  if (root === undefined) return null;
  if (root.status === 'waiting-for-handoff') return 'waiting-for-handoff';
  if (root.status === 'paused') return 'paused';
  for (const frame of Object.values(run.invocations ?? {})) {
    if (frame.status === 'waiting-for-handoff') return 'waiting-for-handoff';
    if (frame.status === 'paused') return 'paused';
  }
  return null;
}

function startedRootsForQueue(
  queueId: string,
  requests: readonly FeatureRequest[],
  connectedRuns: Readonly<Record<string, ConnectedWorkflowRun>> | undefined
): ConnectedWorkflowRun[] {
  if (connectedRuns === undefined) return [];
  const entries = Object.values(connectedRuns);
  if (entries.length === 0) return [];
  const requestsById = new Map<string, FeatureRequest>();
  for (const req of requests) {
    requestsById.set(req.id, req);
  }
  const active: ConnectedWorkflowRun[] = [];
  for (const run of entries) {
    if (run.invocations === undefined) continue;
    if (resolveBoundQueueId(run) !== queueId) continue;
    if (isStartedActiveRootWorkflow(run, requestsById)) {
      active.push(run);
    }
  }
  return active;
}

/**
 * True when any already-started non-terminal root Workflow is still bound to
 * `queueId` (used to avoid stripping a retained bound-slot lease when an
 * unrelated command completes or fails).
 */
export function hasStartedActiveRootWorkflowOnQueue(
  queueId: string,
  requests: readonly FeatureRequest[],
  connectedRuns: Readonly<Record<string, ConnectedWorkflowRun>> | undefined
): boolean {
  return startedRootsForQueue(queueId, requests, connectedRuns).length > 0;
}

/**
 * Choose the next runnable `pending` Task on `queueId`, enforcing active-root
 * dequeue priority before falling back to lowest `position`.
 */
export function selectNextPendingForQueue(
  queueId: string,
  requests: readonly FeatureRequest[],
  connectedRuns?: Readonly<Record<string, ConnectedWorkflowRun>>,
  options?: { readonly resumableOccupant?: ResumableOccupantRef | null | undefined }
): PendingQueuePick {
  const pending = requests.filter((req) => req.status === 'pending');
  const activeRoots = startedRootsForQueue(queueId, requests, connectedRuns);

  // 261 BUG-004 (`FR-009`, `SC-009`, cross-traced to `192` `FR-009a`): when a paused
  // `WorkflowRun` occupies `operational_runs` and its own pending row was admitted at
  // Step 3 (`id === featureId && runId === occupant.runId`), select that exact row
  // ahead of earliest-`startedAt` ranking so Step 3 and Step 5 never disagree.
  const occ = options?.resumableOccupant ?? null;
  if (occ !== null) {
    const matched = pending.find((req) => req.id === occ.featureId && req.runId === occ.runId);
    if (matched !== undefined) {
      const ownerId =
        matched.workflowOccurrence?.rootRunId ??
        activeRoots.find((r) => connectedRunOwnsQueueItem(r, matched.id))?.connectedRunId ??
        null;
      return { kind: 'selected', request: matched, activeRootRunId: ownerId };
    }
  }

  if (activeRoots.length > 0) {
    const ranked = activeRoots
      .map((run) => {
        const ownedPending = pendingRowsOwnedByRoot(run, pending);
        const bestOwned = lowestPositionRequest(ownedPending);
        return {
          run,
          bestOwned,
          bestPosition: bestOwned?.position ?? Number.POSITIVE_INFINITY
        };
      })
      .sort((a, b) => {
        if (a.run.startedAt !== b.run.startedAt) return a.run.startedAt - b.run.startedAt;
        if (a.bestPosition !== b.bestPosition) return a.bestPosition - b.bestPosition;
        return a.run.connectedRunId.localeCompare(b.run.connectedRunId);
      });
    const winner = ranked.at(0)!;
    if (winner.bestOwned !== null) {
      return {
        kind: 'selected',
        request: winner.bestOwned,
        activeRootRunId: winner.run.connectedRunId
      };
    }
    const zeroMemberRows = pendingRowsOwnedByRoot(winner.run, requests).length === 0;
    return {
      kind: 'blocked-by-active-workflow',
      rootRunId: winner.run.connectedRunId,
      reason: blockReasonForActiveRoot(winner.run) ?? 'active-without-pending',
      zeroMemberRows
    };
  }

  const best = lowestPositionRequest(pending);
  if (best === null) return { kind: 'empty' };
  return { kind: 'selected', request: best, activeRootRunId: null };
}
