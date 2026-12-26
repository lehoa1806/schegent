/**
 * Feature 352 (`S04`) — Pure workflow/candidate control-command vocabulary and
 * envelopes relocated from `src/contracts/sidebar-ipc/workflow-run.ts` so
 * `src/contracts/generated/sidebar-ipc-types.ts` can import them without closing
 * a type-import cycle with `sidebar-ipc/workflow-run.ts`.
 *
 * `src/contracts/sidebar-ipc/workflow-run.ts` re-exports every declaration verbatim.
 */

import type { CandidateAvailabilityPolicy } from './workflow-controls';

export type WorkflowControlAction =
  | 'pause'
  | 'resume'
  | 'cancel'
  | 'retry-phase'
  | 'retry-invocation'
  | 'continue-handoff';

export const WORKFLOW_CONTROL_ACTIONS: readonly WorkflowControlAction[] = Object.freeze([
  'pause',
  'resume',
  'cancel',
  'retry-phase',
  'retry-invocation',
  'continue-handoff'
]);

export const CONTROL_COMMAND_VERSION = 1 as const;

export const CONTROL_ACTION_KINDS = Object.freeze([
  'check-now',
  'try-now',
  'select-candidate',
  'set-policy',
  'set-allowed-candidates',
  'renew-monitoring',
  'pause',
  'resume',
  'cancel',
  'release-uncertain-permit'
] as const);

export type ControlActionKind = (typeof CONTROL_ACTION_KINDS)[number];

export type ControlAction =
  | { readonly kind: 'check-now'; readonly candidateId?: string }
  | { readonly kind: 'try-now'; readonly candidateId: string }
  | { readonly kind: 'select-candidate'; readonly candidateId: string }
  | {
      readonly kind: 'set-policy';
      readonly availabilityPolicy: CandidateAvailabilityPolicy;
    }
  | {
      readonly kind: 'set-allowed-candidates';
      readonly candidateIds: readonly string[];
    }
  | { readonly kind: 'renew-monitoring'; readonly durationMs: number }
  | { readonly kind: 'pause' }
  | { readonly kind: 'resume' }
  | { readonly kind: 'cancel' }
  | {
      readonly kind: 'release-uncertain-permit';
      readonly permitId?: string;
      readonly confirmedProcessStopped: true;
    };

export interface ControlCommandEnvelope {
  readonly version: 1;
  readonly commandId: string;
  readonly rootRunId: string;
  readonly queueId: string;
  readonly invocationId: string;
  readonly expectedGeneration: number;
  readonly action: ControlAction;
}

export const CONTROL_COMMAND_REFUSAL_REASONS = Object.freeze([
  'stale-generation',
  'unknown-target',
  'illegal-state',
  'candidate-ineligible',
  'not-before',
  'check-rate-limited',
  'monitoring-expired',
  'trust-denied',
  'spend-limit-reached',
  'spend-unverifiable',
  'uncertain-effect',
  'unsupported-control-version',
  'invalid-command'
] as const);

export type ControlCommandRefusalReason =
  (typeof CONTROL_COMMAND_REFUSAL_REASONS)[number];
