import type { QueueManager } from '../queue/queue-manager';
import type { SanitizedLogger } from '../lib/logger';
import { STALENESS_THRESHOLD_MS, systemScheduler } from '../state/lock';
import {
  checkCommitFence,
  OWNERSHIP_VERIFY_DEADLINE_MS,
  readOwnershipStatusWithinDeadline
} from '../state/ownership-claim';
import { queueResource } from '../state/ownership-registry';
import { isTerminalRunStatus, type WorkflowRun } from '../state/workflow-run';
import { shouldRetainQueueLeaseForConnectedRun } from '../state/active-workflow-queue-priority';
import type { WorkspaceStateStore } from '../state/workspace-state';
import type { ExecutionLeasePort } from './auto-drain-coordinator';

export interface ExecutionLeaseReleaseDeps {
  readonly queue: Pick<QueueManager, 'findById' | 'queueIdForTask'>;
  readonly executionLease: ExecutionLeasePort;
  readonly logger: SanitizedLogger;
  /** 261 BUG-003 (Hard Rule 4): when provided, retain bound lease while root Workflow frame is non-terminal. */
  readonly store?: Partial<Pick<WorkspaceStateStore, 'getConnectedRun'>>;
}

/**
 * Feature 092 (T132, T133, BUG-001, FR-033a) — end a queue execution lease's
 * tenure at its Run's terminal transition.
 *
 * `AutoDrainCoordinator` claims the lease at drain step 6 and returns as soon as
 * the Run has started, so the tenure outlives the drain call by the whole length
 * of the Run. Nothing used to close it: the queue stayed claimed until the 15 s
 * staleness threshold reclaimed it — invisible while drain step 4b refused to
 * start a second Run anyway, and a stuck queue the moment that gate is deleted.
 *
 * Three properties this deliberately holds:
 *
 * - Terminal is `completed | failed | canceled`, enumerated rather than derived
 *   by negating the active status — that negation also admits `paused`, and a
 *   paused Run still owns its queue; a later resume continues on the same lease.
 *   Feature 093 (T044) reads that enumeration from `TERMINAL_RUN_STATUSES` in
 *   `state/workflow-run.ts` instead of keeping a local copy, because session
 *   disposal (RS-4) ends at the same three transitions and the two must not be
 *   able to disagree about which those are.
 * - The queue is resolved from the Task row and never guessed. `queueIdForTask`
 *   falls back to the reserved queue for a row that is gone, which is right for
 *   a mutation that then finds nothing and wrong here: every Run in one window
 *   shares an owner id, so `release()`'s ownership guard cannot tell a wrong
 *   queue from a right one, and releasing the fallback would clear a sibling
 *   Run's live lease. No row, no release.
 * - Failures are swallowed and logged. This runs on the terminal path, where a
 *   throw would take the Run's completion down with it, and the staleness
 *   threshold is still behind us as the backstop.
 *
 * A separate module rather than a controller method because the tenure is a
 * property of the lease, not of the facade: the drain owns one end of it
 * (step 7, for a start that never reached the controller) and this owns the
 * other, and the two are disjoint by construction.
 */
export async function releaseExecutionLeaseForTerminalRun(
  deps: ExecutionLeaseReleaseDeps,
  run: WorkflowRun
): Promise<void> {
  if (!isTerminalRunStatus(run.status)) return;
  try {
    const feature = deps.queue.findById(run.featureId);
    if (!feature) {
      deps.logger.warn(
        'execution lease not released: no queue row for the terminated run task'
      );
      return;
    }
    const rootRunId = feature.workflowOccurrence?.rootRunId;
    if (rootRunId !== undefined && deps.store?.getConnectedRun !== undefined) {
      if (shouldRetainQueueLeaseForConnectedRun(deps.store.getConnectedRun(rootRunId))) {
        return;
      }
    }
    await deps.executionLease.release(deps.queue.queueIdForTask(run.featureId));
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    deps.logger.warn(
      `failed to release execution lease after terminal transition: ${deps.logger.sanitize(raw)}`
    );
  }
}

/** Lost, not merely unheld: a queue between two Workflow leaves holds no lease and no rival took it. */
export function isQueueClaimLostToRival(
  executionLease: Pick<ExecutionLeasePort, 'tenureOf' | 'isForeignLeaseHeld'>,
  queueId: string
): boolean {
  return (
    executionLease.tenureOf?.(queueId).state === 'lost' ||
    executionLease.isForeignLeaseHeld?.(queueId) === true
  );
}

export type AuthoritativeOwnershipStorePort = Partial<
  Pick<
    WorkspaceStateStore,
    'canCommitConnectedRun' | 'primacyClaim' | 'runClaimFor' | 'markRunClaimLost' | 'ownership'
  >
>;

/**
 * FR-R8-01 — Authoritative async ownership verification combining local lease
 * tenure with workspace primacy and on-disk `.schegent/ownership/` records.
 * Fails closed (`true` = lost / not owned) on storage error or foreign holder.
 */
export async function isQueueOwnershipLostOnDisk(
  deps: {
    readonly executionLease: Pick<ExecutionLeasePort, 'tenureOf' | 'isForeignLeaseHeld'>;
    readonly store: AuthoritativeOwnershipStorePort;
  },
  queueId: string
): Promise<boolean> {
  if (isQueueClaimLostToRival(deps.executionLease, queueId)) return true;
  if (
    typeof deps.store.canCommitConnectedRun === 'function' &&
    !(await deps.store.canCommitConnectedRun())
  ) {
    return true;
  }
  const ownership = deps.store.ownership;
  if (ownership !== undefined) {
    const heldClaim = deps.store.runClaimFor?.(queueId) ?? null;
    if (heldClaim !== null) {
      const failure = await checkCommitFence(
        ownership,
        heldClaim,
        queueId,
        'Run',
        systemScheduler
      );
      if (failure !== null) {
        if (failure.reason === 'fence-superseded') {
          deps.store.markRunClaimLost?.(queueId, 'superseded');
        }
        return true;
      }
    } else if (typeof ownership.readStatus === 'function') {
      const localOwnerId = deps.store.primacyClaim?.()?.ownerId ?? null;
      const status = await readOwnershipStatusWithinDeadline(
        ownership,
        queueResource(queueId),
        OWNERSHIP_VERIFY_DEADLINE_MS,
        systemScheduler
      );
      if (status.outcome === 'unavailable') return true;
      const holder = status.outcome === 'present' ? status.record.holder : null;
      if (
        holder !== null &&
        (localOwnerId === null || holder.ownerId !== localOwnerId) &&
        Date.now() - holder.heartbeatAt <= STALENESS_THRESHOLD_MS
      ) {
        return true;
      }
    }
  }
  return false;
}
