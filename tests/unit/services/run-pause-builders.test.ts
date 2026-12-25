import { describe, expect, it } from 'vitest';
import {
  breakpointPausedRun,
  manualPausedRun,
  verifyPausedRun
} from '../../../src/services/run-pause-builders';
import { phaseOutputFactsOf } from '../../../src/services/run-phase-facts';
import type { PhaseResult, WorkflowRun } from '../../../src/state/workflow-run';

function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: 'run-1',
    featureId: 'feat-1',
    featureDir: '',
    startedAt: 1_000,
    lastTransitionAt: 1_000,
    status: 'running',
    currentPhase: 'phase-one',
    currentIteration: 1,
    phasesCompleted: [],
    lastError: null,
    delayedRetryCount: 0,
    pendingRetryAt: null,
    pendingRetryCause: null,
    manualPauseAt: null,
    manualPauseCause: null,
    phaseBreakpoints: [{ phaseId: 'phase-two', setAt: 1_000 }],
    phaseOverrides: [],
    resumeTargetPhaseId: null,
    ...overrides
  } as unknown as WorkflowRun;
}

function makePhaseResult(phase = 'phase-one'): PhaseResult {
  return {
    phase,
    iteration: 1,
    startedAt: 1_000,
    endedAt: 2_000,
    result: 'clean',
    terminationReason: 'token',
    exitCode: 0,
    stdoutSummary: '',
    stderrSummary: '',
    auditEntryId: null
  } as PhaseResult;
}

describe('Round 10 M069 / M027 — run-pause-builders', () => {
  it('breakpointPausedRun sets manualPauseAt, manualPauseCause, and resumeTargetPhaseId and consumes the breakpoint', () => {
    const run = makeRun({
      phaseBreakpoints: [
        { phaseId: 'phase-two', setAt: 1_000, actor: 'operator' },
        { phaseId: 'phase-three', setAt: 1_000, actor: 'operator' }
      ]
    });
    const paused = breakpointPausedRun(run, 2, 'phase-two', 5_000);

    expect(paused.status).toBe('paused');
    expect(paused.currentIteration).toBe(2);
    expect(paused.manualPauseAt).toBe(5_000);
    expect(paused.manualPauseCause).toBe('breakpoint-paused');
    expect(paused.resumeTargetPhaseId).toBe('phase-two');
    expect(paused.phaseBreakpoints.map((bp) => bp.phaseId)).toEqual(['phase-three']);
    expect(paused.lastTransitionAt).toBe(5_000);
  });

  it('verifyPausedRun sets manualPauseAt and verify-paused without resumeTargetPhaseId and appends phaseResult', () => {
    const run = makeRun();
    const pr = makePhaseResult('verify');
    const paused = verifyPausedRun(run, 3, pr, 6_000);

    expect(paused.status).toBe('paused');
    expect(paused.currentIteration).toBe(3);
    expect(paused.manualPauseAt).toBe(6_000);
    expect(paused.manualPauseCause).toBe('verify-paused');
    expect(paused.resumeTargetPhaseId).toBeNull();
    expect(paused.phasesCompleted).toEqual([pr]);
    expect(paused.lastTransitionAt).toBe(6_000);
  });

  it('manualPausedRun preserves session facts and newly captured featureDir without overwriting an existing directory', () => {
    const latestEmpty = makeRun({
      featureDir: '',
      manualPauseAt: 4_000,
      manualPauseCause: 'operator-paused'
    });
    const inMemory = makeRun({
      featureDir: 'specs/012-new',
      lastCliSessionId: 'sess-9',
      lastCliSessionRunnerKind: 'claude',
      lastCliSessionCostUsd: 0.42
    });
    const pr = makePhaseResult('phase-one');

    const paused = manualPausedRun(
      latestEmpty,
      inMemory,
      { kind: 'advance', nextPhase: 'phase-two', nextIteration: 0, warnings: [] },
      pr,
      7_000
    );

    expect(paused.status).toBe('paused');
    expect(paused.manualPauseAt).toBe(4_000);
    expect(paused.manualPauseCause).toBe('operator-paused');
    expect(paused.resumeTargetPhaseId).toBeNull();
    expect(paused.currentPhase).toBe('phase-two');
    expect(paused.currentIteration).toBe(0);
    expect(paused.featureDir).toBe('specs/012-new');
    expect(paused.lastCliSessionId).toBe('sess-9');
    expect(paused.lastCliSessionRunnerKind).toBe('claude');
    expect(paused.lastCliSessionCostUsd).toBe(0.42);
    expect(paused.phasesCompleted).toEqual([pr]);

    const latestWithDir = makeRun({
      featureDir: 'specs/001-original',
      manualPauseAt: 4_000,
      manualPauseCause: 'operator-paused'
    });
    const preserved = manualPausedRun(
      latestWithDir,
      inMemory,
      { kind: 'loop', nextPhase: 'phase-one', nextIteration: 2, warnings: [] },
      pr,
      7_500
    );
    expect(preserved.featureDir).toBe('specs/001-original');
    expect(preserved.currentPhase).toBe('phase-one');
    expect(preserved.currentIteration).toBe(2);
    expect(phaseOutputFactsOf(inMemory, latestWithDir).featureDir).toBeUndefined();
  });
});
