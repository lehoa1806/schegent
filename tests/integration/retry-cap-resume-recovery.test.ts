// Feature 030 BUG-001 T057 (SC-009) — integration test covering the full
// BUG-001 reproduction sequence end-to-end.
//
// Pre-fix sequence (deadlock):
//   1. retry-handler pauses via legacy `setPaused(true, 'retry-cap-exhausted:<runId>')`.
//      Legacy `QueueState.paused = true`; registry stays `'active'`.
//   2. AutoDrainCoordinator.drainIfIdle returns at the `queueState.paused` guard.
//      Newly enqueued tasks accumulate but never dispatch.
//   3. Webview snapshot projects `paused: true` → operator sees Resume Queue.
//   4. Operator clicks Resume → `setQueuePausedState(false, undefined, null)`
//      → registry check sees `'active'` → returns `{ ok: false, reason: 'not-paused' }`.
//   5. `logMutation` emits WARN. Legacy boolean is untouched. Queue stays stuck.
//
// Post-fix (this test):
//   - The retry-handler call site goes through `setQueuePausedState(true, ...,
//     'retry-cap')`. Both surfaces (registry + legacy boolean) update atomically.
//   - The operator Resume succeeds (registry is now `'manually-paused'`).
//   - The operator's Start now promotes the next pending task.
//   - No `WARN queue-manager.resume failed` line is emitted.
//
// The test exercises QueueManager, WorkspaceStateStore, and AutoDrainCoordinator
// directly. The retry-handler call path is simulated by invoking
// `setQueuePausedState` with the same arguments the retry-handler now passes
// (verified by `tests/unit/controller/retry-handler.test.ts`). This isolates
// the BUG-001 surface from the broader controller graph.
//
// THE LAST STEP USED TO BE SIMULATED TOO, AND THAT WAS THE PROBLEM (lifecycle
// round-check of 2026-08-30, T1612). It read:
//
//     const q = store.getQueue(DEFAULT_QUEUE_ID);
//     await store.setQueue({ ...q, queueLifecycle: 'active-empty' });
//     await coordinator.drainIfIdle();
//
// under a comment saying it was "simulating" `CMD_START_QUEUE`. Three things
// were wrong with it, and the third is why this test is named in that
// round-check's write-up:
//
//   1. No product path writes that. Operator Start-now goes through
//      `GuardedRunService.applyStartQueueIntent`, which writes `'running'`.
//   2. `active-empty` on a queue holding a pending task is not a state the
//      product can hold at all — `refreshUnheldLifecycle` derives `'running'`
//      whenever work remains. The test asserted a promotion out of a state that
//      cannot occur.
//   3. **A test that supplies the missing step itself cannot observe that the
//      step is missing.** The round-check's finding A was exactly a resurrection
//      path with no drain trigger, and this file's hand-mutation is the shape
//      that let it stay invisible to integration coverage.
//
// It now drives `runStartQueueCommand` with the `startIntent` the sidebar sends.
// Wiring a `GuardedRunService` to do it does not disturb what this file proves
// about BUG-001: the service is constructed for the final step only, and every
// pause/resume assertion above still runs against `QueueManager` directly.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { QUEUE_A, cleanOutput, drainUntil, fatalOutput, initGitRepo, makeHarness, removeWorkspace } from './concurrent-run-harness';
import { QueueManager } from '../../src/queue/queue-manager';
import { WorkspaceStateStore } from '../../src/state/workspace-state';
import { AutoDrainCoordinator } from '../../src/services/auto-drain-coordinator';
import { GuardedRunService } from '../../src/services/guarded-run-service';
import { runStartQueueCommand } from '../../src/commands/start-queue';
import { SanitizedLogger, type LogSink } from '../../src/lib/logger';
import { DEFAULT_QUEUE_ID } from '../../src/contracts/queue-identity';
import { DELAYED_RETRY_CAP } from '../../src/contracts/retry-bounds';
import { resumeAdmissionPatch } from '../../src/controller/resume-pause-fields';
import { unfencedCommit } from '../../src/state/ownership-claim';
import type { WorkflowRun } from '../../src/state/workflow-run';
import { resumePausedQueueExecution } from '../../src/commands/resume-queue-execution';
import type { AuditEntry } from '../../src/audit/audit-entry';
import type { AuditLogWriter } from '../../src/audit/audit-log-writer';
import type { SchegentWorkflowController } from '../../src/controller/workflow-controller';
import type { WorkspaceLockManager } from '../../src/state/lock';
import { FakeMemento } from '../fixtures/state/ownership-harness';

class CapturingSink implements LogSink {
  public readonly lines: string[] = [];
  appendLine(line: string): void {
    this.lines.push(line);
  }
}

const FAKE_RUN_ID = 'run-7fff';

describe('Feature 030 BUG-001 T057 (SC-009) — retry-cap-exhausted → operator-Resume recovery', () => {
  let store: WorkspaceStateStore;
  let queue: QueueManager;
  let sink: CapturingSink;
  let logger: SanitizedLogger;
  let promotedTasks: string[];
  let coordinator: AutoDrainCoordinator;
  let auditEvents: AuditEntry[];
  let guardedRunService: GuardedRunService;

  beforeEach(async () => {
    store = new WorkspaceStateStore(new FakeMemento());
    await store.initialize();
    sink = new CapturingSink();
    logger = new SanitizedLogger([sink]);
    queue = new QueueManager(store, logger);
    promotedTasks = [];
    // Stand in for the controller; record which feature gets promoted to
    // assert the auto-drain coordinator unblocks after Resume.
    // Feature 093 (T049a) — the drain awaits admission, not completion; the
    // double records the promotion and hands back an already-resolved drive.
    const fakeController = {
      admitNew: async (req: { id: string }) => {
        promotedTasks.push(req.id);
        return { completed: Promise.resolve() };
      },
      // Feature 093 (T082) — the execution-capacity gate reads the sessions the
      // window owns. Nothing here ever reaches a terminal transition, so every
      // promotion is still live and the count is the promotion count.
      get liveRunCount(): number {
        return promotedTasks.length;
      },
      // FR-R4-F02 (TA4) — drain step 4 asks whether the queue already holds a session. None of
      // these promotions has one before it starts.
      holdsSession: () => false
    };
    // Feature 092 (T051) — the drain's exclusion step is the per-queue
    // execution lease, not the workspace lock. Always granted here; this test
    // is about the pause/resume dual-write, not about contention.
    const fakeLease = {
      tryAcquire: async () => ({ acquired: true as const, ownerId: 'w-test' }),
      release: async () => undefined
    };
    coordinator = new AutoDrainCoordinator({
      store,
      queue,
      executionLease: fakeLease as never,
      controller: fakeController as never,
      failurePolicyDefault: { resolve: () => 'halt-on-failure' }
    });

    // T1612 — the seam that owns operator Start-now. Only the final step of the
    // first test uses it; nothing above touches it, which is what keeps the
    // BUG-001 assertions unchanged.
    //
    // `lock` and `controller` are cast rather than built: `applyStartQueueIntent`
    // reaches neither on any branch — it writes through `store` and emits through
    // `audit` — and standing up a real lock manager here would add a filesystem
    // dependency to a test about a memento. The audit double is real, though,
    // because the transition this file now drives is an audited one and asserting
    // the event is how it proves it went through the seam rather than around it.
    auditEvents = [];
    guardedRunService = new GuardedRunService({
      isWorkspaceTrusted: () => true,
      lock: null as unknown as WorkspaceLockManager,
      queue,
      controller: null as unknown as SchegentWorkflowController,
      logger,
      audit: {
        append: async (entry: AuditEntry) => {
          auditEvents.push(entry);
        }
      } as unknown as AuditLogWriter,
      store
    });
  });

  it('atomic dual-write keeps both surfaces in agreement after a retry-cap-exhausted pause', async () => {
    // Seed one pending task on the unified queue.
    const pending = await queue.enqueue('next pending task');

    // Simulate the retry-handler call site (post-T054):
    //   await this.deps.queue.setQueuePausedState(
    //     true, undefined, `retry-cap-exhausted:${persisted.id}`, 'retry-cap'
    //   );
    const pauseResult = await queue.setQueuePausedState(
      true,
      undefined,
      `retry-cap-exhausted:${FAKE_RUN_ID}`,
      'retry-cap'
    );
    expect(pauseResult.ok).toBe(true);

    // FR-020/FR-023: both state surfaces must be in agreement.
    const legacyAfterPause = store.getQueue(DEFAULT_QUEUE_ID);
    const registryAfterPause = store.getProjectedQueueRegistry();
    const entryAfterPause = registryAfterPause.entries.find(
      (e) => e.id === DEFAULT_QUEUE_ID
    );
    expect(legacyAfterPause.queueLifecycle === 'operator-paused').toBe(true);
    expect(legacyAfterPause.pausedReason).toBe(`retry-cap-exhausted:${FAKE_RUN_ID}`);
    expect(entryAfterPause?.state).toBe('manually-paused');
    expect(entryAfterPause?.pauseSource).toBe('retry-cap');

    // While paused, a drain pass must short-circuit at the paused guard. The
    // pending task stays pending and is NOT promoted.
    await coordinator.drainIfIdle();
    expect(promotedTasks).toEqual([]);
    expect(queue.findById(pending.id)?.status).toBe('pending');

    // Operator dispatches CMD_RESUME_QUEUE → setQueuePausedState(false, ...)
    // post-fix should succeed because the registry is now manually-paused.
    const resumeResult = await queue.setQueuePausedState(
      false,
      undefined,
      null,
      'operator'
    );
    expect(resumeResult.ok).toBe(true);
    expect(resumeResult.queueId).toBe(DEFAULT_QUEUE_ID);

    // Both surfaces must clear in lockstep.
    const legacyAfterResume = store.getQueue(DEFAULT_QUEUE_ID);
    const registryAfterResume = store.getProjectedQueueRegistry();
    const entryAfterResume = registryAfterResume.entries.find(
      (e) => e.id === DEFAULT_QUEUE_ID
    );
    expect(legacyAfterResume.queueLifecycle === 'operator-paused').toBe(false);
    expect(legacyAfterResume.pausedReason).toBeNull();
    expect(entryAfterResume?.state).toBe('active');
    expect(entryAfterResume?.pauseSource).toBeNull();

    // Feature 065 (T010 / FR-003): after Resume, the queue lands in
    // `idle-pending` because there is pending work but no in-flight task.
    // The auto-drain coordinator MUST NOT auto-promote in `idle-pending`
    // (only the scheduler or an explicit operator CMD_START_QUEUE owns
    // that transition). Verify the gate fires.
    await coordinator.drainIfIdle();
    expect(promotedTasks).toEqual([]);
    expect(store.getQueue(DEFAULT_QUEUE_ID).queueLifecycle).toBe('idle-pending');
    // Now the operator presses Start now. This is the real command, with the
    // `startIntent` the sidebar sends and the production handler deciding both
    // the lifecycle transition and whether to drain after it. Nothing here
    // supplies the step under test.
    await runStartQueueCommand(
      {
        queueId: DEFAULT_QUEUE_ID,
        startIntent: { startMode: 'now', source: 'operator-restart' }
      },
      {
        guardedRunService,
        // The production `drainQueuedWork` is a one-line delegation to
        // `drainIfIdle` (`workflow-controller.ts`), and the coordinator below is
        // the real one — so the drain that runs is the product's, reached
        // through the product's decision about whether to run it.
        controller: { drainQueuedWork: (id?: string) => coordinator.drainIfIdle(id) },
        logger,
        startFailures: { get: () => null }
      }
    );
    expect(promotedTasks).toEqual([pending.id]);

    // The transition went through the audited seam, not around it. This is the
    // assertion the hand-mutation could not make: a bare `setQueue` leaves the
    // queue in the right state and no record that an operator decided it.
    expect(
      auditEvents.map((e) => e.eventType),
      'operator Start-now out of idle-pending must emit `idle-pending-exited`'
    ).toContain('idle-pending-exited');
    expect(store.getQueue(DEFAULT_QUEUE_ID).queueLifecycle).toBe('running');
    // The promotion is attributable to the command and not to the coordinator
    // being run again: the `drainIfIdle` twenty lines above, on the same queue
    // in the state the operator left it, promoted nothing. That pair is the
    // control — one drain over `idle-pending` promotes nothing, and the same
    // drain reached through Start-now promotes.

    // No `WARN queue-manager.resume failed` line should appear in the
    // syslog for this scenario — FR-022 downgrades idempotent rejections
    // to DEBUG (with noop: true) and the canonical Resume here is `ok`.
    const failedResumeLines = sink.lines.filter(
      (l) => l.includes('queue-manager.resume failed')
    );
    expect(
      failedResumeLines,
      `Unexpected WARN lines:\n${failedResumeLines.join('\n')}`
    ).toEqual([]);
  });

  it('idempotent operator-Resume on an already-resumed queue is a DEBUG noop, not a WARN', async () => {
    // FR-022 — race-condition double-click on Resume must not pollute
    // the operator log with WARN false-failure alarms.
    const firstResume = await queue.setQueuePausedState(false, undefined, null, 'operator');
    // The first call is a noop because the queue was never paused.
    expect(firstResume.ok).toBe(false);
    expect(firstResume.reason).toBe('not-paused');

    const warnLines = sink.lines.filter((l) => l.includes('queue-manager.resume failed'));
    expect(warnLines).toEqual([]);

    // A DEBUG line tagged `noop: true` is the expected severity for an
    // idempotent rejection.
    const debugLines = sink.lines.filter((l) => l.includes('queue-manager.resume noop'));
    expect(debugLines.length).toBeGreaterThan(0);
    expect(debugLines.some((l) => l.includes('"noop":true'))).toBe(true);
  });

  it('resolved canonical queueId is emitted in the structured payload (FR-023)', async () => {
    // The retry-handler omits `queueId` (it always targets `'default'`).
    // FR-023 mandates that `logMutation` resolves the caller-supplied
    // `null`/`undefined` to the canonical id before emitting structured
    // fields. The INFO line for a successful pause must contain
    // `"queueId":"default"` even though the caller passed `undefined`.
    const pauseResult = await queue.setQueuePausedState(
      true,
      undefined,
      `retry-cap-exhausted:${FAKE_RUN_ID}`,
      'retry-cap'
    );
    expect(pauseResult.ok).toBe(true);

    const pauseInfoLines = sink.lines.filter(
      (l) => l.includes('INFO') && l.includes('queue-manager.pause')
    );
    expect(pauseInfoLines.length).toBeGreaterThan(0);
    expect(pauseInfoLines.some((l) => l.includes(`"queueId":"${DEFAULT_QUEUE_ID}"`))).toBe(
      true
    );
  });
});

// FR-R4-F02 (spec 240, US1; contract U3 G11; FR-005, US1-6) — an operator's explicit retry of a
// failed Run still resets its retry count. The unattended resume must not, and a pin on this half is
// what keeps the other half honest: `resumeAdmissionPatch` writes no `delayedRetryCount` for an
// unattended wakeup, and writes `0` for a failed Run resumed without one. Driven through the real
// controller: the retry re-pends the Task preserving its run id, and the drain's step 7 resumes it.
describe('FR-R4-F02 (FR-005; pins) — an operator retry of a failed Run resets its retry count', () => {
  let tmpRoot: string;
  let h: Awaited<ReturnType<typeof makeHarness>>;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-retry-reset-'));
    await initGitRepo(tmpRoot);
    h = await makeHarness(tmpRoot, { concurrencyCap: 5 });
  });

  afterEach(async () => {
    await h.quiesce();
    await h.controller.drainedRunsSettled();
    await removeWorkspace(tmpRoot);
  });

  it('retry then drain step 7 resumes the Task\'s run id with the count back at zero', async () => {
    const admitted = await h.admit(QUEUE_A, 'a task that fails');
    h.script(() => fatalOutput());
    await h.runToTerminal(QUEUE_A, admitted.runId);
    // The Run is failed before its Task is: the driver keeps the failure record between the two
    // (spec 243, C6.1), and a retry needs the Task failed. Wait for the drive to finish.
    await admitted.completed;
    await h.store.updateRun(
      QUEUE_A,
      { runId: admitted.runId, allowedStatuses: ['failed'], label: 'resume', patch: () => ({ delayedRetryCount: 5 }) },
      h.store.runCommitClaim(QUEUE_A)
    );
    expect(h.store.getRun(QUEUE_A)?.status).toBe('failed');
    expect(h.store.getRun(QUEUE_A)?.delayedRetryCount).toBe(5);

    const retried = await h.queue.retry(admitted.feature.id);
    expect(retried.ok).toBe(true);
    await h.controller.drainQueuedWork(QUEUE_A);

    const run = h.store.getRun(QUEUE_A)!;
    expect(run.id, 'the same Run was resumed, not a fresh one').toBe(admitted.runId);
    expect(run.status).toBe('running');
    expect(run.delayedRetryCount).toBe(0);
  });

  it('239 BUG-002 (SC-011): CMD_RESUME_QUEUE / resumePausedQueueExecution resumes a retry-cap-paused Run cleanly', async () => {
    const admitted = await h.admit(QUEUE_A, 'retry-cap paused task');
    h.script(() => fatalOutput());
    await h.runToTerminal(QUEUE_A, admitted.runId);
    await admitted.completed;
    // Replace the terminal slot with a fresh retry-cap-paused Run matching RetryHandler.scheduleQueuePauseAndFail.
    const capRunId = `${admitted.runId}-cap`;
    await h.queue.markInFlight(admitted.feature.id, capRunId, true);
    const { failureCause: _dropped1, ...baseRun1 } = h.store.getRun(QUEUE_A)!;
    await h.store.setRun(
      QUEUE_A,
      {
        ...baseRun1,
        id: capRunId,
        status: 'paused',
        delayedRetryCount: DELAYED_RETRY_CAP,
        pendingRetryAt: null,
        pendingRetryCause: null,
        creditPause: null,
        manualPauseAt: Date.now(),
        manualPauseCause: 'queue-paused-mid-run'
      },
      h.store.runCommitClaim(QUEUE_A)
    );
    await h.queue.setQueuePausedState(true, QUEUE_A, `retry-cap-exhausted:${capRunId}`, 'retry-cap');
    await h.queue.pause(admitted.feature.id, 'phase-paused');

    const unpaused = await h.queue.setQueuePausedState(false, QUEUE_A, null, 'operator');
    expect(unpaused.ok).toBe(true);

    const outcome = await resumePausedQueueExecution(QUEUE_A, {
      store: h.store,
      guardedRunService: {
        applyStartQueueIntent: async () => ({ outcome: 'applied', lifecycleAfter: 'running' })
      },
      controller: h.controller,
      logger: h.logger
    });

    expect(outcome).toEqual({ action: 'resumed-run' });
    const run = h.store.getRun(QUEUE_A)!;
    expect(run.id).toBe(capRunId);
    expect(run.status).toBe('running');
    expect(run.delayedRetryCount).toBe(0);
  });

  it('192 BUG-001 (SC-008): retrying a retry-cap-paused task resumes its paused Run via AutoDrainCoordinator and drains queued work behind it', async () => {
    const admitted = await h.admit(QUEUE_A, 'retry-cap paused task');
    h.script(() => fatalOutput());
    await h.runToTerminal(QUEUE_A, admitted.runId);
    await admitted.completed;

    const capRunId = `${admitted.runId}-cap`;
    await h.queue.markInFlight(admitted.feature.id, capRunId, true);
    const { failureCause: _dropped2, ...baseRun2 } = h.store.getRun(QUEUE_A)!;
    await h.store.setRun(
      QUEUE_A,
      {
        ...baseRun2,
        id: capRunId,
        status: 'paused',
        delayedRetryCount: DELAYED_RETRY_CAP,
        pendingRetryAt: null,
        pendingRetryCause: null,
        creditPause: null,
        manualPauseAt: null,
        manualPauseCause: null
      },
      h.store.runCommitClaim(QUEUE_A)
    );
    await h.queue.pause(admitted.feature.id, 'phase-paused');
    const sibling = await h.queue.enqueue('queued sibling task', { queueId: QUEUE_A });

    // Re-queue the paused task through the real retry path (CMD_RETRY_QUEUE_ITEM → QueueManager.retry).
    const retried = await h.queue.retry(admitted.feature.id);
    expect(retried).toEqual({ ok: true });
    const retriedRow = h.queue.findById(admitted.feature.id);
    expect(retriedRow?.status).toBe('pending');
    expect(retriedRow?.runId).toBe(capRunId);
    expect(retriedRow?.pauseCause).toBeNull();

    // Let the resumed Run and then the sibling Run finish cleanly.
    h.script((ctx) => cleanOutput(ctx.phase));
    h.openGate();
    await h.controller.drainQueuedWork(QUEUE_A);
    await drainUntil(
      () => h.queue.findById(sibling.id)?.status === 'completed',
      () =>
        `sibling completed (lifecycle=${h.store.getQueue(QUEUE_A).queueLifecycle}, ` +
        `task1=${h.queue.findById(admitted.feature.id)?.status}, ` +
        `sibling=${h.queue.findById(sibling.id)?.status}, ` +
        `run=${h.store.getRun(QUEUE_A)?.id}:${h.store.getRun(QUEUE_A)?.status})`
    );
    await h.controller.drainedRunsSettled();

    // First task resumed capRunId (not a detached fresh run) and completed; sibling drained after it.
    expect(h.queue.findById(admitted.feature.id)?.status).toBe('completed');
    expect(h.queue.findById(admitted.feature.id)?.runId).toBe(capRunId);
    expect(h.queue.findById(sibling.id)?.status).toBe('completed');
    expect(h.store.getRun(QUEUE_A)?.featureId).toBe(sibling.id);
    expect(h.store.getRun(QUEUE_A)?.status).toBe('completed');
  });
});

describe('Round 10 M028 — configured retry cap (3) resets delayedRetryCount across operator resume routes, leaving unattended wakeups unchanged', () => {
  const pausedCappedRun = (featureId: string): WorkflowRun =>
    ({
      id: 'run-cap-3',
      featureId,
      featureDir: '',
      status: 'paused',
      currentPhase: 'specify',
      currentIteration: 1,
      startedAt: 1_000,
      lastTransitionAt: 1_000,
      phasesCompleted: [],
      lastError: null,
      delayedRetryCount: 3,
      pendingRetryAt: null,
      pendingRetryCause: null,
      manualPauseAt: 1_000,
      manualPauseCause: 'queue-paused-mid-run',
      phaseBreakpoints: [],
      phaseOverrides: [],
      resumeTargetPhaseId: null
    }) as unknown as WorkflowRun;

  it('resumeAdmissionPatch resets delayedRetryCount at configured cap 3 for operator resume and preserves it for unattended wakeup', () => {
    const run = pausedCappedRun('feat-cap-3');
    const fields = {
      pipeline: undefined,
      defaultRunnerKind: undefined,
      mutationPlan: undefined,
      envelope: undefined,
      gitApprovalReceipt: undefined
    };

    const operatorPatch = resumeAdmissionPatch(run, fields, undefined, 3);
    expect(operatorPatch.delayedRetryCount).toBe(0);

    const midBudgetPatch = resumeAdmissionPatch({ ...run, delayedRetryCount: 2 }, fields, undefined, 3);
    expect(midBudgetPatch.delayedRetryCount).toBeUndefined();

    const unattendedPatch = resumeAdmissionPatch(
      run,
      fields,
      { kind: 'delayed-retry' } as never,
      3
    );
    expect(unattendedPatch.delayedRetryCount).toBeUndefined();
  });

  it('QueueManager queue-resume resets delayedRetryCount to 0 when configured retry cap is 3', async () => {
    const store = new WorkspaceStateStore(new FakeMemento());
    await store.initialize();
    const queue = new QueueManager(store, new SanitizedLogger(), () => 3);
    const task = await queue.enqueue('cap-3 task');
    await queue.markInFlight(task.id, 'run-cap-3');
    await store.setRun(DEFAULT_QUEUE_ID, pausedCappedRun(task.id), unfencedCommit('test-fixture'));
    await queue.setQueuePausedState(true, DEFAULT_QUEUE_ID, 'retry-cap-exhausted:run-cap-3', 'retry-cap');

    const resumed = await queue.setQueuePausedState(false, DEFAULT_QUEUE_ID, null, 'operator');
    expect(resumed.ok).toBe(true);
    expect(store.getRun(DEFAULT_QUEUE_ID)?.delayedRetryCount).toBe(0);
  });
});

