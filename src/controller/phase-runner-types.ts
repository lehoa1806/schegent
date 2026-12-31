/**
 * Feature 352 (`S04`) — Pure `PhaseRunInputs` and `PhaseRunOutput` shapes split
 * out of `phase-runner.ts` so `phase-runner-preflight.ts` and
 * `phase-runner-postrun.ts` can import them without forming a type-import cycle.
 *
 * `src/controller/phase-runner.ts` re-exports both interfaces verbatim.
 */

import type { PhaseDef } from '../config/pipeline-config';
import type { FrozenSkillSnapshot } from '../contracts/frozen-skills';
import type { CancellationSignalLike } from '../contracts/invocation-types';
import type { ExecutionEnvelope } from '../contracts/run-request';
import type { InvocationResult } from '../parser/stdout-parser';
import type { RawTranscriptMode, TerminationReason } from '../state/workflow-run';
import type { Phase, PhaseOutcome } from './phase';
import type { PhaseMessageResult } from './phase-sidecar-reader';

export interface PhaseRunInputs {
  phase: Phase;
  phaseIndex?: number;
  phaseDef?: PhaseDef;
  pipelineId?: string;
  iteration: number;
  iterationCap: number;
  featureDescription: string;
  featureDir: string | null;
  carriedIssues?: Array<{ tag?: string; summary: string }> | string[];
  cliPath: string;
  cwd: string;
  readonly evidenceRoot?: string;
  timeoutMs: number;
  maxDurationMs?: number;
  inheritProcessEnv?: boolean;
  processEnvAllowlist?: readonly string[];
  runId: string;
  rawTranscriptMode?: RawTranscriptMode;
  phaseMessagePath?: string | null;
  previousPhaseMessage?: Readonly<Record<string, string>> | null;
  cancellationSignal?: CancellationSignalLike;
  isContinue?: boolean;
  sessionReuse?: boolean;
  resumeSessionId?: string;
  resumePrompt?: string;
  continuationNote?: string;
  frozenSkills?: readonly FrozenSkillSnapshot[];
  resumeSessionCostUsd?: number;
  envelope?: ExecutionEnvelope;
}

export interface PhaseRunOutput {
  result: InvocationResult;
  outcome: PhaseOutcome;
  terminationReason: TerminationReason;
  stdoutSummary: string;
  stderrSummary: string;
  exitCode: number | null;
  auditEntryId: string | null;
  warnings: string[];
  phaseMessage?: PhaseMessageResult | null;
  cliSessionId?: string;
  cliSessionCostUsd?: number;
  stalledCount?: number;
  resultEnvelope?: 'received' | 'absent';
}
