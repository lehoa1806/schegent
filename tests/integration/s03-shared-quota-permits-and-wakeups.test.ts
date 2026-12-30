/**
 * Feature 351 (`FR-R10-08` `S03`) — End-to-end integration tests for:
 * 1. Shared quota permit arbitration & `L187` Gap 1 (`waiting-permit` on contention
 *    and `quota-capacity-unavailable` race loss, FIFO ascending-`sequence` dispatch,
 *    `quotaIdentity` & `permitWaitPosition` projection).
 * 2. `L187` Gap 2 (`release-uncertain-permit` fail-closed process-stop verification,
 *    atomic release on paused/intervention/canceled frames, resume unblocking, and
 *    waiting-Run wakeup).
 * 3. `M070` (`ControlWakeupPlanner` fake-clock wakeups, `operator-pause` and
 *    `idle-pending` / `operator-paused` queue isolation per Hard Rules 32 & 33, and
 *    crash-recovery clock reconciliation without renewing expired monitoring windows).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackendAvailabilityAdapter } from '../../src/contracts/backend-availability';
import type { PipelineCatalog } from '../../src/config/pipeline-config';
import type { PhaseDefinition } from '../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../src/contracts/workflow-definitions';
import { SanitizedLogger } from '../../src/lib/logger';
import { QueueManager } from '../../src/queue/queue-manager';
import { GuardedRunService } from '../../src/services/guarded-run-service';
import {
  buildControlProjection,
  ControlCommandService
} from '../../src/services/workflow-execution/control-command-service';
import {
  createProductionWorkflowComposition
} from '../../src/services/workflow-execution/production-workflow-composition';
import {
  phaseDispatchResultOf,
  startPhaseAttempt
} from '../../src/services/workflow-execution/phase-attempt-start';
import { WaitingBlockWakeupCoordinator } from '../../src/services/workflow-execution/waiting-block-wakeup-coordinator';
import { continueConnectedRun } from '../../src/services/workflow-execution/continuation-service';
import { launchWorkflow } from '../../src/services/workflow-execution/workflow-launcher';
import { MONITORING_WINDOW_DURATION_MS } from '../../src/services/workflow-execution/candidate-block-executor';
import {
  resolveRootInvocationId,
  type ConnectedWorkflowRun
} from '../../src/state/connected-workflow-run';
import {
  isNodeStartable,
  projectConnectedRun
} from '../../src/ui/sidebar/connected-run-projector';
import { WorkspaceStateStore, type Memento } from '../../src/state/workspace-state';

function makeMemoryMemento(): Memento {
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

function makeCandidateBlockFixture(): {
  readonly workflow: WorkflowDefinition;
  readonly phases: readonly PhaseDefinition[];
} {
  const phase: PhaseDefinition = {
    phaseId: 'phase-claude',
    name: 'Claude Phase',
    version: 1,
    runner: 'claude',
    instruction: 'Run claude candidate'
  };
  const workflow: WorkflowDefinition = {
    workflowId: 'wf-s03-cand',
    name: 'S03 Candidate Block',
    version: 1,
    startNodeIds: ['n1'],
    nodes: [{ nodeId: 'n1', kind: 'phase', phaseId: phase.phaseId }],
    connections: [],
    control: {
      version: 1,
      kind: 'candidate-block',
      availabilityPolicy: 'first-ready',
      maxDispatches: 6,
      candidates: [
        { candidateId: 'cand-1', nodeId: 'n1', priority: 1, maxAttempts: 3 }
      ]
    }
  };
  return { workflow, phases: [phase] };
}

const Q_A = '10000000-0000-4000-8000-000000000001';
const Q_B = '10000000-0000-4000-8000-000000000002';
const Q_C = '10000000-0000-4000-8000-000000000003';
const Q_EXP = '10000000-0000-4000-8000-000000000004';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

async function createS03Harness(options?: {
  readonly initialWallMs?: number;
  readonly getAvailabilityAdapter?: (kind: 'claude' | 'codex' | 'agy') => BackendAvailabilityAdapter;
  readonly verifyAttemptProcessStopped?: (input: {
    readonly rootRunId: string;
    readonly attemptId: string;
    readonly permitId: string;
    readonly pid?: number | undefined;
  }) => boolean;
  readonly queueLifecycleById?: Record<string, string>;
}) {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'schegent-s03-'));
  tempDirs.push(tmpRoot);
  const logger = new SanitizedLogger();
  const memento = makeMemoryMemento();
  const store = new WorkspaceStateStore(memento, logger);
  await store.initialize();
  const queue = new QueueManager(store, logger);
  const guardedRun = new GuardedRunService({
    isWorkspaceTrusted: () => true,
    lock: {
      hasPrimacy: async () => true,
      getOwnerId: () => 'test-owner'
    } as never,
    queue,
    controller: { scheduleAutoDrain: () => undefined } as never,
    logger,
    audit: { append: async () => undefined } as never,
    store,
    workspaceRoot: tmpRoot,
    defaultRunnerKind: 'claude'
  });

  let wallMs = options?.initialWallMs ?? 1_700_000_000_000;
  let monoMs = 50_000;
  let hostEpoch = 's03-epoch-1';
  const clock = {
    nowWallMs: () => wallMs,
    nowMonotonicMs: () => monoMs,
    get hostEpoch() {
      return hostEpoch;
    },
    advance(ms: number) {
      wallMs += ms;
      monoMs += ms;
    },
    setEpoch(next: string) {
      hostEpoch = next;
    }
  };

  const wokenQueues: string[] = [];
  const queueLifecycleById: Record<string, string> = {
    [Q_A]: 'running',
    [Q_B]: 'running',
    [Q_C]: 'running',
    ...(options?.queueLifecycleById ?? {})
  };

  const composition = createProductionWorkflowComposition({
    store,
    workspaceRoot: tmpRoot,
    clock,
    isWorkspaceTrusted: () => true,
    ...(options?.getAvailabilityAdapter !== undefined
      ? { getAvailabilityAdapter: options.getAvailabilityAdapter }
      : {}),
    ...(options?.verifyAttemptProcessStopped !== undefined
      ? { commandServiceDeps: { verifyAttemptProcessStopped: options.verifyAttemptProcessStopped } }
      : {})
  });

  const dispatchPhase = async (phaseInput: Parameters<typeof startPhaseAttempt>[1]) =>
    phaseDispatchResultOf(
      await startPhaseAttempt(
        { guardedRun, defaultRunnerKind: 'claude', logger },
        phaseInput,
        tmpRoot,
        { continuesWorkflow: true }
      )
    );

  const wakeupCoordinator = new WaitingBlockWakeupCoordinator({
    ledgerStore: composition.ledgerStore,
    connectedRuns: {
      get: (id) => store.getConnectedRun(id),
      compareAndSetConnectedRun: (next, rev) => store.compareAndSetConnectedRun(next, rev)
    },
    createCoordinatorDeps: () =>
      composition.createCoordinatorDeps({
        connectedRuns: store,
        dispatchPhase,
        workspaceRoot: tmpRoot
      }),
    isWorkspaceTrusted: () => true,
    isQueueAutoWakeAllowed: (queueId) => {
      const lc = queueLifecycleById[queueId];
      return lc !== 'operator-paused' && lc !== 'paused' && lc !== 'idle-pending';
    },
    wakeWorkflowQueue: (qId) => {
      wokenQueues.push(qId);
    },
    now: () => clock.nowWallMs()
  });
  composition.bindWakeupCoordinator(wakeupCoordinator);

  const ensureQueue = async (id: string): Promise<void> => {
    const reg = store.getQueueRegistry();
    if (reg.entries.some((e) => e.id === id)) return;
    await store.setQueueRegistry({
      ...reg,
      entries: [
        ...reg.entries,
        { id, name: id, position: reg.entries.length, schedule: null, createdAt: wallMs, updatedAt: wallMs }
      ],
      updatedAt: wallMs
    });
  };
  for (const qId of Object.keys(queueLifecycleById)) {
    if (qId !== 'default') {
      await ensureQueue(qId);
    }
  }

  return {
    tmpRoot,
    logger,
    store,
    queue,
    guardedRun,
    clock,
    composition,
    wakeupCoordinator,
    dispatchPhase,
    wokenQueues,
    queueLifecycleById,
    ensureQueue
  };
}

describe('Feature 351 (FR-R10-08 S03) — Shared Quota Permits, L187, and Durable Wakeups', () => {
  it('L187 Gap 1: parks contending Runs in waiting-permit with FIFO sequence order, survives quota-capacity-unavailable race loss, and wakes strictly oldest waiter on release', async () => {
    const h = await createS03Harness();
    const { workflow, phases } = makeCandidateBlockFixture();

    const launchOnQueue = (runId: string, queueId: string) =>
      launchWorkflow(
        {
          connectedRuns: h.store,
          guardedRun: h.guardedRun,
          productionComposition: h.composition,
          isChildSettled: () => true,
          logger: h.logger
        },
        {
          connectedRunId: runId,
          workflow,
          catalog: makeEmptyCatalog(),
          effectiveWorkflows: [workflow],
          effectivePhases: phases,
          startNodeId: 'n1',
          request: { pipelineId: workflow.workflowId, inputs: [], supplemental: [], outputs: [] },
          workspaceRoot: h.tmpRoot,
          startedAt: h.clock.nowWallMs(),
          queueId
        }
      );

    // Run A acquires claude/default permit (capacity 1)
    const launchA = await launchOnQueue('run-a', Q_A);
    expect(launchA.outcome).toBe('started');
    const rootA = h.composition.ledgerStore.getRoot('run-a')!;
    const invA = resolveRootInvocationId(h.store.getConnectedRun('run-a')!);
    expect(rootA.framesByKey[invA].status).toBe('executing');
    expect(h.queue.list(Q_A)).toHaveLength(1);

    // Run B contends on claude/default -> parks cleanly in waiting-permit (NOT failed!)
    const launchB = await launchOnQueue('run-b', Q_B);
    expect(launchB.outcome).toBe('started');
    const rootB = h.composition.ledgerStore.getRoot('run-b')!;
    const invB = resolveRootInvocationId(h.store.getConnectedRun('run-b')!);
    expect(rootB.framesByKey[invB].status).toBe('waiting-permit');
    expect(h.queue.list(Q_B)).toHaveLength(0);

    // Run C contends behind Run B -> parks in waiting-permit with higher FIFO sequence
    const launchC = await launchOnQueue('run-c', Q_C);
    expect(launchC.outcome).toBe('started');
    const rootC = h.composition.ledgerStore.getRoot('run-c')!;
    const invC = resolveRootInvocationId(h.store.getConnectedRun('run-c')!);
    expect(rootC.framesByKey[invC].status).toBe('waiting-permit');

    // Verify quotaIdentity & FIFO permitWaitPosition projections
    const snap = h.composition.ledgerStore.read();
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    const projB = buildControlProjection({
      root: rootB,
      frame: rootB.framesByKey[invB]!,
      ledger: snap.ledger,
      nowWallMs: h.clock.nowWallMs()
    });
    const projC = buildControlProjection({
      root: rootC,
      frame: rootC.framesByKey[invC]!,
      ledger: snap.ledger,
      nowWallMs: h.clock.nowWallMs()
    });
    expect(projB.candidates?.[0]?.quotaIdentity).toBe('claude/default');
    expect(projB.candidates?.[0]?.permitWaitPosition).toBe(1);
    expect(projC.candidates?.[0]?.permitWaitPosition).toBe(2);

    // Settle Run A -> permit releases -> Run B (sequence 1) wakes and dispatches, Run C stays waiting-permit!
    const attemptA = rootA.framesByKey[invA]!.activeAttemptId!;
    const settledA = await h.composition.candidateBlockExecutor.settleCandidateAttempt({
      rootRunId: 'run-a',
      frameKey: invA,
      attemptId: attemptA,
      candidateId: 'cand-1',
      fence: rootA.fence,
      outcome: 'succeeded'
    });
    expect(settledA.ok).toBe(true);
    // Allow async wakeup handler to finish
    await h.wakeupCoordinator.handleCapacityChanged(Q_A);

    expect(h.composition.ledgerStore.getRoot('run-b')?.framesByKey[invB]?.status).toBe('executing');
    expect(h.queue.list(Q_B)).toHaveLength(1);
    expect(h.wokenQueues).toContain(Q_B);
    expect(h.composition.ledgerStore.getRoot('run-c')?.framesByKey[invC]?.status).toBe('waiting-permit');
    expect(h.queue.list(Q_C)).toHaveLength(0);

    // Verify L187 Gap 1 race-loss handling: commitAttempt returning quota-capacity-unavailable
    // parks frame in waiting-permit instead of failing the Workflow!
    const origCommit = h.composition.controlAdmission.commitAttempt.bind(h.composition.controlAdmission);
    const rootCBeforeRace = h.composition.ledgerStore.getRoot('run-c')!;
    // Unbind auto-wakeup temporarily so we drive Run C deterministically into the injected race loss
    h.composition.bindWakeupCoordinator(null);
    const rootBNow = h.composition.ledgerStore.getRoot('run-b')!;
    await h.composition.candidateBlockExecutor.settleCandidateAttempt({
      rootRunId: 'run-b',
      frameKey: invB,
      attemptId: rootBNow.framesByKey[invB]!.activeAttemptId!,
      candidateId: 'cand-1',
      fence: rootBNow.fence,
      outcome: 'succeeded'
    });
    h.composition.controlAdmission.commitAttempt = async () => ({
      ok: false,
      code: 'quota-capacity-unavailable',
      message: 'Injected concurrent race loss on claude/default'
    });
    const racedStep = await h.composition.candidateBlockExecutor.stepCandidateBlock({
      rootRunId: 'run-c',
      frameKey: invC,
      fence: rootCBeforeRace.fence
    });
    h.composition.controlAdmission.commitAttempt = origCommit;
    expect(racedStep.ok).toBe(true);
    expect(racedStep.action.kind).toBe('wait-permit');
    expect(racedStep.frame?.status).toBe('waiting-permit');
    h.composition.dispose();
  });

  it('L187 Gap 2: release-uncertain-permit fails closed when process is still running, succeeds after stop confirmation on intervention and canceled frames, and wakes waiting Runs', async () => {
    let processStopped = false;
    const h = await createS03Harness({
      verifyAttemptProcessStopped: () => processStopped
    });
    const { workflow, phases } = makeCandidateBlockFixture();

    const launchRun = (runId: string, queueId: string) =>
      launchWorkflow(
        {
          connectedRuns: h.store,
          guardedRun: h.guardedRun,
          productionComposition: h.composition,
          isChildSettled: () => true,
          logger: h.logger
        },
        {
          connectedRunId: runId,
          workflow,
          catalog: makeEmptyCatalog(),
          effectiveWorkflows: [workflow],
          effectivePhases: phases,
          startNodeId: 'n1',
          request: { pipelineId: workflow.workflowId, inputs: [], supplemental: [], outputs: [] },
          workspaceRoot: h.tmpRoot,
          startedAt: h.clock.nowWallMs(),
          queueId
        }
      );

    await launchRun('run-uncertain', Q_A);
    await launchRun('run-waiter', Q_B);
    const rootU = h.composition.ledgerStore.getRoot('run-uncertain')!;
    const invU = resolveRootInvocationId(h.store.getConnectedRun('run-uncertain')!);
    const invW = resolveRootInvocationId(h.store.getConnectedRun('run-waiter')!);
    const attU = rootU.framesByKey[invU]!.activeAttemptId!;

    // Settle Run U as uncertain-effect -> permit enters held-uncertain; Run W stays waiting-permit
    const settledUncertain = await h.composition.candidateBlockExecutor.settleCandidateAttempt({
      rootRunId: 'run-uncertain',
      frameKey: invU,
      attemptId: attU,
      candidateId: 'cand-1',
      fence: rootU.fence,
      outcome: 'uncertain-effect',
      failureCode: 'recovery-uncertain-effect'
    });
    expect(settledUncertain.ok).toBe(true);
    expect(settledUncertain.frame?.status).toBe('intervention-required');

    const ledgerSnap = h.composition.ledgerStore.read();
    expect(ledgerSnap.ok).toBe(true);
    if (!ledgerSnap.ok) return;
    const rootUAfter = ledgerSnap.ledger.roots['run-uncertain']!;
    const frameUAfter = rootUAfter.framesByKey[invU]!;
    const projU = buildControlProjection({
      root: rootUAfter,
      frame: frameUAfter,
      ledger: ledgerSnap.ledger,
      nowWallMs: h.clock.nowWallMs()
    });
    expect(projU.uncertainPermits).toHaveLength(1);
    const uncertainPermitId = projU.uncertainPermits![0]!.permitId;
    expect(projU.legalActions.find((a) => a.kind === 'resume')?.allowed).toBe(false);
    expect(projU.legalActions.find((a) => a.kind === 'resume')?.reason).toBe('uncertain-effect');
    expect(projU.legalActions.find((a) => a.kind === 'release-uncertain-permit')?.allowed).toBe(true);

    // 1. Refuse release-uncertain-permit when process is STILL alive (fail-closed)
    const refusedAlive = await h.composition.controlCommandService.executeControlCommand({
      version: 1,
      commandId: '11111111-1111-4111-8111-111111111111',
      rootRunId: 'run-uncertain',
      queueId: Q_A,
      invocationId: invU,
      expectedGeneration: frameUAfter.frameGeneration ?? rootUAfter.fence.rootGeneration,
      action: {
        kind: 'release-uncertain-permit',
        permitId: uncertainPermitId,
        confirmedProcessStopped: true
      }
    });
    expect(refusedAlive.outcome).toBe('refused');
    expect(refusedAlive.reason).toBe('uncertain-effect');

    // 2. Refuse release-uncertain-permit when confirmedProcessStopped is false (Hard Rule 30)
    const refusedUnconfirmed = await h.composition.controlCommandService.executeControlCommand({
      version: 1,
      commandId: '22222222-2222-4222-8222-222222222222',
      rootRunId: 'run-uncertain',
      queueId: Q_A,
      invocationId: invU,
      expectedGeneration: frameUAfter.frameGeneration ?? rootUAfter.fence.rootGeneration,
      action: {
        kind: 'release-uncertain-permit',
        permitId: uncertainPermitId,
        confirmedProcessStopped: false
      }
    });
    expect(refusedUnconfirmed.outcome).toBe('refused');
    expect(refusedUnconfirmed.reason).toBe('invalid-command');

    // 3. Confirm process stopped -> release succeeds, resume becomes legal, and waiting Run W wakes!
    processStopped = true;
    const acceptedRelease = await h.composition.controlCommandService.executeControlCommand({
      version: 1,
      commandId: '33333333-3333-4333-8333-333333333333',
      rootRunId: 'run-uncertain',
      queueId: Q_A,
      invocationId: invU,
      expectedGeneration: frameUAfter.frameGeneration ?? rootUAfter.fence.rootGeneration,
      action: {
        kind: 'release-uncertain-permit',
        permitId: uncertainPermitId,
        confirmedProcessStopped: true
      }
    });
    expect(acceptedRelease.outcome).toBe('accepted');
    expect(acceptedRelease.projection?.uncertainPermits).toBeUndefined();
    expect(acceptedRelease.projection?.legalActions.find((a) => a.kind === 'resume')?.allowed).toBe(true);

    // Waiting Run W on Q_B must now be executing with its leaf queued!
    await h.wakeupCoordinator.handleCapacityChanged(Q_A);
    expect(h.composition.ledgerStore.getRoot('run-waiter')?.framesByKey[invW]?.status).toBe('executing');
    expect(h.queue.list(Q_B)).toHaveLength(1);

    // 4. Also verify release-uncertain-permit is legal on a terminal 'canceled' frame holding an uncertain permit
    const canceledCmdService = new ControlCommandService({
      ledgerStore: h.composition.ledgerStore,
      clock: h.clock,
      verifyAttemptProcessStopped: () => true
    });
    const rootWNow = h.composition.ledgerStore.getRoot('run-waiter')!;
    const attW = rootWNow.framesByKey[invW]!.activeAttemptId!;
    await h.composition.candidateBlockExecutor.settleCandidateAttempt({
      rootRunId: 'run-waiter',
      frameKey: invW,
      attemptId: attW,
      candidateId: 'cand-1',
      fence: rootWNow.fence,
      outcome: 'uncertain-effect'
    });
    const rootWBeforeCancel = h.composition.ledgerStore.getRoot('run-waiter')!;
    const genBeforeCancel = rootWBeforeCancel.framesByKey[invW]!.frameGeneration ?? rootWBeforeCancel.fence.rootGeneration;
    const cancelAck = await canceledCmdService.executeControlCommand({
      version: 1,
      commandId: '44444444-4444-4444-8444-444444444444',
      rootRunId: 'run-waiter',
      queueId: Q_B,
      invocationId: invW,
      expectedGeneration: genBeforeCancel,
      action: { kind: 'cancel' }
    });
    expect(cancelAck.outcome).toBe('accepted');
    expect(cancelAck.projection?.state).toBe('canceled');
    // Canceling NEVER drops held-uncertain permit!
    expect(cancelAck.projection?.uncertainPermits).toHaveLength(1);
    const releaseOnCanceled = await canceledCmdService.executeControlCommand({
      version: 1,
      commandId: '55555555-5555-4555-8555-555555555555',
      rootRunId: 'run-waiter',
      queueId: Q_B,
      invocationId: invW,
      expectedGeneration: cancelAck.generation,
      action: { kind: 'release-uncertain-permit', confirmedProcessStopped: true }
    });
    expect(releaseOnCanceled.outcome).toBe('accepted');
    expect(releaseOnCanceled.projection?.uncertainPermits).toBeUndefined();
    h.composition.dispose();
  });

  it('M070: respects operator-pause and idle-pending queues on wakeup, dispatches when availability turns ready, and expires elapsed monitoring windows on crash recovery without renewing', async () => {
    let statusReady = false;
    const h = await createS03Harness({
      queueLifecycleById: {
        [Q_A]: 'idle-pending',
        [Q_B]: 'running'
      },
      getAvailabilityAdapter: (kind) => ({
        adapterId: `${kind}-supported`,
        adapterVersion: 1,
        backend: kind,
        statusCheck: 'supported',
        resolveQuotaContext: () => ({
          version: 1,
          adapterId: `${kind}-supported`,
          adapterVersion: 1,
          quotaIds: [`${kind}/default`],
          identity: 'qualified',
          statusCheck: 'supported',
          capacity: 2
        }),
        checkAvailability: async (ctx) => ({
          version: 1,
          adapterId: ctx.adapterId,
          outcomes: ctx.quotaIds.map((quotaId) => ({
            quotaId,
            status: statusReady ? ('ready' as const) : ('cooldown-unknown' as const)
          })),
          costMicrousd: 0
        })
      })
    });
    const { workflow, phases } = makeCandidateBlockFixture();

    const launchRun = (runId: string, queueId: string) =>
      launchWorkflow(
        {
          connectedRuns: h.store,
          guardedRun: h.guardedRun,
          productionComposition: h.composition,
          isChildSettled: () => true,
          logger: h.logger
        },
        {
          connectedRunId: runId,
          workflow,
          catalog: makeEmptyCatalog(),
          effectiveWorkflows: [workflow],
          effectivePhases: phases,
          startNodeId: 'n1',
          request: { pipelineId: workflow.workflowId, inputs: [], supplemental: [], outputs: [] },
          workspaceRoot: h.tmpRoot,
          startedAt: h.clock.nowWallMs(),
          queueId
        }
      );

    // Launch Run A on idle-pending Q_A and Run B on active Q_B -> both park in waiting-availability
    await launchRun('run-idle', Q_A);
    await launchRun('run-active', Q_B);
    const invIdle = resolveRootInvocationId(h.store.getConnectedRun('run-idle')!);
    const invActive = resolveRootInvocationId(h.store.getConnectedRun('run-active')!);
    expect(h.composition.ledgerStore.getRoot('run-idle')?.framesByKey[invIdle]?.status).toBe('waiting-availability');
    expect(h.composition.ledgerStore.getRoot('run-active')?.framesByKey[invActive]?.status).toBe('waiting-availability');
    expect(h.composition.wakeupPlanner.getArmedWakeup('run-active', invActive)).toBeDefined();

    // Operator explicitly pauses Run B -> wakeup coordinator must NEVER override operator-pause
    const rootB0 = h.composition.ledgerStore.getRoot('run-active')!;
    await h.composition.controlCommandService.executeControlCommand({
      version: 1,
      commandId: '66666666-6666-4666-8666-666666666666',
      rootRunId: 'run-active',
      queueId: Q_B,
      invocationId: invActive,
      expectedGeneration: rootB0.framesByKey[invActive]!.frameGeneration ?? rootB0.fence.rootGeneration,
      action: { kind: 'pause' }
    });
    expect(h.composition.wakeupPlanner.getArmedWakeup('run-active', invActive)).toBeUndefined();

    // Backend turns ready -> neither idle-pending Run A nor operator-paused Run B auto-dispatches!
    statusReady = true;
    await h.composition.recordAvailabilityWakeup({
      quotaId: 'claude/default',
      backend: 'claude',
      ready: true,
      capacity: 2
    });
    const summaryBlocked = await h.wakeupCoordinator.handleCapacityChanged();
    expect(summaryBlocked.skippedQueuePaused).toContain('run-idle');
    expect(summaryBlocked.dispatchedRootRunIds).toEqual([]);
    expect(h.queue.list(Q_A)).toHaveLength(0);
    expect(h.queue.list(Q_B)).toHaveLength(0);

    // Promote Q_A to running -> Run A now wakes and dispatches cleanly!
    h.queueLifecycleById[Q_A] = 'running';
    const summaryWoken = await h.wakeupCoordinator.handleCapacityChanged(Q_A);
    expect(summaryWoken.dispatchedRootRunIds).toEqual(['run-idle']);
    expect(h.queue.list(Q_A)).toHaveLength(1);
    expect(h.wokenQueues).toContain(Q_A);

    // Crash recovery on an expired monitoring window -> transitions to monitoring-expired WITHOUT renewing!
    statusReady = false;
    await h.ensureQueue(Q_EXP);
    h.queueLifecycleById[Q_EXP] = 'running';
    await h.composition.recordAvailabilityWakeup({
      quotaId: 'claude/default',
      backend: 'claude',
      ready: false,
      capacity: 2
    });
    await launchRun('run-exp', Q_EXP);
    const invExp = resolveRootInvocationId(h.store.getConnectedRun('run-exp')!);
    const originalExpiresAt = h.composition.ledgerStore.getRoot('run-exp')!.framesByKey[invExp]!.monitoringExpiresAt!;
    expect(originalExpiresAt).toBeGreaterThan(0);

    // Simulate host offline past the 8-hour monitoring window + restart in new host epoch
    h.clock.advance(MONITORING_WINDOW_DURATION_MS + 60_000);
    h.clock.setEpoch('s03-epoch-restarted');

    const recovery = h.composition.createRecoveryService({
      connectedRuns: {
        get: (id) => h.store.getConnectedRun(id),
        list: () => Object.values(h.store.getConnectedRuns()),
        compareAndSetConnectedRun: (next, rev) => h.store.compareAndSetConnectedRun(next, rev)
      },
      dispatchPhase: h.dispatchPhase,
      workspaceRoot: h.tmpRoot
    });
    const recRes = await recovery.reconcileRun('run-exp', h.clock.nowWallMs());
    expect(recRes?.disposition?.reasonCode).toBe('candidate-monitoring-expired-on-recovery');
    const expiredFrame = h.composition.ledgerStore.getRoot('run-exp')!.framesByKey[invExp]!;
    expect(expiredFrame.status).toBe('monitoring-expired');
    // Original monitoringExpiresAt was NEVER renewed!
    expect(expiredFrame.monitoringExpiresAt).toBe(originalExpiresAt);
    expect(h.queue.list(Q_EXP)).toHaveLength(0);
    h.composition.dispose();
  });

  it('O05 + S02/S03 + M070: run-level resume into waiting-permit succeeds, refused try-now under quota contention mutates zero ledger state, and primacy loss disarms wakeups', async () => {
    const h = await createS03Harness({
      queueLifecycleById: {
        [Q_A]: 'running',
        [Q_B]: 'running'
      }
    });
    await h.ensureQueue(Q_A);
    await h.ensureQueue(Q_B);

    const p1: PhaseDefinition = {
      phaseId: 'p-s03-gap',
      name: 'Claude Primary',
      version: 1,
      runner: 'claude',
      instruction: 'Execute primary.'
    };
    const wf: WorkflowDefinition = {
      workflowId: 'wf-s03-gap',
      name: 'S03 Gap Verification Workflow',
      version: 1,
      control: {
        version: 1,
        kind: 'candidate-block',
        availabilityPolicy: 'first-ready',
        maxDispatches: 6,
        candidates: [
          {
            candidateId: 'cand-1',
            nodeId: 'n1',
            priority: 1,
            maxAttempts: 4,
            allowUnverifiedTrial: true
          }
        ]
      },
      nodes: [{ nodeId: 'n1', kind: 'phase', phaseId: p1.phaseId }],
      connections: [],
      startNodeIds: ['n1']
    };

    const launch = (id: string, qId: string) =>
      launchWorkflow(
        {
          connectedRuns: h.store,
          guardedRun: h.guardedRun,
          productionComposition: h.composition,
          isChildSettled: () => true,
          logger: h.logger
        },
        {
          connectedRunId: id,
          workflow: wf,
          catalog: makeEmptyCatalog(),
          effectiveWorkflows: [wf],
          effectivePhases: [p1],
          startNodeId: 'n1',
          request: { pipelineId: wf.workflowId, inputs: [], supplemental: [], outputs: [] },
          workspaceRoot: h.tmpRoot,
          startedAt: h.clock.nowWallMs(),
          queueId: qId
        }
      );

    // Run 1 holds the single claude/default permit on Q_A.
    expect((await launch('run-holder', Q_A)).outcome).toBe('started');
    // Run 2 parks in waiting-permit on Q_B.
    expect((await launch('run-contender', Q_B)).outcome).toBe('started');
    const inv2 = resolveRootInvocationId(h.store.getConnectedRun('run-contender')!);
    expect(h.composition.ledgerStore.getRoot('run-contender')?.framesByKey[inv2]?.status).toBe('waiting-permit');

    // 1) Refused try-now under shared-quota contention must NOT mutate ControlLedger revision or frame status.
    const readBeforeTry = h.composition.ledgerStore.read();
    expect(readBeforeTry.ok).toBe(true);
    const revBeforeTry = readBeforeTry.ok ? readBeforeTry.ledger.revision : -1;
    const frame2BeforeTry = h.composition.ledgerStore.getRoot('run-contender')!.framesByKey[inv2]!;
    const tryRes = await continueConnectedRun(
      {
        connectedRuns: {
          get: (id: string) => h.store.getConnectedRun(id),
          compareAndSetConnectedRun: (next: ConnectedWorkflowRun, rev: number) =>
            h.store.compareAndSetConnectedRun(next, rev),
          readChildState: () => null
        },
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        projectRun: (r, readChild) => projectConnectedRun(r, readChild),
        isNodeStartable: (r, nId, readChild) => isNodeStartable(r, nId, readChild),
        logger: h.logger
      },
      {
        payload: {
          connectedRunId: 'run-contender',
          expectedRevision: h.store.getConnectedRun('run-contender')!.revision,
          nodeId: 'n1',
          invocationId: inv2,
          commandId: '77777777-7777-4777-8777-777777777701',
          controlCommand: {
            version: 1,
            commandId: '77777777-7777-4777-8777-777777777701',
            rootRunId: 'run-contender',
            queueId: Q_B,
            invocationId: inv2,
            expectedGeneration: frame2BeforeTry.frameGeneration ?? 1,
            action: { kind: 'try-now', candidateId: 'cand-1' }
          },
          request: { pipelineId: wf.workflowId, inputs: [], supplemental: [], outputs: [] }
        },
        workspaceRoot: h.tmpRoot,
        startedAt: h.clock.nowWallMs() + 50
      }
    );
    expect(tryRes.outcome).toBe('control-acknowledged');
    if (tryRes.outcome === 'control-acknowledged') {
      expect(tryRes.acknowledgement.outcome).toBe('refused');
    }
    const readAfterTry = h.composition.ledgerStore.read();
    expect(readAfterTry.ok && readAfterTry.ledger.revision).toBe(revBeforeTry);
    expect(h.composition.ledgerStore.getRoot('run-contender')?.framesByKey[inv2]?.status).toBe('waiting-permit');

    // 2) Block-level Pause puts run-contender's ledger frame & waiter into paused;
    // Run-level Resume while Q_A still holds permit succeeds into waiting-permit and unpauses waiter (O05 + S03).
    const pauseContenderRes = await continueConnectedRun(
      {
        connectedRuns: {
          get: (id: string) => h.store.getConnectedRun(id),
          compareAndSetConnectedRun: (next: ConnectedWorkflowRun, rev: number) =>
            h.store.compareAndSetConnectedRun(next, rev),
          readChildState: () => null
        },
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        projectRun: (r, readChild) => projectConnectedRun(r, readChild),
        isNodeStartable: (r, nId, readChild) => isNodeStartable(r, nId, readChild),
        logger: h.logger
      },
      {
        payload: {
          connectedRunId: 'run-contender',
          expectedRevision: h.store.getConnectedRun('run-contender')!.revision,
          nodeId: 'n1',
          invocationId: inv2,
          commandId: '77777777-7777-4777-8777-777777777702',
          controlCommand: {
            version: 1,
            commandId: '77777777-7777-4777-8777-777777777702',
            rootRunId: 'run-contender',
            queueId: Q_B,
            invocationId: inv2,
            expectedGeneration: frame2BeforeTry.frameGeneration ?? 1,
            action: { kind: 'pause' }
          },
          request: { pipelineId: wf.workflowId, inputs: [], supplemental: [], outputs: [] }
        },
        workspaceRoot: h.tmpRoot,
        startedAt: h.clock.nowWallMs() + 100
      }
    );
    expect(pauseContenderRes.outcome).toBe('control-acknowledged');
    expect(h.composition.ledgerStore.getRoot('run-contender')?.framesByKey[inv2]?.status).toBe('paused');
    const waiterWhilePaused = (h.composition.ledgerStore.read() as { ok: true; ledger: { waiters: readonly { rootRunId?: string; status: string }[] } }).ledger.waiters.find(
      (w) => w.rootRunId === 'run-contender'
    );
    expect(waiterWhilePaused?.status).toBe('paused');

    const controlSvc = h.composition.createControlService({
      workspaceRoot: h.tmpRoot,
      connectedRuns: {
        get: (id) => h.store.getConnectedRun(id),
        compareAndSetConnectedRun: (next, rev) => h.store.compareAndSetConnectedRun(next, rev)
      },
      dispatchPhase: h.dispatchPhase
    });
    const run2Resumed = await controlSvc.executeCommand({
      runId: 'run-contender',
      commandId: '77777777-7777-4777-8777-777777777703',
      expectedRevision: h.store.getConnectedRun('run-contender')!.revision,
      operation: 'resume',
      now: h.clock.nowWallMs() + 200
    });
    expect(run2Resumed.accepted).toBe(true);
    expect(h.composition.ledgerStore.getRoot('run-contender')?.framesByKey[inv2]?.status).toBe('waiting-permit');
    const waiterAfterResume = (h.composition.ledgerStore.read() as { ok: true; ledger: { waiters: readonly { rootRunId?: string; status: string }[] } }).ledger.waiters.find(
      (w) => w.rootRunId === 'run-contender'
    );
    expect(waiterAfterResume?.status).toBe('waiting');

    // 3) WaitingBlockWakeupCoordinator checks primacy and disarms timers when primacy is lost (M070).
    let primacyLostDisarmed = false;
    const gatedCoord = new WaitingBlockWakeupCoordinator({
      ledgerStore: h.composition.ledgerStore,
      connectedRuns: {
        get: (id: string) => h.store.getConnectedRun(id),
        compareAndSetConnectedRun: (next: ConnectedWorkflowRun, rev: number) =>
          h.store.compareAndSetConnectedRun(next, rev)
      },
      createCoordinatorDeps: () =>
        h.composition.createCoordinatorDeps({
          connectedRuns: {
            compareAndSetConnectedRun: (next: ConnectedWorkflowRun, rev: number) =>
              h.store.compareAndSetConnectedRun(next, rev)
          },
          dispatchPhase: h.dispatchPhase,
          workspaceRoot: h.tmpRoot
        }),
      canCommit: () => false,
      onPrimacyLost: () => {
        primacyLostDisarmed = true;
      }
    });
    const deniedSummary = await gatedCoord.handleCapacityChanged(Q_A);
    expect(primacyLostDisarmed).toBe(true);
    expect(deniedSummary.dispatchedRootRunIds).toEqual([]);
    h.composition.dispose();
  });
});
