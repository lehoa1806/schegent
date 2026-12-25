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
import { notifyScheduleOutcome } from './enqueue-outcome-toast';
import {
  runResumePhase,
  shouldRouteToPhaseResume,
  type PhaseControlCommandDeps
} from './phase-control-commands';
import type { HistoryDescriptionStore } from '../services/history/history-description-store';
import { resolveHistoryDescription } from '../services/history/history-description-resolver';

export interface RetryActiveRunResult {
  readonly drainedQueueId?: string;
}

export interface RetryActiveRunCtx {
  // `store` and `controller` are optional so test fixtures that exercise
  // only the history-fallback path can omit them. In production the
  // extension always wires both.
  readonly store?: Pick<WorkspaceStateStore, 'getRunMap'>;
  readonly controller?: Pick<SchegentWorkflowController, 'resumeExisting'> &
    Partial<Pick<SchegentWorkflowController, 'resumeActivePhase'>>;
  readonly phaseControl?: PhaseControlCommandDeps;
  readonly queue: Pick<QueueManager, 'hasInFlight' | 'list' | 'retry'> &
    Partial<Pick<QueueManager, 'queueIdForTask'>>;
  readonly history: Pick<HistoryStore, 'list'>;
  /** FR-R3-071 — the sidecar read half; the resolver is the only reader. */
  readonly descriptions: Pick<HistoryDescriptionStore, 'read'>;
  readonly lock: Pick<WorkspaceLockManager, 'hasPrimacy'>;
  readonly guarded: Pick<GuardedRunService, 'scheduleOrEnqueue'>;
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
  //
  // Feature 093 (T038) — resolved to one Run or not at all. A refusal here is
  // not a dead end: control falls through to the queue/history retry path
  // below, which is what this command did whenever no active run was resumable.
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
      ctx.logger.error(`retryActiveRun (resume) failed: ${(err as Error).message}`);
    }
  }

  if (ctx.queue.hasInFlight()) {
    ctx.notifier.warn('Schegent: a run is already in flight; cannot retry.');
    return {};
  }
  try {
    const recentTerminal = pickMostRecentRetryable(ctx.queue.list());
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
    // Feature 013 — Wave 6 (US6, FR-029..FR-031), reshaped by FR-R3-071:
    // resolved through the sidecar resolver so the retry replays
    // the original input byte-identically (sidecar bytes, or a legacy entry's
    // inline text). An unresolvable entry is refused here — unlike
    // `rerun-from-history`, retry-active-run has no `force` affordance because
    // it's a one-touch retry; the operator can fall back to the explicit
    // "Re-run" history action with `force: true` if they want to replay the
    // truncated preview.
    const resolution = await resolveHistoryDescription(lastHistory, {
      descriptions: ctx.descriptions,
      logger: ctx.logger
    });
    if (resolution.outcome !== 'resolved' && resolution.outcome !== 'legacy') {
      ctx.notifier.warn(
        `Schegent: retry unavailable — original description for ${lastHistory.runId.slice(0, 8)} was not stored under this build.`
      );
      ctx.logger.warn(
        `retryActiveRun: rejected-legacy-entry runId=${lastHistory.runId} (description ${resolution.outcome})`
      );
      return {};
    }
    const resolvedDescription = resolution.description;
    // Round 10 H13 — operator-initiated retry from history passes an explicit
    // immediate startIntent so an empty queue transitions to `running` and can
    // be drained by the caller rather than halting in `idle-pending`.
    const result = await ctx.guarded.scheduleOrEnqueue({
      description: resolvedDescription,
      scheduledAt: Date.now(),
      via: 'retry-active',
      pipelineId: lastHistory.pipelineId ?? null,
      rerun: {
        originalRunId: lastHistory.runId,
        originalDescription: resolvedDescription,
        reason: 'manual'
      },
      startIntent: {
        startMode: 'now',
        source: 'operator-chooser'
      },
      callerKind: 'human'
    });
    if (result.outcome === 'enqueued') {
      ctx.logger.info(
        `retryActiveRun: re-enqueued from history ${lastHistory.runId} as ${result.queueItemId ?? '?'}`
      );
    }
    notifyScheduleOutcome(result, ctx.notifier, {
      enqueued: `Schegent: re-enqueued '${truncate(resolvedDescription)}'.`,
      queuePaused: 'Schegent: queue is paused; cannot retry.',
      validationPrefix: 'Schegent: retry rejected'
    });
    if (result.outcome === 'enqueued' && result.lifecycleAfter !== 'idle-pending') {
      return { drainedQueueId: result.queueId ?? DEFAULT_QUEUE_ID };
    }
    return {};
  } catch (err) {
    ctx.logger.error(`runRetryActiveRun failed: ${(err as Error).message}`);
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

interface RetryTargetHistory {
  readonly runId: string;
  readonly descriptionPreview: string;
  readonly originalDescription: string | undefined;
  /** FR-R3-071 — carried through so the resolver can reach the sidecar. */
  readonly descriptionRef: string | undefined;
  readonly pipelineId: string | undefined;
}

function pickMostRecentTerminalHistory(
  history: readonly {
    runId: string;
    descriptionPreview: string;
    completedAt: string;
    terminalStatus: string;
    originalDescription?: string;
    descriptionRef?: string;
    pipelineId?: string;
  }[]
): RetryTargetHistory | null {
  let best: { entry: RetryTargetHistory; completedAt: number } | null = null;
  for (const h of history) {
    const t = Date.parse(h.completedAt);
    if (isNaN(t)) continue;
    if (!best || t > best.completedAt) {
      best = {
        entry: {
          runId: h.runId,
          descriptionPreview: h.descriptionPreview,
          originalDescription: h.originalDescription,
          descriptionRef: h.descriptionRef,
          pipelineId: h.pipelineId
        },
        completedAt: t
      };
    }
  }
  return best ? best.entry : null;
}

function truncate(s: string): string {
  return s.length > 60 ? `${s.slice(0, 60)}...` : s;
}
