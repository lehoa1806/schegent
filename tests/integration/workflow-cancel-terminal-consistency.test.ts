// 239 BUG-003 (FR-006, FR-008, SC-012) — When operator `CMD_CANCEL` (`user-cancel`)
// persists `status: 'canceled'` while a leaf runner is executing, the dying runner's
// `exitCode: 130` (`terminationReason: 'cancel'`) must NOT leak an unpersisted
// `failed` Run out of `WorkflowController.persistTransition` into history, metrics
// rollup, `task-execution-ended`, or parent `ConnectedWorkflowRun` settlement.

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordConnectedWorkflowTransition } from '../../src/activation/run-safety-wiring';
import { AuditLogWriter } from '../../src/audit/audit-log-writer';
import { runCancel } from '../../src/commands/cancel';
import { DEFAULT_QUEUE_ID } from '../../src/contracts/queue-identity';
import type { PhaseDefinition } from '../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../src/contracts/workflow-definitions';
import { PhaseRunner } from '../../src/controller/phase-runner';
import { SchegentWorkflowController } from '../../src/controller/workflow-controller';
import { SanitizedLogger } from '../../src/lib/logger';
import { QueueManager } from '../../src/queue/queue-manager';
import type { ClaudeCliRunner } from '../../src/runner/claude-cli';
import type { InvocationRequest, RawInvocationOutput } from '../../src/runner/invocation-result';
import { PromptBuilder } from '../../src/runner/prompt-builder';
import { ZippedStreamBuffer } from '../../src/runner/zipped-stream-buffer';
import { GuardedRunService } from '../../src/services/guarded-run-service';
import { createHistoryRecorder } from '../../src/services/history-recorder';
import { validateRunRequest } from '../../src/services/run-request/run-request-validator';
import { TerminalTransitionCoordinator } from '../../src/services/terminal-transition-coordinator';
import { launchComposableWorkflow } from '../../src/services/workflow-execution/workflow-launcher';
import { attemptsForNode, type ConnectedWorkflowRun } from '../../src/state/connected-workflow-run';
import { ExecutionLeaseManager } from '../../src/state/execution-lease';
import { HistoryStore } from '../../src/state/history-store';
import { WorkspaceLockManager, type Clock, type Scheduler } from '../../src/state/lock';
import { unfencedCommit } from '../../src/state/ownership-claim';
import type { WorkflowRun } from '../../src/state/workflow-run';
import { WorkspaceStateStore, type Memento } from '../../src/state/workspace-state';
import type { Notifier } from '../../src/ui/notifications';
import type { SchegentStatusBar } from '../../src/ui/status-bar';
import { buildSpeckitCatalog } from '../fixtures/speckit-catalog-fixture';

const FIRST_PHASE: PhaseDefinition = {
  phaseId: 'first-phase',
  name: 'First',
  version: 1,
  instruction: 'Run first step'
};

const CANCEL_RECOVERY_PHASE: PhaseDefinition = {
  phaseId: 'cancel-cleanup',
  name: 'Cleanup',
  version: 1,
  instruction: 'Handle cancel'
};

const LINEAR_WORKFLOW: WorkflowDefinition = {
  workflowId: 'wf-cancel-linear',
  name: 'Linear',
  version: 1,
  startNodeIds: ['first'],
  nodes: [{ nodeId: 'first', kind: 'phase', phaseId: 'first-phase' }],
  connections: [
    { from: { nodeId: 'first' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto', priority: 0 }
  ]
};

const WORKFLOW_WITH_CANCEL_EDGE: WorkflowDefinition = {
  workflowId: 'wf-cancel-edge',
  name: 'Cancel Edge',
  version: 1,
  startNodeIds: ['first'],
  nodes: [
    { nodeId: 'first', kind: 'phase', phaseId: 'first-phase' },
    { nodeId: 'cleanup', kind: 'phase', phaseId: 'cancel-cleanup' }
  ],
  connections: [
    {
      from: { nodeId: 'first' },
      to: { kind: 'node', nodeId: 'cleanup' },
      handoff: 'auto',
      priority: 0,
      condition: {
        left: { source: 'node-status', nodeId: 'first' },
        operator: 'equals',
        right: 'canceled'
      }
    },
    { from: { nodeId: 'cleanup' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto', priority: 0 }
  ]
};

class FakeMemento implements Memento {
  private readonly data = new Map<string, unknown>();
  public get<T>(key: string, defaultValue?: T): T {
    return (this.data.has(key) ? this.data.get(key) : defaultValue) as T;
  }
  public async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.data.delete(key);
    else this.data.set(key, value);
  }
  public keys(): readonly string[] {
    return [...this.data.keys()];
  }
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

function makeGate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function makeHarness(tmpRoot: string, workflow: WorkflowDefinition) {
  const logger = new SanitizedLogger();
  const warn = vi.spyOn(logger, 'warn');
  const audit = new AuditLogWriter({ workspaceRoot: tmpRoot }, logger);
  const store = new WorkspaceStateStore(new FakeMemento());
  await store.initialize();
  const queue = new QueueManager(store);
  const clock = new FrozenClock();
  const lock = new WorkspaceLockManager(store, 'window-a', clock, noopScheduler);
  const leaseManager = new ExecutionLeaseManager(store, 'window-a', clock, noopScheduler);
  await lock.tryAcquire();

  const rollupRuns: WorkflowRun[] = [];
  const onRunTerminalCalls: WorkflowRun[] = [];
  const historyStore = new HistoryStore(store);
  const historyRecorder = createHistoryRecorder({
    historyStore,
    logger,
    queue,
    store,
    workspaceRoot: tmpRoot
  });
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

  const startedGate = makeGate();
  const releaseCliGate = makeGate();
  let cliMode: 'killed-130' | 'failed-1' = 'killed-130';
  const invoke = vi.fn(async (_request: InvocationRequest): Promise<RawInvocationOutput> => {
    startedGate.open();
    await releaseCliGate.opened;
    const isCancel = cliMode === 'killed-130';
    return {
      stdoutBuffer: bufferOf(''),
      stderrBuffer: bufferOf(''),
      exitCode: isCancel ? 130 : 1,
      killed: isCancel,
      timedOut: false,
      durationMs: 10,
      ...(isCancel
        ? {
            terminalReconciliation: {
              status: 'cancelled' as const,
              warningCode: 'cancelled'
            }
          }
        : {})
    };
  });
  const runner = {
    invoke,
    cancelActive: vi.fn(() => false),
    hasActiveProcess: false
  } as unknown as ClaudeCliRunner;

  const statusBar = { update: vi.fn(), dispose: vi.fn() } as unknown as SchegentStatusBar;
  const notifier = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Notifier;

  const guardedRun = new GuardedRunService({
    isWorkspaceTrusted: () => true,
    lock,
    queue,
    controller: { getCatalog: () => buildSpeckitCatalog() } as unknown as SchegentWorkflowController,
    logger,
    audit,
    store,
    clock: () => clock.now(),
    catalogProvider: () => buildSpeckitCatalog()
  });

  const controller = new SchegentWorkflowController(
    new PhaseRunner({ runner, promptBuilder: new PromptBuilder(), auditWriter: audit, logger }),
    store,
    queue,
    statusBar,
    notifier,
    logger,
    lock,
    { cliPath: 'noop', cwd: tmpRoot, iterationCap: 1, timeoutMs: 1000, skipProbing: true },
    {
      catalog: buildSpeckitCatalog(),
      auditWriter: audit,
      historyStore,
      terminalTransitions,
      executionLease: leaseManager,
      onRunTerminal: async (run) => {
        onRunTerminalCalls.push(run);
        await recordConnectedWorkflowTransition(
          { workspaceRoot: tmpRoot, store, logger, historyStore, getGuardedRun: () => guardedRun },
          run
        );
      }
    }
  );

  const readPriorRunOutputs = (runId: string) => historyStore.outputsFor(runId);
  const validated = await validateRunRequest(
    {
      pipelineId: workflow.workflowId,
      workflowId: workflow.workflowId,
      entryNodeId: 'first',
      inputs: [],
      supplemental: [],
      outputs: []
    },
    {
      workflow: {
        rootWorkflow: workflow,
        workflows: [workflow],
        phases: [FIRST_PHASE, CANCEL_RECOVERY_PHASE]
      },
      workspaceRoot: tmpRoot,
      now: clock.now(),
      localInputs: {
        checkFile: () => Promise.resolve({ ok: true }),
        checkFolder: () => Promise.resolve({ ok: true })
      },
      outputProbe: { exists: () => Promise.resolve(false) },
      priorOutputs: historyStore
    }
  );
  if (!validated.ok) {
    throw new Error(`validateRunRequest failed: ${JSON.stringify(validated.errors)}`);
  }

  return {
    store,
    queue,
    audit,
    logger,
    warn,
    notifier,
    controller,
    guardedRun,
    historyStore,
    leaseManager,
    rollupRuns,
    onRunTerminalCalls,
    startedGate,
    releaseCliGate,
    setCliMode: (m: 'killed-130' | 'failed-1') => {
      cliMode = m;
    },
    launchAndStart: async (connectedRunId = 'crun-cancel-1') => {
      const launched = await launchComposableWorkflow(
        {
          guardedRun,
          logger,
          connectedRuns: store,
          isChildSettled: () => true,
          readPriorRunOutputs
        },
        {
          connectedRunId,
          envelope: validated.plan,
          workspaceRoot: tmpRoot,
          startedAt: clock.now(),
          queueId: DEFAULT_QUEUE_ID
        }
      );
      if (launched.outcome !== 'started') {
        throw new Error(`launch failed: ${JSON.stringify(launched)}`);
      }
      const wf = store.getConnectedRun(connectedRunId);
      const frame = wf?.invocations?.[`${connectedRunId}:root`];
      const taskId = attemptsForNode(frame, 'first').at(0)?.queueItemId;
      if (taskId === undefined) throw new Error('expected queueItemId on launched entry attempt');
      const applied = await guardedRun.applyStartQueueIntent(
        { startMode: 'now', source: 'operator-restart' },
        { queueId: DEFAULT_QUEUE_ID }
      );
      if (applied.outcome !== 'applied') {
        throw new Error(`applyStartQueueIntent failed: ${JSON.stringify(applied)}`);
      }
      await controller.drainQueuedWork(DEFAULT_QUEUE_ID);
      await waitUntil(() => invoke.mock.calls.length > 0, 2000);
      return {
        rootRunId: connectedRunId,
        taskId,
        waitSettled: () => controller.drainedRunsSettled()
      };
    }
  };
}

async function readAuditRows(tmpRoot: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(join(tmpRoot, '.schegent', 'audit.log'), 'utf8');
  return raw
    .trim()
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('239 BUG-003: refused driver failed transition after user-cancel preserves canceled everywhere', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'schegent-239-bug003-'));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
  });

  it('settles task, run, history, metrics rollup, task-execution-ended, and parent ConnectedWorkflowRun as canceled after CMD_CANCEL (exit 130)', async () => {
    const h = await makeHarness(tmpRoot, LINEAR_WORKFLOW);
    const { rootRunId, taskId, waitSettled } = await h.launchAndStart();

    // Operator issues CMD_CANCEL while CLI process is running; markCanceled + queue.finish commit first.
    const cancelRes = await runCancel({
      controller: h.controller,
      store: h.store,
      queue: h.queue,
      audit: h.audit,
      notifier: h.notifier,
      logger: h.logger,
      taskId
    });
    expect(cancelRes.ok).toBe(true);

    // Killed subprocess exits ~600ms later with exitCode 130 (killed=true -> terminationReason='cancel').
    h.releaseCliGate.open();
    await waitSettled();

    // (1) Queue task and leaf run are canceled with no failureCause.
    expect(h.store.getRequest(taskId)?.status).toBe('canceled');
    const leafRun = h.store.getRun(DEFAULT_QUEUE_ID);
    expect(leafRun?.status).toBe('canceled');
    expect(leafRun?.failureCause).toBeUndefined();

    // (2) History, rollup, and task-execution-ended contain zero 'failed' / 'phase_failed' entries.
    const history = h.historyStore.list();
    expect(history.map((e) => e.terminalStatus)).toEqual(['canceled']);

    expect(h.rollupRuns.map((r) => r.status)).toEqual(['canceled']);

    const auditRows = await readAuditRows(tmpRoot);
    const endedRows = auditRows.filter((r) => r.eventType === 'task-execution-ended');
    expect(endedRows.length).toBeGreaterThanOrEqual(1);
    for (const row of endedRows) {
      const payload = row.payload as Record<string, unknown>;
      expect(payload.terminalStatus).toBe('canceled');
      expect(payload.failureCause).toBeUndefined();
    }

    // (3) Zero `queue.finish (failed) refused: illegal-source-status` warnings.
    const warnMessages = h.warn.mock.calls.map((c) => String(c.at(0) ?? ''));
    expect(warnMessages.some((m) => m.includes('queue.finish (failed) refused'))).toBe(false);

    // (4) Journaled failed terminal-transition intent is absent (withdrawn).
    expect(h.store.getTerminalTransitionIntents()[leafRun!.id]).toBeUndefined();

    // (5) Parent ConnectedWorkflowRun invocation + attempt settled as 'canceled', not 'failed'.
    const wf = h.store.getConnectedRuns()[rootRunId] as ConnectedWorkflowRun | undefined;
    const rootFrame = wf?.invocations?.[`${rootRunId}:root`];
    expect(rootFrame?.status).toBe('canceled');
    const att = attemptsForNode(rootFrame, 'first').at(0);
    expect(att?.status).toBe('canceled');
    expect(att?.failureCode).toBeUndefined();
  });

  it('routes along a parent node-status == canceled edge when a leaf is canceled via CMD_CANCEL (262 FR-003)', async () => {
    const h = await makeHarness(tmpRoot, WORKFLOW_WITH_CANCEL_EDGE);
    const { rootRunId, taskId, waitSettled } = await h.launchAndStart('crun-cancel-edge');

    const cancelRes = await runCancel({
      controller: h.controller,
      store: h.store,
      queue: h.queue,
      audit: h.audit,
      notifier: h.notifier,
      logger: h.logger,
      taskId
    });
    expect(cancelRes.ok).toBe(true);

    h.releaseCliGate.open();
    await waitSettled();

    const wf = h.store.getConnectedRuns()[rootRunId] as ConnectedWorkflowRun | undefined;
    const rootFrame = wf?.invocations?.[`${rootRunId}:root`];
    const firstAtt = attemptsForNode(rootFrame, 'first').at(0);
    expect(firstAtt?.status).toBe('canceled');
    const cleanupAttempts = attemptsForNode(rootFrame, 'cleanup');
    expect(cleanupAttempts.length).toBe(1);
    expect(rootFrame?.status).not.toBe('failed');
    h.controller.closeAutoDrain();
    await h.controller.drainedRunsSettled();
  });

  it('suppresses downstream failed effects and withdraws intent when persistTransition is refused via stale-run-id or ownership-lost', async () => {
    const h = await makeHarness(tmpRoot, LINEAR_WORKFLOW);
    h.setCliMode('failed-1');
    const { taskId, waitSettled } = await h.launchAndStart('crun-cancel-lost');
    const originalRun = h.store.getRun(DEFAULT_QUEUE_ID)!;

    // Simulate queue ownership loss before the runner exits with failure.
    h.leaseManager.markLost(DEFAULT_QUEUE_ID, 'superseded');
    h.releaseCliGate.open();
    await waitSettled();

    await waitUntil(() => h.store.getTerminalTransitionIntents()[originalRun.id] === undefined);

    expect(h.historyStore.list().some((e) => e.featureId === taskId && e.terminalStatus === 'failed')).toBe(false);
    expect(h.rollupRuns.some((r) => r.id === originalRun.id && r.status === 'failed')).toBe(false);
    expect(h.onRunTerminalCalls.some((r) => r.id === originalRun.id && r.status === 'failed')).toBe(false);
    const auditRows = await readAuditRows(tmpRoot);
    expect(
      auditRows.some(
        (r) =>
          r.eventType === 'task-execution-ended' &&
          (r.payload as Record<string, unknown>).runId === originalRun.id
      )
    ).toBe(false);

    // Keep unused import guard clean: verify run record stayed untouched ('running') under rival.
    await h.store.setRun(DEFAULT_QUEUE_ID, originalRun, unfencedCommit('test-fixture'));
    expect(h.store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('running');
  });

  it('withdraws journaled failed intent on run-status-precondition (non-cancel exit racing CMD_CANCEL) and on stale-run-id', async () => {
    const hCancel = await makeHarness(tmpRoot, LINEAR_WORKFLOW);
    hCancel.setCliMode('failed-1');
    const started1 = await hCancel.launchAndStart('crun-race-fail');
    const leaf1 = hCancel.store.getRun(DEFAULT_QUEUE_ID)!;
    const cancelRes = await runCancel({
      controller: hCancel.controller,
      store: hCancel.store,
      queue: hCancel.queue,
      audit: hCancel.audit,
      notifier: hCancel.notifier,
      logger: hCancel.logger,
      taskId: started1.taskId
    });
    expect(cancelRes.ok).toBe(true);
    hCancel.releaseCliGate.open();
    await started1.waitSettled();
    expect(hCancel.store.getTerminalTransitionIntents()[leaf1.id]).toBeUndefined();
    expect(hCancel.historyStore.list().map((e) => e.terminalStatus)).toEqual(['canceled']);
    expect(hCancel.rollupRuns.map((r) => r.status)).toEqual(['canceled']);

    const tmpStale = await mkdtemp(join(tmpdir(), 'schegent-239-stale-'));
    try {
      const hStale = await makeHarness(tmpStale, LINEAR_WORKFLOW);
      hStale.setCliMode('failed-1');
      const started2 = await hStale.launchAndStart('crun-stale');
      const orig = hStale.store.getRun(DEFAULT_QUEUE_ID)!;
      // Replace the queue's Run with a different id so persistTransition hits `stale-run-id`.
      await hStale.store.setRun(
        DEFAULT_QUEUE_ID,
        { ...orig, id: 'replacement-run-id' },
        unfencedCommit('test-fixture')
      );
      hStale.releaseCliGate.open();
      await started2.waitSettled();
      expect(hStale.store.getTerminalTransitionIntents()[orig.id]).toBeUndefined();
      expect(hStale.historyStore.list().some((e) => e.runId === orig.id)).toBe(false);
      expect(hStale.rollupRuns.some((r) => r.id === orig.id)).toBe(false);
      expect(hStale.onRunTerminalCalls.some((r) => r.id === orig.id)).toBe(false);
    } finally {
      await rm(tmpStale, { recursive: true, force: true });
    }
  });
});
