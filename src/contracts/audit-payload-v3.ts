/**
 * Feature 352 (`S04`) — Metadata-only audit v3 payload contracts relocated from
 * `src/audit/audit-payload.ts` so `src/contracts/audit-events.ts` has zero type
 * imports back into `src/audit/`.
 *
 * `src/audit/audit-payload.ts` and `src/contracts/audit-events.ts` both re-export
 * every declaration verbatim.
 */

import type { AuditPermissionMode } from './backend-descriptors';
import type { BackendRunnerKind } from './backend-kinds';
import type {
  ContainmentPosture,
  ExecutableTargetId
} from './containment-qualification';
import type { CostBaselineMarker } from './usage-accounting/cost-baseline';

export const CAP_EXHAUSTED_CAUSE = 'cap_exhausted';

export const PRE_SPAWN_REFUSAL_CAUSE = 'pre_spawn_refusal';

export interface CliInvocationPayloadV3 {
  readonly runner: BackendRunnerKind;
  readonly operation: 'phase' | 'native-review' | 'session-compaction' | 'probe';
  readonly permissionMode: AuditPermissionMode;
  readonly executableTarget?: ExecutableTargetId;
  readonly containmentPosture?: ContainmentPosture;
  readonly attemptId?: string;
  readonly continued: boolean;
  readonly sessionReused: boolean;
  readonly modelId?: string;
  readonly modelRefused?: boolean;
  readonly effortId?: string;
  readonly diagnosticsEnabled: boolean;
}

export const PHASE_END_OUTCOMES = [
  'clean',
  'issues_remain',
  'failed',
  'rate_limited',
  'timeout',
  'transient_error',
  'skipped',
  'paused-at-breakpoint',
  'incomplete_turn',
  'deadline',
  'rate-limited',
  'malformed'
] as const;

export type PhaseEndOutcome = (typeof PHASE_END_OUTCOMES)[number];

export interface PhaseEndPayloadV3 {
  readonly outcome: PhaseEndOutcome;
  readonly verdictBasis?: 'exit-code' | 'model-token';
  readonly exitCode: number | null;
  readonly terminationReason: string;
  readonly cause?: typeof CAP_EXHAUSTED_CAUSE | typeof PRE_SPAWN_REFUSAL_CAUSE;
  readonly attemptId?: string;
  readonly resultEnvelope?: 'received' | 'absent';
  readonly costBaseline?: CostBaselineMarker;
  readonly metrics: Readonly<Record<string, number>>;
  readonly fileChangeCounts?: Readonly<{
    created: number;
    modified: number;
    deleted: number;
  }>;
  readonly toolCategoryCounts: Readonly<Record<string, number>>;
  readonly omittedFileEvidenceCount?: number;
  readonly omittedToolEvidenceCount?: number;
  readonly warnings?: ReadonlyArray<string>;
  readonly omittedWarningCount?: number;
}
