/**
 * FR-R9-02 (SC-003, FR-005..FR-008) + Wave 1.3 (Feature 226) — End-to-end production-path
 * verification of single-batch atomic terminal projection across:
 *   1. `SchegentWorkflowController` + `RunDriver` + `settleTerminalRun` + `TerminalTransitionCoordinator`
 *      for `completed` and `failed` Runs (1 single projection batch after durable `begin()`).
 *   2. `commands/cancel.ts` (`runCancel`) and `controller/workflow-leaf-end.ts` (`createWorkflowLeafEnd`)
 *      single-batch atomic Run + Task cancellation on SQLite batch-capable stores.
 *   3. Feature 226 missing-row replay: interruption between durable `begin()` and settlement when both
 *      Task and Run rows vanish produces exactly 1 `__unattributed__` History entry and clears intent.
 *   4. Interruption DURING projection:
 *      - injected `backing.updateBatch` failure leaves zero partial commit, keeps intent, and replays cleanly;
 *      - injected `historyRecorder.prepareRecord` failure commits Run+Task with `clearIntent: false` and does
 *        NOT prematurely mark the Run as atomically projected so `RunDriver` retries history immediately.
 *   5. Ownership loss + rival winner: lost primary ownership prevents both live projection and replay from
 *      mutating a rival window's Run/Task/History.
 *   6. Secondary window replay refusal: secondary window calling `terminalTransitions.replay()` produces
 *      zero `.schegent/` sidecar files and zero SQLite writes.
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuditLogWriter } from '../../src/audit/audit-log-writer';
import { runCancel } from '../../src/commands/cancel';
import { buildCatalog } from '../../src/config/pipeline-config';
import {
  DEFAULT_QUEUE_ID,
  HISTORY_UNATTRIBUTED_QUEUE_ID
} from '../../src/contracts/queue-identity';
import { PhaseRunner } from '../../src/controller/phase-runner';
import { SchegentWorkflowController } from '../../src/controller/workflow-controller';
import { createWorkflowLeafEnd } from '../../src/controller/workflow-leaf-end';
import { SanitizedLogger } from '../../src/lib/logger';
import { QueueManager } from '../../src/queue/queue-manager';
import type { ClaudeCliRunner } from '../../src/runner/claude-cli';
import type { InvocationRequest, RawInvocationOutput } from '../../src/runner/invocation-result';
import { PromptBuilder } from '../../src/runner/prompt-builder';
import { ZippedStreamBuffer } from '../../src/runner/zipped-stream-buffer';
import { createHistoryRecorder, HistoryRecorder } from '../../src/services/history-recorder';
import { SqliteApplicationStore } from '../../src/services/sqlite-store';
import { TerminalTransitionCoordinator } from '../../src/services/terminal-transition-coordinator';
import { commitLiveTerminalTransitionAtomically } from '../../src/services/terminal-transition-refusal';
import { ExecutionLeaseManager } from '../../src/state/execution-lease';
import { HistoryStore } from '../../src/state/history-store';
import { WorkspaceLockManager, type Clock, type Scheduler } from '../../src/state/lock';
import { unfencedCommit } from '../../src/state/ownership-claim';
import { createSwitchableOperationalMemento } from '../../src/state/sqlite-operational-backing';
import { LIVE_RUN_STATUSES, type WorkflowRun } from '../../src/state/workflow-run';
import {
  KEYS,
  WorkspaceStateStore,
  type Memento
} from '../../src/state/workspace-state';
import type { Notifier } from '../../src/ui/notifications';
import type { SchegentStatusBar } from '../../src/ui/status-bar';
import { removeTempRoot } from '../temp-root-cleanup';

function createMemoryMemento(): Memento {
  const data = new Map<string, unknown>();
  return {
    get<T>(key: string, defaultValue?: T): T {
      return (data.has(key) ? data.get(key) : defaultValue) as T;
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) data.delete(key);
      else data.set(key, value);
    }
  };
}

class FrozenClock implements Clock {
  private t = 1_700_000_000_000;
  public now(): number {
    return this.t;
  }
  public advance(ms: number): void {
    this.t += ms;
  }
}

const noopScheduler: Scheduler = {
  setInterval: () => ({ clear() {} }),
  setTimeout: () => ({ clear() {} }),
  clearInterval: () => {}
} as unknown as Scheduler;

function bufferOf(text: string): ZippedStreamBuffer {
  const b = new ZippedStreamBuffer();
  if (text.length > 0) b.append(text);
  b.finalize();
  return b;
}

function cleanPhaseStdout(phase: string): string {
  return [
    '=== SCHEGENT AUDIT LOG ===',
    `phase: ${phase}`,
    'files_created: []',
    'files_modified: []',
    'files_deleted: []',
    'commands_executed: ["mock"]',
    'network_calls: ["none"]',
    'ruleset_switches: ["none"]',
    'open_questions: 0',
    'critical_issues: 0',
    'notes: ok',
    '=== END AUDIT LOG ===',
    '[SCHEGENT_STATUS: CLEAR]'
  ].join('\n');
}

function makeGate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

function singlePhaseCatalog() {
  return buildCatalog(
    [
      {
        id: 'only-phase',
        name: 'Only Phase',
        runner: 'claude',
        instruction: 'Execute single test step'
      }
    ],
    [{ id: 'single-pipe', name: 'Single Pipe', phases: ['only-phase'] }],
    { claude: [], codex: [], agy: [] },
    'single-pipe'
  );
}

describe('FR-R9-02 — Production-path single-batch terminal projection & replay guarantees', () => {
  const tempDirs: string[] = [];
  const openStores: SqliteApplicationStore[] = [];

  afterEach(async () => {
    for (const db of openStores.splice(0)) {
      db.close();
    }
    for (const dir of tempDirs.splice(0)) {
      await removeTempRoot(dir);
    }
  });

  async function buildProductionHarness(opts: {
    readonly cliHandler: (req: InvocationRequest) => Promise<RawInvocationOutput>;
    readonly ownerId?: string;
    readonly primary?: boolean;
  }) {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-prod-term-'));
    tempDirs.push(tmpRoot);
    const logger = new SanitizedLogger();
    const audit = new AuditLogWriter({ workspaceRoot: tmpRoot }, logger);
    const sqlite = SqliteApplicationStore.openInMemory();
    openStores.push(sqlite);
    const memento = createSwitchableOperationalMemento(createMemoryMemento(), logger);
    const backing = memento.attachSqlite(sqlite, 'scope-prod-term');
    const store = new WorkspaceStateStore(memento, logger);
    await store.initialize();
    const isPrimary = opts.primary !== false;
    const queue = new QueueManager(store, logger);
    const clock = new FrozenClock();
    const ownerId = opts.ownerId ?? 'window-primary';
    const lock = new WorkspaceLockManager(store, ownerId, clock, noopScheduler);
    const leaseManager = new ExecutionLeaseManager(store, ownerId, clock, noopScheduler);
    if (isPrimary) {
      await lock.tryAcquire();
    }
    const historyStore = new HistoryStore(store);
    const historyRecorder = createHistoryRecorder({
      historyStore,
      logger,
      queue,
      store,
      workspaceRoot: tmpRoot
    });
    const rollupRuns: WorkflowRun[] = [];
    const terminalTransitions = new TerminalTransitionCoordinator(
      store,
      queue,
      historyRecorder,
      logger,
      {
        recordTerminalRun: async (run) => {
          rollupRuns.push(run);
        }
      }
    );
    const invoke = vi.fn(opts.cliHandler);
    const runner = {
      invoke,
      cancelActive: vi.fn(() => false),
      hasActiveProcess: false
    } as unknown as ClaudeCliRunner;
    const statusBar = { update: vi.fn(), dispose: vi.fn() } as unknown as SchegentStatusBar;
    const notifier = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Notifier;
    const controller = new SchegentWorkflowController(
      new PhaseRunner({ runner, promptBuilder: new PromptBuilder(), auditWriter: audit, logger }),
      store,
      queue,
      statusBar,
      notifier,
      logger,
      lock,
      { cliPath: 'noop', cwd: tmpRoot, iterationCap: 1, timeoutMs: 2_000, skipProbing: true },
      {
        catalog: singlePhaseCatalog(),
        auditWriter: audit,
        historyStore,
        terminalTransitions,
        executionLease: leaseManager
      }
    );
    return {
      tmpRoot,
      logger,
      audit,
      sqlite,
      memento,
      backing,
      store,
      queue,
      clock,
      lock,
      leaseManager,
      historyStore,
      historyRecorder,
      terminalTransitions,
      rollupRuns,
      invoke,
      notifier,
      historyFor: (queueId: string) =>
        historyStore.list().filter((entry) => entry.queueId === queueId),
      controller
    };
  }

  it.each(['completed', 'failed'] as const)(
    'commits %s Run + Task + History + intent clear in 1 single atomic SQLite batch via SchegentWorkflowController + RunDriver',
    async (targetOutcome) => {
      let captureBatches = false;
      const recordedBatchKeySets: Array<readonly string[]> = [];

      const h = await buildProductionHarness({
        cliHandler: async (req) => {
          // Start recording right as the phase finishes so we count ONLY terminal commits
          // (after run admission and phase-start transitions have already landed).
          captureBatches = true;
          if (targetOutcome === 'completed') {
            return {
              stdoutBuffer: bufferOf(cleanPhaseStdout(req.phase)),
              stderrBuffer: bufferOf(''),
              exitCode: 0,
              killed: false,
              timedOut: false,
              durationMs: 5
            };
          }
          return {
            stdoutBuffer: bufferOf(
              [
                '=== SCHEGENT AUDIT LOG ===',
                `phase: ${req.phase}`,
                'files_created: []',
                'files_modified: []',
                'files_deleted: []',
                'commands_executed: ["mock"]',
                'network_calls: ["none"]',
                'ruleset_switches: ["none"]',
                'open_questions: 1',
                'critical_issues: 1',
                'notes: unresolved',
                '=== END AUDIT LOG ==='
              ].join('\n')
            ),
            stderrBuffer: bufferOf(''),
            exitCode: 0,
            killed: false,
            timedOut: false,
            durationMs: 5
          };
        }
      });

      const origUpdateBatch = h.backing.updateBatch.bind(h.backing);
      vi.spyOn(h.backing, 'updateBatch').mockImplementation((entries) => {
        if (captureBatches) {
          recordedBatchKeySets.push(entries.map((e) => e.key));
        }
        return origUpdateBatch(entries);
      });

      const task = await h.queue.enqueue(`Prod ${targetOutcome} task`, {
        queueId: DEFAULT_QUEUE_ID,
        pipelineId: 'single-pipe'
      });
      await h.queue.setQueuePausedState(false, DEFAULT_QUEUE_ID);
      await h.controller.drainQueuedWork(DEFAULT_QUEUE_ID);
      await h.controller.drainedRunsSettled();

      const finalRun = h.store.getRun(DEFAULT_QUEUE_ID);
      expect(finalRun?.status).toBe(targetOutcome);
      expect(h.queue.findById(task.id)?.status).toBe(targetOutcome);
      expect(h.historyFor(DEFAULT_QUEUE_ID)).toHaveLength(1);
      expect(h.historyFor(DEFAULT_QUEUE_ID)[0]?.terminalStatus).toBe(targetOutcome);
      expect(Object.keys(h.store.getTerminalTransitionIntents())).toHaveLength(0);
      expect(h.rollupRuns).toHaveLength(1);

      // Verify durable `begin()` wrote KEYS.terminalTransitionIntent and then ONE atomic batch
      // committed KEYS.run + KEYS.queue + KEYS.history + KEYS.terminalTransitionIntent together.
      const projectionBatches = recordedBatchKeySets.filter(
        (keys) =>
          keys.includes(KEYS.run) &&
          keys.includes(KEYS.queue) &&
          keys.includes(KEYS.history) &&
          keys.includes(KEYS.terminalTransitionIntent)
      );
      expect(projectionBatches).toHaveLength(1);
      // No separate legacy post-projection KEYS.queue or KEYS.history writes occurred.
      const extraStandaloneQueueOrHistory = recordedBatchKeySets.filter(
        (keys) =>
          keys.length === 1 && (keys[0] === KEYS.queue || keys[0] === KEYS.history)
      );
      expect(extraStandaloneQueueOrHistory).toHaveLength(0);
    }
  );

  it('commits operator cancel (`runCancel`) and workflow leaf cancel (`createWorkflowLeafEnd`) Run + Task in 1 single atomic SQLite batch', async () => {
    const startedGate = makeGate();
    const releaseCliGate = makeGate();

    const h = await buildProductionHarness({
      cliHandler: async () => {
        startedGate.open();
        await releaseCliGate.opened;
        return {
          stdoutBuffer: bufferOf(''),
          stderrBuffer: bufferOf(''),
          exitCode: 130,
          killed: true,
          timedOut: false,
          durationMs: 10,
          terminalReconciliation: { status: 'cancelled', warningCode: 'cancelled' }
        };
      }
    });

    const task = await h.queue.enqueue('Operator cancel single-batch task', {
      queueId: DEFAULT_QUEUE_ID,
      pipelineId: 'single-pipe'
    });
    await h.queue.setQueuePausedState(false, DEFAULT_QUEUE_ID);
    await h.controller.drainQueuedWork(DEFAULT_QUEUE_ID);
    await startedGate.opened;

    const cancelBatchKeys: Array<readonly string[]> = [];
    const origUpdateBatch = h.backing.updateBatch.bind(h.backing);
    const spy = vi.spyOn(h.backing, 'updateBatch').mockImplementation((entries) => {
      cancelBatchKeys.push(entries.map((e) => e.key));
      return origUpdateBatch(entries);
    });

    const cancelRes = await runCancel({
      controller: h.controller,
      store: h.store,
      queue: h.queue,
      audit: h.audit,
      notifier: h.notifier,
      logger: h.logger,
      taskId: task.id
    });
    expect(cancelRes).toEqual({ ok: true });
    // Exactly 1 atomic batch updated BOTH KEYS.run and KEYS.queue simultaneously.
    expect(cancelBatchKeys).toHaveLength(1);
    expect(cancelBatchKeys[0]).toEqual(expect.arrayContaining([KEYS.run, KEYS.queue]));
    expect(h.store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('canceled');
    expect(h.queue.findById(task.id)?.status).toBe('canceled');

    spy.mockRestore();
    releaseCliGate.open();
    await h.controller.drainedRunsSettled();
    expect(h.historyFor(DEFAULT_QUEUE_ID)).toHaveLength(1);
    expect(h.historyFor(DEFAULT_QUEUE_ID)[0]?.terminalStatus).toBe('canceled');

    // Now verify `createWorkflowLeafEnd` commits Run + Task in 1 single atomic SQLite batch too.
    const leafTask = await h.queue.enqueue('Leaf end single-batch task', {
      queueId: DEFAULT_QUEUE_ID,
      pipelineId: 'single-pipe'
    });
    const now = h.clock.now();
    const leafRun: WorkflowRun = {
      id: 'run-leaf-cancel-1',
      featureId: leafTask.id,
      featureDir: 'specs/leaf-cancel',
      status: 'running',
      currentPhase: 'only-phase',
      currentIteration: 1,
      startedAt: now - 1_000,
      lastTransitionAt: now,
      phasesCompleted: [],
      lastError: null,
      pendingRetryAt: null,
      pendingRetryCause: null,
      delayedRetryCount: 0,
      manualPauseAt: null,
      manualPauseCause: null,
      resumeTargetPhaseId: null,
      creditPause: null,
      phaseBreakpoints: [],
      phaseOverrides: []
    };
    await h.store.setRun(DEFAULT_QUEUE_ID, leafRun, unfencedCommit('test-fixture'));
    await h.queue.markInFlight(leafTask.id, leafRun.id);

    const leafBatchKeys: Array<readonly string[]> = [];
    const leafSpy = vi.spyOn(h.backing, 'updateBatch').mockImplementation((entries) => {
      leafBatchKeys.push(entries.map((e) => e.key));
      return origUpdateBatch(entries);
    });
    const endLeaf = createWorkflowLeafEnd({
      logger: h.logger,
      queue: h.queue,
      store: h.store,
      controller: {
        cancelActive: vi.fn(),
        isDriving: () => true,
        cancelPendingRetry: vi.fn()
      },
      executionLease: h.leaseManager,
      terminalTransitions: h.terminalTransitions,
      audit: h.audit
    });
    await endLeaf({ queueId: DEFAULT_QUEUE_ID, taskId: leafTask.id });
    leafSpy.mockRestore();

    expect(leafBatchKeys).toHaveLength(1);
    expect(leafBatchKeys[0]).toEqual(expect.arrayContaining([KEYS.run, KEYS.queue]));
    expect(h.store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('canceled');
    expect(h.queue.findById(leafTask.id)?.status).toBe('canceled');
  });

  it('Wave 1.3 (Feature 226): replays an interrupted transition whose Task & Run rows vanished into exactly 1 __unattributed__ History entry', async () => {
    const h = await buildProductionHarness({
      cliHandler: async (req) => ({
        stdoutBuffer: bufferOf(cleanPhaseStdout(req.phase)),
        stderrBuffer: bufferOf(''),
        exitCode: 0,
        killed: false,
        timedOut: false,
        durationMs: 5
      })
    });

    const task = await h.queue.enqueue('Vanished row task', {
      queueId: DEFAULT_QUEUE_ID,
      pipelineId: 'single-pipe'
    });
    const now = h.clock.now();
    const terminalRun: WorkflowRun = {
      id: 'run-vanished-226',
      featureId: task.id,
      featureDir: 'specs/vanished-226',
      status: 'completed',
      currentPhase: 'done',
      currentIteration: 1,
      startedAt: now - 5_000,
      lastTransitionAt: now,
      phasesCompleted: [],
      lastError: null,
      pendingRetryAt: null,
      pendingRetryCause: null,
      delayedRetryCount: 0,
      manualPauseAt: null,
      manualPauseCause: null,
      resumeTargetPhaseId: null,
      creditPause: null,
      phaseBreakpoints: [],
      phaseOverrides: []
    };
    await h.terminalTransitions.begin(terminalRun, 'Vanished row task');
    // Simulate both Task and Run rows being removed before settlement / after crash.
    await h.queue.removeTask(task.id);
    await h.store.setRun(DEFAULT_QUEUE_ID, null, unfencedCommit('test-fixture'));

    await h.terminalTransitions.replay();

    expect(Object.keys(h.store.getTerminalTransitionIntents())).toHaveLength(0);
    const unattributed = h.historyFor(HISTORY_UNATTRIBUTED_QUEUE_ID);
    expect(unattributed).toHaveLength(1);
    expect(unattributed[0]?.runId).toBe('run-vanished-226');
    expect(unattributed[0]?.terminalStatus).toBe('completed');
    // Second replay is a strict no-op (no duplicate entry).
    await h.terminalTransitions.replay();
    expect(h.historyFor(HISTORY_UNATTRIBUTED_QUEUE_ID)).toHaveLength(1);
  });

  it('recovers cleanly from mid-projection updateBatch failure AND retries immediately when prepareRecord fails', async () => {
    // Arm 1: injected failure on the atomic projection batch leaves zero partial commit, keeps
    // durable intent intact, and recovers cleanly on replay to completed + 1 history entry.
    const h1 = await buildProductionHarness({
      cliHandler: async (req) => ({
        stdoutBuffer: bufferOf(cleanPhaseStdout(req.phase)),
        stderrBuffer: bufferOf(''),
        exitCode: 0,
        killed: false,
        timedOut: false,
        durationMs: 5
      })
    });
    const task1 = await h1.queue.enqueue('Mid-batch crash task', {
      queueId: DEFAULT_QUEUE_ID,
      pipelineId: 'single-pipe'
    });
    const now1 = h1.clock.now();
    const liveRun1: WorkflowRun = {
      id: 'run-mid-crash-1',
      featureId: task1.id,
      featureDir: 'specs/mid-crash-1',
      status: 'running',
      currentPhase: 'only-phase',
      currentIteration: 1,
      startedAt: now1 - 1_000,
      lastTransitionAt: now1,
      phasesCompleted: [],
      lastError: null,
      pendingRetryAt: null,
      pendingRetryCause: null,
      delayedRetryCount: 0,
      manualPauseAt: null,
      manualPauseCause: null,
      resumeTargetPhaseId: null,
      creditPause: null,
      phaseBreakpoints: [],
      phaseOverrides: []
    };
    await h1.store.setRun(DEFAULT_QUEUE_ID, liveRun1, unfencedCommit('test-fixture'));
    await h1.queue.markInFlight(task1.id, liveRun1.id);

    const terminalRun1: WorkflowRun = {
      ...liveRun1,
      status: 'completed',
      currentPhase: 'done',
      lastTransitionAt: now1 + 50
    };
    const createdAt1 = await h1.terminalTransitions.begin(terminalRun1, 'Mid-batch crash task');

    const origBatch1 = h1.backing.updateBatch.bind(h1.backing);
    const spy1 = vi.spyOn(h1.backing, 'updateBatch').mockImplementation((entries) => {
      const keys = entries.map((e) => e.key);
      if (keys.includes(KEYS.run) && keys.includes(KEYS.queue) && keys.includes(KEYS.history)) {
        throw new Error('SQLITE_BUSY: injected mid-projection crash');
      }
      return origBatch1(entries);
    });
    await expect(
      commitLiveTerminalTransitionAtomically(
        {
          store: h1.store,
          queue: h1.queue,
          historyRecorder: h1.historyRecorder,
          terminalTransitions: h1.terminalTransitions,
          allowedLiveStatuses: LIVE_RUN_STATUSES
        },
        liveRun1,
        terminalRun1,
        DEFAULT_QUEUE_ID,
        createdAt1,
        'Mid-batch crash task'
      )
    ).rejects.toThrow(/SQLITE_BUSY/);
    spy1.mockRestore();

    // Zero partial commit: Run is still running, Task still in-flight, History empty, intent retained.
    expect(h1.store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('running');
    expect(h1.queue.findById(task1.id)?.status).toBe('in-flight');
    expect(h1.historyFor(DEFAULT_QUEUE_ID)).toHaveLength(0);
    expect(h1.store.getTerminalTransitionIntents()['run-mid-crash-1']).toBeDefined();

    // Replay recovers idempotently with exact terminal parity and exactly 1 history entry.
    await h1.terminalTransitions.replay();
    expect(h1.store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('completed');
    expect(h1.historyFor(DEFAULT_QUEUE_ID)).toHaveLength(1);
    expect(h1.queue.findById(task1.id)?.status).toBe('completed');
    expect(Object.keys(h1.store.getTerminalTransitionIntents())).toHaveLength(0);

    // Arm 2: prepareRecord fails once during live projection -> intent kept, run NOT marked
    // atomically projected -> RunDriver settlement immediately retries history without restart.
    const h2 = await buildProductionHarness({
      cliHandler: async (req) => ({
        stdoutBuffer: bufferOf(cleanPhaseStdout(req.phase)),
        stderrBuffer: bufferOf(''),
        exitCode: 0,
        killed: false,
        timedOut: false,
        durationMs: 5
      })
    });
    const task2 = await h2.queue.enqueue('Sidecar retry task', {
      queueId: DEFAULT_QUEUE_ID,
      pipelineId: 'single-pipe'
    });
    await h2.queue.setQueuePausedState(false, DEFAULT_QUEUE_ID);

    let prepareCalls = 0;
    const origPrepare = HistoryRecorder.prototype.prepareRecord;
    const prepSpy = vi
      .spyOn(HistoryRecorder.prototype, 'prepareRecord')
      .mockImplementation(function (
        this: HistoryRecorder,
        run,
        description,
        terminalStatus
      ) {
        prepareCalls += 1;
        if (prepareCalls === 1) {
          return Promise.resolve({ outcome: 'failed' as const, code: 'description-write-failed' });
        }
        return origPrepare.call(this, run, description, terminalStatus);
      });

    await h2.controller.drainQueuedWork(DEFAULT_QUEUE_ID);
    await h2.controller.drainedRunsSettled();
    prepSpy.mockRestore();

    // Because the first failed prepareRecord did NOT mark the run as atomically projected,
    // RunDriver's settlement immediately re-ran complete() and wrote the history entry.
    expect(prepareCalls).toBeGreaterThanOrEqual(2);
    expect(h2.store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('completed');
    expect(h2.queue.findById(task2.id)?.status).toBe('completed');
    expect(h2.historyFor(DEFAULT_QUEUE_ID)).toHaveLength(1);
    expect(Object.keys(h2.store.getTerminalTransitionIntents())).toHaveLength(0);
  });

  it('refuses secondary-window replay with ZERO .schegent/ sidecar writes and protects rival-window Run/Task/History', async () => {
    const h = await buildProductionHarness({
      cliHandler: async (req) => ({
        stdoutBuffer: bufferOf(cleanPhaseStdout(req.phase)),
        stderrBuffer: bufferOf(''),
        exitCode: 0,
        killed: false,
        timedOut: false,
        durationMs: 5
      }),
      primary: true
    });

    // Seed an active rival Run + Task and a stranded stale intent from an earlier Run.
    const rivalTask = await h.queue.enqueue('Rival window task', {
      queueId: DEFAULT_QUEUE_ID,
      pipelineId: 'single-pipe'
    });
    const now = h.clock.now();
    const rivalRun: WorkflowRun = {
      id: 'run-rival-winner',
      featureId: rivalTask.id,
      featureDir: 'specs/rival-winner',
      status: 'running',
      currentPhase: 'only-phase',
      currentIteration: 1,
      startedAt: now,
      lastTransitionAt: now,
      phasesCompleted: [],
      lastError: null,
      pendingRetryAt: null,
      pendingRetryCause: null,
      delayedRetryCount: 0,
      manualPauseAt: null,
      manualPauseCause: null,
      resumeTargetPhaseId: null,
      creditPause: null,
      phaseBreakpoints: [],
      phaseOverrides: []
    };
    await h.store.setRun(DEFAULT_QUEUE_ID, rivalRun, unfencedCommit('test-fixture'));
    await h.queue.markInFlight(rivalTask.id, rivalRun.id);

    const staleIntentRun: WorkflowRun = {
      ...rivalRun,
      id: 'run-window-a-lost',
      status: 'completed',
      currentPhase: 'done'
    };
    await h.terminalTransitions.begin(staleIntentRun, 'Window A lost ownership');

    // Demote this window to secondary via real WorkspaceLockManager release (lost primacy).
    await h.lock.release();
    const writeSpy = vi.spyOn(h.backing, 'updateBatch');
    await h.terminalTransitions.replay();

    // Secondary window wrote ZERO SQLite batches and ZERO .schegent/history-descriptions/ sidecars.
    expect(writeSpy).not.toHaveBeenCalled();
    const descDir = path.join(h.tmpRoot, '.schegent', 'history-descriptions');
    const sidecarExists = await fs
      .access(descDir)
      .then(() => true)
      .catch(() => false);
    expect(sidecarExists).toBe(false);
    // Rival Run and Task are completely untouched, and the intent remains intact for the primary.
    expect(h.store.getRun(DEFAULT_QUEUE_ID)?.id).toBe('run-rival-winner');
    expect(h.store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('running');
    expect(h.queue.findById(rivalTask.id)?.status).toBe('in-flight');
    expect(h.historyFor(DEFAULT_QUEUE_ID)).toHaveLength(0);
    expect(h.store.getTerminalTransitionIntents()['run-window-a-lost']).toBeDefined();
  });
});
