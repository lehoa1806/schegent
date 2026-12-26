/**
 * Feature 352 (`S04`) — Pure queue item and persisted queue state shapes relocated
 * from `src/queue/feature-request.ts` into `src/contracts/` so `src/contracts/`
 * has zero type-only reverse edges into `src/queue/`.
 *
 * `src/queue/feature-request.ts` re-exports every declaration verbatim.
 */

import type {
  CompletionProvenance,
  FeatureRequestStatus,
  ScheduledStartSource
} from './feature-request-types';
import type { FrozenSkillSnapshot } from './frozen-skills';
import type { QueueFailurePolicy } from './queue-failure-policy';
import type { QueuePauseSource } from './queue-registry';
import type { ExecutionEnvelope } from './run-request';
import type {
  DegradedPhaseEntry,
  TaskPhaseProgressProjection
} from './snapshot-projections';
import type { QueueLifecycle } from './snapshot-vocabulary';

export interface FeatureRequestFailure {
  readonly code?: string;
  readonly message: string;
  readonly phase?: string;
  readonly correlationId?: string;
}

export type FeatureRequestRerunReason = 'manual' | 'retry-active' | 'auto-drain';

export type FeatureRequestPauseCause = 'phase-paused' | 'manually-paused-task';

export interface FeatureRequestRerun {
  readonly originalRunId: string;
  readonly originalDescription: string;
  readonly reason: FeatureRequestRerunReason;
}

/**
 * FR-R5-F08 — durable occurrence identity stamped on workflow-dispatched queue
 * items so pre-dispatch recovery and resume reconciliation can match and
 * deduplicate an enqueued Phase attempt even when the host crashed before the
 * post-enqueue CAS bound `queueItemId` onto `NodeAttemptRecord`.
 */
export interface WorkflowOccurrenceIdentity {
  readonly rootRunId: string;
  readonly invocationId: string;
  readonly parentInvocationId: string | null;
  readonly nodePath: string;
  readonly attemptId: string;
  readonly attemptIndex: number;
}

export interface FeatureRequest {
  id: string;
  description: string;
  enqueuedAt: number;
  createdAt: number;
  startedAt: number | null;
  updatedAt: number;
  completedAt: number | null;
  status: FeatureRequestStatus;
  queueId?: string;
  position: number;
  pauseCause?: FeatureRequestPauseCause | null;
  runId: string | null;
  retryCount: number;
  lastError: FeatureRequestFailure | string | null;
  pausedReason: string | null;
  pipelineId?: string;
  rerun?: FeatureRequestRerun;
  runPlan?: ExecutionEnvelope;
  frozenSkills?: readonly FrozenSkillSnapshot[];
  frozenSkillsDigest?: string;
  phaseProgress?: TaskPhaseProgressProjection;
  degradedPhases?: readonly DegradedPhaseEntry[];
  completionProvenance?: CompletionProvenance;
  workflowOccurrence?: WorkflowOccurrenceIdentity;
  taskRevision?: number;
}

export interface QueueState {
  requests: FeatureRequest[];
  inFlightId: string | null;
  /** @deprecated Migration input only. Read `queueLifecycle` / `pauseSource`. */
  paused?: boolean;
  pausedReason: string | null;
  updatedAt: number;
  queueLifecycle: QueueLifecycle;
  pauseSource: QueuePauseSource;
  scheduledStartAt: number | null;
  scheduledStartSource: ScheduledStartSource | null;
  migrationNotice?: 'pending' | 'dismissed';
  failurePolicy?: QueueFailurePolicy;
}
