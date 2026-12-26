/**
 * Feature 352 (`S04`) — Pure workflow-run contract shapes relocated from
 * `src/state/workflow-run.ts` into `src/contracts/` so `audit-events.ts`,
 * `run-request.ts`, and `generated/snapshot-types.ts` have zero reverse imports
 * into `src/state/`.
 *
 * `src/state/workflow-run.ts` re-exports every declaration verbatim.
 */

import type { PhaseDef } from '../config/pipeline-config';
import type { CatalogVersionRef } from './catalog-version';
import type { FrozenSkillSnapshot } from './frozen-skills';
import type {
  PhaseBinding,
  PipelineExecutionDefaults,
  PipelineInputPort,
  PipelineOutputPort
} from './pipeline-definitions';

export interface WorkflowRunPipeline {
  readonly id: string;
  readonly name: string;
  readonly phases: ReadonlyArray<PhaseDef>;
  readonly description?: string;
  readonly version?: number;
  readonly inputs?: readonly PipelineInputPort[];
  readonly outputs?: readonly PipelineOutputPort[];
  readonly bindings?: readonly PhaseBinding[];
  readonly executionDefaults?: PipelineExecutionDefaults;
  readonly recommendedNext?: readonly string[];
  readonly catalogVersion?: CatalogVersionRef;
  readonly frozenSkills?: readonly FrozenSkillSnapshot[];
  readonly frozenSkillsDigest?: string;
}

export type TerminationReason =
  | 'deadline'
  | 'token'
  | 'open_questions'
  | 'remaining_issues'
  | 'iteration_cap'
  | 'error'
  | 'rate_limit'
  | 'timeout'
  | 'cancel'
  | 'pre_spawn_refusal'
  | 'incomplete_turn';

export type ManualPauseCause =
  | 'operator-paused'
  | 'queue-paused-mid-run'
  | 'breakpoint-paused'
  | 'verify-paused'
  | 'spend-bound-reached';
