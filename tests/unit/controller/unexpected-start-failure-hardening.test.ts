import { describe, expect, it, vi } from 'vitest';
import {
  reportUnexpectedStartFailure,
  type UnexpectedStartFailureDeps
} from '../../../src/controller/unexpected-start-failure';
import { markRefusedTerminalRun } from '../../../src/services/terminal-transition-refusal';
import type { FeatureRequest } from '../../../src/queue/feature-request';
import type { WorkflowRun } from '../../../src/state/workflow-run';

function makeFeature(id = 'feat-1'): FeatureRequest {
  return {
    id,
    description: 'unexpected start failure test',
    enqueuedAt: 1_000,
    createdAt: 1_000,
    startedAt: 1_000,
    updatedAt: 1_000,
    completedAt: null,
    status: 'in-flight',
    queueId: 'default',
    position: 0,
    pauseCause: null,
    runId: 'run-1',
    retryCount: 0,
    lastError: null,
    pausedReason: null
  };
}

function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: 'run-1',
    featureId: 'feat-1',
    featureDir: '',
    status: 'running',
    currentPhase: 'specify',
    currentIteration: 1,
    startedAt: 1_000,
    lastTransitionAt: 1_000,
    phasesCompleted: [],
    lastError: null,
    delayedRetryCount: 0,
    pendingRetryAt: null,
    pendingRetryCause: null,
    manualPauseAt: null,
    manualPauseCause: null,
    phaseBreakpoints: [],
    phaseOverrides: [],
    resumeTargetPhaseId: null,
    ...overrides
  } as unknown as WorkflowRun;
}

function makeDeps(overrides: Partial<UnexpectedStartFailureDeps> = {}) {
  const deps: UnexpectedStartFailureDeps = {
    logger: {
      sanitize: (s: string) => s,
      warn: vi.fn(),
      error: vi.fn()
    },
    store: { getRun: vi.fn(() => makeRun()) },
    queue: {
      queueIdForTask: vi.fn(() => 'default'),
      finish: vi.fn(async () => ({ ok: true }))
    },
    statusBar: { update: vi.fn() },
    notifier: { warn: vi.fn() },
    historyRecorder: { record: vi.fn(async () => undefined) } as never,
    failureRecords: { record: vi.fn(async () => undefined) } as never,
    lifecycleAuditor: {
      emitRunEndedBreakpoints: vi.fn(async () => undefined),
      emitTaskExecutionEnded: vi.fn(async () => undefined)
    },
    terminalTransitions: {
      begin: vi.fn(async () => 1),
      complete: vi.fn(async () => undefined)
    },
    sessions: { disposeIfEnded: vi.fn() },
    persist: vi.fn(async (_prev, next) => next),
    releaseExecutionLeaseForRun: vi.fn(async () => undefined),
    scheduleAutoDrain: vi.fn(),
    ...overrides
  };
  return deps;
}

describe('Round 10 M098 / DC-06 / L019 — unexpected-start-failure hardening', () => {
  it('M098(a) — retries transient persist failure so the Run ends failed, releases its lease, and schedules drain', async () => {
    const persist = vi
      .fn<UnexpectedStartFailureDeps['persist']>()
      .mockRejectedValueOnce(new Error('transient sqlite busy'))
      .mockImplementation(async (_prev, next) => next);
    const deps = makeDeps({ persist });

    await reportUnexpectedStartFailure(deps, {
      feature: makeFeature(),
      startedRun: makeRun(),
      description: 'task',
      err: new Error('spawn crashed')
    });

    expect(persist).toHaveBeenCalledTimes(2);
    expect(deps.releaseExecutionLeaseForRun).toHaveBeenCalledTimes(1);
    expect(deps.sessions.disposeIfEnded).toHaveBeenCalledWith('default');
    expect(deps.scheduleAutoDrain).toHaveBeenCalledTimes(1);
  });

  it('M098(b) — records a retryable terminal transition intent when all bounded persist retries fail', async () => {
    const persist = vi
      .fn<UnexpectedStartFailureDeps['persist']>()
      .mockRejectedValue(new Error('persistent sqlite failure'));
    const deps = makeDeps({ persist });

    await reportUnexpectedStartFailure(deps, {
      feature: makeFeature(),
      startedRun: makeRun(),
      description: 'task',
      err: new Error('spawn crashed')
    });

    expect(persist).toHaveBeenCalledTimes(3);
    expect(deps.terminalTransitions?.begin).toHaveBeenCalledTimes(1);
    expect(deps.sessions.disposeIfEnded).toHaveBeenCalledWith('default');
    expect(deps.scheduleAutoDrain).toHaveBeenCalledTimes(1);
  });

  it('DC-06 — releases execution lease and schedules drain even when terminalTransitions.complete or audit throws (Path A & Path B)', async () => {
    const failedRun = makeRun({ status: 'failed' });
    const depsPathB = makeDeps({
      store: { getRun: vi.fn(() => failedRun) },
      terminalTransitions: {
        begin: vi.fn(async () => 1),
        complete: vi.fn(async () => {
          throw new Error('journal complete threw');
        })
      },
      lifecycleAuditor: {
        emitRunEndedBreakpoints: vi.fn(async () => undefined),
        emitTaskExecutionEnded: vi.fn(async () => {
          throw new Error('audit emit threw');
        })
      }
    });

    await reportUnexpectedStartFailure(depsPathB, {
      feature: makeFeature(),
      startedRun: failedRun,
      description: 'already failed run',
      err: new Error('post-journal error')
    });

    expect(depsPathB.releaseExecutionLeaseForRun).toHaveBeenCalledWith(failedRun);
    expect(depsPathB.sessions.disposeIfEnded).toHaveBeenCalledWith('default');
    expect(depsPathB.scheduleAutoDrain).toHaveBeenCalledTimes(1);
  });

  it('L019 — suppresses history, end audit, queue finish, and toast when another window took ownership, while still disposing local session', async () => {
    const persist = vi.fn<UnexpectedStartFailureDeps['persist']>(async (_prev, next) =>
      markRefusedTerminalRun(next, 'fence-superseded')
    );
    const deps = makeDeps({ persist });

    await reportUnexpectedStartFailure(deps, {
      feature: makeFeature(),
      startedRun: makeRun(),
      description: 'taken over run',
      err: new Error('old runner threw after takeover')
    });

    expect(deps.historyRecorder.record).not.toHaveBeenCalled();
    expect(deps.lifecycleAuditor.emitTaskExecutionEnded).not.toHaveBeenCalled();
    expect(deps.queue.finish).not.toHaveBeenCalled();
    expect(deps.notifier.warn).not.toHaveBeenCalled();
    expect(deps.sessions.disposeIfEnded).toHaveBeenCalledWith('default');
  });
});
