/**
 * FR-R9-03 — Post-invocation outcome classification and terminal audit emission
 * extracted from `PhaseRunner.runInner`.
 *
 * Preserves the exact early-termination arm precedence:
 *   1. `stdinDeliveryFailed` on a clean parse (FR-R3-047)
 *   2. `deadlineExceeded` (FR-R3-075, ahead of idle timeout)
 *   3. `timedOut` (Feature 030 BUG-002 + FR-R3-058 host verification)
 *   4. `killed && exitCode === null || forceCancel` (Feature 212 FR-001)
 *   5. `clean` with attributable non-zero exit code on a sensitive phase (FR-R3-058 / BUG-001)
 *   6. Standard outcome classification, fatal-signature audit, sidecar read,
 *      retry-decision evaluation, evidence-refusal warning drain, and `phase-end` emit.
 *
 * Every arm that calls `ctx.appendPhaseEnd(...)` MUST immediately `return` without
 * reaching another `appendPhaseEnd` call (enforced by `phase-end-is-written-once.test.ts`).
 */

import type { AuditEntry, AuditEntryFields } from '../audit/audit-entry';
import { resolveHostVerification } from '../config/phase-runner-policy';
import type { BackendRunnerKind } from '../contracts/backend-kinds';
import { phaseLogger, type SanitizedLogger } from '../lib/logger';
import type { InvocationResult } from '../parser/stdout-parser';
import type { RawInvocationOutput } from '../runner/invocation-result';
import type { PhaseSidecarReader } from '../services/phase-log/phase-sidecar-reader';
import { mapOutcome, mapTerminationReason, summarize } from './phase-outcome-mapper';
import type { PhaseRetryEvaluator } from './phase-retry-evaluator';
import type { PhaseRunInputs, PhaseRunOutput } from './phase-runner-types';

function requiresHostVerification(inputs: PhaseRunInputs): boolean {
  const def = inputs.phaseDef;
  if (def === undefined) return false;
  return resolveHostVerification(def.hostVerification, def.sideEffects) === 'exit-code';
}

function verdictBasisOf(inputs: PhaseRunInputs): 'exit-code' | 'model-token' {
  return requiresHostVerification(inputs) ? 'exit-code' : 'model-token';
}

/**
 * FR-009 (BUG-001) — is this exit status one the BACKEND produced rather than
 * runner grace-termination after an observed terminal result?
 */
function hostExitStatusIsAttributable(raw: RawInvocationOutput): boolean {
  return raw.completedAwaitingExit !== true;
}

export interface PhaseRunnerPostrunContext {
  readonly logger: SanitizedLogger;
  readonly sidecarReader: PhaseSidecarReader;
  readonly retryEvaluator: PhaseRetryEvaluator;
  readonly evidenceHealthDrain?: { drainPathRefusals(): readonly string[] } | null | undefined;
  readonly appendPhaseEnd: (
    outcome: 'success' | 'failure' | 'info',
    payload: Record<string, unknown>
  ) => Promise<AuditEntry>;
  readonly appendAudit: (
    eventType: 'cancel' | 'fatal-signature-matched',
    outcome: 'success' | 'failure' | 'info',
    payload: Record<string, unknown>
  ) => Promise<AuditEntry>;
  readonly pipelineMeta: () => Record<string, unknown>;
  readonly invocationMetricPayload: (
    raw: RawInvocationOutput,
    runnerKind: BackendRunnerKind
  ) => Record<string, unknown>;
  readonly auditEvidenceFields: (entry: AuditEntryFields | null | undefined) => {
    files_created?: string[];
    files_modified?: string[];
    files_deleted?: string[];
    commands_executed?: string[];
  };
  readonly envelopeField: () => { resultEnvelope?: 'received' | 'absent' };
}

export interface PhaseRunnerPostrunArgs {
  readonly inputs: PhaseRunInputs;
  readonly effectiveRunnerKind: BackendRunnerKind;
  readonly raw: RawInvocationOutput;
  readonly unwrappedText: string;
  readonly stderrTail: string;
  readonly auditEntry: AuditEntryFields | null;
  readonly result: InvocationResult;
  readonly forceCancel: boolean;
  readonly forceFailed: boolean;
}

export async function finalizePhaseInvocation(
  ctx: PhaseRunnerPostrunContext,
  args: PhaseRunnerPostrunArgs
): Promise<PhaseRunOutput> {
  const {
    inputs,
    effectiveRunnerKind,
    raw,
    unwrappedText,
    stderrTail,
    auditEntry: parsedAuditEntry,
    result,
    forceCancel,
    forceFailed
  } = args;

  // FR-R3-047 (H-04) — checked FIRST, gated on a clean result.
  if (raw.stdinDeliveryFailed && result.kind === 'clean') {
    const auditEntry = await ctx.appendPhaseEnd('failure', {
      ...ctx.pipelineMeta(),
      outcome: 'failed',
      verdictBasis: verdictBasisOf(inputs),
      exitCode: raw.exitCode,
      terminationReason: 'error',
      warnings: ['stdin-delivery-failed', ...(result.warnings ?? []), ...(raw.diagnosticWarnings ?? [])],
      ...ctx.invocationMetricPayload(raw, effectiveRunnerKind),
      ...ctx.auditEvidenceFields(parsedAuditEntry)
    });
    return {
      result: { kind: 'malformed', warnings: ['stdin-delivery-failed'], auditEntry: parsedAuditEntry },
      outcome: 'failed',
      terminationReason: 'error',
      stdoutSummary: ctx.logger.sanitize(summarize(unwrappedText)),
      stderrSummary: ctx.logger.sanitize(summarize(stderrTail)),
      exitCode: raw.exitCode,
      auditEntryId: auditEntry.id,
      ...ctx.envelopeField(),
      warnings: [`prompt delivery to the backend failed (${raw.stdinErrorCode ?? 'unknown'})`],
      phaseMessage: null
    };
  }

  // FR-R3-075 — absolute invocation deadline, checked AHEAD of idle timeout.
  if (
    raw.deadlineExceeded === true &&
    (result.kind !== 'clean' || requiresHostVerification(inputs))
  ) {
    const auditEntry = await ctx.appendPhaseEnd('failure', {
      ...ctx.pipelineMeta(),
      outcome: 'deadline',
      verdictBasis: verdictBasisOf(inputs),
      terminationReason: 'deadline',
      warnings: raw.diagnosticWarnings,
      ...ctx.invocationMetricPayload(raw, effectiveRunnerKind),
      ...ctx.auditEvidenceFields(parsedAuditEntry)
    });
    return {
      result: { kind: 'malformed', warnings: ['deadline'], auditEntry: null },
      outcome: 'failed',
      terminationReason: 'deadline',
      stdoutSummary: ctx.logger.sanitize(summarize(unwrappedText)),
      stderrSummary: ctx.logger.sanitize(summarize(stderrTail)),
      exitCode: raw.exitCode,
      auditEntryId: auditEntry.id,
      ...ctx.envelopeField(),
      warnings: ['phase exceeded its absolute invocation deadline'],
      phaseMessage: null
    };
  }

  // Feature 030 BUG-002 — hung-but-clean run = success, unless host-verification sensitive (FR-R3-058).
  if (raw.timedOut && (result.kind !== 'clean' || requiresHostVerification(inputs))) {
    const auditEntry = await ctx.appendPhaseEnd('failure', {
      ...ctx.pipelineMeta(),
      outcome: 'timeout',
      verdictBasis: verdictBasisOf(inputs),
      terminationReason: 'timeout',
      warnings: raw.diagnosticWarnings,
      ...ctx.invocationMetricPayload(raw, effectiveRunnerKind),
      ...ctx.auditEvidenceFields(parsedAuditEntry)
    });
    return {
      result: { kind: 'malformed', warnings: ['timeout'], auditEntry: null },
      outcome: 'timeout',
      terminationReason: 'timeout',
      stdoutSummary: ctx.logger.sanitize(summarize(unwrappedText)),
      stderrSummary: ctx.logger.sanitize(summarize(stderrTail)),
      exitCode: raw.exitCode,
      auditEntryId: auditEntry.id,
      ...ctx.envelopeField(),
      warnings: ['phase timed out'],
      phaseMessage: null
    };
  }

  if ((raw.killed && raw.exitCode === null) || forceCancel) {
    const auditEntry = await ctx.appendAudit('cancel', 'info', {
      ...ctx.pipelineMeta(),
      reason: 'killed'
    });
    await ctx.appendPhaseEnd('info', {
      ...ctx.pipelineMeta(),
      outcome: 'failed',
      terminationReason: 'cancel',
      verdictBasis: verdictBasisOf(inputs),
      exitCode: raw.exitCode,
      ...ctx.auditEvidenceFields(parsedAuditEntry)
    });
    return {
      result: { kind: 'malformed', warnings: ['cancelled'], auditEntry: null },
      outcome: 'failed',
      terminationReason: 'cancel',
      stdoutSummary: ctx.logger.sanitize(summarize(unwrappedText)),
      stderrSummary: ctx.logger.sanitize(summarize(stderrTail)),
      exitCode: raw.exitCode,
      auditEntryId: auditEntry.id,
      ...ctx.envelopeField(),
      warnings: ['phase cancelled'],
      phaseMessage: null
    };
  }

  // Feature 013 T041 + FR-R3-058 + FR-009 (BUG-001).
  if (result.kind === 'clean' && raw.exitCode !== null && raw.exitCode !== 0) {
    if (requiresHostVerification(inputs) && hostExitStatusIsAttributable(raw)) {
      const verificationEntry = await ctx.appendPhaseEnd('failure', {
        ...ctx.pipelineMeta(),
        outcome: 'failed',
        verdictBasis: verdictBasisOf(inputs),
        exitCode: raw.exitCode,
        terminationReason: 'error',
        warnings: ['host-verification-failed', ...(result.warnings ?? [])],
        ...ctx.invocationMetricPayload(raw, effectiveRunnerKind),
        ...ctx.auditEvidenceFields(parsedAuditEntry)
      });
      phaseLogger(ctx.logger, inputs).warn('phase-runner: host verification failed on a sensitive phase', {
        phase: inputs.phase,
        iteration: inputs.iteration,
        exitCode: raw.exitCode
      });
      return {
        result: {
          kind: 'malformed',
          warnings: ['host-verification-failed'],
          auditEntry: parsedAuditEntry
        },
        outcome: 'failed',
        terminationReason: 'error',
        stdoutSummary: ctx.logger.sanitize(summarize(unwrappedText)),
        stderrSummary: ctx.logger.sanitize(summarize(stderrTail)),
        exitCode: raw.exitCode,
        auditEntryId: verificationEntry.id,
        ...ctx.envelopeField(),
        warnings: [`host verification failed: exit code ${raw.exitCode}`],
        phaseMessage: null
      };
    }
    phaseLogger(ctx.logger, inputs).warn('phase-runner: clean result with non-zero exit code', {
      phase: inputs.phase,
      iteration: inputs.iteration,
      exitCode: raw.exitCode,
      completedAwaitingExit: raw.completedAwaitingExit === true
    });
  }

  const outcome = forceFailed ? 'failed' : mapOutcome(result, raw.exitCode);
  const terminationReason = forceFailed ? 'error' : mapTerminationReason(result, raw.exitCode);
  const fatalCause = result.kind === 'malformed' ? result.fatalCause : undefined;
  const fatalSource = result.kind === 'malformed' ? result.fatalSource : undefined;

  if (fatalCause && fatalSource) {
    await ctx.appendAudit('fatal-signature-matched', 'failure', {
      ...ctx.pipelineMeta(),
      signature: fatalCause,
      source: fatalSource
    });
  }

  const phaseMessage = await ctx.sidecarReader.parsePhaseMessage(inputs, parsedAuditEntry);

  const stalledCount = await ctx.retryEvaluator.maybeEmit({
    phase: inputs.phase,
    ...(inputs.phaseDef !== undefined ? { phaseDef: inputs.phaseDef } : {}),
    ...(inputs.pipelineId !== undefined ? { pipelineId: inputs.pipelineId } : {}),
    runId: inputs.runId,
    iteration: inputs.iteration,
    result,
    metrics: parsedAuditEntry?.metrics ?? {}
  });

  const combinedWarnings: string[] = [];
  if ('warnings' in result && result.warnings) {
    combinedWarnings.push(...result.warnings);
  }
  if (raw.diagnosticWarnings && raw.diagnosticWarnings.length > 0) {
    combinedWarnings.push(...raw.diagnosticWarnings);
  }
  combinedWarnings.push(...(ctx.evidenceHealthDrain?.drainPathRefusals() ?? []));

  const auditEntry = await ctx.appendPhaseEnd(
    outcome === 'clean' ? 'success' : outcome === 'failed' ? 'failure' : 'info',
    {
      ...ctx.pipelineMeta(),
      outcome,
      verdictBasis: verdictBasisOf(inputs),
      exitCode: raw.exitCode,
      terminationReason,
      ...ctx.invocationMetricPayload(raw, effectiveRunnerKind),
      ...ctx.auditEvidenceFields(parsedAuditEntry),
      warnings: combinedWarnings.length > 0 ? combinedWarnings : undefined,
      ...(fatalCause ? { cause: fatalCause } : {})
    }
  );

  return {
    result,
    outcome,
    terminationReason,
    stdoutSummary: ctx.logger.sanitize(summarize(unwrappedText)),
    stderrSummary: ctx.logger.sanitize(summarize(stderrTail)),
    exitCode: raw.exitCode,
    auditEntryId: auditEntry.id,
    ...ctx.envelopeField(),
    warnings: ('warnings' in result ? result.warnings : []) ?? [],
    phaseMessage,
    ...(raw.cliSessionId !== undefined ? { cliSessionId: raw.cliSessionId } : {}),
    ...(raw.cliSessionCostUsd !== undefined ? { cliSessionCostUsd: raw.cliSessionCostUsd } : {}),
    ...(stalledCount !== undefined ? { stalledCount } : {})
  };
}
