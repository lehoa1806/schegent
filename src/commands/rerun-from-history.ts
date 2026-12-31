import type { HistoryStore } from '../state/history-store';
import type { WorkspaceLockManager } from '../state/lock';
import type { Notifier } from '../ui/notifications';
import type { SanitizedLogger } from '../lib/logger';
import type { GuardedRunService } from '../services/guarded-run-service';
import type { HistoryDescriptionStore } from '../services/history/history-description-store';

import { errorMessage } from '../lib/errors';

/**
 * Feature 348 (`FR-R10-08` `S05`, `O13`) — fixed migration guidance returned when
 * `schegent.rerunFromHistory` / `CMD_RERUN_FROM_HISTORY` is invoked. Raw non-closure
 * Pipeline re-enqueues are retired; operators repeat composable Workflow runs through the
 * History dashboard's "Repeat this run" Workflow composer.
 */
export const RERUN_LEGACY_PIPELINE_RETIRED_TOAST =
  'Schegent: legacy Pipeline re-runs are retired. Open History in the Schegent dashboard to repeat a Workflow run, or migrate the Pipeline into a Workflow.';

export interface RunRerunResult {
  readonly drainedQueueId?: string;
}

export interface RerunCtx {
  guarded?: Pick<GuardedRunService, 'scheduleOrEnqueue'>;
  history: Pick<HistoryStore, 'list'>;
  /** FR-R3-071 — retained on ctx for caller compatibility. */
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
  const { runId } = args;
  try {
    const entry = ctx.history.list().find((h) => h.runId === runId);
    if (!entry) {
      ctx.notifier.warn(`Schegent: history entry ${runId} not found.`);
      return {};
    }

    ctx.logger.warn(
      `rerun: refused direct history re-enqueue for runId=${runId} (legacy Pipeline execution retired in S05)`
    );
    ctx.notifier.warn(RERUN_LEGACY_PIPELINE_RETIRED_TOAST);
    return {};
  } catch (err) {
    ctx.logger.error(`runRerunFromHistory failed: ${errorMessage(err)}`);
    ctx.notifier.error('Schegent: rerun failed.');
    return {};
  }
}
