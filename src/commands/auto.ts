import * as vscode from 'vscode';
import type { Notifier } from '../ui/notifications';
import type { SanitizedLogger } from '../lib/logger';
import { describeFailure } from '../lib/errors';
import type { GuardedRunService } from '../services/guarded-run-service';
import type { AuditLogWriter } from '../audit/audit-log-writer';
import type { WorkspaceStateStore } from '../state/workspace-state';
import { DEFAULT_QUEUE_ID } from '../contracts/queue-identity';
import { runEnqueue, type EnqueueCommandArgs } from './enqueue';
import { notifyScheduleOutcome } from './enqueue-outcome-toast';

/**
 * FR-R4-F05 (FR-014; contract F, F6; contract O, O5) — what the operator is told when
 * queueing fails for a reason the command has no code for. Fixed text: an exception's
 * message can carry a path, so it goes to the log through `describeFailure` and never to
 * the toast. The outcomes the launch service returns as codes keep their own handling.
 */
export const AUTO_FAILED_TOAST =
  'Schegent: the task could not be queued. See the Schegent log for details.';

/**
 * Guidance shown when `schegent.auto` runs with no `pipelineId` in a Workflow-only
 * workspace (legacy Pipeline catalog empty): opens the Schegent view instead of
 * enqueueing a doomed empty-pipeline task that would halt the Default queue.
 */
export const AUTO_NEEDS_A_WORKFLOW_GUIDANCE =
  'Schegent: add work from a Queue in the Schegent view. Select Add work, then choose a Workflow.';

const SCHEGENT_VIEW_COMMAND = 'workbench.view.extension.schegent';

/**
 * FR-R3-002 (T279) — `queueId` stays optional here even though `runEnqueue`
 * now requires one. `schegent.auto` is a Command Palette entry with no queue
 * selector, so its caller genuinely has no queue to name; `runAuto` resolves
 * the reserved default explicitly below rather than passing the absence on.
 */
export interface AutoCommandArgs extends Omit<EnqueueCommandArgs, 'queueId'> {
  queueId?: string;
}

export interface RunAutoCtx {
  readonly guardedRunService: Pick<GuardedRunService, 'scheduleOrEnqueue'>;
  readonly store: Pick<WorkspaceStateStore, 'getQueue' | 'getQueueRegistry'>;
  readonly audit?: Pick<AuditLogWriter, 'append'> | null;
  readonly notifier: Notifier;
  readonly logger: SanitizedLogger;
  /** Optional catalog probe; when false and no explicit `pipelineId` was passed, guides to Workflow Add work. */
  readonly hasLegacyPipeline?: () => boolean;
}

export interface RunAutoResult {
  readonly drainedQueueId?: string;
}

// Feature 017 — BUG-003. Command Palette entry now routes through the
// pure-enqueue `runEnqueue()` path. The legacy `startNow()` /
// `controller-already-running` reject is gone — operator submissions while
// a controller is mid-pipeline land as pending and the queue dispatcher
// promotes them when capacity allows.
export async function runAuto(
  args: AutoCommandArgs | undefined,
  ctx: RunAutoCtx
): Promise<RunAutoResult> {
  try {
    if (
      (args?.pipelineId === undefined || args.pipelineId.trim().length === 0) &&
      ctx.hasLegacyPipeline !== undefined &&
      !ctx.hasLegacyPipeline()
    ) {
      ctx.notifier.info(AUTO_NEEDS_A_WORKFLOW_GUIDANCE);
      try {
        await vscode.commands.executeCommand(SCHEGENT_VIEW_COMMAND);
      } catch (revealErr) {
        ctx.logger.warn('auto: the Schegent view could not be revealed', {
          error: describeFailure(revealErr, (value) => ctx.logger.sanitize(value))
        });
      }
      return {};
    }
    // Feature 065 — `schegent.auto` is a one-click "auto" command-palette
    // entry; preserve pre-feature behaviour by promoting to running
    // immediately (operator-chooser source for the audit trail).
    const argsWithIntent: EnqueueCommandArgs = {
      ...(args ?? {}),
      // FR-R3-002 (T279) — the Palette has no queue selector, so this surface
      // names the reserved default itself. Resolving it here keeps the choice
      // visible at the boundary that made it, instead of inside `runEnqueue`
      // where it would apply to every caller that merely forgot.
      queueId: args?.queueId ?? DEFAULT_QUEUE_ID,
      startIntent: args?.startIntent ?? {
        startMode: 'now',
        source: 'operator-chooser'
      },
      callerKind: args?.callerKind ?? 'human'
    };
    const outcome = await runEnqueue(argsWithIntent, {
      guardedRunService: ctx.guardedRunService,
      store: ctx.store,
      audit: ctx.audit ?? null,
      logger: ctx.logger,
      via: 'command-palette',
      promptForInput: true
    });
    if (!outcome) return {};
    notifyScheduleOutcome(outcome.result, ctx.notifier, {
      enqueued: 'Schegent: queued — will run when capacity allows',
      queuePaused: 'Schegent: queue is paused; cannot enqueue.',
      validationPrefix: 'Schegent: rejected'
    });
    if (outcome.result.outcome === 'enqueued' && outcome.result.lifecycleAfter !== 'idle-pending') {
      return { drainedQueueId: outcome.queueId ?? argsWithIntent.queueId };
    }
    return {};
  } catch (err) {
    ctx.notifier.error(AUTO_FAILED_TOAST);
    ctx.logger.error('auto: unexpected failure', {
      error: describeFailure(err, (value) => ctx.logger.sanitize(value))
    });
    return {};
  }
}
