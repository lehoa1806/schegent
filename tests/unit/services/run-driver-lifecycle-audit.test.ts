import { describe, it, expect, vi, beforeEach } from 'vitest';
import { unfencedCommit } from '../../../src/state/ownership-claim';
import { RunDriver } from '../../../src/services/run-driver';
import { groupRunDriverDeps, type FlatRunDriverDepsFixture } from '../../helpers/run-driver-deps';
import { WorkspaceStateStore } from '../../../src/state/workspace-state';
import type { Memento } from '../../../src/state/workspace-state';
import { SanitizedLogger } from '../../../src/lib/logger';
import type { PhaseRunOutput } from '../../../src/controller/phase-runner';
import { RequiredEvidenceUnavailableError } from '../../../src/lib/errors';
import { DEFAULT_QUEUE_ID } from '../../../src/contracts/queue-identity';

function makeLock(): any {
  return {
    release: vi.fn(async () => {}),
    tryAcquire: vi.fn(),
    heartbeat: vi.fn(),
    isHeld: vi.fn(),
    ownerOfRecord: vi.fn(),
    id: 'this-window'
  };
}

class FakeMemento implements Memento {
  private map = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }
  update(key: string, value: unknown): Thenable<void> {
    if (value === undefined) this.map.delete(key);
    else this.map.set(key, value);
    return Promise.resolve();
  }
}

describe('RunDriver Audit Emissions (Feature 072)', () => {
  let store: WorkspaceStateStore;
  let emitTaskLifecycleAuditSpy: ReturnType<typeof vi.fn>;
  let phaseRunnerMock: {
    run: ReturnType<typeof vi.fn>;
    abort: ReturnType<typeof vi.fn>;
    appendCapExhaustedPhaseEnd: ReturnType<typeof vi.fn>;
    evictStagnationTracker: ReturnType<typeof vi.fn>;
  };
  let onRunTerminalSpy: ReturnType<typeof vi.fn>;
  let deps: FlatRunDriverDepsFixture;
  let driver: RunDriver;

  beforeEach(async () => {
    store = new WorkspaceStateStore(new FakeMemento());
    await store.initialize();
    
    emitTaskLifecycleAuditSpy = vi.fn().mockResolvedValue(undefined);
    onRunTerminalSpy = vi.fn().mockResolvedValue(undefined);
    phaseRunnerMock = {
      run: vi.fn(),
      abort: vi.fn(),
      appendCapExhaustedPhaseEnd: vi.fn().mockResolvedValue(undefined),
      evictStagnationTracker: vi.fn()
    };
    
    deps = {
      store,
      runner: phaseRunnerMock as any,
      logger: new SanitizedLogger([]),
      options: { iterationCap: 5, cwd: '/test/cwd', cliPath: '/test/bin' } as any,
      monitor: null,
      retryCoordinator: { 
        registerAttempt: vi.fn(), 
        clear: vi.fn(),
        isRetryCapExhaustedOnNextFailure: vi.fn().mockReturnValue(false),
        handleDelayedRetry: vi.fn(),
        maybeEmitRetryRecovered: vi.fn().mockImplementation(async (r) => r) 
      } as any,
      queue: { finish: vi.fn(), pause: vi.fn(), findById: vi.fn(() => null) } as any,
      notifier: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any,
      statusBar: { update: vi.fn(), dispose: vi.fn() } as any,
      historyRecorder: { record: vi.fn() } as any,
      emitRunEndedBreakpointAudit: vi.fn(),
      emitTaskLifecycleAudit: emitTaskLifecycleAuditSpy,
      emitOptionalPhaseFailureContinued: vi.fn(),
      appendPhaseControlAudit: vi.fn(),
      appendRunnerProbeFailedAudit: vi.fn(),
      appendBreakpointAudit: vi.fn(),
      isContinueGate: { consume: vi.fn().mockReturnValue(false) } as any,
      lock: makeLock(),
      persistTransition: async (_oldRun, newRun) => {
        await store.setRun(DEFAULT_QUEUE_ID, newRun, unfencedCommit('test-fixture'));
        return newRun;
      },
      scheduleAutoDrain: vi.fn(),
      onRunTerminal: onRunTerminalSpy
    };
    
    driver = new RunDriver(groupRunDriverDeps(deps));
  });

  it('emits task-execution-ended on failure (T016)', async () => {
    const runId = 'run-fail-1';
    await store.setRun(DEFAULT_QUEUE_ID, {
      id: runId,
      taskId: 'task-1',
      featureId: 'task-1',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      status: 'running',
      currentPhase: 'plan',
      currentIteration: 0,
      pipeline: { id: 'pipe-1', name: 'Pipe', phases: [{ id: 'plan', title: 'Plan', runner: 'claude', effort: 'normal' }] },
      phasesCompleted: [],
      pendingRetry: false,
      delayedRetryCount: 0,
      manualPauseAt: null,
      manualPauseCause: null,
      phaseBreakpoints: [],
      phaseOverrides: [],
      resumeTargetPhaseId: null
    } as any,
      unfencedCommit('test-fixture')
    );

    phaseRunnerMock.run.mockResolvedValueOnce({
      result: { kind: 'malformed', warnings: [], fatalCause: 'Fatal error occurred', auditEntry: null },
      outcome: 'failed',
      terminationReason: 'error',
      stdoutSummary: '',
      stderrSummary: 'Fatal error occurred',
      exitCode: 1,
      warnings: ['Fatal error occurred'],
      auditEntryId: null
    } as PhaseRunOutput);

    const run = store.getRun(DEFAULT_QUEUE_ID)!;
    await driver.drive(run, 'Test description');
    
    expect(emitTaskLifecycleAuditSpy).toHaveBeenCalledTimes(1);
    const [eventType, updatedRun, payload] = emitTaskLifecycleAuditSpy.mock.calls[0];
    expect(eventType).toBe('task-execution-ended');
    expect(updatedRun.id).toBe(runId);
    expect(payload).toMatchObject({
      taskId: 'task-1',
      runId,
      terminalStatus: 'failed',
      phasesTotal: 1,
      phasesCompleted: 0,
      phasesSkipped: 0
    });
    expect(typeof payload.durationMs).toBe('number');
    expect(payload.lastErrorSummary).toContain('Fatal error occurred');
    expect(onRunTerminalSpy).toHaveBeenCalledOnce();
    expect(onRunTerminalSpy).toHaveBeenCalledWith(expect.objectContaining({
      id: runId,
      status: 'failed'
    }));
  });

  it('emits task-execution-ended on completion (T016)', async () => {
    const runId = 'run-complete-1';
    await store.setRun(DEFAULT_QUEUE_ID, {
      id: runId,
      taskId: 'task-2',
      featureId: 'task-2',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      status: 'running',
      currentPhase: 'plan',
      currentIteration: 0,
      pipeline: { id: 'pipe-1', name: 'Pipe', phases: [{ id: 'plan', title: 'Plan', runner: 'claude', effort: 'normal' }] },
      phasesCompleted: [],
      pendingRetry: false,
      delayedRetryCount: 0,
      manualPauseAt: null,
      manualPauseCause: null,
      phaseBreakpoints: [],
      phaseOverrides: [],
      resumeTargetPhaseId: null
    } as any,
      unfencedCommit('test-fixture')
    );

    phaseRunnerMock.run.mockResolvedValue({
      result: { kind: 'clean', auditEntry: null },
      outcome: 'clean',
      terminationReason: 'token',
      stdoutSummary: '',
      stderrSummary: '',
      exitCode: 0,
      warnings: [],
      auditEntryId: null
    } as PhaseRunOutput);

    const run = store.getRun(DEFAULT_QUEUE_ID)!;
    await driver.drive(run, 'Test description');
    
    expect(emitTaskLifecycleAuditSpy).toHaveBeenCalledTimes(1);
    const [eventType, updatedRun, payload] = emitTaskLifecycleAuditSpy.mock.calls[0];
    expect(eventType).toBe('task-execution-ended');
    expect(updatedRun.id).toBe(runId);
    expect(payload).toMatchObject({
      taskId: 'task-2',
      runId,
      terminalStatus: 'completed',
      phasesTotal: 1,
      phasesCompleted: 1,
      phasesSkipped: 0
    });
    expect(onRunTerminalSpy).toHaveBeenCalledWith(expect.objectContaining({
      id: runId,
      status: 'completed'
    }));
  });

  // Feature 091 (T004, US1) — recording declared outputs at completion.
  //
  // W7 is the one worth the setup. The `finally` at run-driver.ts:786-798 calls
  // `terminalTransitions?.complete(run, description)`, which re-persists the
  // outer `run`. Anything written *after* `persistTransition` is therefore
  // overwritten by a value captured before it. Folding `runOutputs` into the
  // `completed` literal is what makes it survive, and this test is what stops a
  // later edit from moving the write one line down.
  describe('declared outputs at completion (Feature 091, US1)', () => {
    const DECLARED = [
      { portId: 'report', type: 'markdown' as const, target: 'out/report.md', overwriteConfirmed: false },
      { portId: 'summary', type: 'file' as const, target: 'out/summary.txt', overwriteConfirmed: false }
    ];

    async function seedRunningRun(runId: string, currentPhase = 'plan'): Promise<void> {
      await store.setRun(DEFAULT_QUEUE_ID, {
        id: runId,
        taskId: runId,
        featureId: runId,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        status: 'running',
        currentPhase,
        currentIteration: 0,
        pipeline: { id: 'pipe-1', name: 'Pipe', phases: [{ id: 'plan', title: 'Plan', runner: 'claude', effort: 'normal' }] },
        phasesCompleted: [],
        pendingRetry: false,
        delayedRetryCount: 0,
        manualPauseAt: null,
        manualPauseCause: null,
        phaseBreakpoints: [],
        phaseOverrides: [],
        resumeTargetPhaseId: null
      } as any,
        unfencedCommit('test-fixture')
      );
    }

    // FR-R3-001 (T266) — the declaration lives on the Run's frozen envelope, not
    // on the queue row. This used to stub `queue.findById` to hand back a plan;
    // the driver no longer looks there, and it must not, because the row can be
    // edited or removed while the Run it describes is still executing.
    async function declaring(outputs: readonly unknown[]): Promise<void> {
      const seeded = store.getRun(DEFAULT_QUEUE_ID)!;
      await store.setRun(DEFAULT_QUEUE_ID, { ...seeded, envelope: { outputs } } as any, unfencedCommit('test-fixture'));
    }

    function cleanPhase(): void {
      phaseRunnerMock.run.mockResolvedValue({
        result: { kind: 'clean', auditEntry: null },
        outcome: 'clean',
        terminationReason: 'token',
        stdoutSummary: '',
        stderrSummary: '',
        exitCode: 0,
        warnings: [],
        auditEntryId: null
      } as PhaseRunOutput);
    }

    function failingPhase(): void {
      phaseRunnerMock.run.mockResolvedValue({
        result: { kind: 'malformed', warnings: [], fatalCause: 'Fatal error occurred', auditEntry: null },
        outcome: 'failed',
        terminationReason: 'error',
        stdoutSummary: '',
        stderrSummary: 'Fatal error occurred',
        exitCode: 1,
        warnings: ['Fatal error occurred'],
        auditEntryId: null
      } as PhaseRunOutput);
    }

    it('records one entry per declared output, in declared order (W1, W2)', async () => {
      await seedRunningRun('run-outputs-1');
      await declaring(DECLARED);
      cleanPhase();

      await driver.drive(store.getRun(DEFAULT_QUEUE_ID)!, 'Test description');

      expect(store.getRun(DEFAULT_QUEUE_ID)?.runOutputs?.map((record) => record.name)).toEqual([
        'report',
        'summary'
      ]);
    });

    it('survives the post-persistTransition finally re-persist (W7)', async () => {
      // The `finally` re-persists the outer `run`. If `runOutputs` were written
      // after `persistTransition` rather than folded into `completed`, the value
      // read back here would be undefined.
      const completeSpy = vi.fn(async () => {});
      deps = { ...deps, terminalTransitions: { complete: completeSpy } as any };
      driver = new RunDriver(groupRunDriverDeps(deps));

      await seedRunningRun('run-outputs-2');
      await declaring(DECLARED);
      cleanPhase();

      await driver.drive(store.getRun(DEFAULT_QUEUE_ID)!, 'Test description');

      expect(completeSpy).toHaveBeenCalledOnce();
      expect(store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('completed');
      expect(store.getRun(DEFAULT_QUEUE_ID)?.runOutputs).toHaveLength(2);
    });

    it('records nothing for a Run that ends failed (FR-008)', async () => {
      await seedRunningRun('run-outputs-3');
      await declaring(DECLARED);
      failingPhase();

      await driver.drive(store.getRun(DEFAULT_QUEUE_ID)!, 'Test description');

      expect(store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('failed');
      expect(store.getRun(DEFAULT_QUEUE_ID)?.runOutputs).toBeUndefined();
    });

    it('records nothing when the plan declared no outputs (FR-008)', async () => {
      await seedRunningRun('run-outputs-4');
      await declaring([]);
      cleanPhase();

      await driver.drive(store.getRun(DEFAULT_QUEUE_ID)!, 'Test description');

      expect(store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('completed');
      expect(store.getRun(DEFAULT_QUEUE_ID)?.runOutputs).toBeUndefined();
    });

    it('records nothing when the Run carries no envelope', async () => {
      // Not a failure: a Run started outside the composed path declared no
      // outputs. Under FR-R3-001 that is read off the Run itself, so the seeded
      // Run — which has no envelope — is already the case under test, and the
      // queue is not consulted at all.
      await seedRunningRun('run-outputs-5');
      cleanPhase();

      await driver.drive(store.getRun(DEFAULT_QUEUE_ID)!, 'Test description');

      expect(store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('completed');
      expect(store.getRun(DEFAULT_QUEUE_ID)?.runOutputs).toBeUndefined();
    });

    it('adds no audit event type and puts no location in any audit payload (W9)', async () => {
      await seedRunningRun('run-outputs-6');
      await declaring(DECLARED);
      cleanPhase();

      await driver.drive(store.getRun(DEFAULT_QUEUE_ID)!, 'Test description');

      const eventTypes = emitTaskLifecycleAuditSpy.mock.calls.map(([type]) => type);
      expect(eventTypes).toEqual(['task-execution-ended']);

      const serialized = JSON.stringify(emitTaskLifecycleAuditSpy.mock.calls.map(([, , payload]) => payload));
      expect(serialized).not.toContain('out/report.md');
      expect(serialized).not.toContain('runOutputs');
      expect(serialized).not.toContain('reference');
    });

    it('leaves the terminal status unchanged when an output does not resolve (W8)', async () => {
      // Neither declared artifact exists under the test cwd, so both resolve
      // unresolved — and the Run still completes.
      await seedRunningRun('run-outputs-7');
      await declaring(DECLARED);
      cleanPhase();

      await driver.drive(store.getRun(DEFAULT_QUEUE_ID)!, 'Test description');

      expect(store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('completed');
      expect(store.getRun(DEFAULT_QUEUE_ID)?.runOutputs?.every((record) => record.status === 'unresolved')).toBe(
        true
      );
      expect(store.getRun(DEFAULT_QUEUE_ID)?.runOutputs?.some((record) => 'reference' in record)).toBe(false);
    });
  });

  it.each(['failed', 'timeout'] as const)(
    'continues after direct optional %s with terminal evidence and no lastError',
    async (outcome) => {
      const runId = `run-optional-${outcome}`;
      await store.setRun(DEFAULT_QUEUE_ID, {
        id: runId,
        taskId: runId,
        featureId: runId,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        status: 'running',
        currentPhase: 'optional-audit',
        currentIteration: 0,
        pipeline: {
          id: 'pipe-optional',
          name: 'Optional pipeline',
          phases: [{
            id: 'optional-audit',
            name: 'Optional audit',
            instruction: 'Audit',
            runner: 'claude',
            isRequired: false
          }]
        },
        phasesCompleted: [],
        pendingRetryAt: null,
        pendingRetryCause: null,
        delayedRetryCount: 0,
        manualPauseAt: null,
        manualPauseCause: null,
        phaseBreakpoints: [],
        phaseOverrides: [],
        resumeTargetPhaseId: null
      } as any,
        unfencedCommit('test-fixture')
      );
      phaseRunnerMock.run.mockResolvedValueOnce({
        result: { kind: 'malformed', warnings: [outcome], auditEntry: null },
        outcome,
        terminationReason: outcome === 'timeout' ? 'timeout' : 'error',
        stdoutSummary: '',
        stderrSummary: 'bounded failure',
        exitCode: outcome === 'timeout' ? null : 1,
        warnings: [outcome],
        auditEntryId: null
      } as PhaseRunOutput);

      await driver.drive(store.getRun(DEFAULT_QUEUE_ID)!, 'optional terminal');

      const finalRun = store.getRun(DEFAULT_QUEUE_ID)!;
      expect(finalRun.status).toBe('completed');
      expect(finalRun.lastError).toBeUndefined();
      expect(finalRun.phasesCompleted).toEqual([
        expect.objectContaining({
          phase: 'optional-audit',
          result: outcome,
          terminationReason: outcome === 'timeout' ? 'timeout' : 'error'
        })
      ]);
      expect(deps.emitOptionalPhaseFailureContinued).toHaveBeenCalledOnce();
      expect(deps.emitOptionalPhaseFailureContinued).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'running', currentPhase: 'done' }),
        {
          runId,
          pipelineId: 'pipe-optional',
          phaseId: 'optional-audit',
          runner: 'claude',
          iteration: 1,
          terminationReason: outcome === 'timeout' ? 'timeout' : 'error'
        }
      );
      expect(deps.queue.pause).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['rate_limited', 'rate_limit'],
    ['transient_error', 'error']
  ] as const)(
    'converts optional %s at retry cap into terminal failed evidence without pausing',
    async (outcome, terminationReason) => {
      const runId = `run-optional-cap-${outcome}`;
      await store.setRun(DEFAULT_QUEUE_ID, {
        id: runId,
        taskId: runId,
        featureId: runId,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        status: 'running',
        currentPhase: 'optional-audit',
        currentIteration: 1,
        pipeline: {
          id: 'pipe-optional',
          name: 'Optional pipeline',
          phases: [{
            id: 'optional-audit',
            name: 'Optional audit',
            instruction: 'Audit',
            runner: 'claude',
            isRequired: false
          }]
        },
        phasesCompleted: [],
        pendingRetryAt: null,
        pendingRetryCause: null,
        delayedRetryCount: 4,
        manualPauseAt: null,
        manualPauseCause: null,
        phaseBreakpoints: [],
        phaseOverrides: [],
        resumeTargetPhaseId: null
      } as any,
        unfencedCommit('test-fixture')
      );
      (deps.retryCoordinator.isRetryCapExhaustedOnNextFailure as any)
        .mockReturnValue(true);
      phaseRunnerMock.run.mockResolvedValueOnce({
        result: outcome === 'rate_limited'
          ? { kind: 'rate_limited', cause: 'rate-limit', resetsAtMs: null, auditEntry: null }
          : { kind: 'transient_error', warnings: ['transient'], auditEntry: null },
        outcome,
        terminationReason,
        stdoutSummary: '',
        stderrSummary: 'bounded failure',
        exitCode: 1,
        warnings: [],
        auditEntryId: null
      } as unknown as PhaseRunOutput);

      await driver.drive(store.getRun(DEFAULT_QUEUE_ID)!, 'optional retry cap');

      const finalRun = store.getRun(DEFAULT_QUEUE_ID)!;
      expect(finalRun.status).toBe('completed');
      expect(finalRun.lastError).toBeUndefined();
      expect(finalRun.delayedRetryCount).toBe(0);
      expect(finalRun.phasesCompleted).toEqual([
        expect.objectContaining({
          phase: 'optional-audit',
          result: 'failed',
          terminationReason
        })
      ]);
      expect(deps.retryCoordinator.handleDelayedRetry).not.toHaveBeenCalled();
      expect(phaseRunnerMock.appendCapExhaustedPhaseEnd).toHaveBeenCalledOnce();
      expect(deps.emitOptionalPhaseFailureContinued).toHaveBeenCalledOnce();
      expect(deps.queue.pause).not.toHaveBeenCalled();
      // 194, FR-009, data-model.md §4: a pause always evicts — the pending
      // retry count restarts after resume rather than risking an overstate
      // if it turns out this phase is never revisited (as here).
      expect(phaseRunnerMock.evictStagnationTracker).toHaveBeenCalledWith(
        runId,
        'optional-audit'
      );
    }
  );

  it('does not break drive outcome if audit emission fails (T017)', async () => {
    emitTaskLifecycleAuditSpy.mockRejectedValue(new Error('Audit disk write failed'));
    
    const runId = 'run-complete-2';
    await store.setRun(DEFAULT_QUEUE_ID, {
      id: runId,
      taskId: 'task-3',
      featureId: 'task-3',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      status: 'running',
      currentPhase: 'plan',
      currentIteration: 0,
      pipeline: { id: 'pipe-1', name: 'Pipe', phases: [{ id: 'plan', title: 'Plan', runner: 'claude', effort: 'normal' }] },
      phasesCompleted: [],
      pendingRetry: false,
      delayedRetryCount: 0,
      manualPauseAt: null,
      manualPauseCause: null,
      phaseBreakpoints: [],
      phaseOverrides: [],
      resumeTargetPhaseId: null
    } as any,
      unfencedCommit('test-fixture')
    );

    phaseRunnerMock.run.mockResolvedValue({
      result: { kind: 'clean', auditEntry: null },
      outcome: 'clean',
      terminationReason: 'token',
      stdoutSummary: '',
      stderrSummary: '',
      exitCode: 0,
      warnings: [],
      auditEntryId: null
    } as PhaseRunOutput);

    const initialRun = store.getRun(DEFAULT_QUEUE_ID)!;
    await expect(driver.drive(initialRun, 'Test description')).resolves.toBeUndefined();
    
    const run = store.getRun(DEFAULT_QUEUE_ID)!;
    expect(run.status).toBe('completed');
  });

  it('contains terminal retention-hook failure and still schedules queue drain', async () => {
    onRunTerminalSpy.mockRejectedValueOnce(new Error('retention unavailable'));
    await store.setRun(DEFAULT_QUEUE_ID, {
      id: 'run-retention-failure',
      taskId: 'task-retention-failure',
      featureId: 'task-retention-failure',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      status: 'canceled',
      currentPhase: 'plan',
      currentIteration: 0,
      pipeline: { id: 'pipe-1', name: 'Pipe', phases: [] },
      phasesCompleted: [],
      pendingRetry: false,
      delayedRetryCount: 0,
      manualPauseAt: null,
      manualPauseCause: null,
      phaseBreakpoints: [],
      phaseOverrides: [],
      resumeTargetPhaseId: null
    } as any,
      unfencedCommit('test-fixture')
    );

    await expect(driver.drive(store.getRun(DEFAULT_QUEUE_ID)!, 'retention failure')).resolves.toBeUndefined();

    expect(onRunTerminalSpy).toHaveBeenCalledOnce();
    expect(deps.scheduleAutoDrain).toHaveBeenCalledOnce();
  });

  it('fails the active run and suppresses queue drain when required audit evidence is unavailable', async () => {
    await store.setRun(DEFAULT_QUEUE_ID, {
      id: 'run-audit-unavailable',
      taskId: 'task-audit-unavailable',
      featureId: 'task-audit-unavailable',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      status: 'running',
      currentPhase: 'plan',
      currentIteration: 0,
      pipeline: {
        id: 'pipe-1',
        name: 'Pipe',
        phases: [{ id: 'plan', title: 'Plan', runner: 'claude', effort: 'normal' }]
      },
      phasesCompleted: [],
      pendingRetry: false,
      delayedRetryCount: 0,
      manualPauseAt: null,
      manualPauseCause: null,
      phaseBreakpoints: [],
      phaseOverrides: [],
      resumeTargetPhaseId: null
    } as any,
      unfencedCommit('test-fixture')
    );
    phaseRunnerMock.run.mockRejectedValueOnce(
      new RequiredEvidenceUnavailableError('phase-start')
    );
    deps = {
      ...deps,
      options: {
        ...deps.options,
        isAuditEvidenceAvailable: vi.fn().mockReturnValue(true)
      }
    };

    await expect(
      new RunDriver(groupRunDriverDeps(deps)).drive(store.getRun(DEFAULT_QUEUE_ID)!, 'audit unavailable')
    ).resolves.toBeUndefined();

    expect(store.getRun(DEFAULT_QUEUE_ID)).toMatchObject({
      id: 'run-audit-unavailable',
      status: 'failed',
      lastError: {
        code: 'audit-evidence-unavailable',
        message: 'Required structured audit evidence is unavailable.',
        phase: 'plan',
        iteration: 0
      }
    });
    expect(deps.queue.finish).toHaveBeenCalledWith(
      'task-audit-unavailable',
      'failed',
      expect.objectContaining({ code: 'audit-evidence-unavailable' })
    );
    expect(deps.scheduleAutoDrain).not.toHaveBeenCalled();
    expect(onRunTerminalSpy).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed' })
    );
    // Regression (194, FR-009): this exit bypasses decideAfterPhase(), so
    // nothing on the way out evicts the phase it parked on.
    //
    // 2026-09-04 review: this asserted the per-phase call
    // `('run-audit-unavailable', 'plan')` that `failClosedForAuditEvidence()`
    // used to make. That call is gone, and its removal was the fix rather than a
    // regression: the same argument applied to every mid-drive exit, and each one
    // answering it separately is how the enumeration came to be incomplete
    // (the rethrow exit below was missed outright). `drive()` returning is the
    // one funnel all of them pass, and a Run that has stopped driving cannot
    // compare any of its phases again, so the eviction there is whole-Run —
    // which subsumes this path's phase and every other phase it looped.
    expect(phaseRunnerMock.evictStagnationTracker).toHaveBeenCalledWith(
      'run-audit-unavailable'
    );
  });

  it('evicts every phase of the run when canceled mid-loop (194)', async () => {
    // Regression for a leak: the cancellation check at the top of drive()'s
    // loop bypasses decideAfterPhase()/handlePostPhaseDecisionSideEffects()
    // entirely, so without an eviction on the way out the tracker for whatever
    // phase the run was parked on when canceled would outlive the run for
    // the rest of the window's lifetime.
    //
    // 2026-09-04 review: `handleCancellation()`'s own per-phase call is gone, and
    // this asserts the whole-Run eviction that covers it. The per-phase form was
    // strictly weaker HERE, not merely redundant: it evicted `run.currentPhase`,
    // which the mock below advances to 'implement' before the abort check fires,
    // so a Run canceled while looping 'plan' would have left 'plan' retained if
    // its advance had not happened to evict it first.
    const runId = 'run-cancel-evict';
    await store.setRun(DEFAULT_QUEUE_ID, {
      id: runId,
      taskId: 'task-cancel-evict',
      featureId: 'task-cancel-evict',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      status: 'running',
      currentPhase: 'plan',
      currentIteration: 0,
      pipeline: {
        id: 'pipe-1',
        name: 'Pipe',
        phases: [
          { id: 'plan', title: 'Plan', runner: 'claude', effort: 'normal' },
          { id: 'implement', title: 'Implement', runner: 'claude', effort: 'normal' }
        ]
      },
      phasesCompleted: [],
      pendingRetry: false,
      delayedRetryCount: 0,
      manualPauseAt: null,
      manualPauseCause: null,
      phaseBreakpoints: [],
      phaseOverrides: [],
      resumeTargetPhaseId: null
    } as any,
      unfencedCommit('test-fixture')
    );

    phaseRunnerMock.run.mockImplementation(async () => {
      // A cancellation arrives while 'plan' is in flight; the abort check
      // fires on the loop's NEXT iteration, once 'plan' has already
      // advanced the run to 'implement'.
      driver.cancelActive();
      return {
        result: { kind: 'clean', auditEntry: null },
        outcome: 'clean',
        terminationReason: 'token',
        stdoutSummary: '',
        stderrSummary: '',
        exitCode: 0,
        warnings: [],
        auditEntryId: null
      } as PhaseRunOutput;
    });

    await expect(
      driver.drive(store.getRun(DEFAULT_QUEUE_ID)!, 'cancel mid-loop')
    ).resolves.toBeUndefined();

    const run = store.getRun(DEFAULT_QUEUE_ID)!;
    expect(run.status).toBe('canceled');
    expect(phaseRunnerMock.run).toHaveBeenCalledOnce();
    // 'plan' evicted normally on its own advance; the Run's whole subtree —
    // 'implement' included, which was never dispatched — evicted on the way out.
    expect(phaseRunnerMock.evictStagnationTracker).toHaveBeenCalledWith(runId, 'plan');
    expect(phaseRunnerMock.evictStagnationTracker).toHaveBeenCalledWith(runId);
  });

  it('evicts the skipped phase\'s stagnation tracker on an operator override (194)', async () => {
    // Regression for a leak: the skip-phase branch bypasses
    // decideAfterPhase() entirely for the overridden phase, so without its
    // own eviction call a tracker entry parked on that phase would outlive
    // it — the run moves on and the phase is never revisited.
    const runId = 'run-skip-evict';
    await store.setRun(DEFAULT_QUEUE_ID, {
      id: runId,
      taskId: 'task-skip-evict',
      featureId: 'task-skip-evict',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      status: 'running',
      currentPhase: 'plan',
      currentIteration: 0,
      pipeline: {
        id: 'pipe-1',
        name: 'Pipe',
        phases: [
          { id: 'plan', title: 'Plan', runner: 'claude', effort: 'normal' },
          { id: 'implement', title: 'Implement', runner: 'claude', effort: 'normal' }
        ]
      },
      phasesCompleted: [],
      pendingRetry: false,
      delayedRetryCount: 0,
      manualPauseAt: null,
      manualPauseCause: null,
      phaseBreakpoints: [],
      phaseOverrides: [{ phaseId: 'plan', action: 'skipped' }],
      resumeTargetPhaseId: null
    } as any,
      unfencedCommit('test-fixture')
    );

    phaseRunnerMock.run.mockResolvedValue({
      result: { kind: 'clean', auditEntry: null },
      outcome: 'clean',
      terminationReason: 'token',
      stdoutSummary: '',
      stderrSummary: '',
      exitCode: 0,
      warnings: [],
      auditEntryId: null
    } as PhaseRunOutput);

    await expect(
      driver.drive(store.getRun(DEFAULT_QUEUE_ID)!, 'skip override')
    ).resolves.toBeUndefined();

    const run = store.getRun(DEFAULT_QUEUE_ID)!;
    expect(run.status).toBe('completed');
    // 'plan' was skipped by the override — evicted by the skip-phase
    // branch's own call, never dispatched to the runner for that phase.
    expect(phaseRunnerMock.evictStagnationTracker).toHaveBeenCalledWith(runId, 'plan');
  });

  it('evicts the stagnation tracker even when drive() exits by rethrowing (194)', async () => {
    // The eviction sites were enumerated per exit, and the enumeration was
    // incomplete: the catch block rethrows anything that is not an
    // audit-evidence failure, straight past every one of them. The run's
    // status is still 'running' and its id is stable across a resume, so the
    // next attempt at the same phase compared fresh figures against a
    // pre-failure snapshot and reported a count spanning the interruption —
    // an overstate, which FR-009 forbids outright and C2.5 rules on directly
    // ("a pause and resume resets the count"). Now evicted in the `finally`,
    // which is the one funnel every exit passes through.
    //
    // 2026-09-04 review: and that eviction is whole-Run, which is what makes the
    // "one funnel" claim true. It read `run.currentPhase` — the phase the Run had
    // ADVANCED to, or 'done' on a completed run — so on the ordinary exit it
    // deleted a key nothing had ever written, and the backstop every other site
    // was justified against was a guaranteed no-op wherever it mattered.
    const runId = 'run-rethrow-evict';
    await store.setRun(DEFAULT_QUEUE_ID, {
      id: runId,
      taskId: 'task-rethrow-evict',
      featureId: 'task-rethrow-evict',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      status: 'running',
      currentPhase: 'plan',
      currentIteration: 0,
      pipeline: {
        id: 'pipe-1',
        name: 'Pipe',
        phases: [{ id: 'plan', title: 'Plan', runner: 'claude', effort: 'normal' }]
      },
      phasesCompleted: [],
      pendingRetry: false,
      delayedRetryCount: 0,
      manualPauseAt: null,
      manualPauseCause: null,
      phaseBreakpoints: [],
      phaseOverrides: [],
      resumeTargetPhaseId: null
    } as any,
      unfencedCommit('test-fixture')
    );

    // Not a RequiredEvidenceUnavailableError and evidence is available, so the
    // catch rethrows rather than fail-closing.
    phaseRunnerMock.run.mockRejectedValueOnce(new Error('adapter exploded'));

    await expect(
      driver.drive(store.getRun(DEFAULT_QUEUE_ID)!, 'rethrow mid-loop')
    ).rejects.toThrow('adapter exploded');

    expect(phaseRunnerMock.evictStagnationTracker).toHaveBeenCalledWith(runId);
    // The phase this Run was on never reached a decision, so nothing named it —
    // and nothing needed to. A `phaseId` here would be a claim about which phase
    // leaked; the absence of one is the claim that no phase can.
    expect(phaseRunnerMock.evictStagnationTracker.mock.calls).toEqual([[runId]]);
  });

  it("evicts the aborted phase's stagnation tracker when an override restarts it (194)", async () => {
    // The override-abort branch `continue`s the loop without producing a
    // PostPhaseDecision, so it reached none of the decision-mediated eviction
    // sites. The invocation was killed mid-flight — its iteration was never
    // compared — and the restarted phase's first comparison would resume the
    // count across an interruption the operator caused.
    const runId = 'run-override-abort-evict';
    await store.setRun(DEFAULT_QUEUE_ID, {
      id: runId,
      taskId: 'task-override-abort',
      featureId: 'task-override-abort',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      status: 'running',
      currentPhase: 'plan',
      currentIteration: 0,
      pipeline: {
        id: 'pipe-1',
        name: 'Pipe',
        phases: [
          { id: 'plan', title: 'Plan', runner: 'claude', effort: 'normal' },
          { id: 'implement', title: 'Implement', runner: 'claude', effort: 'normal' }
        ]
      },
      phasesCompleted: [],
      pendingRetry: false,
      delayedRetryCount: 0,
      manualPauseAt: null,
      manualPauseCause: null,
      phaseBreakpoints: [],
      phaseOverrides: [],
      resumeTargetPhaseId: null
    } as any,
      unfencedCommit('test-fixture')
    );

    // The key is consumed on the first hit, so 'plan' restarts exactly once.
    driver.noteActivePhaseOverrideAbort(runId, 'plan');
    phaseRunnerMock.run.mockResolvedValue({
      result: { kind: 'clean', auditEntry: null },
      outcome: 'clean',
      terminationReason: 'token',
      stdoutSummary: '',
      stderrSummary: '',
      exitCode: 0,
      warnings: [],
      auditEntryId: null
    } as PhaseRunOutput);

    await expect(
      driver.drive(store.getRun(DEFAULT_QUEUE_ID)!, 'override abort restart')
    ).resolves.toBeUndefined();

    // Twice for 'plan': once for the aborted invocation, once when the restarted
    // one advanced. One call is what this path produced before the fix, and a
    // bare `toHaveBeenCalledWith` could not tell the two apart.
    const planEvictions = phaseRunnerMock.evictStagnationTracker.mock.calls.filter(
      (call: unknown[]) => call[1] === 'plan'
    );
    expect(planEvictions).toHaveLength(2);
    expect(phaseRunnerMock.run).toHaveBeenCalledTimes(3);
  });
});
