// 265 BUG-003 (T025, FR-015, SC-008) — Queued `'pending'` vs. executing `'in-flight'`
// status parity across `readChildState`, `projectConnectedRun`, `isChildStateSettled`,
// `projectConnectedInvocations`, `resolveConnectedRunSqliteStatus`, launch/spawn timing,
// and continuing-node `controlLedger` `queueItemId` stamping.

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordConnectedWorkflowTransition } from '../../../../src/activation/run-safety-wiring';
import { createConnectedRunService } from '../../../../src/activation/ui-wiring';
import { AuditLogWriter } from '../../../../src/audit/audit-log-writer';
import { DEFAULT_QUEUE_ID } from '../../../../src/contracts/queue-identity';
import type { ControlLedger } from '../../../../src/contracts/control-ledger';
import type { PhaseDefinition } from '../../../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../../../src/contracts/workflow-definitions';
import { PhaseRunner } from '../../../../src/controller/phase-runner';
import { SchegentWorkflowController } from '../../../../src/controller/workflow-controller';
import { SanitizedLogger } from '../../../../src/lib/logger';
import { QueueManager } from '../../../../src/queue/queue-manager';
import type { ClaudeCliRunner } from '../../../../src/runner/claude-cli';
import type { InvocationRequest, RawInvocationOutput } from '../../../../src/runner/invocation-result';
import { PromptBuilder } from '../../../../src/runner/prompt-builder';
import { ZippedStreamBuffer } from '../../../../src/runner/zipped-stream-buffer';
import { GuardedRunService } from '../../../../src/services/guarded-run-service';
import { createHistoryRecorder } from '../../../../src/services/history-recorder';
import { validateRunRequest } from '../../../../src/services/run-request/run-request-validator';
import { TerminalTransitionCoordinator } from '../../../../src/services/terminal-transition-coordinator';
import { launchComposableWorkflow } from '../../../../src/services/workflow-execution/workflow-launcher';
import {
  buildWorkflowRunControlProjection,
  projectConnectedInvocations
} from '../../../../src/services/workflow-execution/workflow-control-projector';
import { attemptsForNode, type ConnectedWorkflowRun } from '../../../../src/state/connected-workflow-run';
import { ExecutionLeaseManager } from '../../../../src/state/execution-lease';
import { HistoryStore } from '../../../../src/state/history-store';
import { WorkspaceLockManager, type Clock, type Scheduler } from '../../../../src/state/lock';
import { resolveConnectedRunSqliteStatus } from '../../../../src/state/sqlite-operational-backing';
import type { WorkflowRun } from '../../../../src/state/workflow-run';
import { WorkspaceStateStore } from '../../../../src/state/workspace-state';
import type { Notifier } from '../../../../src/ui/notifications';
import {
  isChildStateSettled,
  projectConnectedRun
} from '../../../../src/ui/sidebar/connected-run-projector';
import type { SchegentStatusBar } from '../../../../src/ui/status-bar';
import { buildSpeckitCatalog } from '../../../fixtures/speckit-catalog-fixture';
import { removeTempRoot } from '../../../temp-root-cleanup';
import { FakeMemento } from '../../../fixtures/state/ownership-harness';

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

const TWO_PHASE_WORKFLOW: WorkflowDefinition = {
  workflowId: 'wf-parity',
  name: 'Parity',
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

describe('265 BUG-003: queued pending vs. executing in-flight status parity', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'schegent-265-bug003-'));
  });

  afterEach(async () => {
    await removeTempRoot(tmpRoot);
  });

  it('projects pending for queued entry and pre-existing eager in-flight records while keeping isChildStateSettled false and actions empty (FR-015, 088 FR-044)', async () => {
    const store = new WorkspaceStateStore(new FakeMemento());
    await store.initialize();
    const queue = new QueueManager(store);
    const historyStore = new HistoryStore(store);
    const service = createConnectedRunService(store, historyStore);

    const task = await queue.enqueue('queued entry', { queueId: DEFAULT_QUEUE_ID });
    expect(service.readChildState(task.id)).toBe('pending');
    expect(isChildStateSettled('pending')).toBe(false);
    expect(isChildStateSettled('in-flight')).toBe(false);
    expect(isChildStateSettled('completed')).toBe(true);
    expect(isChildStateSettled('failed')).toBe(true);
    expect(isChildStateSettled('canceled')).toBe(true);
    expect(isChildStateSettled(null)).toBe(true);

    // Pre-existing legacy connected run with eager status: 'in-flight' on a pending Task.
    const legacyRun: ConnectedWorkflowRun = Object.freeze({
      connectedRunId: 'wf-legacy',
      workflowId: 'wf-parity',
      graph: Object.freeze({
        ...TWO_PHASE_WORKFLOW,
        startNodeIds: Object.freeze(['first']),
        nodes: Object.freeze(TWO_PHASE_WORKFLOW.nodes.map((n) => Object.freeze({ ...n }))),
        connections: Object.freeze(TWO_PHASE_WORKFLOW.connections.map((c) => Object.freeze({ ...c })))
      }),
      pipelines: Object.freeze({}),
      nodes: Object.freeze({
        first: Object.freeze({
          nodeId: 'first',
          attempts: Object.freeze([Object.freeze({ queueItemId: task.id, startedAt: T0 })])
        })
      }),
      decisions: Object.freeze([]),
      revision: 1,
      startedAt: T0,
      queueId: DEFAULT_QUEUE_ID
    });
    const legacyProj = projectConnectedRun(legacyRun, service.readChildState);
    expect(legacyProj.nodes.find((n) => n.nodeId === 'first')?.state).toBe('pending');
    expect(legacyProj.nodes.every((n) => n.actions.length === 0)).toBe(true);

    // Composable pre-existing eager 'in-flight' attempt whose queue task is still 'pending'.
    const eagerComposable: ConnectedWorkflowRun = Object.freeze({
      ...legacyRun,
      connectedRunId: 'wf-eager',
      nodes: Object.freeze({}),
      invocations: Object.freeze({
        'wf-eager:root': Object.freeze({
          invocationId: 'wf-eager:root',
          rootRunId: 'wf-eager',
          parentInvocationId: null,
          parentCallNodeId: null,
          parentAttemptId: null,
          workflowId: 'wf-parity',
          depth: 0,
          nodePath: 'root',
          entryNodeId: 'first',
          activeNodeId: 'first',
          status: 'in-flight',
          boundInputs: Object.freeze({}),
          resolvedOutputs: Object.freeze({}),
          attemptsByNodeId: Object.freeze({
            first: Object.freeze([
              Object.freeze({
                attemptId: 'att-eager-1',
                attemptIndex: 1,
                rootRunId: 'wf-eager',
                invocationId: 'wf-eager:root',
                parentInvocationId: null,
                nodePath: 'first',
                nodeId: 'first',
                nodeKind: 'phase' as const,
                targetDefinitionId: 'first-phase',
                status: 'in-flight' as const,
                startedAt: T0,
                queueItemId: task.id,
                inputEnvelope: Object.freeze({
                  envelopeId: 'env-1',
                  invocationId: 'wf-eager:root',
                  targetNodeId: 'first',
                  source: 'launch' as const,
                  inputsByPort: Object.freeze({}),
                  localInputs: Object.freeze([]),
                  outputTargetOverrides: Object.freeze([]),
                  acceptedAt: T0
                }),
                declaredOutputs: Object.freeze({})
              })
            ])
          }),
          decisions: Object.freeze([]),
          startedAt: T0
        })
      })
    });
    const eagerInv = projectConnectedInvocations(
      eagerComposable,
      buildWorkflowRunControlProjection(eagerComposable),
      undefined,
      service.readChildState
    )?.at(0);
    expect(eagerInv?.attempts.at(0)?.status).toBe('pending');
    expect(eagerInv?.status).toBe('pending');
    expect(eagerInv?.allowedActions).toContain('cancel');
    expect(eagerInv?.allowedActions).toContain('pause');

    // Once the Task actually enters in-flight execution, readChildState & projection switch to 'in-flight'.
    await queue.markInFlight(task.id, 'leaf-run-1');
    expect(service.readChildState(task.id)).toBe('in-flight');
    const liveInv = projectConnectedInvocations(
      eagerComposable,
      buildWorkflowRunControlProjection(eagerComposable),
      undefined,
      service.readChildState
    )?.at(0);
    expect(liveInv?.attempts.at(0)?.status).toBe('in-flight');
    expect(liveInv?.status).toBe('in-flight');
  });

  it('tracks pending -> in-flight lifecycle, SQLite queued -> running status, execution startedAt, and controlLedger queueItemId on continuing nodes', async () => {
    const logger = new SanitizedLogger();
    const audit = new AuditLogWriter({ workspaceRoot: tmpRoot }, logger);
    const store = new WorkspaceStateStore(new FakeMemento());
    await store.initialize();
    const queue = new QueueManager(store);
    const clock = new FrozenClock();
    const lock = new WorkspaceLockManager(store, 'window-a', clock, noopScheduler);
    await lock.tryAcquire();
    const leaseManager = new ExecutionLeaseManager(store, 'window-a', clock, noopScheduler);
    const historyStore = new HistoryStore(store);
    const service = createConnectedRunService(store, historyStore);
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

    let midRunAttemptStatus: string | undefined;
    let midRunSqliteStatus: string | undefined;
    let midRunStartedAt: number | undefined;
    let midRunEnqueuedAt: number | undefined;

    const invoke = vi.fn(async (req: InvocationRequest): Promise<RawInvocationOutput> => {
      if (req.phase === 'first-phase') {
        const wf = store.getConnectedRun('wf-1')!;
        const att = attemptsForNode(wf.invocations?.['wf-1:root'], 'first').at(0);
        midRunAttemptStatus = att?.status;
        midRunStartedAt = att?.startedAt;
        midRunEnqueuedAt = att?.enqueuedAt;
        midRunSqliteStatus = resolveConnectedRunSqliteStatus(wf, false);
        // Pause queue before first finishes? No, pause right after onRunTerminal via a hook below.
      }
      return {
        stdoutBuffer: buffer(cleanStdout(req.phase)),
        stderrBuffer: buffer(''),
        exitCode: 0,
        killed: false,
        timedOut: false,
        durationMs: 1
      };
    });
    const controller = new SchegentWorkflowController(
      new PhaseRunner({
        runner: {
          invoke,
          cancelActive: vi.fn(() => false),
          hasActiveProcess: false
        } as unknown as ClaudeCliRunner,
        promptBuilder: new PromptBuilder(),
        auditWriter: audit,
        logger
      }),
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
        terminalTransitions,
        executionLease: leaseManager,
        onRunTerminal: async (run: WorkflowRun) => {
          // Pause queue right before second phase auto-drains so we inspect queued continuing node!
          await queue.setQueuePausedState(true, DEFAULT_QUEUE_ID, 'operator-paused', 'operator');
          await recordConnectedWorkflowTransition(
            { workspaceRoot: tmpRoot, store, logger, historyStore, getGuardedRun: () => guardedRun },
            run
          );
        }
      }
    );

    const validated = await validateRunRequest(
      {
        pipelineId: TWO_PHASE_WORKFLOW.workflowId,
        workflowId: TWO_PHASE_WORKFLOW.workflowId,
        entryNodeId: 'first',
        inputs: [],
        supplemental: [],
        outputs: []
      },
      {
        workflow: {
          rootWorkflow: TWO_PHASE_WORKFLOW,
          workflows: [TWO_PHASE_WORKFLOW],
          phases: [FIRST_PHASE, SECOND_PHASE]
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
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const launched = await launchComposableWorkflow(
      {
        guardedRun,
        logger,
        connectedRuns: store,
        isChildSettled: (id) => isChildStateSettled(service.readChildState(id)),
        readPriorRunOutputs: (id) => historyStore.outputsFor(id)
      },
      {
        connectedRunId: 'wf-1',
        envelope: validated.plan,
        workspaceRoot: tmpRoot,
        startedAt: T0,
        queueId: DEFAULT_QUEUE_ID
      }
    );
    expect(launched.outcome).toBe('started');

    // (1) Before drain: entry attempt is 'pending' (NOT 'in-flight'), SQLite status is 'queued'.
    const queuedWf = store.getConnectedRun('wf-1')!;
    const queuedFirstAtt = attemptsForNode(queuedWf.invocations?.['wf-1:root'], 'first').at(0)!;
    expect(queuedFirstAtt.status).toBe('pending');
    expect(queuedFirstAtt.enqueuedAt).toBe(T0);
    expect(resolveConnectedRunSqliteStatus(queuedWf, false)).toBe('queued');
    const queuedProj = projectConnectedRun(queuedWf, service.readChildState);
    expect(queuedProj.nodes.find((n) => n.nodeId === 'first')?.state).toBe('pending');
    expect(queuedProj.invocations?.at(0)?.attempts.at(0)?.status).toBe('pending');
    expect(queuedProj.invocations?.at(0)?.attempts.at(0)?.enqueuedAt).toBe(T0);
    expect(queuedProj.invocations?.at(0)?.status).toBe('pending');

    // Start queue and advance clock past T0.
    clock.advance(5_000);
    await guardedRun.applyStartQueueIntent(
      { startMode: 'now', source: 'operator-restart' },
      { queueId: DEFAULT_QUEUE_ID }
    );
    await controller.drainQueuedWork(DEFAULT_QUEUE_ID);
    await controller.drainedRunsSettled();

    // (2) During active execution of `first`: attempt was 'in-flight', SQLite was 'running',
    //     and execution `startedAt` was stamped distinctly from `enqueuedAt`.
    expect(midRunAttemptStatus).toBe('in-flight');
    expect(midRunSqliteStatus).toBe('running');
    expect(midRunEnqueuedAt).toBe(T0);
    expect(midRunStartedAt).toBeDefined();
    expect(midRunStartedAt!).toBeGreaterThanOrEqual(T0);

    // (3) After `first` finishes while queue is paused, continuing node `second` is queued:
    //     attempt is 'pending', SQLite status returns to 'queued', and controlLedger attempt has queueItemId!
    const afterFirstWf = store.getConnectedRun('wf-1')!;
    const secondAtt = attemptsForNode(afterFirstWf.invocations?.['wf-1:root'], 'second').at(0)!;
    expect(secondAtt.status).toBe('pending');
    expect(secondAtt.queueItemId).toBeDefined();
    expect(resolveConnectedRunSqliteStatus(afterFirstWf, false)).toBe('queued');
    const afterFirstProj = projectConnectedRun(afterFirstWf, service.readChildState);
    expect(afterFirstProj.nodes.find((n) => n.nodeId === 'second')?.state).toBe('pending');
    expect(afterFirstProj.invocations?.at(0)?.attempts.find((a) => a.nodeId === 'second')?.status).toBe('pending');

    const rawLedger = store.getRawControlLedger() as ControlLedger | undefined;
    const ledgerRootId = afterFirstWf.controlState?.ledgerRunId ?? 'wf-1';
    const ledgerSecondAttempt = rawLedger?.roots[ledgerRootId]?.attemptsById[secondAtt.attemptId];
    expect(ledgerSecondAttempt?.queueItemId).toBe(secondAtt.queueItemId);
  });

  // Round 10 L079 — memoize child lookups within a single listProjections pass
  // and index history by task id until it changes, while keeping direct
  // readChildState calls live for launch/continuation checks.
  it('calls store.getRequest at most once per unique child task during listProjections while keeping readChildState live (L079)', async () => {
    const store = new WorkspaceStateStore(new FakeMemento());
    await store.initialize();
    const queue = new QueueManager(store);
    const historyStore = new HistoryStore(store);
    const service = createConnectedRunService(store, historyStore);

    const t1 = await queue.enqueue('child one', { queueId: DEFAULT_QUEUE_ID });
    const t2 = await queue.enqueue('child two', { queueId: DEFAULT_QUEUE_ID });
    await historyStore.append(DEFAULT_QUEUE_ID, {
      runId: 'hist-run-1',
      featureId: 'cleared-task-1',
      descriptionPreview: 'cleared child',
      terminalStatus: 'completed',
      startedAt: '2026-08-12T00:00:00.000Z',
      completedAt: '2026-08-12T00:01:00.000Z',
      durationMs: 60_000,
      lastErrorSummary: null,
      auditLogPointer: 'runId:hist-run-1'
    });

    const run: ConnectedWorkflowRun = Object.freeze({
      connectedRunId: 'wf-memo',
      workflowId: 'wf-parity',
      graph: Object.freeze({
        ...TWO_PHASE_WORKFLOW,
        startNodeIds: Object.freeze(['first']),
        nodes: Object.freeze(TWO_PHASE_WORKFLOW.nodes.map((n) => Object.freeze({ ...n }))),
        connections: Object.freeze(TWO_PHASE_WORKFLOW.connections.map((c) => Object.freeze({ ...c })))
      }),
      pipelines: Object.freeze({}),
      nodes: Object.freeze({
        first: Object.freeze({
          nodeId: 'first',
          attempts: Object.freeze([
            Object.freeze({ queueItemId: 'cleared-task-1', startedAt: T0 }),
            Object.freeze({ queueItemId: t1.id, startedAt: T0 + 1 })
          ])
        }),
        second: Object.freeze({
          nodeId: 'second',
          attempts: Object.freeze([Object.freeze({ queueItemId: t2.id, startedAt: T0 + 2 })])
        })
      }),
      decisions: Object.freeze([]),
      revision: 1,
      startedAt: T0,
      queueId: DEFAULT_QUEUE_ID
    });
    await store.compareAndSetConnectedRun(run, 0);

    const getRequestSpy = vi.spyOn(store, 'getRequest');
    const projections = service.listProjections();
    expect(projections).toHaveLength(1);
    expect(projections[0]?.nodes.find((n) => n.nodeId === 'first')?.state).toBe('pending');
    expect(projections[0]?.nodes.find((n) => n.nodeId === 'second')?.state).toBe('pending');

    const callsPerId = new Map<string, number>();
    for (const [id] of getRequestSpy.mock.calls) {
      callsPerId.set(id, (callsPerId.get(id) ?? 0) + 1);
    }
    expect(callsPerId.get(t1.id)).toBe(1);
    expect(callsPerId.get(t2.id)).toBe(1);
    expect(callsPerId.get('cleared-task-1')).toBe(1);

    // Launch/continuation readChildState stays live when queue or history changes.
    await queue.markInFlight(t1.id, 'live-run-1');
    expect(service.readChildState(t1.id)).toBe('in-flight');
    expect(service.readChildState('cleared-task-1')).toBe('completed');
    await historyStore.append(DEFAULT_QUEUE_ID, {
      runId: 'hist-run-2',
      featureId: 'cleared-task-2',
      descriptionPreview: 'new cleared child',
      terminalStatus: 'failed',
      startedAt: '2026-08-12T00:02:00.000Z',
      completedAt: '2026-08-12T00:03:00.000Z',
      durationMs: 60_000,
      lastErrorSummary: null,
      auditLogPointer: 'runId:hist-run-2'
    });
    expect(service.readChildState('cleared-task-2')).toBe('failed');
  });
});
