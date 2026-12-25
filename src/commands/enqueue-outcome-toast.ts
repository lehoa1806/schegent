import type { GuardedScheduleResult } from '../services/guarded-run-service';
import { ENQUEUE_STORAGE_FAULT_TOAST } from '../services/enqueue-failure';
import type { Notifier } from '../ui/notifications';

export interface ScheduleOutcomeMessages {
  readonly enqueued: string;
  readonly queuePaused: string;
  readonly validationPrefix: string;
  /** Optional guidance appended when `reason` starts with `workflow-requires-graph-launch:`. */
  readonly workflowGraphLaunchSuffix?: string;
}

/**
 * Round 10 M067 — single exhaustive notifier for `GuardedScheduleResult` across
 * the four queueing commands (`auto`, `schedule`, `retry-active-run`,
 * `rerun-from-history`). Adding a new outcome to `GuardedScheduleResult` fails
 * compilation at the `never` guard below rather than silently showing no toast.
 */
export function notifyScheduleOutcome(
  result: GuardedScheduleResult,
  notifier: Notifier,
  messages: ScheduleOutcomeMessages
): void {
  switch (result.outcome) {
    case 'enqueued':
      notifier.info(messages.enqueued);
      return;
    case 'rejected-foreign-lock':
      notifier.info('Schegent: another window holds the workspace lock.');
      return;
    case 'rejected-paused':
      notifier.warn(messages.queuePaused);
      return;
    case 'rejected-validation':
      if (
        messages.workflowGraphLaunchSuffix &&
        result.reason?.startsWith('workflow-requires-graph-launch:')
      ) {
        notifier.warn(
          `${messages.validationPrefix} (${result.reason}). ${messages.workflowGraphLaunchSuffix}`
        );
        return;
      }
      notifier.warn(`${messages.validationPrefix} (${result.reason ?? 'validation-failed'}).`);
      return;
    case 'rejected-horizon-exceeded':
      notifier.warn('Schegent: scheduled start exceeds the 7-day horizon.');
      return;
    case 'rejected-untrusted':
      notifier.warn('Schegent: workspace is not trusted; cannot enqueue.');
      return;
    // FR-R4-F05 (F8) — one fixed sentence; `reason` is a code and is not echoed.
    case 'failed-storage':
      notifier.error(ENQUEUE_STORAGE_FAULT_TOAST);
      return;
  }
  const unhandled: never = result.outcome;
  return unhandled;
}
