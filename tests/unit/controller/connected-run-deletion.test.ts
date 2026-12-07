// Feature 097 BUG-001 (T034, T035, T036; FR-021, SC-011) — host unit and
// integration coverage for ControlLedgerStore.removeRoot, connected Workflow
// run unit deletion, CMD_REMOVE_CONNECTED_RUN routing/audit/gating, and
// orphan connected-run cleanup on direct CMD_REMOVE_QUEUE_ITEM member deletion.

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTROL_LEDGER_VERSION,
  type AvailabilityCheckRecord,
  type ControlLedger,
  type ExecutionFence,
  type ExecutionPermitRecord,
  type QuotaWaiterRecord,
  type RootControlState
} from '../../../src/contracts/control-ledger';
import type { PhaseDefinition } from '../../../src/contracts/process-definitions';
import { DEFAULT_QUEUE_ID } from '../../../src/contracts/queue-identity';
import { validateInboundMessage } from '../../../src/contracts/runtime-validators';
import {
  CMD_REMOVE_CONNECTED_RUN,
  type CommandAckMessage
} from '../../../src/contracts/sidebar-ipc';
import type { WorkflowDefinition } from '../../../src/contracts/workflow-definitions';
import {
  collectConnectedRunQueueItemIds,
  createConnectedRunRemoval,
  removeConnectedRunWithCleanup
} from '../../../src/controller/connected-run-deletion';
import type { PhaseRunner } from '../../../src/controller/phase-runner';
import { SchegentWorkflowController } from '../../../src/controller/workflow-controller';
import { SanitizedLogger } from '../../../src/lib/logger';
import { QueueManager } from '../../../src/queue/queue-manager';
import { SqliteApplicationStore } from '../../../src/services/sqlite-store';
import { createSwitchableOperationalMemento } from '../../../src/state/sqlite-operational-backing';
import type { SessionCleanupOutcome } from '../../../src/services/session-cleanup/session-cleanup-service';
import { ControlLedgerStore } from '../../../src/services/workflow-execution/control-ledger-store';
import { createComposableWorkflowRunSnapshot } from '../../../src/services/workflow-execution/connected-run-factory';
import {
  WorkflowRecoveryService,
  type WorkflowRecoveryStore
} from '../../../src/services/workflow-execution/workflow-recovery-service';
import type {
  ConnectedWorkflowRun,
  NodeAttemptRecord,
  WorkflowInvocationFrame
} from '../../../src/state/connected-workflow-run';
import type { WorkspaceLockManager } from '../../../src/state/lock';
import { ExecutionLeaseManager } from '../../../src/state/execution-lease';
import { unfencedCommit } from '../../../src/state/ownership-claim';
import { KEYS, WorkspaceStateStore, type Memento } from '../../../src/state/workspace-state';
import type { WorkflowRun } from '../../../src/state/workflow-run';
import type { Notifier } from '../../../src/ui/notifications';
import type { RouterDeps } from '../../../src/ui/sidebar/commands/router-types';
import { MessageRouter } from '../../../src/ui/sidebar/message-router';
import type { SchegentStatusBar } from '../../../src/ui/status-bar';
import { removeTempRoot } from '../../temp-root-cleanup';

class FakeMemento implements Memento {
  public readonly map = new Map<string, unknown>();

  public get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }

  public update(key: string, value: unknown): Thenable<void> {
    if (value === undefined) this.map.delete(key);
    else this.map.set(key, JSON.parse(JSON.stringify(value)));
    return Promise.resolve();
  }
}

const DEFAULT_FENCE: ExecutionFence = {
  primacyClaim: 'primacy-1',
  queueClaim: 'queue-claim-1',
  rootGeneration: 1
};

const PHASES: readonly PhaseDefinition[] = [
  { phaseId: 'p1', name: 'Phase 1', version: 1, instruction: 'Do P1' },
  { phaseId: 'p2', name: 'Phase 2', version: 1, instruction: 'Do P2' }
];

const WORKFLOW: WorkflowDefinition = {
  workflowId: 'wf-delete-test',
  name: 'Delete Test Workflow',
  version: 1,
  startNodeIds: ['n1'],
  nodes: [
    { nodeId: 'n1', kind: 'phase', phaseId: 'p1' },
    { nodeId: 'n2', kind: 'phase', phaseId: 'p2' }
  ],
  connections: [{ from: { nodeId: 'n1' }, to: { kind: 'node', nodeId: 'n2' } }]
};

function makeRootControlState(ledgerRunId: string, connectedRunId: string): RootControlState {
  return {
    version: CONTROL_LEDGER_VERSION,
    ledgerRunId,
    connectedRunId,
    rootWorkflowId: WORKFLOW.workflowId,
    queueId: DEFAULT_QUEUE_ID,
    linkState: 'active',
    status: 'in-flight',
    fence: DEFAULT_FENCE,
    rootBudget: { version: 1, maxPhaseAttempts: 10 },
    dispatchedAttempts: 1,
    settledMicrousd: 0,
    reservedMicrousd: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
    framesByKey: {},
    attemptsById: {}
  };
}

function makeLedgerWithTwoRoots(
  targetLedgerId: string,
  targetConnectedId: string,
  siblingLedgerId: string,
  siblingConnectedId: string
): ControlLedger {
  const waiterTarget: QuotaWaiterRecord = {
    waiterId: 'waiter-target',
    waitSequence: 1,
    ledgerRunId: targetLedgerId,
    connectedRunId: targetConnectedId,
    queueId: DEFAULT_QUEUE_ID,
    frameKey: 'root',
    invocationId: `${targetConnectedId}:root`,
    nodeId: 'n1',
    quotaKeys: ['claude:default'],
    status: 'waiting',
    enqueuedAt: 1_000,
    updatedAt: 1_000
  };
  const waiterSibling: QuotaWaiterRecord = {
    waiterId: 'waiter-sibling',
    waitSequence: 2,
    ledgerRunId: siblingLedgerId,
    connectedRunId: siblingConnectedId,
    queueId: DEFAULT_QUEUE_ID,
    frameKey: 'root',
    invocationId: `${siblingConnectedId}:root`,
    nodeId: 'n1',
    quotaKeys: ['claude:default'],
    status: 'waiting',
    enqueuedAt: 1_001,
    updatedAt: 1_001
  };
  const permitActive: ExecutionPermitRecord = {
    permitId: 'permit-target-active',
    attemptId: 'att-1',
    ledgerRunId: targetLedgerId,
    connectedRunId: targetConnectedId,
    queueId: DEFAULT_QUEUE_ID,
    quotaKeys: ['claude:default'],
    status: 'active',
    grantedAt: 1_000
  };
  const permitUncertain: ExecutionPermitRecord = {
    permitId: 'permit-target-uncertain',
    attemptId: 'att-2',
    ledgerRunId: targetLedgerId,
    connectedRunId: targetConnectedId,
    queueId: DEFAULT_QUEUE_ID,
    quotaKeys: ['claude:default'],
    status: 'held-uncertain',
    grantedAt: 1_002
  };
  const permitSibling: ExecutionPermitRecord = {
    permitId: 'permit-sibling-active',
    attemptId: 'att-sib',
    ledgerRunId: siblingLedgerId,
    connectedRunId: siblingConnectedId,
    queueId: DEFAULT_QUEUE_ID,
    quotaKeys: ['claude:default'],
    status: 'active',
    grantedAt: 1_003
  };
  const checkTarget: AvailabilityCheckRecord = {
    checkId: 'check-target',
    quotaKey: 'claude:default',
    backend: 'claude',
    sponsorLedgerRunId: targetLedgerId,
    sponsorRootRunId: targetConnectedId,
    status: 'running',
    stage: 'started',
    startedAt: 1_000,
    deadlineAt: 60_000
  };
  const checkSibling: AvailabilityCheckRecord = {
    checkId: 'check-sibling',
    quotaKey: 'claude:default',
    backend: 'claude',
    sponsorLedgerRunId: siblingLedgerId,
    sponsorRootRunId: siblingConnectedId,
    status: 'running',
    stage: 'started',
    startedAt: 1_001,
    deadlineAt: 60_000
  };
  return {
    version: CONTROL_LEDGER_VERSION,
    revision: 1,
    nextWaitSequence: 3,
    roots: {
      [targetLedgerId]: makeRootControlState(targetLedgerId, targetConnectedId),
      [siblingLedgerId]: makeRootControlState(siblingLedgerId, siblingConnectedId)
    },
    quotaObservations: {},
    checks: {
      [checkTarget.checkId]: checkTarget,
      [checkSibling.checkId]: checkSibling
    },
    waiters: [waiterTarget, waiterSibling],
    permits: {
      [permitActive.permitId]: permitActive,
      [permitUncertain.permitId]: permitUncertain,
      [permitSibling.permitId]: permitSibling
    }
  };
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  return value;
}

function makeConnectedRun(
  connectedRunId: string,
  options: {
    readonly rootNodeAttempts?: Readonly<Record<string, readonly string[]>>;
    readonly childInvocationQueueItemIds?: readonly string[];
    readonly ledgerRunId?: string;
    readonly queueId?: string;
  } = {}
): ConnectedWorkflowRun {
  const queueId = options.queueId ?? DEFAULT_QUEUE_ID;
  const snap = createComposableWorkflowRunSnapshot({
    connectedRunId,
    workflow: WORKFLOW,
    effectiveWorkflows: [WORKFLOW],
    effectivePhases: PHASES,
    startedAt: 1_000,
    queueId
  });
  if (snap.outcome !== 'created') throw new Error('snapshot creation failed');

  const rootNodeAttempts = options.rootNodeAttempts ?? {};
  const nodes: Record<string, { readonly nodeId: string; readonly attempts: readonly { readonly queueItemId: string; readonly startedAt: number }[] }> = {};
  const attemptsByNodeId: Record<string, readonly NodeAttemptRecord[]> = {};
  const makeAttempt = (
    invocationId: string,
    parentInvocationId: string | null,
    nodePath: string,
    nodeId: string,
    queueItemId: string,
    idx: number,
    startedAt: number
  ): NodeAttemptRecord => ({
    attemptId: `${invocationId}:${nodeId}:att-${idx + 1}`,
    attemptIndex: idx + 1,
    rootRunId: connectedRunId,
    invocationId,
    parentInvocationId,
    nodePath,
    nodeId,
    nodeKind: 'phase',
    targetDefinitionId: 'p1',
    status: 'in-flight',
    startedAt,
    queueItemId,
    inputEnvelope: {
      envelopeId: `env-${invocationId}-${nodeId}-${idx + 1}`,
      invocationId,
      targetNodeId: nodeId,
      source: 'launch',
      inputsByPort: {},
      localInputs: [],
      outputTargetOverrides: [],
      acceptedAt: startedAt
    },
    declaredOutputs: {}
  });

  for (const [nodeId, queueItemIds] of Object.entries(rootNodeAttempts)) {
    nodes[nodeId] = {
      nodeId,
      attempts: queueItemIds.map((queueItemId, idx) => ({
        queueItemId,
        startedAt: 1_000 + idx
      }))
    };
    attemptsByNodeId[nodeId] = queueItemIds.map((queueItemId, idx) =>
      makeAttempt(snap.rootInvocationId, null, nodeId, nodeId, queueItemId, idx, 1_000 + idx)
    );
  }

  const rootFrame = snap.run.invocations![snap.rootInvocationId]!;
  const updatedRootFrame: WorkflowInvocationFrame = {
    ...rootFrame,
    status: 'in-flight',
    activeNodeId: Object.keys(rootNodeAttempts)[0] ?? null,
    attemptsByNodeId
  };

  const invocations: Record<string, WorkflowInvocationFrame> = {
    [snap.rootInvocationId]: updatedRootFrame
  };

  if (options.childInvocationQueueItemIds && options.childInvocationQueueItemIds.length > 0) {
    const childInvId = `${snap.rootInvocationId}:n-child:att-1`;
    invocations[childInvId] = {
      ...updatedRootFrame,
      invocationId: childInvId,
      parentInvocationId: snap.rootInvocationId,
      parentCallNodeId: 'n-child',
      parentAttemptId: 'att-child-1',
      depth: 1,
      nodePath: 'n-child',
      attemptsByNodeId: {
        p1: options.childInvocationQueueItemIds.map((queueItemId, idx) =>
          makeAttempt(childInvId, snap.rootInvocationId, 'n-child/p1', 'p1', queueItemId, idx, 2_000 + idx)
        )
      }
    };
  }

  return deepFreeze({
    ...snap.run,
    nodes,
    invocations,
    ...(options.ledgerRunId !== undefined
      ? { controlState: { version: CONTROL_LEDGER_VERSION, ledgerRunId: options.ledgerRunId } }
      : {})
  });
}

function makeLiveWorkflowRun(runId: string, featureId: string, status: WorkflowRun['status'] = 'running'): WorkflowRun {
  const now = Date.now();
  return {
    id: runId,
    featureId,
    featureDir: 'specs/test',
    status,
    currentPhase: 'p1',
    currentIteration: 1,
    startedAt: now,
    lastTransitionAt: now,
    phasesCompleted: [],
    lastError: null,
    delayedRetryCount: 0,
    pendingRetryAt: null,
    pendingRetryCause: null,
    phaseOverrides: [],
    manualPauseAt: null,
    manualPauseCause: null,
    phaseBreakpoints: [],
    resumeTargetPhaseId: null
  };
}

async function seedConnectedRun(store: WorkspaceStateStore, run: ConnectedWorkflowRun): Promise<void> {
  const res = await store.compareAndSetConnectedRun(run, 0);
  expect(res.outcome).toBe('written');
}

function makeController(
  store: WorkspaceStateStore,
  queue: QueueManager,
  logger: SanitizedLogger,
  tmpRoot: string,
  sessionCleanup: (input: { workspaceRoot: string; runId: string; logger: SanitizedLogger }) => Promise<SessionCleanupOutcome>
) {
  const phaseRunner = { run: vi.fn(), evictStagnationTracker: vi.fn() } as unknown as PhaseRunner;
  const statusBar = { update: vi.fn(), dispose: vi.fn() } as unknown as SchegentStatusBar;
  const notifier = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Notifier;
  const lock = {
    release: vi.fn(async () => {}),
    tryAcquire: vi.fn(),
    heartbeat: vi.fn(),
    isHeld: vi.fn(),
    ownerOfRecord: vi.fn(),
    id: 'this-window'
  } as unknown as WorkspaceLockManager;

  const executionLease = new ExecutionLeaseManager(store, lock.id);
  const releaseLease = vi.spyOn(executionLease, 'release');

  const controller = new SchegentWorkflowController(
    phaseRunner,
    store,
    queue,
    statusBar,
    notifier,
    logger,
    lock,
    { cliPath: 'claude', cwd: tmpRoot, iterationCap: 5, timeoutMs: 5_000 },
    { sessionCleanup, executionLease }
  );
  return { controller, releaseLease };
}

describe('BUG-001 (T034) — ControlLedgerStore.removeRoot', () => {
  it('removes the target root, waiters, active/uncertain permits, and sponsor checks while preserving sibling and unknown-version roots', async () => {
    const memento = new FakeMemento();
    const ledger = makeLedgerWithTwoRoots('ledger-target', 'crun-target', 'ledger-keep', 'crun-keep');
    await memento.update(KEYS.controlLedger, {
      ...ledger,
      roots: {
        ...ledger.roots,
        'ledger-future-v99': { version: 99, ledgerRunId: 'ledger-future-v99', opaque: true }
      }
    });

    const ledgerStore = new ControlLedgerStore(memento);
    const outcome = await ledgerStore.removeRoot('ledger-target', 'crun-target');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.removed).toBe(true);

    const after = ledgerStore.read();
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(Object.keys(after.ledger.roots)).toEqual(['ledger-keep']);
    expect(after.ledger.waiters.map((w) => w.waiterId)).toEqual(['waiter-sibling']);
    expect(Object.keys(after.ledger.permits)).toEqual(['permit-sibling-active']);
    expect(Object.keys(after.ledger.checks)).toEqual(['check-sibling']);
    expect(after.preservedUnknownRoots).toHaveProperty('ledger-future-v99');
  });

  it('fails closed on an unknown-version target root without deleting it', async () => {
    const memento = new FakeMemento();
    const base = makeLedgerWithTwoRoots('ledger-a', 'crun-a', 'ledger-b', 'crun-b');
    await memento.update(KEYS.controlLedger, {
      ...base,
      roots: {
        ...base.roots,
        'ledger-v99': { version: 99, ledgerRunId: 'ledger-v99', opaque: true }
      }
    });

    const ledgerStore = new ControlLedgerStore(memento);
    const outcome = await ledgerStore.removeRoot('ledger-v99', 'crun-v99');
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('unsupported-control-ledger-version');

    const after = ledgerStore.read();
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.preservedUnknownRoots).toHaveProperty('ledger-v99');
  });

  it('is a no-op without writing schegent.controlLedger when no ledger document exists', async () => {
    const memento = new FakeMemento();
    const ledgerStore = new ControlLedgerStore(memento);
    const outcome = await ledgerStore.removeRoot('ledger-missing', 'crun-missing');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.removed).toBe(false);
    expect(memento.map.has(KEYS.controlLedger)).toBe(false);
  });
});

describe('BUG-001 (T035, T036; FR-021, SC-011) — Connected Workflow run unit deletion & orphan cleanup', () => {
  let tmpRoot: string;
  let memento: FakeMemento;
  let store: WorkspaceStateStore;
  let queue: QueueManager;
  let logger: SanitizedLogger;
  let sessionCleanup: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-connected-del-'));
    memento = new FakeMemento();
    store = new WorkspaceStateStore(memento);
    await store.initialize();
    queue = new QueueManager(store);
    logger = new SanitizedLogger([]);
    sessionCleanup = vi.fn(async (): Promise<SessionCleanupOutcome> => ({ cleaned: true }));
  });

  afterEach(async () => {
    await removeTempRoot(tmpRoot);
  });

  it('collects distinct member queueItemIds across run.nodes, multi-attempt retries, and nested child invocations', () => {
    const run = makeConnectedRun('crun-tree', {
      rootNodeAttempts: { n1: ['t-1', 't-2'], n2: ['t-3'] },
      childInvocationQueueItemIds: ['t-child-1', 't-2']
    });
    expect(collectConnectedRunQueueItemIds(run)).toEqual(['t-1', 't-2', 't-3', 't-child-1']);
  });

  it('cancels live leaf Run, releases lease, deletes all multi-node/nested/retried member tasks, ConnectedWorkflowRun, and ControlLedger root, and leaves zero recovery orphans', async () => {
    const tDone = await queue.enqueue('completed leaf');
    await queue.markInFlight(tDone.id, 'run-done');
    await queue.finish(tDone.id, 'completed');

    const tLive = await queue.enqueue('active leaf');
    await queue.markInFlight(tLive.id, 'run-live');
    await store.setRun(DEFAULT_QUEUE_ID, makeLiveWorkflowRun('run-live', tLive.id, 'running'), unfencedCommit('test-fixture'));

    const tChild = await queue.enqueue('child invocation leaf');

    const run = makeConnectedRun('crun-live', {
      rootNodeAttempts: { n1: [tDone.id, 'already-absent-id'], n2: [tLive.id] },
      childInvocationQueueItemIds: [tChild.id],
      ledgerRunId: 'ledger-live'
    });
    await seedConnectedRun(store, run);
    await memento.update(
      KEYS.controlLedger,
      makeLedgerWithTwoRoots('ledger-live', 'crun-live', 'ledger-keep', 'crun-keep')
    );

    const { controller, releaseLease } = makeController(store, queue, logger, tmpRoot, sessionCleanup);
    const cancelActiveSpy = vi.spyOn(controller, 'cancelActive');

    const outcome = await removeConnectedRunWithCleanup(
      {
        logger,
        queue,
        store,
        deleteTask: (id) => controller.deleteTask(id)
      },
      'crun-live'
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.removedTasks.map((t) => t.taskId)).toEqual([tLive.id, tDone.id, tChild.id]);
    expect(cancelActiveSpy).toHaveBeenCalledWith(DEFAULT_QUEUE_ID);
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(sessionCleanup).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-live' }));
    expect(sessionCleanup).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-done' }));
    expect(queue.findById(tDone.id)).toBeNull();
    expect(queue.findById(tLive.id)).toBeNull();
    expect(queue.findById(tChild.id)).toBeNull();
    expect(store.getConnectedRun('crun-live')).toBeNull();

    const ledgerAfter = new ControlLedgerStore(store).read();
    expect(ledgerAfter.ok).toBe(true);
    if (!ledgerAfter.ok) return;
    expect(Object.keys(ledgerAfter.ledger.roots)).toEqual(['ledger-keep']);

    // Reload recovery check: zero orphaned runs -> zero recovery-uncertain-effect pauses.
    const recoveryStore: WorkflowRecoveryStore = {
      get: (id) => store.getConnectedRun(id),
      list: () => Object.values(store.getConnectedRuns()),
      compareAndSetConnectedRun: (next, rev) => store.compareAndSetConnectedRun(next, rev)
    };
    const recovery = new WorkflowRecoveryService({
      connectedRuns: recoveryStore,
      dispatchPhase: vi.fn()
    });
    const dispositions = await recovery.reconcileAllRuns(Date.now());
    expect(dispositions).toEqual([]);
  });

  it.each(['pending', 'paused', 'failed', 'completed', 'canceled'] as const)(
    'removes a connected run cleanly when its member task is %s',
    async (status) => {
      const task = await queue.enqueue(`task-${status}`);
      if (status === 'paused') {
        await queue.markInFlight(task.id, `run-${status}`);
        await queue.pause(task.id, 'manually-paused-task');
        await store.setRun(DEFAULT_QUEUE_ID, makeLiveWorkflowRun(`run-${status}`, task.id, 'paused'), unfencedCommit('test-fixture'));
      } else if (status === 'failed' || status === 'completed' || status === 'canceled') {
        await queue.markInFlight(task.id, `run-${status}`);
        await queue.finish(task.id, status);
      }

      const run = makeConnectedRun(`crun-${status}`, {
        rootNodeAttempts: { n1: [task.id] },
        ledgerRunId: `ledger-${status}`
      });
      await seedConnectedRun(store, run);

      const { controller } = makeController(store, queue, logger, tmpRoot, sessionCleanup);
      const outcome = await removeConnectedRunWithCleanup(
        { logger, queue, store, deleteTask: (id) => controller.deleteTask(id) },
        `crun-${status}`
      );
      expect(outcome.ok).toBe(true);
      expect(queue.findById(task.id)).toBeNull();
      expect(store.getConnectedRun(`crun-${status}`)).toBeNull();
    }
  );

  it('aborts with run-cancel-not-committed before deleting ANY sibling task, ConnectedWorkflowRun, or ControlLedger root when fenced Run cancel refuses', async () => {
    const tSibling = await queue.enqueue('sibling completed task');
    await queue.markInFlight(tSibling.id, 'run-sib');
    await queue.finish(tSibling.id, 'completed');

    const tLive = await queue.enqueue('live leaf task');
    await queue.markInFlight(tLive.id, 'run-live');
    await store.setRun(DEFAULT_QUEUE_ID, makeLiveWorkflowRun('run-live', tLive.id, 'running'), unfencedCommit('test-fixture'));

    const run = makeConnectedRun('crun-fenced', {
      // Deliberately list sibling BEFORE live leaf so the test proves live-Run-first ordering.
      rootNodeAttempts: { n1: [tSibling.id], n2: [tLive.id] },
      ledgerRunId: 'ledger-fenced'
    });
    await seedConnectedRun(store, run);
    await memento.update(
      KEYS.controlLedger,
      makeLedgerWithTwoRoots('ledger-fenced', 'crun-fenced', 'ledger-keep', 'crun-keep')
    );

    vi.spyOn(store, 'updateRun').mockRejectedValueOnce(
      Object.assign(new Error('ownership lost'), { reason: 'ownership-lost' })
    );

    const { controller } = makeController(store, queue, logger, tmpRoot, sessionCleanup);
    const outcome = await removeConnectedRunWithCleanup(
      { logger, queue, store, deleteTask: (id) => controller.deleteTask(id) },
      'crun-fenced'
    );

    expect(outcome).toEqual({ ok: false, reason: 'run-cancel-not-committed', removedTasks: [] });
    // Both tasks, ConnectedWorkflowRun, and ControlLedger root must remain intact.
    expect(queue.findById(tSibling.id)).not.toBeNull();
    expect(queue.findById(tLive.id)).not.toBeNull();
    expect(store.getConnectedRun('crun-fenced')).not.toBeNull();
    expect(new ControlLedgerStore(store).getRoot('ledger-fenced')).not.toBeNull();
  });

  it('does not roll back queue or connected-run removal when session cleanup or ControlLedger cleanup fails (Hard Rule 10)', async () => {
    const task = await queue.enqueue('best-effort leaf');
    await queue.markInFlight(task.id, 'run-best-effort');
    await queue.finish(task.id, 'completed');

    const run = makeConnectedRun('crun-best-effort', {
      rootNodeAttempts: { n1: [task.id] },
      ledgerRunId: 'ledger-v99-unknown'
    });
    await seedConnectedRun(store, run);
    await memento.update(KEYS.controlLedger, {
      version: CONTROL_LEDGER_VERSION,
      revision: 1,
      nextWaitSequence: 1,
      roots: {
        'ledger-v99-unknown': { version: 99, ledgerRunId: 'ledger-v99-unknown', opaque: true }
      },
      quotaObservations: {},
      checks: {},
      waiters: [],
      permits: {}
    });

    const failingCleanup = vi.fn(async (): Promise<SessionCleanupOutcome> => ({ cleaned: false }));
    const warnSpy = vi.spyOn(logger, 'warn');
    const { controller } = makeController(store, queue, logger, tmpRoot, failingCleanup);

    const outcome = await removeConnectedRunWithCleanup(
      { logger, queue, store, deleteTask: (id) => controller.deleteTask(id) },
      'crun-best-effort'
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.removedTasks[0]?.sessionCleaned).toBe(false);
    expect(queue.findById(task.id)).toBeNull();
    expect(store.getConnectedRun('crun-best-effort')).toBeNull();
    expect(warnSpy).toHaveBeenCalled();
  });

  it('cleans up orphaned ConnectedWorkflowRun and ControlLedger root when CMD_REMOVE_QUEUE_ITEM / deleteTask removes the last surviving member task', async () => {
    const t1 = await queue.enqueue('member 1');
    const t2 = await queue.enqueue('member 2');
    const run = makeConnectedRun('crun-orphan', {
      rootNodeAttempts: { n1: [t1.id], n2: [t2.id] },
      ledgerRunId: 'ledger-orphan'
    });
    await seedConnectedRun(store, run);
    await memento.update(
      KEYS.controlLedger,
      makeLedgerWithTwoRoots('ledger-orphan', 'crun-orphan', 'ledger-keep', 'crun-keep')
    );

    const { controller } = makeController(store, queue, logger, tmpRoot, sessionCleanup);

    // Deleting 1 of 2 members keeps ConnectedWorkflowRun alive.
    const first = await controller.deleteTask(t1.id);
    expect(first.ok).toBe(true);
    expect(store.getConnectedRun('crun-orphan')).not.toBeNull();
    expect(new ControlLedgerStore(store).getRoot('ledger-orphan')).not.toBeNull();

    // Deleting the last surviving member cleans up the orphaned ConnectedWorkflowRun + ControlLedger root.
    const second = await controller.deleteTask(t2.id);
    expect(second.ok).toBe(true);
    expect(store.getConnectedRun('crun-orphan')).toBeNull();
    expect(new ControlLedgerStore(store).getRoot('ledger-orphan')).toBeNull();
    expect(new ControlLedgerStore(store).getRoot('ledger-keep')).not.toBeNull();
  });

  it('validates, gates (trust + primacy), routes CMD_REMOVE_CONNECTED_RUN, and emits one task-removed audit row per removed member', async () => {
    expect(
      validateInboundMessage({ type: CMD_REMOVE_CONNECTED_RUN, correlationId: 'v-1' })
    ).toMatchObject({ ok: false, reason: 'missing-payload' });
    expect(
      validateInboundMessage({
        type: CMD_REMOVE_CONNECTED_RUN,
        correlationId: 'v-2',
        payload: { connectedRunId: 'crun-1', confirmed: false }
      })
    ).toMatchObject({ ok: false, reason: 'missing-confirmation' });
    expect(
      validateInboundMessage({
        type: CMD_REMOVE_CONNECTED_RUN,
        correlationId: 'v-3',
        payload: { connectedRunId: '', confirmed: true }
      })
    ).toMatchObject({ ok: false, reason: 'invalid-payload' });
    expect(
      validateInboundMessage({
        type: CMD_REMOVE_CONNECTED_RUN,
        correlationId: 'v-4',
        payload: { connectedRunId: 'crun-1', confirmed: true, extra: 1 }
      })
    ).toMatchObject({ ok: false, reason: 'invalid-payload' });
    expect(
      validateInboundMessage({
        type: CMD_REMOVE_CONNECTED_RUN,
        correlationId: 'v-5',
        payload: { connectedRunId: 'crun-1', confirmed: true }
      })
    ).toMatchObject({ ok: true });

    const t1 = await queue.enqueue('audit member 1');
    await queue.markInFlight(t1.id, 'run-a1');
    await queue.finish(t1.id, 'completed');
    const t2 = await queue.enqueue('audit member 2');

    const run = makeConnectedRun('crun-router', {
      rootNodeAttempts: { n1: [t1.id], n2: [t2.id] }
    });
    await seedConnectedRun(store, run);

    const { controller } = makeController(store, queue, logger, tmpRoot, sessionCleanup);
    const auditAppend = vi.fn(async () => undefined);
    const makeRouter = (overrides: Partial<RouterDeps> = {}) =>
      new MessageRouter({
        executeCommand: vi.fn(async () => undefined) as unknown as RouterDeps['executeCommand'],
        logger,
        audit: { append: auditAppend },
        isPrimary: () => true,
        isTrusted: () => true,
        removeConnectedRun: createConnectedRunRemoval({
          logger,
          queue,
          store,
          deleteTask: (id) => controller.deleteTask(id)
        }),
        ...overrides
      });

    // Untrusted workspace refusal
    const untrustedAcks: CommandAckMessage[] = [];
    await makeRouter({ isTrusted: () => false }).dispatch(
      { type: CMD_REMOVE_CONNECTED_RUN, correlationId: 'c-untrust', payload: { connectedRunId: 'crun-router', confirmed: true } },
      async (m) => { untrustedAcks.push(m); return true; }
    );
    expect(untrustedAcks[0]).toMatchObject({ status: 'rejected', reason: 'untrusted-workspace' });

    // Secondary window refusal
    const secondaryAcks: CommandAckMessage[] = [];
    await makeRouter({ isPrimary: () => false }).dispatch(
      { type: CMD_REMOVE_CONNECTED_RUN, correlationId: 'c-sec', payload: { connectedRunId: 'crun-router', confirmed: true } },
      async (m) => { secondaryAcks.push(m); return true; }
    );
    expect(secondaryAcks[0]).toMatchObject({ status: 'rejected', reason: 'secondary-window-readonly' });

    // Unwired host refusal
    const unwiredAcks: CommandAckMessage[] = [];
    const unwiredRouter = new MessageRouter({
      executeCommand: vi.fn(async () => undefined) as unknown as RouterDeps['executeCommand'],
      logger,
      audit: { append: auditAppend },
      isPrimary: () => true,
      isTrusted: () => true
    });
    await unwiredRouter.dispatch(
      { type: CMD_REMOVE_CONNECTED_RUN, correlationId: 'c-unwired', payload: { connectedRunId: 'crun-router', confirmed: true } },
      async (m) => { unwiredAcks.push(m); return true; }
    );
    expect(unwiredAcks[0]).toMatchObject({ status: 'rejected', reason: 'queue-ops-unavailable' });

    // Unknown connected run refusal
    const unknownAcks: CommandAckMessage[] = [];
    await makeRouter().dispatch(
      { type: CMD_REMOVE_CONNECTED_RUN, correlationId: 'c-unknown', payload: { connectedRunId: 'missing-run', confirmed: true } },
      async (m) => { unknownAcks.push(m); return true; }
    );
    expect(unknownAcks[0]).toMatchObject({ status: 'rejected', reason: 'unknown-connected-run-id' });

    // Happy path: accepted + 2 task-removed audit events
    const okAcks: CommandAckMessage[] = [];
    await makeRouter().dispatch(
      { type: CMD_REMOVE_CONNECTED_RUN, correlationId: 'c-ok', payload: { connectedRunId: 'crun-router', confirmed: true } },
      async (m) => { okAcks.push(m); return true; }
    );
    expect(okAcks[0]).toMatchObject({ status: 'accepted' });
    expect(auditAppend).toHaveBeenCalledTimes(2);
    expect(auditAppend).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        eventType: 'task-removed',
        payload: expect.objectContaining({
          taskId: t1.id,
          queueId: DEFAULT_QUEUE_ID,
          priorStatus: 'completed',
          runId: 'run-a1',
          cause: 'operator',
          sessionCleaned: true,
          sessionCleanupRefusal: null
        })
      })
    );
    expect(auditAppend).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        eventType: 'task-removed',
        payload: expect.objectContaining({
          taskId: t2.id,
          queueId: DEFAULT_QUEUE_ID,
          priorStatus: 'pending',
          runId: null,
          cause: 'operator',
          sessionCleaned: false,
          sessionCleanupRefusal: null
        })
      })
    );
  });

  it('303 BUG-003: removeConnectedRunWithCleanup transitions the relational SQLite runs row to cancelled with terminal_reason=connected-run-deleted', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-del-303-'));
    const sqlite = new SqliteApplicationStore({
      databasePath: path.join(tmpDir, 'state.db'),
      journalMode: 'wal'
    });
    try {
      const backing = new Map<string, unknown>();
      const legacy = {
        get: <T>(k: string, d?: T) => (backing.has(k) ? (backing.get(k) as T) : (d as T)),
        update: async (k: string, v: unknown) => {
          if (v === undefined) backing.delete(k);
          else backing.set(k, v);
        }
      };
      const mem = createSwitchableOperationalMemento(legacy);
      const now = 1_800_000_050_000;
      mem.attachSqlite(sqlite, 'scope-del-303', () => now);
      const { WorkspaceStateStore } = await import('../../../src/state/workspace-state');
      const store = new WorkspaceStateStore(mem);
      await store.initialize();
      const queue = new QueueManager(store);
      const logger = new SanitizedLogger();
      const ledgerStore = new ControlLedgerStore(store, logger);
      const workflow: WorkflowDefinition = {
        workflowId: 'wf-del-303',
        name: 'Delete SQLite 303',
        version: 1,
        startNodeIds: ['n1'],
        nodes: [{ nodeId: 'n1', kind: 'phase', phaseId: 'p1' }],
        connections: []
      };
      const phase: PhaseDefinition = {
        phaseId: 'p1',
        name: 'P1',
        version: 1,
        instruction: 'do p1'
      };
      const snap = createComposableWorkflowRunSnapshot({
        connectedRunId: 'cr-del-303',
        workflow,
        effectiveWorkflows: [workflow],
        effectivePhases: [phase],
        startedAt: now - 1000,
        queueId: DEFAULT_QUEUE_ID
      });
      expect(snap.outcome).toBe('created');
      if (snap.outcome !== 'created') return;
      await store.compareAndSetConnectedRun(snap.run, 0);

      const before = sqlite.writerConnection.get<{ status: string }>(
        `SELECT status FROM runs WHERE run_id = 'cr-del-303'`
      );
      expect(before?.status).toBe('queued');

      const res = await removeConnectedRunWithCleanup(
        {
          store,
          queue,
          logger,
          controlLedger: ledgerStore,
          deleteTask: async () => ({ ok: true }) as never
        },
        'cr-del-303'
      );
      expect(res.ok).toBe(true);

      const after = sqlite.writerConnection.get<{
        status: string;
        completed_at_ms: number | null;
        terminal_reason: string | null;
      }>(`SELECT status, completed_at_ms, terminal_reason FROM runs WHERE run_id = 'cr-del-303'`);
      expect(after).toEqual({
        status: 'cancelled',
        completed_at_ms: now,
        terminal_reason: 'connected-run-deleted'
      });
      expect(sqlite.writerConnection.all(`PRAGMA foreign_key_check`)).toEqual([]);
    } finally {
      sqlite.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
