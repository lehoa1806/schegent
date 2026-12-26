import * as vscode from 'vscode';
import type { Notifier } from '../ui/notifications';
import type { SanitizedLogger } from '../lib/logger';
import { describeFailure } from '../lib/errors';
import type { GuardedRunService } from '../services/guarded-run-service';

/**
 * FR-R4-F05 (FR-014; contract F, F6; contract O, O5) — what the operator is told when
 * scheduling fails for a reason the command has no code for. Fixed text: an exception's
 * message can carry a path, so it goes to the log through `describeFailure` and never to
 * the toast.
 */
export const SCHEDULE_FAILED_TOAST =
  'Schegent: the task could not be scheduled. See the Schegent log for details.';

/**
 * Feature 285 (OD-2, FR-009, D7) — what the command says when it is run with no `pipelineId`.
 * Queue work is composed from Workflows in the Queue's Add work composer, so the command points
 * there and reveals the Schegent view instead of opening a Pipeline picker. Fixed text.
 */
export const SCHEDULE_NEEDS_A_WORKFLOW_GUIDANCE =
  'Schegent: add work from a Queue in the Schegent view. Select Add work, then choose a Workflow.';

/**
 * Feature 348 (`FR-R10-08` `S05`, `O13`) — explicit refusal/migration guidance when a caller
 * passes a legacy `pipelineId` to `schegent.schedule`. Legacy linear Pipeline launches are retired;
 * queue work must be composed from a published Workflow in the Queue's Add work composer.
 */
export const SCHEDULE_LEGACY_PIPELINE_RETIRED_TOAST =
  'Schegent: legacy Pipeline launches are retired. Select Add work on a Queue in the Schegent view and choose a Workflow instead.';

const SCHEGENT_VIEW_COMMAND = 'workbench.view.extension.schegent';

export interface ScheduleCommandArgs {
  description?: string;
  pipelineId?: string;
  queueId?: string;
  position?: number;
  scheduledStartAt?: number;
}

export interface RunScheduleCtx {
  readonly guardedRunService?: GuardedRunService;
  readonly notifier: Notifier;
  readonly logger: SanitizedLogger;
}

/**
 * Show the guidance toast first, then reveal the Schegent view. A failed reveal is logged
 * and leaves the guidance standing rather than reaching the generic failure toast.
 */
async function pointAtTheComposer(ctx: RunScheduleCtx, message: string, level: 'info' | 'warn'): Promise<void> {
  if (level === 'warn') {
    ctx.notifier.warn(message);
  } else {
    ctx.notifier.info(message);
  }
  try {
    await vscode.commands.executeCommand(SCHEGENT_VIEW_COMMAND);
  } catch (err) {
    ctx.logger.warn('schedule: the Schegent view could not be revealed', {
      error: describeFailure(err, (value) => ctx.logger.sanitize(value))
    });
  }
}

export interface RunScheduleResult {
  readonly drainedQueueId?: string;
}

export async function runSchedule(
  args: ScheduleCommandArgs | undefined,
  ctx: RunScheduleCtx
): Promise<RunScheduleResult> {
  try {
    if (args?.pipelineId !== undefined && args.pipelineId.length > 0) {
      ctx.logger.warn('schedule: refused legacy pipelineId enqueue (legacy Pipeline execution retired in S05)');
      await pointAtTheComposer(ctx, SCHEDULE_LEGACY_PIPELINE_RETIRED_TOAST, 'warn');
      return {};
    }
    await pointAtTheComposer(ctx, SCHEDULE_NEEDS_A_WORKFLOW_GUIDANCE, 'info');
    return {};
  } catch (err) {
    ctx.notifier.error(SCHEDULE_FAILED_TOAST);
    ctx.logger.error('schedule: unexpected failure', {
      error: describeFailure(err, (value) => ctx.logger.sanitize(value))
    });
    return {};
  }
}
