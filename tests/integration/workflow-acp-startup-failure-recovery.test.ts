import { DEFAULT_ACP_RUNTIME_PORTS } from '../../src/services/acp-runtime/default-runner-ports';
/**
 * 333 BUG-001 (FR-009, SC-010) — ACP startup failure & delayed-retry control-ledger
 * reconciliation on real WAL SQLite stores.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { reconcileComposableWorkflowRuns } from '../../src/activation/run-safety-wiring';
import { createDesktopOwnershipFenceForStore } from '../../src/activation/workflow-ownership-fence';
import { AuditLogWriter } from '../../src/audit/audit-log-writer';
import { OWNER_FOR_TESTS } from '../../src/audit/audit-write-authority';
import type { BackendRunner } from '../../src/contracts/backend-runner';
import type { ControlLedger } from '../../src/contracts/control-ledger';
import type { PhaseDefinition } from '../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../src/contracts/workflow-definitions';
import type { PhaseDef, PipelineCatalog } from '../../src/config/pipeline-config';
import { PhaseRunner } from '../../src/controller/phase-runner';
import { PhaseSequencer, nextOverridesAfterSkip } from '../../src/controller/phase-sequencer';
import { RetryHandler } from '../../src/controller/retry-handler';
import { SanitizedLogger } from '../../src/lib/logger';
import { QueueManager } from '../../src/queue/queue-manager';
import { AcpBackedRunner } from '../../src/runner/acp-backed-runner';
import { PromptBuilder } from '../../src/runner/prompt-builder';
import { GuardedRunService } from '../../src/services/guarded-run-service';
import { RetryCoordinator } from '../../src/services/retry-coordinator';
import { RunDriver } from '../../src/services/run-driver';
import { validateRunRequest } from '../../src/services/run-request/run-request-validator';
import { SqliteApplicationStore } from '../../src/services/sqlite-store';
import {
  createComposableWorkflowRunSnapshot,
  createNodeAttemptRecord
} from '../../src/services/workflow-execution/connected-run-factory';
import {
  createProductionWorkflowComposition,
  registerProductionWorkflowComposition,
  unregisterProductionWorkflowComposition
} from '../../src/services/workflow-execution/production-workflow-composition';
import {
  recordNodeAttempt,
  resolveRootInvocationId,
  upsertInvocationFrame,
  type ConnectedWorkflowRun
} from '../../src/state/connected-workflow-run';
import { ExecutionLeaseManager } from '../../src/state/execution-lease';
import { WorkspaceLockManager, type Scheduler } from '../../src/state/lock';
import { createDiskOwnershipFs } from '../../src/state/ownership-fs';
import { createSwitchableOperationalMemento } from '../../src/state/sqlite-operational-backing';
import type { WorkflowRun } from '../../src/state/workflow-run';
import { WorkspaceStateStore, type Memento } from '../../src/state/workspace-state';
import { removeTempRoot } from '../temp-root-cleanup';

const QUALIFIED_PLATFORM = { os: 'darwin' as const, arch: 'arm64' as const, locality: 'local' as const };

const CLEAN_MODEL_TEXT = [
  'Completed specify cleanly.',
  '=== SCHEGENT AUDIT LOG ===',
  'files_created: []',
  'files_modified: []',
  'files_deleted: []',
  'commands_executed: []',
  'metrics: {}',
  '=== END AUDIT LOG ===',
  '[SCHEGENT_STATUS: CLEAR]'
].join('\n');

const noopScheduler: Scheduler = {
  setInterval() {
    return { clear() {} };
  }
};

function createMemoryMemento(): Memento {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string, defaultValue?: T): T | undefined {
      return map.has(key) ? (map.get(key) as T) : defaultValue;
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) map.delete(key);
      else map.set(key, structuredClone(value));
    }
  };
}

function makeStubInner(): BackendRunner {
  return {
    hasActiveProcess: false,
    invoke: async () => {
      throw new Error('inner CLI runner must not execute under ACP');
    },
    cancelActive: () => false,
    settleTeardowns: async () => [],
    close: () => undefined
  };
}

function makeEmptyCatalog(): PipelineCatalog {
  return {
    phases: [],
    pipelines: [],
    models: { claude: [], codex: [], agy: [] },
    defaultPipelineId: 'default',
    phasesById: new Map(),
    pipelinesById: new Map()
  };
}

function stampQueueItemOnRawLedger(
  rawLedger: unknown,
  ledgerRunId: string,
  attemptId: string,
  queueItemId: string
): { readonly ok: true; readonly nextLedger: unknown } {
  if (typeof rawLedger !== 'object' || rawLedger === null || !('roots' in rawLedger)) {
    return { ok: true, nextLedger: rawLedger };
  }
  const ledger = rawLedger as ControlLedger;
  const root = Object.hasOwn(ledger.roots, ledgerRunId) ? ledger.roots[ledgerRunId] : undefined;
  if (root === undefined) return { ok: true, nextLedger: rawLedger };
  const attempt = Object.hasOwn(root.attemptsById, attemptId) ? root.attemptsById[attemptId] : undefined;
  if (attempt === undefined) return { ok: true, nextLedger: rawLedger };
  return {
    ok: true,
    nextLedger: Object.freeze({
      ...ledger,
      roots: {
        ...ledger.roots,
        [ledgerRunId]: Object.freeze({
          ...root,
          attemptsById: {
            ...root.attemptsById,
            [attemptId]: Object.freeze({ ...attempt, queueItemId })
          }
        })
      }
    })
  };
}

function buildWorkflowFixture(withResultContract: boolean): {
  readonly phaseDef: PhaseDef;
  readonly phaseDefinition: PhaseDefinition;
  readonly workflow: WorkflowDefinition;
} {
  const phaseDef: PhaseDef = {
    id: 'specify',
    name: 'Specify',
    runner: 'claude',
    instruction: 'Execute specify phase',
    sideEffects: 'none',
    hostVerification: 'model-token',
    ...(withResultContract
      ? {
          resultContract: {
            version: 1 as const,
            operator: 'structured-result' as const,
            operatorVersion: 1 as const,
            fields: [
              { fieldId: 'ready', type: 'boolean' as const, required: true, selector: ['ready'] }
            ],
            source: { kind: 'backend-result' as const },
            completion: {
              version: 1 as const,
              kind: 'typed' as const,
              test: {
                left: { source: 'result-field' as const, fieldId: 'ready' },
                operator: 'equals' as const,
                right: true
              }
            }
          }
        }
      : {})
  };
  const phaseDefinition: PhaseDefinition = {
    phaseId: 'specify',
    version: 1,
    name: 'Specify',
    runner: 'claude',
    sideEffects: 'none',
    instruction: 'Execute specify phase'
  };
  const workflow: WorkflowDefinition = {
    workflowId: 'wf-acp-startup',
    version: 1,
    name: 'ACP Startup Recovery Test',
    nodes: [{ nodeId: 'step1', kind: 'phase', phaseId: 'specify', label: 'Specify step' }],
    connections: [],
    startNodeIds: ['step1']
  };
  return { phaseDef, phaseDefinition, workflow };
}

const tempRoots: string[] = [];

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) await removeTempRoot(dir);
  }
});

async function setupHarness(opts: {
  readonly withResultContract: boolean;
  readonly connectedRunId: string;
  readonly bridgeScriptPath: string;
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schegent-acp-startup-rec-'));
  tempRoots.push(root);
  const dbPath = path.join(root, 'state.db');
  const scopeId = 'acp-startup-scope';
  const ownershipDir = path.join(root, '.schegent', 'ownership');
  const dummyCli = path.join(root, 'fake-claude.sh');
  fs.writeFileSync(dummyCli, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const openStore = async (ownerId: string) => {
    const sqlite = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
    const memento = createSwitchableOperationalMemento(createMemoryMemento());
    memento.attachSqlite(sqlite, scopeId);
    const store = new WorkspaceStateStore(memento);
    store.useOwnershipStorage(createDiskOwnershipFs({ workspaceRoot: root, ownershipDir }), ownershipDir);
    await store.initialize();
    const lock = new WorkspaceLockManager(store, ownerId, { now: () => Date.now() }, noopScheduler);
    await lock.tryAcquire();
    store.bindPrimacyClaimSource(lock);
    const lease = new ExecutionLeaseManager(store, ownerId, { now: () => Date.now() }, noopScheduler);
    await lease.tryAcquire('default');
    store.bindRunClaimSource(lease);
    const queue = new QueueManager(store);
    const logger = new SanitizedLogger();
    const desktopFence = createDesktopOwnershipFenceForStore(store);
    const composition = createProductionWorkflowComposition({
      store,
      workspaceRoot: root,
      isWorkspaceTrusted: () => true,
      ...desktopFence,
      requireLiveFenceVerifier: true
    });
    registerProductionWorkflowComposition(store, composition);
    return { sqlite, store, lock, lease, queue, logger, desktopFence, composition };
  };

  const session = await openStore('win-attempt-1');
  const { phaseDef, phaseDefinition, workflow } = buildWorkflowFixture(opts.withResultContract);
  const now = Date.now();
  const validated = await validateRunRequest(
    {
      pipelineId: workflow.workflowId,
      workflowId: workflow.workflowId,
      entryNodeId: 'step1',
      inputs: [],
      supplemental: [],
      outputs: []
    },
    {
      workflow: { rootWorkflow: workflow, workflows: [workflow], phases: [phaseDefinition] },
      workspaceRoot: root,
      now,
      localInputs: {
        checkFile: async () => ({ ok: true }),
        checkFolder: async () => ({ ok: true })
      },
      outputProbe: { exists: async () => false },
      priorOutputs: { outputsFor: () => null }
    }
  );
  if (!validated.ok || validated.plan.frozenClosure === undefined) {
    throw new Error('Failed to validate test workflow');
  }
  const snap = createComposableWorkflowRunSnapshot({
    connectedRunId: opts.connectedRunId,
    workflow,
    entryNodeId: 'step1',
    frozenClosure: validated.plan.frozenClosure,
    boundInputs: {},
    startedAt: now,
    queueId: 'default'
  });
  if (snap.outcome !== 'created') throw new Error('Snapshot creation failed');

  const rootInvId = resolveRootInvocationId(snap.run);
  const fence = session.desktopFence.resolveExecutionFence(snap.run, 'default');
  const prepRoot = await session.composition.controlAdmission.prepareRootLink({
    ledgerRunId: opts.connectedRunId,
    connectedRunId: opts.connectedRunId,
    rootWorkflowId: workflow.workflowId,
    queueId: 'default',
    fence,
    rootFrameKey: rootInvId,
    rootInvocationId: rootInvId
  });
  if (!prepRoot.ok) throw new Error(prepRoot.message);
  const actRoot = await session.composition.controlAdmission.activateRootLink({
    ledgerRunId: opts.connectedRunId,
    connectedRunId: opts.connectedRunId,
    fence
  });
  if (!actRoot.ok) throw new Error(actRoot.message);

  const attemptId = `${rootInvId}:step1:attempt-1`;
  const prepAtt = await session.composition.controlAdmission.prepareAttempt({
    ledgerRunId: opts.connectedRunId,
    connectedRunId: opts.connectedRunId,
    workflowId: workflow.workflowId,
    frameKey: rootInvId,
    invocationId: rootInvId,
    nodeId: 'step1',
    attemptId,
    attemptIndex: 1,
    backend: 'claude',
    quotaKeys: ['claude/default'],
    queueId: 'default',
    fence,
    hasSideEffects: false
  });
  if (!prepAtt.ok) throw new Error(prepAtt.message);
  const commitAtt = await session.composition.controlAdmission.commitAttempt(prepAtt.token);
  if (!commitAtt.ok) throw new Error(commitAtt.message);

  const queueItemId = `task-${opts.connectedRunId}-1`;
  const linkedRun: ConnectedWorkflowRun = Object.freeze({
    ...snap.run,
    controlState: prepRoot.controlState
  });
  const rootFrame = linkedRun.invocations![rootInvId]!;
  const pendingAttempt = createNodeAttemptRecord({
    frame: rootFrame,
    nodeId: 'step1',
    nodeKind: 'phase',
    targetDefinitionId: 'specify',
    inputEnvelope: {
      envelopeId: `${attemptId}:env`,
      invocationId: rootInvId,
      targetNodeId: 'step1',
      source: 'binding',
      inputsByPort: {},
      localInputs: [],
      outputTargetOverrides: [],
      acceptedAt: now
    },
    startedAt: now,
    attemptId,
    attemptIndex: 1,
    status: 'in-flight',
    queueItemId
  });
  const boundRun: ConnectedWorkflowRun = Object.freeze({
    ...upsertInvocationFrame(linkedRun, recordNodeAttempt(rootFrame, pendingAttempt)),
    revision: 1
  });
  const guardedRun = new GuardedRunService({
    isWorkspaceTrusted: () => true,
    lock: session.lock,
    queue: session.queue,
    controller: { getCatalog: makeEmptyCatalog },
    logger: session.logger,
    store: session.store,
    catalogProvider: makeEmptyCatalog
  });
  const atomicRes = await guardedRun.admitComposableWorkflowLaunchAtomically({
    req: {
      description: 'ACP startup recovery task',
      scheduledAt: now,
      via: 'webview',
      queueId: 'default',
      workflowOccurrence: {
        rootRunId: opts.connectedRunId,
        invocationId: rootInvId,
        parentInvocationId: null,
        nodePath: '/step1',
        attemptId,
        attemptIndex: 1
      }
    },
    queueItemId,
    connectedRun: boundRun,
    mutateControlLedger: async (raw) =>
      stampQueueItemOnRawLedger(raw, opts.connectedRunId, attemptId, queueItemId)
  });
  if (atomicRes.outcome !== 'enqueued') throw new Error(`admit failed: ${atomicRes.outcome}`);
  await session.queue.markInFlight(queueItemId, opts.connectedRunId);

  const buildDriver = (
    activeSession: Awaited<ReturnType<typeof openStore>>,
    bridgePath: string,
    cliPath: string
  ) => {
    const auditWriter = new AuditLogWriter(
      {
        workspaceRoot: root,
        rotationSizeBytes: 5 * 1024 * 1024,
        rotationMaxAgeMs: 86_400_000,
        retentionMaxArchives: 3,
        retentionMaxArchiveAgeMs: 86_400_000,
        authority: OWNER_FOR_TESTS
      },
      activeSession.logger
    );
    const acpRunner = new AcpBackedRunner({
      runtimePorts: DEFAULT_ACP_RUNTIME_PORTS,
      kind: 'claude',
      inner: makeStubInner(),
      bridgeScriptPath: bridgePath,
      primaryWorkspaceRoot: root,
      platform: QUALIFIED_PLATFORM
    });
    const phaseRunner = new PhaseRunner({
      runner: acpRunner,
      promptBuilder: new PromptBuilder(),
      auditWriter,
      logger: activeSession.logger
    });
    const persistTransition = async (_prev: WorkflowRun, next: WorkflowRun): Promise<WorkflowRun> => {
      await activeSession.store.setRun('default', next, activeSession.store.runCommitClaim('default'));
      return next;
    };
    const retryCoordinator = new RetryCoordinator({
      store: activeSession.store,
      queue: activeSession.queue,
      statusBar: { update: () => undefined } as never,
      notifier: {
        info: async () => undefined,
        warn: async () => undefined,
        error: async () => undefined
      } as never,
      persistTransition,
      auditWriter,
      logger: activeSession.logger,
      createRetryHandler: (handlerDeps) => new RetryHandler(handlerDeps),
      getRetryCap: () => 5,
      timer: { set: () => ({ clear: () => undefined }) },
      onBackoffElapsed: () => undefined
    });
    const sequencer = new PhaseSequencer();
    const driver = new RunDriver({
      execution: {
        runner: phaseRunner,
        sequencer: {
          decideBeforePhase: (input) => sequencer.decideBeforePhase(input),
          decideAfterPhase: (input) => sequencer.decideAfterPhase(input),
          liveRetryPolicyOf: (options) => sequencer.liveRetryPolicyOf(options),
          isVerificationPhase: (phase) => sequencer.isVerificationPhase(phase),
          decideAfterOptionalTerminalFailure: (input) => sequencer.decideAfterOptionalTerminalFailure(input),
          nextOverridesAfterSkip
        },
        monitor: { check: async () => ({ outcome: 'ok' }) } as never,
        retryCoordinator,
        isContinueGate: { consume: () => false } as never
      },
      persistence: {
        store: activeSession.store,
        queue: activeSession.queue,
        historyRecorder: { record: async () => ({ outcome: 'recorded' }) } as never,
        persistTransition
      },
      presentation: {
        statusBar: { update: () => undefined } as never,
        notifier: {
          info: async () => undefined,
          warn: async () => undefined,
          error: async () => undefined
        } as never
      },
      audit: {
        emitOptionalPhaseFailureContinued: async () => undefined,
        emitRunEndedBreakpointAudit: async () => undefined,
        appendBreakpointAudit: async () => undefined,
        appendPhaseControlAudit: async () => undefined,
        appendRunnerProbeFailedAudit: async () => undefined,
        emitTaskLifecycleAudit: async () => undefined
      },
      lifecycle: {
        scheduleAutoDrain: () => undefined
      },
      logger: activeSession.logger,
      lock: activeSession.lock,
      options: {
        cliPath,
        cwd: root,
        timeoutMs: 10_000,
        iterationCap: 3,
        defaultRunnerKind: 'claude'
      }
    });
    return { driver, retryCoordinator };
  };

  const initialRun: WorkflowRun = {
    id: `phase-run-${opts.connectedRunId}`,
    featureId: queueItemId,
    featureDir: root,
    startedAt: now,
    lastTransitionAt: now,
    status: 'running',
    currentPhase: 'specify',
    currentIteration: 0,
    pipeline: {
      id: 'pipe-acp-startup',
      name: 'ACP Startup',
      phases: [phaseDef]
    },
    defaultRunnerKind: 'claude',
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
    creditPause: null
  };
  await session.store.setRun('default', initialRun, session.store.runCommitClaim('default'));

  return {
    root,
    dbPath,
    dummyCli,
    session,
    openStore,
    buildDriver,
    initialRun,
    attemptId,
    queueItemId
  };
}

describe('333 BUG-001 (FR-009, SC-010) — ACP startup refusal and delayed-retry ledger reconciliation', () => {
  it('resets pre-prompt group-gone open refusal to pending-dispatch on delayed retry, survives reload cleanly, and succeeds on Attempt 2', async () => {
    const tmpBridgeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schegent-bridge-fixtures-'));
    tempRoots.push(tmpBridgeDir);
    const crashingBridge = path.join(tmpBridgeDir, 'crashing-bridge.js');
    fs.writeFileSync(
      crashingBridge,
      'process.stderr.write("mach_vm_read(0x16f1c4000, 0x8000): (os/kern) invalid address (1)\\n"); process.exit(1);\n',
      'utf8'
    );
    const healthyBridge = path.join(tmpBridgeDir, 'healthy-bridge.js');
    fs.writeFileSync(
      healthyBridge,
      `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'healthy-bridge', version: '1.0.0' },
        agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }
      }
    });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-claude-session-1' } });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ${JSON.stringify(CLEAN_MODEL_TEXT)} }
        }
      }
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      'utf8'
    );

    const h = await setupHarness({
      withResultContract: false,
      connectedRunId: 'wf-delayed-retry-1',
      bridgeScriptPath: crashingBridge
    });

    const recordedStartedPids: Array<number | undefined> = [];
    const origStarted = h.session.composition.controlAdmission.recordAttemptStarted.bind(
      h.session.composition.controlAdmission
    );
    h.session.composition.controlAdmission.recordAttemptStarted = async (input) => {
      recordedStartedPids.push(input.pid);
      return origStarted(input);
    };

    const { driver: driver1 } = h.buildDriver(h.session, crashingBridge, h.dummyCli);
    await driver1.drive(h.initialRun, 'ACP startup refusal test');

    // 1) onAfterSpawn ran during Attempt 1 with a real child PID despite initialize failure.
    expect(recordedStartedPids.length).toBeGreaterThanOrEqual(1);
    expect(typeof recordedStartedPids.at(0)).toBe('number');

    // 2) Run paused on delayed retry and ledger attempt was reset back to pending-dispatch.
    const pausedRun = h.session.store.getRun('default');
    expect(pausedRun?.status).toBe('paused');
    expect(pausedRun?.pendingRetryAt).not.toBeNull();
    const afterAttempt1Root = h.session.composition.ledgerStore.getRoot('wf-delayed-retry-1');
    const afterAttempt1Att = afterAttempt1Root?.attemptsById[h.attemptId];
    expect(afterAttempt1Att?.stage).toBe('pending-dispatch');
    expect(afterAttempt1Att?.spawnIntentAt).toBeUndefined();
    expect(afterAttempt1Att?.startedAt).toBeUndefined();
    expect(afterAttempt1Att?.pid).toBeUndefined();

    // Close window 1 cleanly before simulated reload.
    unregisterProductionWorkflowComposition(h.session.store);
    await h.session.lease.release('default');
    await h.session.lock.release();
    h.session.sqlite.close();

    // 3) Simulate full reload and run reconcileComposableWorkflowRuns.
    const reloaded = await h.openStore('win-attempt-2');
    try {
      await reconcileComposableWorkflowRuns({
        store: reloaded.store,
        logger: reloaded.logger,
        workspaceRoot: h.root
      });

      const reloadedRoot = reloaded.composition.ledgerStore.getRoot('wf-delayed-retry-1');
      expect(reloadedRoot?.status).toBe('in-flight');
      expect(reloadedRoot?.pauseCause).toBeUndefined();
      const reloadedAtt = reloadedRoot?.attemptsById[h.attemptId];
      expect(reloadedAtt?.stage).toBe('pending-dispatch');
      const reloadedRead = reloaded.composition.ledgerStore.read();
      expect(reloadedRead.ok).toBe(true);
      if (reloadedRead.ok) {
        for (const permit of Object.values(reloadedRead.ledger.permits)) {
          expect(permit.status).not.toBe('held-uncertain');
        }
      }

      // 4) Attempt 2 resumes with a healthy bridge and completes cleanly without invalid-attempt-stage.
      const resumedRun: WorkflowRun = {
        ...reloaded.store.getRun('default')!,
        status: 'running',
        pendingRetryAt: null,
        pendingRetryCause: null
      };
      await reloaded.store.setRun('default', resumedRun, reloaded.store.runCommitClaim('default'));
      const { driver: driver2 } = h.buildDriver(reloaded, healthyBridge, h.dummyCli);
      await driver2.drive(resumedRun, 'ACP startup refusal test');

      const completedRun = reloaded.store.getRun('default');
      expect(completedRun?.status).toBe('completed');
      const finalAtt = reloaded.composition.ledgerStore.getRoot('wf-delayed-retry-1')?.attemptsById[h.attemptId];
      expect(finalAtt?.stage).toBe('started');
    } finally {
      unregisterProductionWorkflowComposition(reloaded.store);
      await reloaded.lease.release('default');
      await reloaded.lock.release();
      reloaded.sqlite.close();
    }
  });

  it('settles a terminal pre-prompt ACP startup failure via recordAttemptStartupFailure with settledMicrousd 0 and released permit', async () => {
    const tmpBridgeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schegent-bridge-term-'));
    tempRoots.push(tmpBridgeDir);
    const crashingBridge = path.join(tmpBridgeDir, 'crashing-bridge.js');
    fs.writeFileSync(
      crashingBridge,
      'process.stderr.write("mach_vm_read(0x16f1c4000, 0x8000): (os/kern) invalid address (1)\\n"); process.exit(1);\n',
      'utf8'
    );

    const h = await setupHarness({
      withResultContract: true,
      connectedRunId: 'wf-term-startup-1',
      bridgeScriptPath: crashingBridge
    });
    try {
      const { driver } = h.buildDriver(h.session, crashingBridge, h.dummyCli);
      await driver.drive(h.initialRun, 'Terminal startup failure test');

      const failedRun = h.session.store.getRun('default');
      expect(failedRun?.status).toBe('failed');

      const ledgerRead = h.session.composition.ledgerStore.read();
      expect(ledgerRead.ok).toBe(true);
      if (!ledgerRead.ok) throw new Error('expected readable ledger');
      const ledger = ledgerRead.ledger;
      const root = ledger.roots['wf-term-startup-1'];
      const attempt = root.attemptsById[h.attemptId];
      expect(attempt.stage).toBe('settled');
      expect(attempt.terminalStatus).toBe('failed');
      expect(attempt.settledMicrousd).toBe(0);
      expect(attempt.failureCode).toBe('acp-open-refused:transport-closed');
      if (attempt.permitId !== undefined) {
        expect(ledger.permits[attempt.permitId].status).toBe('released');
      }
    } finally {
      unregisterProductionWorkflowComposition(h.session.store);
      await h.session.lease.release('default');
      await h.session.lock.release();
      h.session.sqlite.close();
    }
  });
});
