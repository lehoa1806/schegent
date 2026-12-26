import type {
  CompletionProvenance,
  FeatureRequestStatus,
  ScheduledStartSource
} from '../contracts/feature-request-types';
export type { CompletionProvenance, FeatureRequestStatus, ScheduledStartSource };
import type { QueueLifecycle } from '../contracts/snapshot-vocabulary';
export type { QueueLifecycle };
export type {
  FeatureRequest,
  FeatureRequestFailure,
  FeatureRequestPauseCause,
  FeatureRequestRerun,
  FeatureRequestRerunReason,
  QueueState,
  WorkflowOccurrenceIdentity
} from '../contracts/queue-state-types';


/**
 * The statuses that end a Task, enumerated beside the union they come from.
 *
 * Feature 102 (T049) — sited here for the reason `TERMINAL_RUN_STATUSES` is
 * sited beside `WorkflowRunStatus`: the set and the union change together, and a
 * caller that spelled the three words itself would be a second copy nobody
 * updates. It is emphatically not the same list as that one — this is the queue's
 * vocabulary, that is a Run's, and the two unions differ on `in-flight` and
 * `running`.
 *
 * Enumerated rather than derived by negating the active statuses: `!== 'pending'`
 * also admits `paused`, and a paused Task is accepted work that has not run yet.
 */
export const TERMINAL_REQUEST_STATUSES = ['completed', 'canceled', 'failed'] as const;

/**
 * FR-R3-153 — the narrowed target type for `QueueManager.finish`. Replaces the
 * over-permissive `FeatureRequestStatus` the method's `status` parameter used
 * to accept, which let a caller (in principle) "finish" a task into `paused`
 * or `in-flight`. A pure type addition; `TERMINAL_REQUEST_STATUSES` remains
 * the one runtime source of truth this type is derived from.
 */
export type TerminalRequestStatus = (typeof TERMINAL_REQUEST_STATUSES)[number];

export function isTerminalRequestStatus(status: FeatureRequestStatus | string): boolean {
  return (TERMINAL_REQUEST_STATUSES as readonly string[]).includes(status);
}

// FR-R7-07 / Feature 352 (`S04`) — Pure value helpers, bounds, and queue/request
// interfaces live in `src/contracts/` and are re-exported here unchanged.
export {
  MAX_DESCRIPTION_LENGTH,
  MAX_PENDING_TASKS_PER_QUEUE,
  validateDescription,
  ensureExtendedFeatureRequest
} from '../contracts/queue-feature-request-helpers';
