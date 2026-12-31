/**
 * R2-24 — Pause-arm and terminal-failure side-effect helpers extracted from `RunDriver`
 * (`src/services/run-driver.ts`) so the phase loop stays focused on orchestration while
 * preserving exact persistence, audit, status-bar, and queue ordering invariants.
 */

import type { PostPhaseDecision } from '../controller/phase-sequencer';
import type { PhaseDef } from '../config/pipeline-config';
import type { SanitizedLogger } from '../lib/logger';
import { errorMessage } from '../lib/errors';
import type { InvocationResult } from '../parser/stdout-parser';
import type { MutationResult } from '../queue/queue-manager';
import type { PhaseResult, SanitizedError, WorkflowRun } from '../state/workflow-run';
import { failureNotice } from './failure-notice';
import type { RunDriverResolvedDeps } from './run-driver-deps';
import { breakpointPausedRun, manualPausedRun, verifyPausedRun } from './run-pause-builders';
import type { terminalSettler } from './run-terminal-effects';
import {
  atomicProjectedQueueRefusalOf,
  isAtomicallyProjectedTerminalRun,
  isSuppressedTerminalRefusal,
  selectFailOrCancelRun,
  terminalRefusalReasonOf
} from './terminal-transition-refusal';

export type LogQueueRefusalFn = (
  op: 'pause' | 'finish',
  context: string,
  result: MutationResult
) => void;

export async function executeBreakpointPauseArm(
  deps: RunDriverResolvedDeps,
  run: WorkflowRun,
  iteration: number,
  consumedPhaseId: string
): Promise<WorkflowRun> {
  const paused = await deps.persistTransition(
    run,
    breakpointPausedRun(run, iteration, consumedPhaseId, Date.now())
  );
  await deps.appendBreakpointAudit('phase-breakpoint-cleared', paused, {
    runId: paused.id,
    phaseId: consumedPhaseId,
    cause: 'consumed-by-fire'
  });
  deps.statusBar.update(paused.id, { kind: 'paused', phase: paused.currentPhase });
  const queueId = deps.queue.findById(paused.featureId)?.queueId ?? null;
  if (queueId) {
    await deps.queue.cascadedPause(queueId);
  }
  return paused;
}

export async function executeVerifyPauseArm(
  deps: RunDriverResolvedDeps,
  logQueueRefusal: LogQueueRefusalFn,
  run: WorkflowRun,
  iteration: number,
  phaseResult: PhaseResult
): Promise<WorkflowRun> {
  // BUG-003 — `verifyPausedRun` sets `manualPauseAt`/`manualPauseCause: 'verify-paused'`
  // without `resumeTargetPhaseId` (`'breakpoint-paused'`-only).
  const paused = await deps.persistTransition(
    run,
    verifyPausedRun(run, iteration, phaseResult, Date.now())
  );
  logQueueRefusal(
    'pause',
    'verify-paused',
    await deps.queue.pause(paused.featureId, 'phase-paused')
  );
  await deps.appendPhaseControlAudit('phase-paused', paused, {
    runId: paused.id,
    phaseId: paused.currentPhase
  });
  deps.statusBar.update(paused.id, { kind: 'paused', phase: paused.currentPhase });
  return paused;
}

export async function executeManualPauseArm(
  deps: RunDriverResolvedDeps,
  logger: SanitizedLogger,
  logQueueRefusal: LogQueueRefusalFn,
  run: WorkflowRun,
  latestRun: WorkflowRun | null,
  decision: Extract<PostPhaseDecision, { kind: 'pause-manual' }>['transition'],
  phaseResult: PhaseResult
): Promise<WorkflowRun> {
  // Feature 093 (T039) — a null `latestRun` means this Run is no longer active on its queue.
  if (latestRun === null) {
    logger.warn(
      `manual pause skipped: run ${run.id} is no longer active on its queue`
    );
    return run;
  }
  const paused = await deps.persistTransition(
    latestRun,
    manualPausedRun(latestRun, run, decision, phaseResult, Date.now())
  );
  logQueueRefusal(
    'pause',
    'manual-paused',
    await deps.queue.pause(paused.featureId, 'phase-paused')
  );
  await deps.appendPhaseControlAudit('phase-paused', paused, {
    runId: paused.id,
    phaseId: phaseResult.phase,
    nextPhaseId: paused.currentPhase,
    nextIteration: paused.currentIteration
  });
  deps.statusBar.update(paused.id, { kind: 'paused', phase: phaseResult.phase });
  return paused;
}

export async function executeFailedPhaseArm(
  deps: RunDriverResolvedDeps,
  settle: ReturnType<typeof terminalSettler>,
  input: {
    readonly run: WorkflowRun;
    readonly description: string;
    readonly iteration: number;
    readonly dispatchPhaseDef: PhaseDef | undefined;
    readonly phaseResult: PhaseResult;
    readonly postDecision: Extract<PostPhaseDecision, { kind: 'fail' }>;
    readonly terminationReason: PhaseResult['terminationReason'];
    readonly invocationResult: InvocationResult;
    readonly aborted: boolean;
    readonly resolveFailedPhaseNotice: (args: {
      readonly run: WorkflowRun;
      readonly decision: Extract<PostPhaseDecision, { kind: 'fail' }>;
      readonly result: InvocationResult;
      readonly taskTitle: string;
      readonly iteration: number;
    }) => Promise<{ readonly statusDetail: string; readonly message: string }>;
  }
): Promise<WorkflowRun> {
  const {
    run,
    description,
    iteration,
    dispatchPhaseDef,
    phaseResult,
    postDecision,
    terminationReason,
    invocationResult,
    aborted,
    resolveFailedPhaseNotice
  } = input;
  if (postDecision.capExhausted) {
    await deps.runner.appendCapExhaustedPhaseEnd({
      runId: run.id,
      phase: run.currentPhase,
      iteration,
      pipelineId: run.pipeline?.id,
      phaseDef: dispatchPhaseDef
    });
  }
  const sanitized: SanitizedError = {
    code: 'invocation-failed',
    message: postDecision.baseMessage.slice(0, 240),
    phase: run.currentPhase,
    iteration,
    at: Date.now()
  };
  const failed: WorkflowRun = {
    ...run,
    status: 'failed',
    currentIteration: iteration,
    lastTransitionAt: Date.now(),
    phasesCompleted: [...run.phasesCompleted, phaseResult],
    lastError: sanitized,
    creditPause: null,
    failureCause: postDecision.failureCause
  };
  const persisted = await deps.persistTransition(
    run,
    selectFailOrCancelRun(run, failed, terminationReason, aborted),
    { description }
  );
  const notice =
    persisted.status === 'canceled' || terminalRefusalReasonOf(persisted) !== null
      ? { statusDetail: '', message: '' }
      : await resolveFailedPhaseNotice({
          run: persisted,
          decision: postDecision,
          result: invocationResult,
          taskTitle: description,
          iteration
        });
  // FR-R3-128 (T1484) — the terminal effect sequence, in one place.
  await settle({
    run: persisted,
    description,
    terminalStatus: 'failed',
    presentation: {
      statusBar: { kind: 'failed', phase: persisted.currentPhase, detail: notice.statusDetail },
      notify: { level: 'warn', message: notice.message }
    },
    queueError: {
      code: sanitized.code,
      message: sanitized.message,
      phase: sanitized.phase ?? undefined,
      correlationId: persisted.id
    },
    auditExtra: { lastErrorSummary: sanitized.message }
  });
  return persisted;
}

export async function executeAuditEvidenceFailClosed(
  deps: RunDriverResolvedDeps,
  logger: SanitizedLogger,
  logQueueRefusal: LogQueueRefusalFn,
  run: WorkflowRun,
  description: string
): Promise<WorkflowRun> {
  const message = 'Required structured audit evidence is unavailable.';
  const lastError: SanitizedError = {
    code: 'audit-evidence-unavailable',
    message,
    phase: run.currentPhase,
    iteration: run.currentIteration,
    at: Date.now()
  };
  const failed = await deps.persistTransition(
    run,
    {
      ...run,
      status: 'failed',
      lastError,
      lastTransitionAt: Date.now(),
      creditPause: null,
      failureCause: 'audit_evidence_unavailable'
    },
    { description }
  );
  if (isSuppressedTerminalRefusal(failed)) return failed;
  await deps.failureRecords?.record({
    run: failed,
    cause: 'audit_evidence_unavailable',
    result: null
  });

  logger.error(
    'run-driver: execution stopped because required structured audit evidence is unavailable'
  );
  const notice = failureNotice({
    cause: 'audit_evidence_unavailable',
    ...deps.options.getAuditLossFacts?.()
  });
  deps.statusBar.update(failed.id, {
    kind: 'failed',
    phase: failed.currentPhase,
    detail: notice.statusDetail
  });
  deps.notifier.warn(notice.message);
  if (isAtomicallyProjectedTerminalRun(failed)) {
    const refused = atomicProjectedQueueRefusalOf(failed);
    if (refused !== undefined) {
      logQueueRefusal('finish', 'audit unavailable', { ok: false, reason: refused });
    }
    return failed;
  }
  try {
    const finished = await deps.queue.finish(failed.featureId, 'failed', {
      code: lastError.code,
      message: lastError.message,
      phase: lastError.phase ?? undefined,
      correlationId: failed.id
    });
    logQueueRefusal('finish', 'audit unavailable', finished);
  } catch (queueError) {
    logger.warn(
      `run-driver: queue.finish (audit unavailable) failed: ${errorMessage(queueError)}`
    );
  }
  try {
    await deps.historyRecorder.record(failed, description, 'failed');
  } catch (historyError) {
    logger.warn(
      `run-driver: history record (audit unavailable) failed: ${errorMessage(historyError)}`
    );
  }
  return failed;
}
