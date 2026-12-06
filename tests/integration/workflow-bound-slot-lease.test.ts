// 261 BUG-003 (T040, FR-009, SC-008) — End-to-end bound-slot execution lease tenure
// across auto handoffs, manual waiting-for-handoff, workflow pause, parallel sibling
// queues, dequeue-time continuation priority, and single terminal release.

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordConnectedWorkflowTransition } from '../../src/activation/run-safety-wiring';
import { AuditLogWriter } from '../../src/audit/audit-log-writer';
import type { PhaseDefinition } from '../../src/contracts/process-definitions';
import type { QueueFailurePolicy } from '../../src/contracts/queue-failure-policy';
import type { WorkflowDefinition } from '../../src/contracts/workflow-definitions';
import { PhaseRunner } from '../../src/controller/phase-runner';
import { SchegentWorkflowController } from '../../src/controller/workflow-controller';
import { createWorkflowLeafEnd } from '../../src/controller/workflow-leaf-end';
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
import { continueConnectedRun } from '../../src/services/workflow-execution/continuation-service';
import { getOrCreateProductionWorkflowComposition } from '../../src/services/workflow-execution/production-workflow-composition';
import { launchComposableWorkflow } from '../../src/services/workflow-execution/workflow-launcher';
import {
  createWorkflowLeafControlHooks,
  createWorkflowQueueWake
} from '../../src/services/workflow-execution/workflow-leaf-control';
import { attemptsForNode, type ConnectedWorkflowRun } from '../../src/state/connected-workflow-run';
import { ExecutionLeaseManager } from '../../src/state/execution-lease';
import { HistoryStore } from '../../src/state/history-store';
import { WorkspaceLockManager, type Clock, type Scheduler } from '../../src/state/lock';
import { createQueue } from '../../src/queue/queue-registry';
import type { WorkflowRun } from '../../src/state/workflow-run';
import { WorkspaceStateStore, type Memento } from '../../src/state/workspace-state';
import type { Notifier } from '../../src/ui/notifications';
import { isNodeStartable, projectConnectedRun } from '../../src/ui/sidebar/connected-run-projector';
import type { SchegentStatusBar } from '../../src/ui/status-bar';
import { buildSpeckitCatalog } from '../fixtures/speckit-catalog-fixture';
import { removeTempRoot } from '../temp-root-cleanup';

const QUEUE_1 = '11111111-2222-4333-8444-555555555551';
const QUEUE_2 = '22222222-3333-4444-8555-666666666662';
const T0 = 1_700_000_000_000;

const FIRST_PHASE: PhaseDefinition = {
  phaseId: 'first-phase',
  name: 'First',
  version: 1,
  instruction: 'First step'
};

const SECOND_PHASE: PhaseDefinition = {
  phaseId: 'second-phase',
  name: 'Second',
  version: 1,
  instruction: 'Second step'
};

const AUTO_WORKFLOW: WorkflowDefinition = {
  workflowId: 'wf-auto-two',
  name: 'Auto Two',
  version: 1,
  startNodeIds: ['first'],
  nodes: [
    { nodeId: 'first', kind: 'phase', phaseId: 'first-phase' },
    { nodeId: 'second', kind: 'phase', phaseId: 'second-phase' }
  ],
  connections: [
    { from: { nodeId: 'first' }, to: { kind: 'node', nodeId: 'second' }, handoff: 'auto', priority: 0 },
    { from: { nodeId: 'second' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto', priority: 0 }
  ]
};

const MANUAL_HANDOFF_WORKFLOW: WorkflowDefinition = {
  ...AUTO_WORKFLOW,
  workflowId: 'wf-manual-two',
  connections: [
    { from: { nodeId: 'first' }, to: { kind: 'node', nodeId: 'second' }, handoff: 'manual', priority: 0 },
    { from: { nodeId: 'second' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto', priority: 0 }
  ]
};

class FakeMemento implements Memento {
  private readonly data = new Map<string, unknown>();
  public get<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }
  public update(key: string, value: unknown): Thenable<void> {
    if (value === undefined) this.data.delete(key);
    else this.data.set(key, value);
    return Promise.resolve();
  }
}

class FrozenClock implements Clock {
  private t = T0;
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

function cleanStdout(phase: string): string {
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

function buffer(text: string): ZippedStreamBuffer {
  const out = new ZippedStreamBuffer();
  if (text.length > 0) out.append(text);
  out.finalize();
  return out;
}

async function makeHarness(
  tmpRoot: string,
  options: { readonly failurePolicy?: QueueFailurePolicy } = {}
) {
  const logger = new SanitizedLogger();
  const audit = new AuditLogWriter({ workspaceRoot: tmpRoot }, logger);
  const store = new WorkspaceStateStore(new FakeMemento());
  await store.initialize();
  const queue = new QueueManager(store);
  const clock = new FrozenClock();
  const lock = new WorkspaceLockManager(store, 'window-a', clock, noopScheduler);
  await lock.tryAcquire();
  const leaseManager = new ExecutionLeaseManager(store, 'window-a', clock, noopScheduler);
  const released: string[] = [];
  const executionLease = {
    tryAcquire: (queueId: string) => leaseManager.tryAcquire(queueId),
    release: async (queueId: string) => {
      released.push(queueId);
      await leaseManager.release(queueId);
    },
    claimFor: (queueId: string) => leaseManager.claimFor(queueId),
    tenureOf: (queueId: string) => leaseManager.tenureOf(queueId),
    isForeignLeaseHeld: (queueId: string) => leaseManager.isForeignLeaseHeld(queueId)
  };

  const startedPhases: Array<{
    readonly phase: string;
    readonly queueId: string;
    readonly fence: number | null;
    readonly releasedSoFar: readonly string[];
  }> = [];
  let failNextCall = false;
  const onInvokeQueue: Array<(req: InvocationRequest) => Promise<void>> = [];

  const invoke = vi.fn(async (req: InvocationRequest): Promise<RawInvocationOutput> => {
    const runLoc = req.runId !== undefined ? store.findRunById(req.runId) : null;
    const qId = runLoc?.queueId ?? 'unknown';
    startedPhases.push({
      phase: req.phase,
      queueId: qId,
      fence: leaseManager.fenceOfRecord(qId),
      releasedSoFar: [...released]
    });
    const hook = onInvokeQueue.shift();
    if (hook !== undefined) await hook(req);
    const shouldFail = failNextCall;
    failNextCall = false;
    const killed = req.cancellationSignal?.aborted === true;
    return {
      stdoutBuffer: buffer(killed || shouldFail ? '' : cleanStdout(req.phase)),
      stderrBuffer: buffer(''),
      exitCode: killed ? 130 : shouldFail ? 1 : 0,
      killed,
      timedOut: shouldFail,
      durationMs: 1
    };
  });

  const runner = {
    invoke,
    cancelActive: vi.fn(() => false),
    hasActiveProcess: false
  } as unknown as ClaudeCliRunner;
  const historyStore = new HistoryStore(store);
  const terminalTransitions = new TerminalTransitionCoordinator(
    store,
    queue,
    createHistoryRecorder({ historyStore, logger, queue, store, workspaceRoot: tmpRoot }),
    logger
  );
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
    { update: vi.fn(), dispose: vi.fn() } as unknown as SchegentStatusBar,
    { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Notifier,
    logger,
    lock,
    { cliPath: 'noop', cwd: tmpRoot, iterationCap: 1, timeoutMs: 1000, skipProbing: true },
    {
      catalog: buildSpeckitCatalog(),
      auditWriter: audit,
      historyStore,
      getQueueFailurePolicyDefault: () => options.failurePolicy ?? 'halt-on-failure',
      terminalTransitions,
      executionLease,
      onRunTerminal: async (run: WorkflowRun) => {
        await recordConnectedWorkflowTransition(
          { workspaceRoot: tmpRoot, store, logger, historyStore, getGuardedRun: () => guardedRun },
          run
        );
      }
    }
  );
  const hooks = createWorkflowLeafControlHooks({
    controller,
    logger,
    store,
    executionLease,
    endLeaf: createWorkflowLeafEnd({
      logger,
      queue,
      store,
      controller,
      executionLease,
      terminalTransitions,
      audit
    })
  });
  const wakeWorkflowQueue = createWorkflowQueueWake({ controller, logger });

  let registry = store.getQueueRegistry();
  registry = createQueue(registry, { id: QUEUE_1, name: 'Q1', now: T0 });
  registry = createQueue(registry, { id: QUEUE_2, name: 'Q2', now: T0 });
  await store.setQueueRegistry(registry);
  await store.setGlobalConcurrencyCap(2);

  const readPriorRunOutputs = (runId: string) => historyStore.outputsFor(runId);

  const launch = async (
    connectedRunId: string,
    queueId: string,
    workflow: WorkflowDefinition = AUTO_WORKFLOW
  ): Promise<void> => {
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
        workflow: { rootWorkflow: workflow, workflows: [workflow], phases: [FIRST_PHASE, SECOND_PHASE] },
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
    if (!validated.ok) throw new Error(`validate failed: ${JSON.stringify(validated.errors)}`);
    const res = await launchComposableWorkflow(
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
        queueId
      }
    );
    if (res.outcome !== 'started') throw new Error(`launch refused: ${res.outcome}`);
    clock.advance(10);
  };

  const pressStart = async (queueId: string): Promise<void> => {
    const applied = await guardedRun.applyStartQueueIntent(
      { startMode: 'now', source: 'operator-restart' },
      { queueId }
    );
    if (applied.outcome !== 'applied') throw new Error(`start refused: ${applied.outcome}`);
    await controller.drainQueuedWork(queueId);
  };

  const control = (
    runId: string,
    operation: 'pause' | 'resume' | 'cancel' | 'continue-handoff',
    nodeId = 'first'
  ) => {
    const current = store.getConnectedRun(runId)!;
    return continueConnectedRun(
      {
        guardedRun,
        logger,
        readPriorRunOutputs,
        productionComposition: getOrCreateProductionWorkflowComposition(store, {
          workspaceRoot: tmpRoot
        }),
        connectedRuns: {
          get: (id) => store.getConnectedRun(id),
          compareAndSetConnectedRun: (next: ConnectedWorkflowRun, rev: number) =>
            store.compareAndSetConnectedRun(next, rev),
          readChildState: () => null
        },
        workflowControlHooks: hooks,
        wakeWorkflowQueue,
        projectRun: projectConnectedRun,
        isNodeStartable
      },
      {
        payload: {
          commandId: `cmd-${runId}-${operation}-${clock.now()}`,
          connectedRunId: runId,
          expectedRevision: current.revision,
          nodeId,
          invocationId: `${runId}:root`,
          operation,
          request: { pipelineId: 'second-phase', inputs: [], supplemental: [], outputs: [] }
        },
        workspaceRoot: tmpRoot,
        startedAt: clock.now()
      }
    );
  };

  const rootStatus = (runId: string) =>
    store.getConnectedRun(runId)?.invocations?.[`${runId}:root`]?.status;

  return {
    store,
    queue,
    controller,
    leaseManager,
    released,
    startedPhases,
    onInvokeQueue,
    hooks,
    setFailNext: () => {
      failNextCall = true;
    },
    launch,
    pressStart,
    control,
    rootStatus
  };
}

describe('261 BUG-003: bound-slot execution lease tenure and dequeue priority', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'schegent-261-bug003-'));
  });

  afterEach(async () => {
    await removeTempRoot(tmpRoot);
  });

  it('keeps the same queue lease fence generation across auto handoff A1 -> A2 and releases once when root completes', async () => {
    const h = await makeHarness(tmpRoot);
    await h.launch('wf-a', QUEUE_1, AUTO_WORKFLOW);
    await h.pressStart(QUEUE_1);
    await vi.waitFor(() => {
      expect(h.rootStatus('wf-a')).toBe('completed');
    });
    await h.controller.drainedRunsSettled();

    const first = h.startedPhases.at(0);
    const second = h.startedPhases.at(1);
    expect(first?.phase).toBe('first-phase');
    expect(second?.phase).toBe('second-phase');
    expect(first?.fence).not.toBeNull();
    expect(second?.fence).toBe(first?.fence);
    // Zero intermediate release between A1 and A2.
    expect(second?.releasedSoFar).toEqual([]);
    // Exactly one release after root completion.
    expect(h.released).toEqual([QUEUE_1]);
    expect(h.leaseManager.isHeld(QUEUE_1)).toBe(false);
  });

  it('holds Q1 lease during waiting-for-handoff blocking sibling B on Q1 while C runs on Q2, then releases once on cancel', async () => {
    const h = await makeHarness(tmpRoot);
    await h.launch('wf-a', QUEUE_1, MANUAL_HANDOFF_WORKFLOW);
    await h.launch('wf-b', QUEUE_1, AUTO_WORKFLOW);
    await h.launch('wf-c', QUEUE_2, AUTO_WORKFLOW);

    await h.pressStart(QUEUE_1);
    await vi.waitFor(() => {
      expect(h.rootStatus('wf-a')).toBe('waiting-for-handoff');
    });
    await h.controller.drainedRunsSettled();

    // Q1 lease stays held and wf-b does NOT start on Q1.
    expect(h.leaseManager.isHeld(QUEUE_1)).toBe(true);
    expect(h.released).toEqual([]);
    const bFirst = attemptsForNode(
      h.store.getConnectedRun('wf-b')?.invocations?.['wf-b:root'],
      'first'
    ).at(0);
    expect(h.queue.findById(bFirst!.queueItemId!)?.status).toBe('pending');

    // Sibling queue Q2 runs wf-c concurrently without being blocked by Q1's held lease.
    await h.pressStart(QUEUE_2);
    await vi.waitFor(() => {
      expect(h.rootStatus('wf-c')).toBe('completed');
    });
    await h.controller.drainedRunsSettled();
    expect(h.released.filter((q) => q === QUEUE_2)).toEqual([QUEUE_2]);
    expect(h.leaseManager.isHeld(QUEUE_1)).toBe(true);
    expect(h.queue.findById(bFirst!.queueItemId!)?.status).toBe('pending');

    // Canceling wf-a from waiting-for-handoff releases Q1 once and allows wf-b to drain and finish.
    await expect(h.control('wf-a', 'cancel')).resolves.toMatchObject({ outcome: 'started' });
    await vi.waitFor(() => {
      expect(h.rootStatus('wf-b')).toBe('completed');
    });
    await h.controller.drainedRunsSettled();
    expect(h.released.filter((q) => q === QUEUE_1)).toEqual([QUEUE_1, QUEUE_1]);
    expect(h.leaseManager.isHeld(QUEUE_1)).toBe(false);
  });

  it('holds Q1 lease during workflow-level pause blocking sibling B while C completes on Q2', async () => {
    const h = await makeHarness(tmpRoot);
    await h.launch('wf-a', QUEUE_1, AUTO_WORKFLOW);
    await h.launch('wf-b', QUEUE_1, AUTO_WORKFLOW);
    await h.launch('wf-c', QUEUE_2, AUTO_WORKFLOW);
    h.onInvokeQueue.push(async () => {
      await h.control('wf-a', 'pause');
    });

    await h.pressStart(QUEUE_1);
    await vi.waitFor(() => {
      expect(h.rootStatus('wf-a')).toBe('paused');
    });
    await h.controller.drainedRunsSettled();

    expect(h.leaseManager.isHeld(QUEUE_1)).toBe(true);
    expect(h.released).toEqual([]);
    await h.controller.drainQueuedWork(QUEUE_1);
    await h.controller.drainedRunsSettled();
    expect(h.startedPhases.filter((p) => p.queueId === QUEUE_1).length).toBe(1);

    await h.pressStart(QUEUE_2);
    await vi.waitFor(() => {
      expect(h.rootStatus('wf-c')).toBe('completed');
    });
    await h.controller.drainedRunsSettled();
    expect(h.rootStatus('wf-a')).toBe('paused');
    expect(h.leaseManager.isHeld(QUEUE_1)).toBe(true);
  });

  it('dequeues a pre-existing higher-position continuation A2 ahead of lower-position unstarted B1 on resume', async () => {
    const h = await makeHarness(tmpRoot);
    await h.launch('wf-a', QUEUE_1, MANUAL_HANDOFF_WORKFLOW);
    await h.launch('wf-b', QUEUE_1, AUTO_WORKFLOW);

    await h.pressStart(QUEUE_1);
    await vi.waitFor(() => {
      expect(h.rootStatus('wf-a')).toBe('waiting-for-handoff');
    });
    await h.controller.drainedRunsSettled();

    // Pause queue so approving handoff leaves A2 queued; then move A2 to a HIGHER position than B1.
    await h.queue.setQueuePausedState(true, QUEUE_1, 'operator-paused', 'operator');
    await expect(h.control('wf-a', 'continue-handoff', 'second')).resolves.toMatchObject({
      outcome: 'started'
    });
    const a2Id = attemptsForNode(
      h.store.getConnectedRun('wf-a')?.invocations?.['wf-a:root'],
      'second'
    ).at(0)?.queueItemId;
    const b1Id = attemptsForNode(
      h.store.getConnectedRun('wf-b')?.invocations?.['wf-b:root'],
      'first'
    ).at(0)?.queueItemId;
    expect(a2Id).toBeDefined();
    expect(b1Id).toBeDefined();
    // Simulate pre-existing tail row (A2 positioned AFTER B1).
    await h.queue.moveDown(a2Id!);
    const reorderedA2 = h.queue.findById(a2Id!)!;
    const reorderedB1 = h.queue.findById(b1Id!)!;
    expect(reorderedA2.position).toBeGreaterThan(reorderedB1.position);

    await h.queue.setQueuePausedState(false, QUEUE_1, null, 'operator');
    await h.pressStart(QUEUE_1);
    await vi.waitFor(() => {
      expect(h.rootStatus('wf-b')).toBe('completed');
    });
    await h.controller.drainedRunsSettled();

    // A2 ran BEFORE B1 despite sitting at a higher position.
    const phasesQ1 = h.startedPhases.filter((p) => p.queueId === QUEUE_1).map((p) => p.phase);
    expect(phasesQ1).toEqual(['first-phase', 'second-phase', 'first-phase', 'second-phase']);
  });

  it('releases Q1 lease once on unhandled root failure and lets B start under continue-on-failure', async () => {
    const h = await makeHarness(tmpRoot, { failurePolicy: 'continue' });
    await h.launch('wf-a', QUEUE_1, AUTO_WORKFLOW);
    await h.launch('wf-b', QUEUE_1, AUTO_WORKFLOW);
    h.setFailNext();

    await h.pressStart(QUEUE_1);
    await vi.waitFor(() => {
      expect(h.rootStatus('wf-a')).toBe('failed');
      expect(h.rootStatus('wf-b')).toBe('completed');
    });
    await h.controller.drainedRunsSettled();
    expect(h.released.filter((q) => q === QUEUE_1)).toEqual([QUEUE_1, QUEUE_1]);
    expect(h.leaseManager.isHeld(QUEUE_1)).toBe(false);
  });

  it('releases Q1 lease once when WorkflowRecoveryService marks an active root orphaned-canceled', async () => {
    const h = await makeHarness(tmpRoot);
    await h.launch('wf-a', QUEUE_1, MANUAL_HANDOFF_WORKFLOW);
    await h.pressStart(QUEUE_1);
    await vi.waitFor(() => {
      expect(h.rootStatus('wf-a')).toBe('waiting-for-handoff');
    });
    await h.controller.drainedRunsSettled();
    expect(h.leaseManager.isHeld(QUEUE_1)).toBe(true);

    const composition = getOrCreateProductionWorkflowComposition(h.store, {
      workspaceRoot: tmpRoot
    });
    const recovery = composition.createRecoveryService({
      workspaceRoot: tmpRoot,
      connectedRuns: {
        get: (id) => h.store.getConnectedRun(id),
        list: () => Object.values(h.store.getConnectedRuns()),
        compareAndSetConnectedRun: (next, rev) => h.store.compareAndSetConnectedRun(next, rev)
      },
      dispatchPhase: vi.fn(),
      isQueueOrTaskPresent: () => false,
      releaseQueueLease: h.hooks.releaseQueueLease
    });
    await recovery.reconcileAllRuns(T0 + 1000);
    expect(h.rootStatus('wf-a')).toBe('canceled');
    expect(h.released).toEqual([QUEUE_1]);
    expect(h.leaseManager.isHeld(QUEUE_1)).toBe(false);
  });
});
