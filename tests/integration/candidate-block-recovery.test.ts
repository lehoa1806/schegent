import { describe, expect, it } from 'vitest';
import type { Memento } from '../../src/state/workspace-state';
import type { FrozenPhaseQuotaTarget } from '../../src/contracts/backend-availability';
import type { ExecutionFence } from '../../src/contracts/control-ledger';
import type { PhaseDefinition } from '../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../src/contracts/workflow-definitions';
import { BackendAvailabilityService } from '../../src/services/backend-availability-service';
import { settleCandidateBlockStep } from '../../src/services/workflow-execution/candidate-block-coordinator';
import {
  completeComposableNodeAttempt,
  dispatchComposableNode
} from '../../src/services/workflow-execution/connected-run-coordinator';
import { createComposableWorkflowRunSnapshot } from '../../src/services/workflow-execution/connected-run-factory';
import { createProductionWorkflowComposition } from '../../src/services/workflow-execution/production-workflow-composition';
import type { ConnectedWorkflowRun } from '../../src/state/connected-workflow-run';
import { ControlAttemptAdmissionService } from '../../src/services/workflow-execution/control-attempt-admission';
import { CandidateBlockExecutor } from '../../src/services/workflow-execution/candidate-block-executor';
import { ControlLedgerStore } from '../../src/services/workflow-execution/control-ledger-store';
import { ControlNotificationService } from '../../src/services/workflow-execution/control-notification-service';
import { QuotaPermitArbiter } from '../../src/services/workflow-execution/quota-permit-arbiter';

function makeMemoryMemento(): Memento {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string, defaultValue?: T): T | undefined {
      return map.has(key) ? (map.get(key) as T) : defaultValue;
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) {
        map.delete(key);
      } else {
        map.set(key, structuredClone(value));
      }
    }
  };
}

function makeFence(rootGeneration = 1): ExecutionFence {
  return {
    primacyClaim: 'primacy-1',
    queueClaim: 'queue-1',
    rootGeneration
  };
}

async function makeSeededRecoveryHarness() {
  const memento = makeMemoryMemento();
  let wallMs = 5_000_000;
  let monoMs = 50_000;
  const hostEpoch = 'epoch-int-1';

  const clock = {
    nowWallMs: () => wallMs,
    nowMonotonicMs: () => monoMs,
    hostEpoch,
    advance(ms: number) {
      wallMs += ms;
      monoMs += ms;
    }
  };

  const ledgerStore = new ControlLedgerStore(memento);
  const admissionService = new ControlAttemptAdmissionService({
    ledgerStore,
    clock
  });
  const availabilityService = new BackendAvailabilityService({
    ledgerStore,
    clock,
    getAdapter: (kind) => ({
      adapterId: `adapter-${kind}`,
      adapterVersion: 1,
      backend: kind,
      statusCheck: 'supported',
      resolveQuotaContext: (target: FrozenPhaseQuotaTarget) => ({
        version: 1,
        adapterId: `adapter-${target.runner}`,
        adapterVersion: 1,
        quotaIds: [`quota:${target.runner}`],
        identity: 'qualified',
        statusCheck: 'supported'
      }),
      checkAvailability: async (context) => ({
        version: 1,
        adapterId: context.adapterId,
        outcomes: context.quotaIds.map((quotaId) => ({
          quotaId,
          status: 'ready' as const
        })),
        costMicrousd: 0
      })
    })
  });
  const permitArbiter = new QuotaPermitArbiter({
    ledgerStore,
    clock
  });
  const notificationService = new ControlNotificationService({
    ledgerStore,
    clock
  });
  const executor = new CandidateBlockExecutor({
    ledgerStore,
    admissionService,
    availabilityService,
    permitArbiter,
    notificationService,
    clock
  });

  const fence = makeFence(1);
  await admissionService.prepareRootLink({
    ledgerRunId: 'root-rec',
    connectedRunId: 'run-rec',
    rootWorkflowId: 'wf-rec',
    queueId: 'default',
    fence
  });
  await admissionService.activateRootLink({
    ledgerRunId: 'root-rec',
    connectedRunId: 'run-rec',
    fence
  });

  const claudeTarget: FrozenPhaseQuotaTarget = {
    phaseId: 'phase-claude',
    runner: 'claude'
  };
  const codexTarget: FrozenPhaseQuotaTarget = {
    phaseId: 'phase-codex',
    runner: 'codex'
  };

  // Seed initial ready observations for both backends within READY_OBSERVATION_TTL_MS (30s)
  await availabilityService.checkCandidateAvailability({
    candidateOccurrenceId: 'seed-claude',
    frozenPhase: claudeTarget,
    generation: 1,
    subscribers: [{ rootRunId: 'root-rec', sequence: 1, generation: 1 }]
  });
  clock.advance(1_000);
  await availabilityService.checkCandidateAvailability({
    candidateOccurrenceId: 'seed-codex',
    frozenPhase: codexTarget,
    generation: 1,
    subscribers: [{ rootRunId: 'root-rec', sequence: 1, generation: 1 }]
  });

  await executor.initializeCandidateBlock({
    rootRunId: 'root-rec',
    workflowId: 'wf-rec',
    frameKey: 'frame:cand',
    invocationId: 'inv-cand',
    nodeId: 'node-cand',
    selectionPolicy: 'first-ready',
    candidates: [
      {
        candidateId: 'cand-claude',
        nodeId: 'phase-claude',
        backend: 'claude',
        priority: 1,
        authoredOrder: 0,
        maxAttempts: 3,
        quotaTarget: claudeTarget
      },
      {
        candidateId: 'cand-codex',
        nodeId: 'phase-codex',
        backend: 'codex',
        priority: 2,
        authoredOrder: 1,
        maxAttempts: 2,
        quotaTarget: codexTarget
      }
    ],
    fence
  });

  return {
    clock,
    ledgerStore,
    admissionService,
    availabilityService,
    executor,
    fence,
    claudeTarget,
    codexTarget
  };
}

async function driveBothCandidatesIntoCooldown(
  h: Awaited<ReturnType<typeof makeSeededRecoveryHarness>>
): Promise<void> {
  const step1 = await h.executor.stepCandidateBlock({
    rootRunId: 'root-rec',
    frameKey: 'frame:cand',
    fence: h.fence
  });
  await h.executor.settleCandidateAttempt({
    rootRunId: 'root-rec',
    frameKey: 'frame:cand',
    attemptId: step1.attempt!.attemptId,
    candidateId: 'cand-claude',
    fence: h.fence,
    outcome: 'retryable-availability',
    failureCode: 'rate_limit',
    resetsAtMs: h.clock.nowWallMs() + 120_000,
    quotaTarget: h.claudeTarget
  });

  const step2 = await h.executor.stepCandidateBlock({
    rootRunId: 'root-rec',
    frameKey: 'frame:cand',
    fence: h.fence
  });
  await h.executor.settleCandidateAttempt({
    rootRunId: 'root-rec',
    frameKey: 'frame:cand',
    attemptId: step2.attempt!.attemptId,
    candidateId: 'cand-codex',
    fence: h.fence,
    outcome: 'retryable-availability',
    failureCode: 'rate_limit',
    resetsAtMs: h.clock.nowWallMs() + 180_000,
    quotaTarget: h.codexTarget
  });
}

describe('Candidate block recovery integration tests (FR-R5-F30 / SPEC-08)', () => {
  it('switches to ready fallback candidate when primary enters rate-limit cooldown', async () => {
    const h = await makeSeededRecoveryHarness();

    const step1 = await h.executor.stepCandidateBlock({
      rootRunId: 'root-rec',
      frameKey: 'frame:cand',
      fence: h.fence
    });
    expect(step1.action.kind).toBe('dispatch-candidate');
    if (step1.action.kind === 'dispatch-candidate') {
      expect(step1.action.candidate.candidateId).toBe('cand-claude');
    }

    await h.executor.settleCandidateAttempt({
      rootRunId: 'root-rec',
      frameKey: 'frame:cand',
      attemptId: step1.attempt!.attemptId,
      candidateId: 'cand-claude',
      fence: h.fence,
      outcome: 'retryable-availability',
      failureCode: 'rate_limit',
      resetsAtMs: h.clock.nowWallMs() + 120_000,
      quotaTarget: h.claudeTarget
    });

    const step2 = await h.executor.stepCandidateBlock({
      rootRunId: 'root-rec',
      frameKey: 'frame:cand',
      fence: h.fence
    });
    expect(step2.action.kind).toBe('dispatch-candidate');
    if (step2.action.kind === 'dispatch-candidate') {
      expect(step2.action.candidate.candidateId).toBe('cand-codex');
      expect(step2.action.switchedFromCandidateId).toBe('cand-claude');
    }
  });

  it('enters waiting-availability without consuming an attempt when all candidates are in cooldown', async () => {
    const h = await makeSeededRecoveryHarness();
    await driveBothCandidatesIntoCooldown(h);

    const attemptsBeforeWait =
      h.ledgerStore.getRoot('root-rec')!.dispatchedAttempts;

    const waitStep = await h.executor.stepCandidateBlock({
      rootRunId: 'root-rec',
      frameKey: 'frame:cand',
      fence: h.fence
    });
    expect(waitStep.action.kind).toBe('wait-availability');
    expect(waitStep.frame?.status).toBe('waiting-availability');
    expect(h.ledgerStore.getRoot('root-rec')?.dispatchedAttempts).toBe(
      attemptsBeforeWait
    );
  });

  it('recovers from waiting-availability after polling restores primary readiness and commits a single return', async () => {
    const h = await makeSeededRecoveryHarness();
    await driveBothCandidatesIntoCooldown(h);

    const waitStep = await h.executor.stepCandidateBlock({
      rootRunId: 'root-rec',
      frameKey: 'frame:cand',
      fence: h.fence
    });
    expect(waitStep.frame?.status).toBe('waiting-availability');

    // Advance past claude cooldown + 60s buffer and poll readiness
    h.clock.advance(185_000);
    await h.availabilityService.checkCandidateAvailability({
      candidateOccurrenceId: 'poll-claude',
      frozenPhase: h.claudeTarget,
      generation: 1,
      subscribers: [{ rootRunId: 'root-rec', sequence: 1, generation: 1 }]
    });

    const recoveredStep = await h.executor.stepCandidateBlock({
      rootRunId: 'root-rec',
      frameKey: 'frame:cand',
      fence: h.fence
    });
    expect(recoveredStep.action.kind).toBe('dispatch-candidate');
    if (recoveredStep.action.kind === 'dispatch-candidate') {
      expect(recoveredStep.action.candidate.candidateId).toBe('cand-claude');
      expect(recoveredStep.action.attemptOrdinal).toBe(2);
    }

    const settledWin = await h.executor.settleCandidateAttempt({
      rootRunId: 'root-rec',
      frameKey: 'frame:cand',
      attemptId: recoveredStep.attempt!.attemptId,
      candidateId: 'cand-claude',
      fence: h.fence,
      outcome: 'succeeded',
      validatedOutputs: { summary: 'done.md' },
      decisionResults: { readyToMerge: true }
    });
    expect(settledWin.returnCommitted).toBe(true);
    expect(settledWin.frame?.status).toBe('completed');
    expect(settledWin.frame?.winningCandidateId).toBe('cand-claude');
    expect(settledWin.frame?.winningOutputs).toEqual({ summary: 'done.md' });
    expect(settledWin.frame?.decisionResults).toEqual({ readyToMerge: true });
  });

  it('preserves state handoff end-to-end across primary cooldown, fallback switch, all-unavailable wait, polling recovery, and single return commit', async () => {
    const h = await makeSeededRecoveryHarness();

    const step1 = await h.executor.stepCandidateBlock({
      rootRunId: 'root-rec',
      frameKey: 'frame:cand',
      fence: h.fence
    });
    expect(step1.action.kind).toBe('dispatch-candidate');
    if (step1.action.kind === 'dispatch-candidate') {
      expect(step1.action.candidate.candidateId).toBe('cand-claude');
    }

    await h.executor.settleCandidateAttempt({
      rootRunId: 'root-rec',
      frameKey: 'frame:cand',
      attemptId: step1.attempt!.attemptId,
      candidateId: 'cand-claude',
      fence: h.fence,
      outcome: 'retryable-availability',
      failureCode: 'rate_limit',
      resetsAtMs: h.clock.nowWallMs() + 120_000,
      quotaTarget: h.claudeTarget
    });

    const step2 = await h.executor.stepCandidateBlock({
      rootRunId: 'root-rec',
      frameKey: 'frame:cand',
      fence: h.fence
    });
    expect(step2.action.kind).toBe('dispatch-candidate');
    if (step2.action.kind === 'dispatch-candidate') {
      expect(step2.action.candidate.candidateId).toBe('cand-codex');
      expect(step2.action.switchedFromCandidateId).toBe('cand-claude');
    }

    await h.executor.settleCandidateAttempt({
      rootRunId: 'root-rec',
      frameKey: 'frame:cand',
      attemptId: step2.attempt!.attemptId,
      candidateId: 'cand-codex',
      fence: h.fence,
      outcome: 'retryable-availability',
      failureCode: 'rate_limit',
      resetsAtMs: h.clock.nowWallMs() + 180_000,
      quotaTarget: h.codexTarget
    });

    const attemptsBeforeWait =
      h.ledgerStore.getRoot('root-rec')!.dispatchedAttempts;
    const step3 = await h.executor.stepCandidateBlock({
      rootRunId: 'root-rec',
      frameKey: 'frame:cand',
      fence: h.fence
    });
    expect(step3.action.kind).toBe('wait-availability');
    expect(step3.frame?.status).toBe('waiting-availability');
    expect(h.ledgerStore.getRoot('root-rec')?.dispatchedAttempts).toBe(
      attemptsBeforeWait
    );

    h.clock.advance(185_000);
    await h.availabilityService.checkCandidateAvailability({
      candidateOccurrenceId: 'poll-claude',
      frozenPhase: h.claudeTarget,
      generation: 1,
      subscribers: [{ rootRunId: 'root-rec', sequence: 1, generation: 1 }]
    });

    const step4 = await h.executor.stepCandidateBlock({
      rootRunId: 'root-rec',
      frameKey: 'frame:cand',
      fence: h.fence
    });
    expect(step4.action.kind).toBe('dispatch-candidate');
    if (step4.action.kind === 'dispatch-candidate') {
      expect(step4.action.candidate.candidateId).toBe('cand-claude');
      expect(step4.action.attemptOrdinal).toBe(2);
    }

    const settledWin = await h.executor.settleCandidateAttempt({
      rootRunId: 'root-rec',
      frameKey: 'frame:cand',
      attemptId: step4.attempt!.attemptId,
      candidateId: 'cand-claude',
      fence: h.fence,
      outcome: 'succeeded',
      validatedOutputs: { summary: 'done.md' },
      decisionResults: { readyToMerge: true }
    });
    expect(settledWin.returnCommitted).toBe(true);
    expect(settledWin.frame?.status).toBe('completed');
    expect(settledWin.frame?.winningCandidateId).toBe('cand-claude');
  });

  it('reconciles candidate block across host restart without duplicate attempt dispatch or duplicate return commit', async () => {
    const memento = makeMemoryMemento();
    const ledgerStore = new ControlLedgerStore(memento);
    let runningProcess = true;

    const admission1 = new ControlAttemptAdmissionService({
      ledgerStore,
      processEvidencePort: {
        inspectAttempt: async () => ({
          processState: runningProcess ? 'running' : 'exited-clean',
          ...(runningProcess ? {} : { durableTerminalStatus: 'completed' })
        })
      }
    });
    const executor1 = new CandidateBlockExecutor({
      ledgerStore,
      admissionService: admission1
    });

    const fence1 = makeFence(1);
    await admission1.prepareRootLink({
      ledgerRunId: 'root-restart',
      connectedRunId: 'run-restart',
      rootWorkflowId: 'wf-restart',
      queueId: 'default',
      fence: fence1
    });
    await admission1.activateRootLink({
      ledgerRunId: 'root-restart',
      connectedRunId: 'run-restart',
      fence: fence1
    });

    await executor1.initializeCandidateBlock({
      rootRunId: 'root-restart',
      workflowId: 'wf-restart',
      frameKey: 'frame:restart',
      invocationId: 'inv-restart',
      nodeId: 'node-restart',
      candidates: [
        {
          candidateId: 'cand-1',
          nodeId: 'phase-1',
          backend: 'claude',
          priority: 1,
          authoredOrder: 0,
          maxAttempts: 2
        }
      ],
      fence: fence1
    });

    const step1 = await executor1.stepCandidateBlock({
      rootRunId: 'root-restart',
      frameKey: 'frame:restart',
      fence: fence1
    });
    const attemptId = step1.attempt!.attemptId;
    await admission1.recordSpawnIntent({
      ledgerRunId: 'root-restart',
      attemptId,
      fence: fence1
    });
    await admission1.recordAttemptStarted({
      ledgerRunId: 'root-restart',
      attemptId,
      fence: fence1,
      pid: 4242
    });

    // Simulate host restart while child process is still running -> reattaches without new dispatch
    const fence2 = makeFence(2);
    const ledgerStore2 = new ControlLedgerStore(memento);
    const admission2 = new ControlAttemptAdmissionService({
      ledgerStore: ledgerStore2,
      processEvidencePort: {
        inspectAttempt: async () => ({
          processState: runningProcess ? 'running' : 'exited-clean',
          ...(runningProcess ? {} : { durableTerminalStatus: 'completed' })
        })
      }
    });
    const executor2 = new CandidateBlockExecutor({
      ledgerStore: ledgerStore2,
      admissionService: admission2
    });

    const recRunning = await admission2.reconcileControlRoot({
      ledgerRunId: 'root-restart',
      connectedRun: {
        connectedRunId: 'run-restart',
        workflowId: 'wf-restart',
        graph: {
          version: 1,
          workflowId: 'wf-restart',
          name: 'Restart WF',
          description: '',
          inputs: [],
          outputs: [],
          nodes: [],
          connections: [],
          startNodeIds: []
        },
        pipelines: {},
        nodes: {},
        decisions: [],
        revision: 1,
        startedAt: 1000,
        queueId: 'default',
        invocations: {},
        controlState: { version: 1, ledgerRunId: 'root-restart' }
      },
      newFence: fence2
    });
    expect(recRunning.disposition).toBe('reattached-running-attempt');
    expect(ledgerStore2.getRoot('root-restart')?.dispatchedAttempts).toBe(1);

    // Stepping while reattached attempt is still in-flight does not dispatch a duplicate attempt
    const stepWhileRunning = await executor2.stepCandidateBlock({
      rootRunId: 'root-restart',
      frameKey: 'frame:restart',
      fence: fence2
    });
    expect(stepWhileRunning.action.kind).toBe('noop-active');
    expect(ledgerStore2.getRoot('root-restart')?.dispatchedAttempts).toBe(1);

    // Settle attempt and verify returnCommitId is committed once
    runningProcess = false;
    const settled = await executor2.settleCandidateAttempt({
      rootRunId: 'root-restart',
      frameKey: 'frame:restart',
      attemptId,
      candidateId: 'cand-1',
      fence: fence2,
      outcome: 'succeeded',
      validatedOutputs: { out: 'ok' }
    });
    expect(settled.returnCommitted).toBe(true);
  });

  it('recovers a winning candidate after crash or refused run write between ledger commit and run completion, fails missing nested output, and keeps late losing attempt a no-op (M116)', async () => {
    const phaseA: PhaseDefinition = {
      phaseId: 'phase-m116-a',
      name: 'Candidate A',
      version: 1,
      instruction: 'Produce summary',
      runner: 'claude'
    };
    const phaseB: PhaseDefinition = {
      phaseId: 'phase-m116-b',
      name: 'Candidate B',
      version: 1,
      instruction: 'Fallback summary',
      runner: 'codex'
    };
    const rootCbWf: WorkflowDefinition = {
      workflowId: 'wf-m116-root-cb',
      name: 'Root Candidate Block',
      version: 1,
      control: {
        version: 1,
        kind: 'candidate-block',
        availabilityPolicy: 'first-ready',
        candidates: [
          { candidateId: 'cand-a', nodeId: 'n-a', priority: 1, maxAttempts: 2 },
          { candidateId: 'cand-b', nodeId: 'n-b', priority: 2, maxAttempts: 2 }
        ]
      },
      startNodeIds: ['n-a', 'n-b'],
      nodes: [
        { nodeId: 'n-a', kind: 'phase', phaseId: 'phase-m116-a' },
        { nodeId: 'n-b', kind: 'phase', phaseId: 'phase-m116-b' }
      ],
      connections: [
        { from: { nodeId: 'n-a' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' },
        { from: { nodeId: 'n-b' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }
      ]
    };

    const makeStore = (initial: ConnectedWorkflowRun, refuseFirstWrite = false) => {
      let current = initial;
      let writesAttempted = 0;
      return {
        get: (id: string) => (id === current.connectedRunId ? current : null),
        list: () => [current],
        get current() {
          return current;
        },
        async compareAndSetConnectedRun(next: ConnectedWorkflowRun, expectedRevision: number) {
          writesAttempted += 1;
          if (refuseFirstWrite && writesAttempted === 1) {
            return { outcome: 'stale' as const, current };
          }
          if (current.revision !== expectedRevision) {
            return { outcome: 'stale' as const, current };
          }
          current = { ...next, revision: expectedRevision + 1 };
          return { outcome: 'written' as const, run: current };
        }
      };
    };

    // 1) Crash between Write 1 (ledger commits winner) and Write 2 (ConnectedWorkflowRun stays in-flight)
    const snap1 = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-m116-crash',
      workflow: rootCbWf,
      effectiveWorkflows: [rootCbWf],
      effectivePhases: [phaseA, phaseB],
      startedAt: 1000,
      queueId: 'default'
    });
    if (snap1.outcome !== 'created') throw new Error('snapshot failed');
    const store1 = makeStore({
      ...snap1.run,
      controlState: Object.freeze({ version: 1 as const, ledgerRunId: 'crun-m116-crash' })
    });
    const mem1 = makeMemoryMemento();
    const fence1 = makeFence(1);
    const comp1 = createProductionWorkflowComposition({
      store: mem1,
      resolveExecutionFence: () => fence1
    });
    try {
      await comp1.controlAdmission.prepareRootLink({
        ledgerRunId: 'crun-m116-crash',
        connectedRunId: 'crun-m116-crash',
        rootWorkflowId: rootCbWf.workflowId,
        queueId: 'default',
        fence: fence1
      });
      await comp1.controlAdmission.activateRootLink({
        ledgerRunId: 'crun-m116-crash',
        connectedRunId: 'crun-m116-crash',
        fence: fence1
      });
      const coordDeps1 = comp1.createCoordinatorDeps({
        connectedRuns: store1,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-m116-1' })
      });
      const disp1 = await dispatchComposableNode(coordDeps1, {
        run: store1.current,
        invocationId: snap1.rootInvocationId,
        nodeId: 'n-a',
        startedAt: 1010
      });
      expect(disp1.outcome).toBe('phase-dispatched');
      if (disp1.outcome !== 'phase-dispatched') return;

      // Write 1 commits winner in ControlLedger, then process crashes before ConnectedWorkflowRun is updated
      const winLedger = await comp1.candidateBlockExecutor.settleCandidateAttempt({
        rootRunId: 'crun-m116-crash',
        frameKey: snap1.rootInvocationId,
        attemptId: disp1.attemptId,
        candidateId: 'cand-a',
        fence: fence1,
        outcome: 'succeeded'
      });
      expect(winLedger.ok).toBe(true);
      expect(winLedger.returnCommitted).toBe(true);
      expect(store1.current.invocations?.[snap1.rootInvocationId]?.status).toBe('in-flight');

      // 4) Late losing attempt arriving while frame is still in-flight (different attemptId/candidateId
      // than the committed winner) must remain a strict duplicate-noop, never completing or failing!
      const inFlightFrameBeforeRec = store1.current.invocations?.[snap1.rootInvocationId];
      if (inFlightFrameBeforeRec === undefined) throw new Error('missing frame');
      const lateLoserDecision = await settleCandidateBlockStep({
        executor: comp1.candidateBlockExecutor,
        run: store1.current,
        frame: inFlightFrameBeforeRec,
        workflow: rootCbWf,
        control: rootCbWf.control as Extract<typeof rootCbWf.control, { kind: 'candidate-block' }>,
        nodeId: 'n-b',
        settledAttempt: {
          attemptId: `${snap1.rootInvocationId}:cand-b:attempt-1`,
          attemptIndex: 1,
          rootRunId: 'crun-m116-crash',
          invocationId: snap1.rootInvocationId,
          parentInvocationId: null,
          nodeId: 'n-b',
          nodeKind: 'phase',
          targetDefinitionId: 'phase-m116-b',
          nodePath: '/n-b',
          status: 'failed',
          startedAt: 1020,
          completedAt: 1400,
          inputEnvelope: {
            envelopeId: 'env-loser',
            invocationId: snap1.rootInvocationId,
            targetNodeId: 'n-b',
            source: 'binding',
            inputsByPort: {},
            localInputs: [],
            outputTargetOverrides: [],
            acceptedAt: 1020
          },
          declaredOutputs: {}
        },
        status: 'failed',
        completedAt: 1400,
        fence: fence1,
        failureCode: 'late-loser'
      });
      expect(lateLoserDecision.kind).toBe('duplicate-noop');
      expect(store1.current.invocations?.[snap1.rootInvocationId]?.status).toBe('in-flight');

      // Restart recovery replays recorded winner attempt -> completes normal run path!
      const recovery1 = comp1.createRecoveryService({
        connectedRuns: store1,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-never' }),
        checkDurableAttemptEvidence: async () => ({
          completed: true,
          status: 'completed',
          completedAt: 1500
        })
      });
      const rec1 = await recovery1.reconcileRun('crun-m116-crash', 1600);
      expect(rec1?.mutated).toBe(true);
      expect(store1.current.invocations?.[snap1.rootInvocationId]?.status).toBe('completed');
    } finally {
      comp1.dispose();
    }

    // 2) Refused ConnectedWorkflowRun CAS write on live settlement -> subsequent recovery completes run
    const snap2 = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-m116-refused',
      workflow: rootCbWf,
      effectiveWorkflows: [rootCbWf],
      effectivePhases: [phaseA, phaseB],
      startedAt: 2000,
      queueId: 'default'
    });
    if (snap2.outcome !== 'created') throw new Error('snapshot failed');
    const store2 = makeStore({
      ...snap2.run,
      controlState: Object.freeze({ version: 1 as const, ledgerRunId: 'crun-m116-refused' })
    });
    const mem2 = makeMemoryMemento();
    const comp2 = createProductionWorkflowComposition({
      store: mem2,
      resolveExecutionFence: () => fence1
    });
    try {
      await comp2.controlAdmission.prepareRootLink({
        ledgerRunId: 'crun-m116-refused',
        connectedRunId: 'crun-m116-refused',
        rootWorkflowId: rootCbWf.workflowId,
        queueId: 'default',
        fence: fence1
      });
      await comp2.controlAdmission.activateRootLink({
        ledgerRunId: 'crun-m116-refused',
        connectedRunId: 'crun-m116-refused',
        fence: fence1
      });
      const dispDeps2 = comp2.createCoordinatorDeps({
        connectedRuns: store2,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-m116-2' })
      });
      const disp2 = await dispatchComposableNode(dispDeps2, {
        run: store2.current,
        invocationId: snap2.rootInvocationId,
        nodeId: 'n-a',
        startedAt: 2010
      });
      expect(disp2.outcome).toBe('phase-dispatched');

      // Live settlement commits ControlLedger Write 1, then ConnectedWorkflowRun CAS Write 2 is refused once
      const refusingStore2 = makeStore(store2.current, true);
      const settleDeps2 = comp2.createCoordinatorDeps({
        connectedRuns: refusingStore2,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-never' })
      });
      const refusedLive = await completeComposableNodeAttempt(settleDeps2, {
        run: refusingStore2.current,
        invocationId: snap2.rootInvocationId,
        nodeId: 'n-a',
        attemptIndex: 1,
        status: 'completed',
        completedAt: 2100
      });
      expect(refusedLive.outcome).toBe('rejected-stale');
      expect(refusingStore2.current.invocations?.[snap2.rootInvocationId]?.status).toBe('in-flight');

      // Recovery retries against the live store and completes cleanly
      const recovery2 = comp2.createRecoveryService({
        connectedRuns: refusingStore2,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-never' }),
        checkDurableAttemptEvidence: async () => ({
          completed: true,
          status: 'completed',
          completedAt: 2100
        })
      });
      await recovery2.reconcileRun('crun-m116-refused', 2200);
      expect(refusingStore2.current.invocations?.[snap2.rootInvocationId]?.status).toBe('completed');
    } finally {
      comp2.dispose();
    }

    // 3) Nested candidate block with missing required public output fails nested block and parent cleanly
    const nestedChildCb: WorkflowDefinition = {
      ...rootCbWf,
      workflowId: 'wf-m116-nested-cb',
      outputs: [{ portId: 'mustHave', label: 'Must Have', type: 'markdown', required: true }],
      bindings: [{ kind: 'output', nodeId: 'n-a', portId: 'mustHave', outputKey: 'summary' }]
    };
    const parentWf: WorkflowDefinition = {
      workflowId: 'wf-m116-parent',
      name: 'Parent Workflow',
      version: 1,
      startNodeIds: ['call-cb'],
      nodes: [{ nodeId: 'call-cb', kind: 'workflow', workflowId: 'wf-m116-nested-cb' }],
      connections: [{ from: { nodeId: 'call-cb' }, to: { nodeId: '', kind: 'return' }, handoff: 'auto' }]
    };
    const snap3 = createComposableWorkflowRunSnapshot({
      connectedRunId: 'crun-m116-nested',
      workflow: parentWf,
      effectiveWorkflows: [parentWf, nestedChildCb],
      effectivePhases: [phaseA, phaseB],
      startedAt: 3000,
      queueId: 'default'
    });
    if (snap3.outcome !== 'created') throw new Error('snapshot failed');
    const store3 = makeStore({
      ...snap3.run,
      controlState: Object.freeze({ version: 1 as const, ledgerRunId: 'crun-m116-nested' })
    });
    const mem3 = makeMemoryMemento();
    const comp3 = createProductionWorkflowComposition({
      store: mem3,
      resolveExecutionFence: () => fence1
    });
    try {
      await comp3.controlAdmission.prepareRootLink({
        ledgerRunId: 'crun-m116-nested',
        connectedRunId: 'crun-m116-nested',
        rootWorkflowId: parentWf.workflowId,
        queueId: 'default',
        fence: fence1
      });
      await comp3.controlAdmission.activateRootLink({
        ledgerRunId: 'crun-m116-nested',
        connectedRunId: 'crun-m116-nested',
        fence: fence1
      });
      const coordDeps3 = comp3.createCoordinatorDeps({
        connectedRuns: store3,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-m116-3' })
      });
      const disp3 = await dispatchComposableNode(coordDeps3, {
        run: store3.current,
        invocationId: snap3.rootInvocationId,
        nodeId: 'call-cb',
        startedAt: 3010
      });
      expect(disp3.outcome).toBe('phase-dispatched');
      if (disp3.outcome !== 'phase-dispatched') return;

      // Commit ledger winner without declared `summary` output, then recover
      const win3 = await comp3.candidateBlockExecutor.settleCandidateAttempt({
        rootRunId: 'crun-m116-nested',
        frameKey: disp3.invocationId,
        attemptId: disp3.attemptId,
        candidateId: 'cand-a',
        fence: fence1,
        outcome: 'succeeded'
      });
      expect(win3.returnCommitted).toBe(true);

      const recovery3 = comp3.createRecoveryService({
        connectedRuns: store3,
        dispatchPhase: async () => ({ outcome: 'dispatched', queueItemId: 'qi-never' }),
        checkDurableAttemptEvidence: async () => ({
          completed: true,
          status: 'completed',
          completedAt: 3100,
          declaredOutputs: Object.freeze({})
        })
      });
      await recovery3.reconcileRun('crun-m116-nested', 3200);
      expect(store3.current.invocations?.[disp3.invocationId]?.status).toBe('failed');
      expect(store3.current.invocations?.[disp3.invocationId]?.failureCode).toBe('missing-required-output');
      expect(store3.current.invocations?.[snap3.rootInvocationId]?.status).toBe('failed');
    } finally {
      comp3.dispose();
    }
  });
});
