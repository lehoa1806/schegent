/**
 * FR-R9-03 — Pre-invocation stage helpers extracted from `PhaseRunner.runInner`.
 *
 * Isolates breakpoint gating, prompt composition (including frozen skills on resume),
 * and `phase-start` audit payload assembly so `PhaseRunner.runInner` reads as a linear
 * sequence of stages without altering dispatch ordering or payload keys.
 */

import type { AuditEntry } from '../audit/audit-entry';
import type { BackendRunnerKind } from '../contracts/backend-kinds';
import type { PromptIdentity } from '../contracts/prompt-identity';
import { authoredPhaseTimeoutMs, authoredPhaseTuningMeta } from '../contracts/effective-phase-timeout';
import { appendFrozenSkillsToResumePrompt } from '../lib/frozen-skills';
import { phaseLogger, type SanitizedLogger } from '../lib/logger';
import type { PromptBuilder } from '../runner/prompt-builder';
import { RESUME_PROMPT_IDENTITY } from '../runner/prompt-identity';
import type { PhaseBreakpointAccessor } from './breakpoint-accessor';
import type { PhaseRunInputs, PhaseRunOutput } from './phase-runner-types';

export async function checkPhaseBreakpoint(
  inputs: PhaseRunInputs,
  accessor: PhaseBreakpointAccessor | null | undefined,
  appendRequiredAudit: (entry: Omit<AuditEntry, 'id' | 'timestamp'>) => Promise<AuditEntry>,
  logger: SanitizedLogger
): Promise<PhaseRunOutput | null> {
  const breakpointPhaseId = inputs.phaseDef?.id ?? inputs.phase;
  const breakpoints = accessor?.readBreakpointPhaseIds(inputs.runId) ?? new Set<string>();
  if (!breakpoints.has(breakpointPhaseId)) {
    return null;
  }
  const firedAt = Date.now();
  const auditEntry = await appendRequiredAudit({
    runId: inputs.runId,
    phase: inputs.phase,
    iteration: inputs.iteration,
    eventType: 'phase-breakpoint-fired',
    payload: {
      ...(inputs.pipelineId === undefined ? {} : { pipelineId: inputs.pipelineId }),
      phaseId: breakpointPhaseId,
      iterationN: inputs.iteration,
      timestamp: firedAt
    },
    outcome: 'info'
  });
  phaseLogger(logger, inputs).info(
    `phase-breakpoint-fired ${breakpointPhaseId} iter=${inputs.iteration}`
  );
  return {
    result: {
      kind: 'malformed',
      warnings: ['breakpoint-paused'],
      auditEntry: null
    },
    outcome: 'paused-at-breakpoint',
    terminationReason: 'cancel',
    stdoutSummary: '',
    stderrSummary: '',
    exitCode: null,
    auditEntryId: auditEntry.id,
    warnings: ['breakpoint-paused'],
    phaseMessage: null
  };
}

export function composePhasePrompt(
  inputs: PhaseRunInputs,
  promptBuilder: PromptBuilder
): { readonly text: string; readonly identity: PromptIdentity } {
  if (inputs.resumePrompt) {
    return {
      text: appendFrozenSkillsToResumePrompt(inputs.resumePrompt, inputs.frozenSkills),
      identity: RESUME_PROMPT_IDENTITY
    };
  }
  return promptBuilder.compose({
    phase: inputs.phase,
    ...(inputs.phaseDef !== undefined ? { phaseDef: inputs.phaseDef } : {}),
    iteration: inputs.iteration,
    iterationCap: inputs.iterationCap,
    featureDescription: inputs.featureDescription,
    featureDir: inputs.featureDir,
    ...(inputs.carriedIssues !== undefined ? { carriedIssues: inputs.carriedIssues } : {}),
    phaseMessagePath: inputs.phaseMessagePath ?? null,
    previousPhaseMessage: inputs.previousPhaseMessage ?? null,
    ...(inputs.envelope !== undefined ? { envelope: inputs.envelope } : {}),
    ...(inputs.continuationNote !== undefined ? { continuationNote: inputs.continuationNote } : {}),
    ...(inputs.frozenSkills !== undefined ? { frozenSkills: inputs.frozenSkills } : {})
  });
}

export function buildPhaseStartPayload(
  inputs: PhaseRunInputs,
  effectiveRunnerKind: BackendRunnerKind,
  handoffAllowsReuse: boolean,
  promptIdentity: PromptIdentity
): Record<string, unknown> {
  const startPayload: Record<string, unknown> = {
    ...(inputs.pipelineId === undefined ? {} : { pipelineId: inputs.pipelineId }),
    phaseId: inputs.phaseDef?.id ?? inputs.phase,
    // Feature 074 — always-present runner attribution.
    runner: effectiveRunnerKind,
    // Feature 032 — strict-boolean continuation telemetry (always present, never omitted).
    isContinue: handoffAllowsReuse && inputs.isContinue === true,
    // Session reuse — strict-boolean cost-optimization telemetry (always present, never omitted).
    sessionReuse: handoffAllowsReuse && inputs.sessionReuse === true,
    promptIdentity
  };
  Object.assign(startPayload, authoredPhaseTuningMeta(inputs.phaseDef, effectiveRunnerKind));
  const authoredTimeoutMs = authoredPhaseTimeoutMs(inputs.phaseDef);
  if (authoredTimeoutMs !== undefined) startPayload.timeoutMs = authoredTimeoutMs;
  return startPayload;
}
