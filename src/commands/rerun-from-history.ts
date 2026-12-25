import type { HistoryStore } from '../state/history-store';
import type { WorkspaceLockManager } from '../state/lock';
import type { Notifier } from '../ui/notifications';
import type { SanitizedLogger } from '../lib/logger';
import type { GuardedRunService } from '../services/guarded-run-service';
import { DEFAULT_QUEUE_ID } from '../contracts/queue-identity';
import { notifyScheduleOutcome } from './enqueue-outcome-toast';
import type { HistoryDescriptionStore } from '../services/history/history-description-store';
import { resolveHistoryDescription } from '../services/history/history-description-resolver';

export interface RunRerunResult {
  readonly drainedQueueId?: string;
}

export interface RerunCtx {
  guarded: Pick<GuardedRunService, 'scheduleOrEnqueue'>;
  history: Pick<HistoryStore, 'list'>;
  /** FR-R3-071 — the sidecar read half; the resolver is the only reader. */
  descriptions: Pick<HistoryDescriptionStore, 'read'>;
  lock: Pick<WorkspaceLockManager, 'hasPrimacy'>;
  notifier: Notifier;
  logger: SanitizedLogger;
}

interface RerunArgs {
  readonly runId: string;
  readonly force: boolean;
}

function parseArgs(arg: unknown): RerunArgs | null {
  if (!arg || typeof arg !== 'object') return null;
  const obj = arg as { runId?: unknown; force?: unknown };
  if (typeof obj.runId !== 'string' || obj.runId.length === 0) return null;
  return { runId: obj.runId, force: obj.force === true };
}

export async function runRerunFromHistory(arg: unknown, ctx: RerunCtx): Promise<RunRerunResult> {
  if (!(await ctx.lock.hasPrimacy())) {
    ctx.notifier.warn('Schegent: another window holds the workspace lock; ignoring rerun.');
    return {};
  }
  const args = parseArgs(arg);
  if (!args) {
    ctx.notifier.warn('Schegent: rerun requires a runId.');
    return {};
  }
  const { runId, force } = args;
  try {
    const entry = ctx.history.list().find((h) => h.runId === runId);
    if (!entry) {
      ctx.notifier.warn(`Schegent: history entry ${runId} not found.`);
      return {};
    }

    // Feature 013 — Wave 6 (US6, FR-029..FR-031): dual rerun path, and
    // FR-R3-071 (feature 152): the resolution now goes through the sidecar
    // resolver rather than the inline field FR-R3-010 stopped writing.
    //
    // - `resolved` (sidecar bytes) and `legacy` (pre-sidecar inline text) both
    //   replay byte-for-byte — the FULL sanitized description, no length cap.
    // - `missing`/`unreadable` AND `force !== true`: refuse with the
    //   operator-visible warning. The preview is intentionally NOT used as a
    //   silent fallback (FR-031).
    // - `missing`/`unreadable` AND `force === true`: the operator has opted in
    //   to replaying the truncated preview; proceed with `descriptionPreview`
    //   and log the divergence at warn level for the audit-tail surface.
    const resolution = await resolveHistoryDescription(entry, {
      descriptions: ctx.descriptions,
      logger: ctx.logger
    });
    let descriptionToRun: string;
    let rerunDescriptionField: string;
    if (resolution.outcome === 'resolved' || resolution.outcome === 'legacy') {
      descriptionToRun = resolution.description;
      rerunDescriptionField = resolution.description;
    } else if (!force) {
      ctx.notifier.warn(
        `Schegent: rerun unavailable for ${runId.slice(0, 8)} — original description was not stored under this build. Re-run with force=true to replay the truncated preview.`
      );
      ctx.logger.warn(
        `rerun: rejected-legacy-entry runId=${runId} (originalDescription missing; force=false)`
      );
      return {};
    } else {
      descriptionToRun = entry.descriptionPreview;
      rerunDescriptionField = entry.descriptionPreview;
      ctx.logger.warn(
        `rerun: forced-legacy-preview runId=${runId} (original description missing; replaying preview only)`
      );
    }

    // Feature 065 — Rerun is operator-initiated (already confirmed by
    // selecting the entry in the history pane). Promote immediately.
    const result = await ctx.guarded.scheduleOrEnqueue({
      description: descriptionToRun,
      scheduledAt: Date.now(),
      via: 'rerun-from-history',
      pipelineId: entry.pipelineId ?? null,
      rerun: {
        originalRunId: runId,
        originalDescription: rerunDescriptionField,
        reason: 'manual'
      },
      startIntent: {
        startMode: 'now',
        source: 'operator-chooser'
      },
      callerKind: 'human'
    });
    if (result.outcome === 'enqueued') {
      ctx.logger.info(`rerun: re-enqueued ${runId} as ${result.queueItemId ?? '?'}`);
    }
    notifyScheduleOutcome(result, ctx.notifier, {
      enqueued: `Schegent: re-enqueued rerun of ${runId.slice(0, 8)}.`,
      queuePaused: 'Schegent: queue is paused; cannot rerun.',
      validationPrefix: 'Schegent: rerun rejected'
    });
    if (result.outcome === 'enqueued' && result.lifecycleAfter !== 'idle-pending') {
      return { drainedQueueId: result.queueId ?? DEFAULT_QUEUE_ID };
    }
    return {};
  } catch (err) {
    ctx.logger.error(`runRerunFromHistory failed: ${(err as Error).message}`);
    ctx.notifier.error(`Schegent: rerun failed.`);
    return {};
  }
}
