// Round 10 M069 / M027 — pure builders for the three paused-Run transitions
// extracted from `RunDriver.drive()` beside `src/services/run-advance.ts`.
//
// Each builder writes the full pause-state contract in one place so `manualPauseAt`
// and `manualPauseCause` move together, only breakpoint pauses set
// `resumeTargetPhaseId`, and manual pauses preserve phase output facts
// (backend session + captured `featureDir`) via `phaseOutputFactsOf`.

import type { TransitionResult } from '../controller/phase';
import type { PhaseResult, WorkflowRun } from '../state/workflow-run';
import { phaseOutputFactsOf } from './run-phase-facts';

export function breakpointPausedRun(
  run: WorkflowRun,
  iteration: number,
  consumedPhaseId: string,
  now: number
): WorkflowRun {
  return {
    ...run,
    status: 'paused',
    currentIteration: iteration,
    manualPauseAt: now,
    manualPauseCause: 'breakpoint-paused',
    resumeTargetPhaseId: consumedPhaseId,
    phaseBreakpoints: run.phaseBreakpoints.filter((bp) => bp.phaseId !== consumedPhaseId),
    lastTransitionAt: now
  };
}

export function verifyPausedRun(
  run: WorkflowRun,
  iteration: number,
  phaseResult: PhaseResult,
  now: number
): WorkflowRun {
  return {
    ...run,
    status: 'paused',
    currentIteration: iteration,
    manualPauseAt: now,
    manualPauseCause: 'verify-paused',
    lastTransitionAt: now,
    phasesCompleted: [...run.phasesCompleted, phaseResult]
  };
}

export function manualPausedRun(
  latestRun: WorkflowRun,
  inMemoryRun: WorkflowRun,
  decision: TransitionResult,
  phaseResult: PhaseResult,
  now: number
): WorkflowRun {
  const { currentPhaseIndex: _prevIdx, ...baseLatest } = latestRun;
  return {
    ...baseLatest,
    ...phaseOutputFactsOf(inMemoryRun, latestRun),
    status: 'paused',
    currentPhase:
      decision.kind === 'advance' ? decision.nextPhase : latestRun.currentPhase,
    ...(decision.kind === 'advance'
      ? decision.nextPhaseIndex !== undefined
        ? { currentPhaseIndex: decision.nextPhaseIndex }
        : {}
      : latestRun.currentPhaseIndex !== undefined
        ? { currentPhaseIndex: latestRun.currentPhaseIndex }
        : {}),
    currentIteration:
      decision.kind === 'advance' || decision.kind === 'loop'
        ? decision.nextIteration
        : latestRun.currentIteration,
    lastTransitionAt: now,
    phasesCompleted: [...latestRun.phasesCompleted, phaseResult]
  };
}
