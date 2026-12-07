/**
 * FR-R9-03 — Pure Task status and provenance union types extracted from `src/queue/feature-request.ts`
 * to lower `CONTRACTS_REVERSE_TYPE_EDGE_CEILINGS.queue`.
 */

export type FeatureRequestStatus =
  | 'pending'
  | 'in-flight'
  | 'paused'
  | 'completed'
  | 'canceled'
  | 'failed';

export type ScheduledStartSource =
  | 'operator-chooser'
  | 'operator-restart'
  | 'programmatic-now'
  | 'programmatic-scheduled'
  | 'migration-default'
  | 'system-rate-limit-recovery';

export type CompletionProvenance = 'operator-attested';
