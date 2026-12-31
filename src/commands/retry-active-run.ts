import type { QueueManager } from '../queue/queue-manager';
import type { HistoryStore } from '../state/history-store';
import type { WorkspaceLockManager } from '../state/lock';
import type { Notifier } from '../ui/notifications';
import type { SanitizedLogger } from '../lib/logger';
import type { WorkspaceStateStore } from '../state/workspace-state';
import type { SchegentWorkflowController } from '../controller/workflow-controller';
import { resolveSoleRun } from '../controller/sole-run-resolver';
import type { GuardedRunService } from '../services/guarded-run-service';
import { DEFAULT_QUEUE_ID } from '../contracts/queue-identity';
import {
  runResumePhase,
  shouldRouteToPhaseResume,
  type PhaseControlCommandDeps
} from './phase-control-commands';
import type { HistoryDescriptionStore } from '../services/history/history-description-store';

import { errorMessage } from '../lib/errors';

/**
 * Feature 348 (`FR-R10-08` `S05`, `O13`) — fixed guidance when no paused/failed active run
 * or retryable queue item exists and only completed history entries remain. Direct history
 * re-enqueue bypassed Workflow closure freeze and targeted legacy Pipelines, so it is retired.
 */
export const RETRY_HISTORY_LEGACY_RETIRED_TOAST =
  'Schegent: direct retry from history is retired with legacy Pipelines. Open History in the Schegent dashboard to repeat a Workflow run, or select Add work on a Queue.';

export interface RetryActiveRunResult {
  readonly drainedQueueId?: string;
}

export interface RetryActiveRunCtx {
  readonly store?: Pick<WorkspaceStateStore, 'getRunMap'>;
  readonly controller?: Pick<SchegentWorkflowController, 'resumeExisting'> &
    Partial<Pick<SchegentWorkflowController, 'resumeActivePhase'>>;
  readonly phaseControl?: PhaseControlCommandDeps;
  readonly queue: Pick<QueueManager, 'hasInFlight' | 'list' | 'retry'> &
    Partial<Pick<QueueManager, 'queueIdForTask' | 'listAll'>>;
  readonly history: Pick<HistoryStore, 'list'>;
  /** FR-R3-071 — retained on ctx for caller compatibility. */
  readonly descriptions: Pick<HistoryDescriptionStore, 'read'>;
  readonly lock: Pick<WorkspaceLockManager, 'hasPrimacy'>;
  readonly guarded?: Pick<GuardedRunService, 'scheduleOrEnqueue'>;
  readonly notifier: Notifier;
  readonly logger: SanitizedLogger;
}

export async function runRetryActiveRun(
  _arg: unknown,
  ctx: RetryActiveRunCtx
): Promise<RetryActiveRunResult> {
  if (!(await ctx.lock.hasPrimacy())) {
    ctx.notifier.warn('Schegent: another window holds the workspace lock; ignoring retry.');
    return {};
  }

  // If there's an active run that is paused or failed, retry by resuming it.
  const target = ctx.store
    ? resolveSoleRun(
        ctx.store.getRunMap(),
        (run) => run.status === 'paused' || run.status === 'failed'
      )
    : null;
  if (target?.ok && ctx.controller) {
    try {
      // Round 10 H25 — route operator/breakpoint/queue-paused-mid-run pauses
      // through Phase Resume so `manualPauseAt` is cleared before continuing.
      if (shouldRouteToPhaseResume(target.run)) {
        const resumeActivePhase = ctx.controller.resumeActivePhase?.bind(ctx.controller);
        const phaseControlDeps =
          ctx.phaseControl ??
          (resumeActivePhase !== undefined
            ? {
                controller: { resumeActivePhase },
                notifier: ctx.notifier,
                logger: ctx.logger
              }
            : null);
        if (phaseControlDeps !== null) {
          const outcome = await runResumePhase(undefined, target.queueId, phaseControlDeps);
          if (outcome.outcome === 'accepted') {
            ctx.notifier.info('Schegent: retrying active run.');
          }
          return {};
        }
      }
      const resumed = await ctx.controller.resumeExisting(target.queueId);
      if (resumed) {
        ctx.notifier.info('Schegent: retrying active run.');
        return {};
      }
    } catch (err) {
      ctx.logger.error(`retryActiveRun (resume) failed: ${errorMessage(err)}`);
    }
  }

  if (ctx.queue.hasInFlight()) {
    ctx.notifier.warn('Schegent: a run is already in flight; cannot retry.');
    return {};
  }
  try {
    const recentTerminal = pickMostRecentRetryable(
      ctx.queue.listAll ? ctx.queue.listAll() : ctx.queue.list()
    );
    if (recentTerminal) {
      const targetQueueId = ctx.queue.queueIdForTask?.(recentTerminal.id) ?? DEFAULT_QUEUE_ID;
      const result = await ctx.queue.retry(recentTerminal.id);
      if (!result.ok) {
        ctx.logger.warn(`retryActiveRun: queue.retry rejected: ${result.reason}`);
        ctx.notifier.warn(`Schegent: retry rejected (${result.reason}).`);
        return {};
      }
      ctx.logger.info(`retryActiveRun: re-queued ${recentTerminal.id}`);
      ctx.notifier.info(`Schegent: re-queued '${truncate(recentTerminal.description)}'.`);
      return { drainedQueueId: targetQueueId };
    }
    const lastHistory = pickMostRecentTerminalHistory(ctx.history.list());
    if (!lastHistory) {
      ctx.notifier.warn('Schegent: no recent run available to retry.');
      return {};
    }
    ctx.logger.warn(
      `retryActiveRun: refused history fallback re-enqueue for runId=${lastHistory.runId} (legacy Pipeline execution retired in S05)`
    );
    ctx.notifier.warn(RETRY_HISTORY_LEGACY_RETIRED_TOAST);
    return {};
  } catch (err) {
    ctx.logger.error(`runRetryActiveRun failed: ${errorMessage(err)}`);
    ctx.notifier.error('Schegent: retry failed.');
    return {};
  }
}

interface RetryableItem {
  readonly id: string;
  readonly description: string;
  readonly updatedAt: number;
  readonly status: 'failed' | 'canceled' | 'paused';
}

function pickMostRecentRetryable(
  list: readonly { id: string; description: string; updatedAt: number; status: string }[]
): RetryableItem | null {
  let best: RetryableItem | null = null;
  for (const r of list) {
    if (r.status !== 'failed' && r.status !== 'canceled' && r.status !== 'paused') continue;
    if (!best || r.updatedAt > best.updatedAt) {
      best = {
        id: r.id,
        description: r.description,
        updatedAt: r.updatedAt,
        status: r.status as 'failed' | 'canceled' | 'paused'
      };
    }
  }
  return best;
}

function pickMostRecentTerminalHistory(
  history: readonly {
    runId: string;
    completedAt: string;
  }[]
): { readonly runId: string } | null {
  let best: { runId: string; completedAt: number } | null = null;
  for (const h of history) {
    const t = Date.parse(h.completedAt);
    if (isNaN(t)) continue;
    if (!best || t > best.completedAt) {
      best = { runId: h.runId, completedAt: t };
    }
  }
  return best ? { runId: best.runId } : null;
}

function truncate(s: string): string {
  return s.length > 60 ? `${s.slice(0, 60)}...` : s;
}
