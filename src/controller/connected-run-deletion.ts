// Feature 097 BUG-001 (FR-021, SC-011) — unit deletion for connected Workflow
// runs and best-effort orphan cleanup when direct member-task deletion removes
// the last surviving FeatureRequest of a ConnectedWorkflowRun.

import type { CompletionProvenance } from '../contracts/feature-request-types';
import { errorMessage } from '../lib/errors';
import type { SanitizedLogger } from '../lib/logger';
import type { ContainmentRefusal } from '../lib/path-containment';
import type { QueueManager } from '../queue/queue-manager';
import { ControlLedgerStore } from '../services/workflow-execution/control-ledger-store';
import type { ConnectedWorkflowRun } from '../state/connected-workflow-run';
import { isTerminalRunStatus } from '../state/workflow-run';
import type { WorkspaceStateStore } from '../state/workspace-state';

export interface TaskDeletionOutcome {
  ok: boolean;
  reason?: string;
  queueId?: string;
  taskId?: string;
  priorStatus?: string;
  runId?: string | null;
  completionProvenance?: CompletionProvenance | null;
  sessionCleaned?: boolean;
  sessionCleanupRefusal?: ContainmentRefusal;
}

export interface ConnectedRunRemovalOutcome {
  readonly ok: boolean;
  readonly reason?: string;
  readonly connectedRunId?: string;
  readonly queueId?: string;
  readonly removedTasks: readonly TaskDeletionOutcome[];
}

export interface ConnectedRunDeletionDeps {
  readonly logger: SanitizedLogger;
  readonly queue: Pick<QueueManager, 'findById' | 'queueIdForTask'>;
  readonly store: Pick<
    WorkspaceStateStore,
    | 'getRun'
    | 'getConnectedRun'
    | 'getConnectedRuns'
    | 'deleteConnectedRuns'
    | 'getRawControlLedger'
    | 'transactControlLedger'
  >;
  readonly deleteTask: (taskId: string) => Promise<TaskDeletionOutcome>;
}

export interface OrphanConnectedRunCleanupDeps {
  readonly logger: SanitizedLogger;
  readonly queue: Pick<QueueManager, 'findById'>;
  readonly store: Pick<
    WorkspaceStateStore,
    | 'getConnectedRuns'
    | 'deleteConnectedRuns'
    | 'getRawControlLedger'
    | 'transactControlLedger'
  >;
}

/**
 * Collect every distinct member `FeatureRequest.id` referenced by a connected
 * Workflow run across both legacy `run.nodes` records and composable
 * `run.invocations` frames (root and nested child invocations).
 */
export function collectConnectedRunQueueItemIds(run: ConnectedWorkflowRun): readonly string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  const add = (id: string | undefined): void => {
    if (typeof id === 'string' && id.length > 0 && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  };

  for (const node of Object.values(run.nodes)) {
    for (const attempt of node.attempts) {
      add(attempt.queueItemId);
    }
  }
  if (run.invocations) {
    for (const frame of Object.values(run.invocations)) {
      for (const attempts of Object.values(frame.attemptsByNodeId)) {
        for (const attempt of attempts) {
          add(attempt.queueItemId);
        }
      }
    }
  }
  return ids;
}

async function removeControlLedgerRootBestEffort(
  store: Pick<WorkspaceStateStore, 'getRawControlLedger' | 'transactControlLedger'>,
  logger: SanitizedLogger,
  run: ConnectedWorkflowRun
): Promise<void> {
  const ledgerRunId = run.controlState?.ledgerRunId ?? run.connectedRunId;
  try {
    const ledgerStore = new ControlLedgerStore(store);
    const outcome = await ledgerStore.removeRoot(ledgerRunId, run.connectedRunId);
    if (!outcome.ok) {
      logger.warn(
        `connected-run-deletion: control-ledger root cleanup skipped (${outcome.code}): ${outcome.message}`,
        { connectedRunId: run.connectedRunId, ledgerRunId }
      );
    }
  } catch (error) {
    logger.warn(
      `connected-run-deletion: control-ledger root cleanup failed: ${errorMessage(error)}`,
      { connectedRunId: run.connectedRunId, ledgerRunId }
    );
  }
}

/**
 * Remove a `ConnectedWorkflowRun` and all of its member queue rows as a unit.
 *
 * Ordering guarantees (Hard Rules 4, 9, 10, 57):
 * 1. Live-Run-owning member Tasks are deleted FIRST so a fenced
 *    `run-cancel-not-committed` refusal aborts before mutating any sibling
 *    Task, `KEYS.connectedRuns`, or `KEYS.controlLedger`.
 * 2. Remaining existing member Tasks are removed via `deleteTask` (skipping
 *    already-absent IDs), preserving per-`runId` best-effort session cleanup.
 * 3. `KEYS.connectedRuns` drops `connectedRunId` via `store.deleteConnectedRuns`.
 * 4. `KEYS.controlLedger` removes the matching root/waiters/permits/checks
 *    best-effort (never rolling back completed queue/connected-run removal).
 */
export async function removeConnectedRunWithCleanup(
  deps: ConnectedRunDeletionDeps,
  connectedRunId: string
): Promise<ConnectedRunRemovalOutcome> {
  const { logger, queue, store, deleteTask } = deps;
  const run = store.getConnectedRun(connectedRunId);
  if (!run) {
    return { ok: false, reason: 'unknown-connected-run-id', removedTasks: [] };
  }

  logger.info('Workflow operation triggered: removeConnectedRun', { connectedRunId });

  const memberIds = collectConnectedRunQueueItemIds(run);
  const existingIds = memberIds.filter((id) => queue.findById(id) !== null);

  const liveRunOwners: string[] = [];
  const otherMembers: string[] = [];
  for (const id of existingIds) {
    const qId = queue.queueIdForTask(id);
    const activeRun = store.getRun(qId);
    if (activeRun?.featureId === id && !isTerminalRunStatus(activeRun.status)) {
      liveRunOwners.push(id);
    } else {
      otherMembers.push(id);
    }
  }

  const orderedIds = [...liveRunOwners, ...otherMembers];
  const removedTasks: TaskDeletionOutcome[] = [];

  for (const taskId of orderedIds) {
    const outcome = await deleteTask(taskId);
    if (outcome.ok) {
      removedTasks.push(outcome);
      continue;
    }
    if (outcome.reason === 'unknown-task-id') {
      continue;
    }
    return {
      ok: false,
      reason: outcome.reason ?? 'run-cancel-not-committed',
      removedTasks
    };
  }

  await store.deleteConnectedRuns([connectedRunId]);
  await removeControlLedgerRootBestEffort(store, logger, run);

  const queueId = run.queueId ?? removedTasks[0]?.queueId;
  return {
    ok: true,
    connectedRunId,
    ...(queueId !== undefined ? { queueId } : {}),
    removedTasks
  };
}

/**
 * Best-effort post-removal reconciliation invoked after `deleteTaskWithSessionCleanup`
 * removes a `FeatureRequest` directly via `CMD_REMOVE_QUEUE_ITEM`: if `taskId`
 * belonged to any `ConnectedWorkflowRun` that now has zero surviving member rows
 * in `KEYS.queue`, removes that orphaned `ConnectedWorkflowRun` and its
 * `ControlLedger` root without ever throwing or rolling back queue removal.
 */
export async function cleanupOrphanedConnectedRunsForTask(
  deps: OrphanConnectedRunCleanupDeps,
  taskId: string
): Promise<void> {
  const { logger, queue, store } = deps;
  try {
    const allRuns = Object.values(store.getConnectedRuns());
    for (const run of allRuns) {
      const memberIds = collectConnectedRunQueueItemIds(run);
      if (!memberIds.includes(taskId)) continue;
      const hasSurvivingMember = memberIds.some((id) => queue.findById(id) !== null);
      if (hasSurvivingMember) continue;
      await store.deleteConnectedRuns([run.connectedRunId]);
      await removeControlLedgerRootBestEffort(store, logger, run);
    }
  } catch (error) {
    logger.warn(
      `connected-run-deletion: orphan connected-run cleanup failed: ${errorMessage(error)}`,
      { taskId }
    );
  }
}

export function createConnectedRunRemoval(
  deps: ConnectedRunDeletionDeps
): (connectedRunId: string) => Promise<ConnectedRunRemovalOutcome> {
  return (connectedRunId) => removeConnectedRunWithCleanup(deps, connectedRunId);
}
