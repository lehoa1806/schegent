/**
 * FR-R8-01 (01-05, T013, SC-005) — End-to-end production candidate-block
 * fallback launch suite importing the shipped
 * `examples/workflow-control/02-candidate-block-recovery.workflow.yaml`
 * through public `launchWorkflow` (Add Work), SQLite WAL persistence,
 * production `ProductionWorkflowComposition`, `recordConnectedWorkflowTransition`,
 * `createConnectedRunService` UI projections, and `WorkflowRecoveryService`.
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConnectedRunService } from '../../src/activation/ui-wiring';
import { createDesktopOwnershipFenceForStore } from '../../src/activation/workflow-ownership-fence';
import {
  reconcileComposableWorkflowRuns,
  recordConnectedWorkflowTransition
} from '../../src/activation/run-safety-wiring';
import type { BackendAvailabilityAdapter } from '../../src/contracts/backend-availability';
import type { BackendRunnerKind } from '../../src/contracts/backend-kinds';
import type { PhaseDefinition } from '../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../src/contracts/workflow-definitions';
import type { PipelineCatalog } from '../../src/config/pipeline-config';
import { SanitizedLogger } from '../../src/lib/logger';
import { QueueManager } from '../../src/queue/queue-manager';
import { GuardedRunService } from '../../src/services/guarded-run-service';
import { parseDocumentBytes } from '../../src/services/process-yaml/yaml-parser';
import { parseWorkflowPackage } from '../../src/services/process-yaml/workflow-document';
import { phaseDefinitionFromDocument } from '../../src/services/process-yaml/phase-yaml-mapper';
import { SqliteApplicationStore } from '../../src/services/sqlite-store';
import { continueConnectedRun } from '../../src/services/workflow-execution/continuation-service';
import { phaseDispatchResultOf, startPhaseAttempt } from '../../src/services/workflow-execution/phase-attempt-start';
import {
  createProductionWorkflowComposition,
  registerProductionWorkflowComposition,
  unregisterProductionWorkflowComposition
} from '../../src/services/workflow-execution/production-workflow-composition';
import { launchWorkflow } from '../../src/services/workflow-execution/workflow-launcher';
import {
  resolveRootInvocationId,
  type ConnectedWorkflowRun
} from '../../src/state/connected-workflow-run';
import { ExecutionLeaseManager } from '../../src/state/execution-lease';
import { WorkspaceLockManager, type Scheduler } from '../../src/state/lock';
import { createDiskOwnershipFs } from '../../src/state/ownership-fs';
import { createSwitchableOperationalMemento } from '../../src/state/sqlite-operational-backing';
import type { WorkflowRun } from '../../src/state/workflow-run';
import { WorkspaceStateStore, type Memento } from '../../src/state/workspace-state';
import { removeTempRoot } from '../temp-root-cleanup';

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

async function loadShippedCandidateBlockWorkflow(): Promise<{
  readonly rootWorkflow: WorkflowDefinition;
  readonly workflows: readonly WorkflowDefinition[];
  readonly phases: readonly PhaseDefinition[];
}> {
  const yamlPath = path.resolve(
    __dirname,
    '..',
    '..',
    'examples',
    'workflow-control',
    '02-candidate-block-recovery.workflow.yaml'
  );
  const rawBytes = await fsp.readFile(yamlPath);
  const parsedTree = parseDocumentBytes(rawBytes);
  if (!parsedTree.ok) {
    throw new Error(`Failed to parse shipped YAML: ${JSON.stringify(parsedTree)}`);
  }
  const pkg = parseWorkflowPackage(parsedTree.node);
  if (!pkg.ok) {
    throw new Error(`Failed to parse workflow package: ${JSON.stringify(pkg)}`);
  }
  const workflows: WorkflowDefinition[] = [];
  const phases: PhaseDefinition[] = [];
  for (const res of pkg.resources) {
    if (!res.ok) continue;
    if (res.resourceKind === 'workflow') workflows.push(res.definition);
    if (res.resourceKind === 'phase') phases.push(phaseDefinitionFromDocument(res.document));
  }
  const rootWorkflow = workflows.at(0);
  if (rootWorkflow === undefined) {
    throw new Error('Shipped candidate-block YAML yielded no root workflow.');
  }
  return { rootWorkflow, workflows, phases };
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

function makeReadyAvailabilityAdapter(kind: BackendRunnerKind): BackendAvailabilityAdapter {
  return {
    adapterId: `${kind}-fixture`,
    adapterVersion: 1,
    backend: kind,
    statusCheck: 'supported',
    resolveQuotaContext: () => ({
      version: 1,
      adapterId: `${kind}-fixture`,
      adapterVersion: 1,
      quotaIds: [`${kind}/default`],
      identity: 'qualified',
      statusCheck: 'supported'
    })
  };
}

function makeTerminalLeafRun(
  queueItemId: string,
  status: 'completed' | 'failed' | 'canceled',
  at: number,
  outputPath?: string
): WorkflowRun {
  return {
    id: `leaf-run-${queueItemId}`,
    featureId: queueItemId,
    featureDir: `specs/${queueItemId}`,
    status,
    currentPhase: 'review',
    currentIteration: 1,
    startedAt: at - 500,
    lastTransitionAt: at,
    phasesCompleted: [],
    lastError: status === 'failed' ? { code: 'rate-limit', message: 'provider rate-limit', phase: 'review', iteration: 1, at } : null,
    pendingRetryAt: null,
    pendingRetryCause: null,
    creditPause: null,
    delayedRetryCount: 0,
    manualPauseAt: null,
    manualPauseCause: null,
    phaseOverrides: [],
    phaseBreakpoints: [],
    resumeTargetPhaseId: null,
    ...(outputPath !== undefined
      ? {
          runOutputs: [
            {
              name: 'review-json',
              status: 'resolved' as const,
              reference: outputPath
            }
          ]
        }
      : {})
  };
}

interface CandidateHarness {
  readonly tmpRoot: string;
  readonly sqlite: SqliteApplicationStore;
  readonly store: WorkspaceStateStore;
  readonly lock: WorkspaceLockManager;
  readonly lease: ExecutionLeaseManager;
  readonly queue: QueueManager;
  readonly guardedRun: GuardedRunService;
  readonly logger: SanitizedLogger;
  readonly composition: ReturnType<typeof createProductionWorkflowComposition>;
  readonly close: () => Promise<void>;
}

async function createCandidateHarness(options: {
  readonly upperBoundMicrousd?: number;
  readonly initialQuotaReady?: Readonly<Record<BackendRunnerKind, boolean>>;
  readonly isWorkspaceTrusted?: () => boolean;
  readonly omitCandidateSpecResolver?: boolean;
  readonly clock?: { nowWallMs: () => number; nowMonotonicMs: () => number; hostEpoch: string };
} = {}): Promise<CandidateHarness> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'schegent-cand-fb-'));
  const dbPath = path.join(tmpRoot, 'state.sqlite');
  const ownershipDir = path.join(tmpRoot, '.schegent', 'ownership');
  const sqlite = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
  const memento = createSwitchableOperationalMemento(createMemoryMemento());
  memento.attachSqlite(sqlite, 'cand-scope');
  const store = new WorkspaceStateStore(memento);
  store.useOwnershipStorage(
    createDiskOwnershipFs({ workspaceRoot: tmpRoot, ownershipDir }),
    ownershipDir
  );
  await store.initialize();
  const lock = new WorkspaceLockManager(store, 'win-primary', { now: () => Date.now() }, noopScheduler);
  await lock.tryAcquire();
  store.bindPrimacyClaimSource(lock);
  const lease = new ExecutionLeaseManager(store, 'win-primary', { now: () => Date.now() }, noopScheduler);
  store.bindRunClaimSource(lease);
  const queue = new QueueManager(store);
  const logger = new SanitizedLogger();
  const trusted = options.isWorkspaceTrusted ?? (() => true);
  const guardedRun = new GuardedRunService({
    isWorkspaceTrusted: trusted,
    lock,
    queue,
    controller: { getCatalog: makeEmptyCatalog },
    logger,
    store,
    catalogProvider: makeEmptyCatalog
  });

  const upperBound = options.upperBoundMicrousd ?? 1_000_000;
  const composition = createProductionWorkflowComposition({
    store,
    workspaceRoot: tmpRoot,
    isWorkspaceTrusted: trusted,
    ...createDesktopOwnershipFenceForStore(store),
    requireLiveFenceVerifier: true,
    getAvailabilityAdapter: makeReadyAvailabilityAdapter,
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.omitCandidateSpecResolver === true
      ? {}
      : {
          resolveCandidateSpec: ({ phase }) => ({
            upperBoundMicrousd: upperBound,
            upperBoundQuality: 'verified',
            quotaIds: [`${phase.runner ?? 'claude'}/default`]
          })
        })
  });
  registerProductionWorkflowComposition(store, composition);

  const readyMap = options.initialQuotaReady ?? { claude: true, codex: true, agy: true };
  for (const kind of ['claude', 'codex', 'agy'] as const) {
    await composition.recordAvailabilityWakeup({
      quotaId: `${kind}/default`,
      backend: kind,
      ready: readyMap[kind],
      capacity: readyMap[kind] ? 2 : 0,
      ...(readyMap[kind] ? {} : { resetAtWallMs: Date.now() + 60_000 })
    });
  }

  return {
    tmpRoot,
    sqlite,
    store,
    lock,
    lease,
    queue,
    guardedRun,
    logger,
    composition,
    close: async () => {
      unregisterProductionWorkflowComposition(store, composition);
      await lease.release('default').catch(() => undefined);
      await lock.release();
      sqlite.close();
      await removeTempRoot(tmpRoot);
    }
  };
}

const activeHarnesses: CandidateHarness[] = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop();
    if (h !== undefined) await h.close();
  }
});

describe('FR-R8-01 (01-05) — Production candidate-block fallback launch from shipped YAML', () => {
  it('imports 02-candidate-block-recovery.workflow.yaml, launches via launchWorkflow, falls back primary->secondary, commits single output, projects control state, and deduplicates replay', async () => {
    const h = await createCandidateHarness();
    activeHarnesses.push(h);
    const { rootWorkflow, workflows, phases } = await loadShippedCandidateBlockWorkflow();

    const reviewOutputRel = 'review-output.json';
    const reviewOutputAbs = path.join(h.tmpRoot, reviewOutputRel);

    const launchRes = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 'crun-cand-1',
        workflow: rootWorkflow,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: workflows,
        effectivePhases: phases,
        startNodeId: rootWorkflow.startNodeIds[0]!,
        request: {
          pipelineId: rootWorkflow.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'Review PR #42' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: reviewOutputRel }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now(),
        queueId: 'default'
      }
    );

    expect(launchRes.outcome).toBe('started');
    if (launchRes.outcome !== 'started') return;
    const firstQueueItemId = launchRes.queueItemId;
    const firstItem = h.queue.findById(firstQueueItemId);
    expect(firstItem?.pipelineId).toBe('phase-review-claude');
    expect(firstItem?.workflowOccurrence?.rootRunId).toBe('crun-cand-1');

    // UI projection exposes candidate-block state, all 4 candidates, and strict-USD mode
    const connectedSvc = createConnectedRunService(h.store, { list: () => [] });
    const projections = connectedSvc.listProjections();
    const initialProj = projections.find((p) => p.connectedRunId === 'crun-cand-1');
    expect(initialProj?.controlProjection?.frameKind).toBe('candidate-block');
    expect(initialProj?.controlProjection?.candidates?.length).toBe(4);
    expect(initialProj?.controlProjection?.selectedCandidateId).toBe('review-primary');
    expect(initialProj?.controlProjection?.spendMode).toBe('strict-usd');

    // Exercise the live desktop queue-lease transition (`unleased -> held:g1 -> onRunTerminal`)
    // that previously broke exact fence matching across lease acquisition.
    const lease1 = await h.lease.tryAcquire('default');
    expect(lease1.acquired).toBe(true);

    // Primary fails with retryable availability error -> automatic fallback to secondary (codex)
    const primaryFailAt = Date.now() + 1_000;
    const primaryFailedRun = makeTerminalLeafRun(firstQueueItemId, 'failed', primaryFailAt);
    await h.composition.recordAvailabilityWakeup({
      quotaId: 'claude/default',
      backend: 'claude',
      ready: false,
      capacity: 0,
      resetAtWallMs: primaryFailAt + 120_000
    });
    await recordConnectedWorkflowTransition(
      {
        workspaceRoot: h.tmpRoot,
        store: h.store,
        logger: h.logger,
        getGuardedRun: () => h.guardedRun,
        productionComposition: h.composition
      },
      primaryFailedRun
    );
    await h.lease.release('default');

    const afterPrimary = h.store.getConnectedRun('crun-cand-1')!;
    const rootInvId = resolveRootInvocationId(afterPrimary);
    const secondAttempts = afterPrimary.invocations?.[rootInvId]?.attemptsByNodeId['cand-second-codex'] ?? [];
    expect(secondAttempts.length).toBe(1);
    const secondQueueItemId = secondAttempts[0]?.queueItemId;
    expect(secondQueueItemId).toBeDefined();
    expect(h.queue.findById(secondQueueItemId!)?.pipelineId).toBe('phase-review-codex-fast');

    // Acquire generation 2 lease for candidate 2 execution & settlement
    const lease2 = await h.lease.tryAcquire('default');
    expect(lease2.acquired).toBe(true);

    // Secondary writes valid structured review JSON and settles -> candidate block commits return once
    await fsp.writeFile(
      reviewOutputAbs,
      JSON.stringify({
        attemptId: secondAttempts[0]!.attemptId,
        done: true,
        approved: true,
        nextFeedback: ''
      }),
      'utf8'
    );
    const secondaryOkAt = primaryFailAt + 1_000;
    const secondaryDoneRun = makeTerminalLeafRun(
      secondQueueItemId!,
      'completed',
      secondaryOkAt,
      reviewOutputRel
    );
    await recordConnectedWorkflowTransition(
      {
        workspaceRoot: h.tmpRoot,
        store: h.store,
        logger: h.logger,
        getGuardedRun: () => h.guardedRun,
        productionComposition: h.composition
      },
      secondaryDoneRun
    );

    const completedRun = h.store.getConnectedRun('crun-cand-1')!;
    const rootFrame = completedRun.invocations?.[rootInvId];
    expect(rootFrame?.status).toBe('completed');
    expect(rootFrame?.resolvedOutputs['review-json']?.value).toBe(reviewOutputRel);

    const ledgerRoot = h.composition.ledgerStore.getRoot('crun-cand-1');
    expect(ledgerRoot?.linkState).toBe('terminal');
    expect(ledgerRoot?.status).toBe('completed');
    const ledgerFrame = ledgerRoot?.framesByKey[rootInvId];
    expect(ledgerFrame?.winningCandidateId).toBe('review-second');
    expect(ledgerFrame?.returnCommitId).toBeDefined();
    const firstReturnCommitId = ledgerFrame?.returnCommitId;
    const queueCountAfterWin = h.store.getQueue('default').requests.length;

    // Duplicate settlement replay is strictly idempotent (zero duplicate dispatches or overwrites)
    await recordConnectedWorkflowTransition(
      {
        workspaceRoot: h.tmpRoot,
        store: h.store,
        logger: h.logger,
        getGuardedRun: () => h.guardedRun,
        productionComposition: h.composition
      },
      secondaryDoneRun
    );
    expect(h.store.getQueue('default').requests.length).toBe(queueCountAfterWin);
    expect(h.composition.ledgerStore.getRoot('crun-cand-1')?.framesByKey[rootInvId]?.returnCommitId).toBe(
      firstReturnCommitId
    );
  });

  it('pauses visibly on strict-USD budget exhaustion with zero over-budget dispatches', async () => {
    // Shipped workflow strict-USD limit is 5,000,000 microusd ($5); set candidate upper bound above $5.
    const h = await createCandidateHarness({ upperBoundMicrousd: 6_000_000 });
    activeHarnesses.push(h);
    const { rootWorkflow, workflows, phases } = await loadShippedCandidateBlockWorkflow();

    const launchRes = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 'crun-cand-budget',
        workflow: rootWorkflow,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: workflows,
        effectivePhases: phases,
        startNodeId: rootWorkflow.startNodeIds[0]!,
        request: {
          pipelineId: rootWorkflow.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'Expensive review' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: 'out-budget.json' }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now(),
        queueId: 'default'
      }
    );

    expect(launchRes.outcome).toBe('started');
    if (launchRes.outcome !== 'started') return;
    expect(launchRes.queueItemId).toBe('paused:crun-cand-budget');
    expect(h.store.getQueue('default').requests.length).toBe(0);
    const stored = h.store.getConnectedRun('crun-cand-budget')!;
    const rootInvId = resolveRootInvocationId(stored);
    expect(stored.invocations?.[rootInvId]?.status).toBe('paused');
    expect(stored.invocations?.[rootInvId]?.controlMarkers?.manualPauseCause).toBe(
      'spend-bound-exceeded'
    );
  });

  it('pauses cleanly in waiting-availability when all candidates are unavailable and recovers a crash during candidate switch', async () => {
    const h = await createCandidateHarness({
      initialQuotaReady: { claude: false, codex: false, agy: false }
    });
    activeHarnesses.push(h);
    const { rootWorkflow, workflows, phases } = await loadShippedCandidateBlockWorkflow();

    const launchRes = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 'crun-cand-unavail',
        workflow: rootWorkflow,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: workflows,
        effectivePhases: phases,
        startNodeId: rootWorkflow.startNodeIds[0]!,
        request: {
          pipelineId: rootWorkflow.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'All down' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: 'out-unavail.json' }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now(),
        queueId: 'default'
      }
    );

    expect(launchRes.outcome).toBe('started');
    if (launchRes.outcome !== 'started') return;
    expect(launchRes.queueItemId).toBe('paused:crun-cand-unavail');
    expect(h.store.getQueue('default').requests.length).toBe(0);

    // Feature 351 (S03): cancel the waiting head run on `default` before launching an
    // unrelated candidate-switch recovery run on the same queue so FIFO same-queue
    // serial integrity is preserved (and B01-3 ignores the canceled root's defunct waiter).
    await h.composition.controlAdmission.markRootTerminal({
      ledgerRunId: 'crun-cand-unavail',
      connectedRunId: 'crun-cand-unavail',
      status: 'canceled',
      completedAt: Date.now()
    });

    // Now test restart recovery during candidate switch:
    // Put a second candidate-block run into the post-failure `selecting` state (crash between settling primary and dispatching secondary).
    await h.composition.recordAvailabilityWakeup({
      quotaId: 'codex/default',
      backend: 'codex',
      ready: true,
      capacity: 2
    });
    await h.composition.recordAvailabilityWakeup({
      quotaId: 'claude/default',
      backend: 'claude',
      ready: true,
      capacity: 2
    });

    const switchLaunch = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 'crun-cand-switch',
        workflow: rootWorkflow,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: workflows,
        effectivePhases: phases,
        startNodeId: rootWorkflow.startNodeIds[0]!,
        request: {
          pipelineId: rootWorkflow.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'Switch crash' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: 'out-switch.json' }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now(),
        queueId: 'default'
      }
    );
    expect(switchLaunch.outcome).toBe('started');
    if (switchLaunch.outcome !== 'started') return;

    const runBeforeCrash = h.store.getConnectedRun('crun-cand-switch')!;
    const rootInvId = resolveRootInvocationId(runBeforeCrash);
    const primaryAttempt = runBeforeCrash.invocations![rootInvId]!.attemptsByNodeId['cand-primary-claude']![0]!;

    // Settle primary in ledger as availability failure while cooling down claude, simulating crash before secondary dispatch
    await h.composition.recordAvailabilityWakeup({
      quotaId: 'claude/default',
      backend: 'claude',
      ready: false,
      capacity: 0,
      resetAtWallMs: Date.now() + 120_000
    });
    const rootLedger = h.composition.ledgerStore.getRoot('crun-cand-switch')!;
    const settledInLedger = await h.composition.candidateBlockExecutor.settleCandidateAttempt({
      rootRunId: 'crun-cand-switch',
      frameKey: rootInvId,
      attemptId: primaryAttempt.attemptId,
      candidateId: 'review-primary',
      fence: rootLedger.fence,
      outcome: 'retryable-availability',
      failureCode: 'rate-limit',
      resetsAtMs: Date.now() + 120_000
    });
    expect(settledInLedger.ok).toBe(true);

    // Mark the primary attempt failed on the connected run so recovery sees no in-flight leaf, only a `selecting` candidate frame
    const updatedPrimaryFrame = {
      ...runBeforeCrash.invocations![rootInvId]!,
      attemptsByNodeId: {
        ...runBeforeCrash.invocations![rootInvId]!.attemptsByNodeId,
        'cand-primary-claude': [
          Object.freeze({
            ...primaryAttempt,
            status: 'failed' as const,
            completedAt: Date.now(),
            failureCode: 'rate-limit'
          })
        ]
      }
    };
    const crashRun: ConnectedWorkflowRun = Object.freeze({
      ...runBeforeCrash,
      revision: runBeforeCrash.revision + 1,
      invocations: Object.freeze({
        ...runBeforeCrash.invocations!,
        [rootInvId]: Object.freeze(updatedPrimaryFrame)
      })
    });
    const cas = await h.store.compareAndSetConnectedRun(crashRun, runBeforeCrash.revision);
    expect(cas.outcome).toBe('written');
    // Finish the primary queue item so queue-liveness sees it completed/failed
    await h.queue.finish(switchLaunch.queueItemId, 'failed', 'rate-limit');

    // Run startup recovery -> §7 candidate-block recovery dispatches secondary without re-running primary
    await reconcileComposableWorkflowRuns({
      workspaceRoot: h.tmpRoot,
      store: h.store,
      logger: h.logger,
      getGuardedRun: () => h.guardedRun,
      productionComposition: h.composition
    });

    const recovered = h.store.getConnectedRun('crun-cand-switch')!;
    expect(recovered.invocations?.[rootInvId]?.attemptsByNodeId['cand-primary-claude']?.length).toBe(1);
    expect(recovered.invocations?.[rootInvId]?.attemptsByNodeId['cand-second-codex']?.length).toBe(1);
    expect(recovered.recoveryDisposition?.reasonCode).toBe('candidate-block-step-reconciled');
    // Ensure vi isn't unused
    expect(vi.isMockFunction(h.logger.warn)).toBe(false);
  });

  it('evaluates ResultOperator during startup recovery and enforces trust and live ownership fence in ControlCommandService', async () => {
    const trustState = { trusted: true };
    const h = await createCandidateHarness({
      isWorkspaceTrusted: () => trustState.trusted
    });
    activeHarnesses.push(h);
    const { rootWorkflow, workflows, phases } = await loadShippedCandidateBlockWorkflow();

    const launched = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 'crun-cand-resultop-rec',
        workflow: rootWorkflow,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: workflows,
        effectivePhases: phases,
        startNodeId: rootWorkflow.startNodeIds[0]!,
        request: {
          pipelineId: rootWorkflow.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'Missing output recovery' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: 'missing-review-output.json' }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now(),
        queueId: 'default'
      }
    );
    expect(launched.outcome).toBe('started');
    if (launched.outcome !== 'started') return;

    // 1) Restricted Mode must refuse mutating ControlCommandService commands with `trust-denied`.
    const runSnap = h.store.getConnectedRun('crun-cand-resultop-rec')!;
    const rootInvId = resolveRootInvocationId(runSnap);
    trustState.trusted = false;
    const untrustedAck = await h.composition.controlCommandService.executeControlCommand({
      version: 1,
      commandId: '11111111-1111-4111-8111-111111111111',
      rootRunId: 'crun-cand-resultop-rec',
      queueId: 'default',
      invocationId: rootInvId,
      expectedGeneration: 1,
      action: { kind: 'pause' }
    });
    expect(untrustedAck.outcome).toBe('refused');
    expect(untrustedAck.reason).toBe('trust-denied');
    trustState.trusted = true;

    // 2) Startup recovery against a terminal exit-0 leaf run whose structured JSON file is MISSING
    // must evaluate ResultOperator, reject false completion, and pause for operator intervention
    // (rather than falsely completing or silently falling back on invalid output).
    const invalidCompletedLeaf = makeTerminalLeafRun(
      launched.queueItemId,
      'completed',
      Date.now() + 1_000,
      'missing-review-output.json'
    );
    await h.store.setRun('default', invalidCompletedLeaf, h.store.runCommitClaim('default'));
    await h.queue.finish(launched.queueItemId, 'completed');

    await reconcileComposableWorkflowRuns({
      workspaceRoot: h.tmpRoot,
      store: h.store,
      logger: h.logger,
      getGuardedRun: () => h.guardedRun,
      productionComposition: h.composition
    });

    const afterRecovery = h.store.getConnectedRun('crun-cand-resultop-rec')!;
    const frameAfter = afterRecovery.invocations?.[rootInvId];
    expect(frameAfter?.status).toBe('paused');
    const primarySettled = frameAfter?.attemptsByNodeId['cand-primary-claude']?.[0];
    expect(primarySettled?.status).toBe('failed');
    expect(primarySettled?.failureCode).toContain('typed-result-invalid');
    expect(frameAfter?.attemptsByNodeId['cand-second-codex']).toBeUndefined();

    // 3) Startup recovery against a failed primary leaf carrying `lastError.code = 'rate-limit'`
    // must forward `failureCode` through `checkDurableAttemptEvidence` and automatically fall back
    // to `cand-second-codex`.
    const launchedFallback = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 'crun-cand-ratelimit-rec',
        workflow: rootWorkflow,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: workflows,
        effectivePhases: phases,
        startNodeId: rootWorkflow.startNodeIds[0]!,
        request: {
          pipelineId: rootWorkflow.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'Review rate-limit recovery' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: 'review-output-rl.json' }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now() + 2_000,
        queueId: 'default'
      }
    );
    expect(launchedFallback.outcome).toBe('started');
    if (launchedFallback.outcome !== 'started') return;

    await h.composition.recordAvailabilityWakeup({
      quotaId: 'claude/default',
      backend: 'claude',
      ready: false,
      capacity: 0,
      resetAtWallMs: Date.now() + 120_000
    });
    const rateLimitedLeaf: WorkflowRun = {
      ...makeTerminalLeafRun(launchedFallback.queueItemId, 'failed', Date.now() + 3_000),
      lastError: {
        code: 'rate-limit',
        message: 'Claude quota exhausted',
        phase: 'phase-review-claude',
        iteration: 1,
        at: Date.now() + 3_000
      }
    };
    await h.store.setRun('default', rateLimitedLeaf, h.store.runCommitClaim('default'));
    await h.queue.finish(launchedFallback.queueItemId, 'failed');

    await reconcileComposableWorkflowRuns({
      workspaceRoot: h.tmpRoot,
      store: h.store,
      logger: h.logger,
      getGuardedRun: () => h.guardedRun,
      productionComposition: h.composition
    });

    const afterRateLimit = h.store.getConnectedRun('crun-cand-ratelimit-rec')!;
    const rlRootInvId = resolveRootInvocationId(afterRateLimit);
    const rlFrame = afterRateLimit.invocations?.[rlRootInvId];
    expect(rlFrame?.attemptsByNodeId['cand-primary-claude']?.[0]?.failureCode).toBe('rate-limit');
    expect(rlFrame?.attemptsByNodeId['cand-second-codex']?.length).toBe(1);
  });

  it('refuses try-now without mutating counters and lets resume enqueue a Task (H32)', async () => {
    let clockNow = 1_700_000_000_000;
    const h = await createCandidateHarness({
      omitCandidateSpecResolver: true,
      clock: {
        nowWallMs: () => clockNow,
        nowMonotonicMs: () => clockNow,
        hostEpoch: 'epoch-h32'
      }
    });
    activeHarnesses.push(h);
    const { rootWorkflow, workflows, phases } = await loadShippedCandidateBlockWorkflow();
    const control = rootWorkflow.control;
    if (control?.kind !== 'candidate-block') throw new Error('expected candidate-block');
    const { budget: _dropBudget, ...controlWithoutBudget } = control;
    const countOnlyRoot: WorkflowDefinition = {
      ...rootWorkflow,
      control: {
        ...controlWithoutBudget,
        candidates: control.candidates.map((c) => ({
          ...c,
          allowUnverifiedTrial: true,
          retry: { initialDelayMs: 5_000, multiplier: 1, maxDelayMs: 5_000 }
        }))
      }
    };
    const countOnlyWorkflows = workflows.map((wf) =>
      wf.workflowId === countOnlyRoot.workflowId ? countOnlyRoot : wf
    );

    const startedAt = clockNow;
    const launched = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 'crun-h32-try-now',
        workflow: countOnlyRoot,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: countOnlyWorkflows,
        effectivePhases: phases,
        startNodeId: countOnlyRoot.startNodeIds[0]!,
        request: {
          pipelineId: countOnlyRoot.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'Exercise try-now refusal' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: 'review-h32.json' }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt,
        queueId: 'default'
      }
    );
    expect(launched.outcome).toBe('started');
    if (launched.outcome !== 'started') return;

    const run0 = h.store.getConnectedRun('crun-h32-try-now')!;
    const rootInvId = resolveRootInvocationId(run0);

    // Fail each of the 4 candidates once with transient failure so all 4 enter backoff and block enters retry-delayed
    let activeQueueItemId: string | undefined = launched.queueItemId;
    for (let step = 0; step < 4 && activeQueueItemId !== undefined; step += 1) {
      clockNow += 100;
      const failLeaf: WorkflowRun = {
        ...makeTerminalLeafRun(activeQueueItemId, 'failed', clockNow),
        lastError: { code: 'timeout', message: 'transient timeout', phase: 'review', iteration: 1, at: clockNow }
      };
      await h.store.setRun('default', failLeaf, h.store.runCommitClaim('default'));
      await h.queue.finish(activeQueueItemId, 'failed');
      await recordConnectedWorkflowTransition(
        {
          store: h.store,
          workspaceRoot: h.tmpRoot,
          logger: h.logger,
          getGuardedRun: () => h.guardedRun,
          productionComposition: h.composition
        },
        failLeaf
      );
      const pendingItems = h.queue.list('default').filter((q) => q.status === 'pending');
      activeQueueItemId = pendingItems.at(0)?.id;
    }

    // Advance past every candidate's backoff deadline so only H32 refuses try-now
    clockNow += 10_000;
    const ledgerBefore = h.composition.ledgerStore.getRoot('crun-h32-try-now')!;
    const frameBefore = ledgerBefore.framesByKey[rootInvId]!;
    expect(frameBefore.status).toBe('retry-delayed');
    const generationBefore = frameBefore.frameGeneration ?? ledgerBefore.fence.rootGeneration;
    const dispatchedBefore = ledgerBefore.dispatchedAttempts;
    const frameDispatchedBefore = frameBefore.dispatchedCount;
    const firstCandId = frameBefore.candidateSlots?.[0]?.candidateId ?? 'review-primary';

    const contDeps = {
      controlCommandService: h.composition.controlCommandService,
      logger: h.logger,
      projectRun: () =>
        ({
          connectedRunId: 'crun-h32-try-now',
          workflowId: countOnlyRoot.workflowId,
          revision: 1,
          nodes: []
        }) as never,
      isNodeStartable: () => true
    } as never;

    const tryNowRes = await continueConnectedRun(contDeps, {
      payload: {
        connectedRunId: 'crun-h32-try-now',
        expectedRevision: generationBefore,
        nodeId: rootInvId,
        invocationId: rootInvId,
        commandId: '99999999-9999-4999-8999-999999999901',
        controlCommand: {
          version: 1,
          commandId: '99999999-9999-4999-8999-999999999901',
          rootRunId: 'crun-h32-try-now',
          queueId: 'default',
          invocationId: rootInvId,
          expectedGeneration: generationBefore,
          action: { kind: 'try-now', candidateId: firstCandId }
        },
        request: {
          pipelineId: rootInvId,
          inputs: [],
          supplemental: [],
          outputs: []
        }
      },
      workspaceRoot: h.tmpRoot,
      startedAt: clockNow
    });

    expect(tryNowRes.outcome).toBe('control-acknowledged');
    if (tryNowRes.outcome === 'control-acknowledged') {
      expect(tryNowRes.acknowledgement.outcome).toBe('refused');
      expect(tryNowRes.acknowledgement.reason).toBe('candidate-ineligible');
    }

    const ledgerAfterTry = h.composition.ledgerStore.getRoot('crun-h32-try-now')!;
    expect(ledgerAfterTry.dispatchedAttempts).toBe(dispatchedBefore);
    expect(
      Object.entries(ledgerAfterTry.framesByKey).find(([k]) => k === rootInvId)?.[1]
        .dispatchedCount
    ).toBe(frameDispatchedBefore);

    // Resume through normal workflow control queues one fresh Task
    const queueCountBeforeResume = h.queue.list('default').length;
    const pausedRun = h.store.getConnectedRun('crun-h32-try-now')!;
    const wfControl = h.composition.createControlService({
      connectedRuns: {
        get: (id) => h.store.getConnectedRun(id),
        compareAndSetConnectedRun: (next, expectedRevision) =>
          h.store.compareAndSetConnectedRun(next, expectedRevision)
      },
      dispatchPhase: async (phaseInput) => {
        const started = await startPhaseAttempt(
          { guardedRun: h.guardedRun, logger: h.logger },
          phaseInput,
          h.tmpRoot,
          { continuesWorkflow: true }
        );
        return phaseDispatchResultOf(started);
      }
    });
    const resumed = await wfControl.executeCommand({
      runId: 'crun-h32-try-now',
      commandId: '99999999-9999-4999-8999-999999999902',
      expectedRevision: pausedRun.revision,
      operation: 'resume',
      targetInvocationId: rootInvId,
      now: clockNow
    });
    expect(resumed.accepted).toBe(true);
    expect(h.queue.list('default').length).toBe(queueCountBeforeResume + 1);
  });

  it('tears down active leaf on block Pause/Cancel, ignores late completions, releases lease, and supports Run-level Pause/Resume (H38, O05)', async () => {
    const h = await createCandidateHarness();
    activeHarnesses.push(h);
    const { rootWorkflow, workflows, phases } = await loadShippedCandidateBlockWorkflow();

    // 1) Block-level Pause via controlCommand stops the active leaf once, resets slot to eligible,
    // ignores pause-induced canceled settlement, and allows Resume to queue a fresh Task.
    const launchedPause = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 'crun-h38-pause',
        workflow: rootWorkflow,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: workflows,
        effectivePhases: phases,
        startNodeId: rootWorkflow.startNodeIds[0]!,
        request: {
          pipelineId: rootWorkflow.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'Pause candidate block' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: 'review-h38-pause.json' }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now(),
        queueId: 'default'
      }
    );
    expect(launchedPause.outcome).toBe('started');
    if (launchedPause.outcome !== 'started') return;

    const pauseRun0 = h.store.getConnectedRun('crun-h38-pause')!;
    const pauseRootInvId = resolveRootInvocationId(pauseRun0);
    const pauseGen0 =
      h.composition.ledgerStore.getRoot('crun-h38-pause')?.framesByKey[pauseRootInvId]
        ?.frameGeneration ?? 1;

    const endLeafPauseCalls: string[] = [];
    const leaseReleaseCalls: string[] = [];
    const connectedRunStore = {
      get: (id: string) => h.store.getConnectedRun(id),
      compareAndSetConnectedRun: (next: ConnectedWorkflowRun, rev: number) =>
        h.store.compareAndSetConnectedRun(next, rev),
      readChildState: () => null
    };
    const pauseControlHooks = {
      abortActiveLeaf: async (leaf: { queueItemId?: string }) => {
        if (leaf.queueItemId !== undefined) endLeafPauseCalls.push(leaf.queueItemId);
      },
      cancelRetryTimer: () => {},
      releaseQueueLease: async (_qId: string, runId: string) => {
        leaseReleaseCalls.push(runId);
      },
      verifyLeaseFence: () => true,
      isQueuePresent: () => true
    };

    const blockPauseRes = await continueConnectedRun(
      {
        connectedRuns: connectedRunStore,
        productionComposition: h.composition,
        workflowControlHooks: pauseControlHooks,
        guardedRun: h.guardedRun,
        logger: h.logger,
        projectRun: () =>
          ({ connectedRunId: 'crun-h38-pause', workflowId: rootWorkflow.workflowId, revision: 1, nodes: [] }) as never,
        isNodeStartable: () => true
      },
      {
        payload: {
          connectedRunId: 'crun-h38-pause',
          expectedRevision: pauseRun0.revision,
          nodeId: pauseRootInvId,
          invocationId: pauseRootInvId,
          commandId: '88888888-8888-4888-8888-888888888801',
          controlCommand: {
            version: 1,
            commandId: '88888888-8888-4888-8888-888888888801',
            rootRunId: 'crun-h38-pause',
            queueId: 'default',
            invocationId: pauseRootInvId,
            expectedGeneration: pauseGen0,
            action: { kind: 'pause' }
          },
          request: { pipelineId: pauseRootInvId, inputs: [], supplemental: [], outputs: [] }
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now() + 500
      }
    );
    expect(blockPauseRes.outcome).toBe('control-acknowledged');
    if (blockPauseRes.outcome === 'control-acknowledged') {
      expect(blockPauseRes.acknowledgement.outcome).toBe('accepted');
    }
    expect(endLeafPauseCalls).toEqual([launchedPause.queueItemId]);
    const ledgerAfterPause = h.composition.ledgerStore.getRoot('crun-h38-pause')!;
    const pausedLedgerFrame = Object.entries(ledgerAfterPause.framesByKey).find(
      ([k]) => k === pauseRootInvId
    )?.[1];
    expect(pausedLedgerFrame?.status).toBe('paused');
    expect(pausedLedgerFrame?.candidateSlots?.at(0)?.status).toBe('eligible');
    expect(h.store.getConnectedRun('crun-h38-pause')?.invocations?.[pauseRootInvId]?.status).toBe('paused');

    // Late canceled leaf exit produced by killing the CLI must NOT turn Pause into Cancel (Trap 1)
    const canceledLeaf = makeTerminalLeafRun(launchedPause.queueItemId, 'canceled', Date.now() + 600);
    await h.queue.finish(launchedPause.queueItemId, 'canceled');
    await recordConnectedWorkflowTransition(
      {
        store: h.store,
        workspaceRoot: h.tmpRoot,
        logger: h.logger,
        getGuardedRun: () => h.guardedRun,
        productionComposition: h.composition
      },
      canceledLeaf
    );
    expect(h.composition.ledgerStore.getRoot('crun-h38-pause')?.framesByKey[pauseRootInvId]?.status).toBe('paused');
    expect(h.store.getConnectedRun('crun-h38-pause')?.invocations?.[pauseRootInvId]?.status).toBe('paused');

    // Post-Wave-7 H38: block-level Resume unpauses ConnectedWorkflowRun, dispatches a fresh Task, and wakes the queue.
    const queueCountBeforeBlockResume = h.queue.list('default').length;
    const wokenOnBlockResume: string[] = [];
    const ledgerBeforeResume = h.composition.ledgerStore.getRoot('crun-h38-pause')!;
    const frameBeforeResume = Object.prototype.hasOwnProperty.call(
      ledgerBeforeResume.framesByKey,
      pauseRootInvId
    )
      ? ledgerBeforeResume.framesByKey[pauseRootInvId]
      : undefined;
    const resumeGen =
      frameBeforeResume?.frameGeneration ?? ledgerBeforeResume.fence.rootGeneration;
    const blockResumeRes = await continueConnectedRun(
      {
        connectedRuns: connectedRunStore,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        wakeWorkflowQueue: (qId) => wokenOnBlockResume.push(qId),
        projectRun: () =>
          ({ connectedRunId: 'crun-h38-pause', workflowId: rootWorkflow.workflowId, revision: 1, nodes: [] }) as never,
        isNodeStartable: () => true,
        logger: h.logger
      },
      {
        payload: {
          connectedRunId: 'crun-h38-pause',
          expectedRevision: h.store.getConnectedRun('crun-h38-pause')!.revision,
          nodeId: rootWorkflow.startNodeIds[0]!,
          invocationId: pauseRootInvId,
          commandId: '44444444-4444-4444-8444-444444444499',
          controlCommand: {
            version: 1,
            commandId: '44444444-4444-4444-8444-444444444499',
            rootRunId: 'crun-h38-pause',
            queueId: 'default',
            invocationId: pauseRootInvId,
            expectedGeneration: resumeGen,
            action: { kind: 'resume' }
          },
          request: { pipelineId: pauseRootInvId, inputs: [], supplemental: [], outputs: [] }
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now() + 700
      }
    );
    expect(blockResumeRes.outcome).toBe('control-acknowledged');
    if (blockResumeRes.outcome === 'control-acknowledged') {
      expect(blockResumeRes.acknowledgement.outcome).toBe('accepted');
      expect(blockResumeRes.acknowledgement.projection?.state).toBe('executing');
    }
    expect(h.store.getConnectedRun('crun-h38-pause')?.invocations?.[pauseRootInvId]?.status).toBe('in-flight');
    expect(h.queue.list('default').length).toBe(queueCountBeforeBlockResume + 1);
    expect(wokenOnBlockResume).toEqual(['default']);

    // Release crun-h38-pause's resumed permit so the subsequent crun-h38-cancel test acquires capacity immediately.
    const resumedPauseGen =
      h.composition.ledgerStore.getRoot('crun-h38-pause')?.framesByKey[pauseRootInvId]
        ?.frameGeneration ?? resumeGen + 1;
    await continueConnectedRun(
      {
        connectedRuns: connectedRunStore,
        productionComposition: h.composition,
        workflowControlHooks: pauseControlHooks,
        guardedRun: h.guardedRun,
        logger: h.logger,
        projectRun: () =>
          ({ connectedRunId: 'crun-h38-pause', workflowId: rootWorkflow.workflowId, revision: 1, nodes: [] }) as never,
        isNodeStartable: () => true
      },
      {
        payload: {
          connectedRunId: 'crun-h38-pause',
          expectedRevision: h.store.getConnectedRun('crun-h38-pause')!.revision,
          nodeId: pauseRootInvId,
          invocationId: pauseRootInvId,
          commandId: '44444444-4444-4444-8444-444444444498',
          controlCommand: {
            version: 1,
            commandId: '44444444-4444-4444-8444-444444444498',
            rootRunId: 'crun-h38-pause',
            queueId: 'default',
            invocationId: pauseRootInvId,
            expectedGeneration: resumedPauseGen,
            action: { kind: 'cancel' }
          },
          request: { pipelineId: pauseRootInvId, inputs: [], supplemental: [], outputs: [] }
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now() + 800
      }
    );

    // 2) Block-level Cancel stops the leaf once, releases queue lease (Hard Rule 4),
    // and ignores a late winning completion so both Run and Ledger remain canceled.
    const launchedCancel = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 'crun-h38-cancel',
        workflow: rootWorkflow,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: workflows,
        effectivePhases: phases,
        startNodeId: rootWorkflow.startNodeIds[0]!,
        request: {
          pipelineId: rootWorkflow.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'Cancel candidate block' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: 'review-h38-cancel.json' }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now() + 1_000,
        queueId: 'default'
      }
    );
    expect(launchedCancel.outcome).toBe('started');
    if (launchedCancel.outcome !== 'started') return;

    const cancelRun0 = h.store.getConnectedRun('crun-h38-cancel')!;
    const cancelRootInvId = resolveRootInvocationId(cancelRun0);
    const cancelGen0 =
      h.composition.ledgerStore.getRoot('crun-h38-cancel')?.framesByKey[cancelRootInvId]
        ?.frameGeneration ?? 1;
    const endLeafCancelCalls: string[] = [];

    const blockCancelRes = await continueConnectedRun(
      {
        connectedRuns: connectedRunStore,
        productionComposition: h.composition,
        workflowControlHooks: {
          ...pauseControlHooks,
          abortActiveLeaf: async (leaf: { queueItemId?: string }) => {
            if (leaf.queueItemId !== undefined) endLeafCancelCalls.push(leaf.queueItemId);
          }
        },
        guardedRun: h.guardedRun,
        logger: h.logger,
        projectRun: () =>
          ({ connectedRunId: 'crun-h38-cancel', workflowId: rootWorkflow.workflowId, revision: 1, nodes: [] }) as never,
        isNodeStartable: () => true
      },
      {
        payload: {
          connectedRunId: 'crun-h38-cancel',
          expectedRevision: cancelRun0.revision,
          nodeId: cancelRootInvId,
          invocationId: cancelRootInvId,
          commandId: '88888888-8888-4888-8888-888888888802',
          controlCommand: {
            version: 1,
            commandId: '88888888-8888-4888-8888-888888888802',
            rootRunId: 'crun-h38-cancel',
            queueId: 'default',
            invocationId: cancelRootInvId,
            expectedGeneration: cancelGen0,
            action: { kind: 'cancel' }
          },
          request: { pipelineId: cancelRootInvId, inputs: [], supplemental: [], outputs: [] }
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now() + 1_500
      }
    );
    expect(blockCancelRes.outcome).toBe('control-acknowledged');
    if (blockCancelRes.outcome === 'control-acknowledged') {
      expect(blockCancelRes.acknowledgement.outcome).toBe('accepted');
    }
    expect(endLeafCancelCalls).toEqual([launchedCancel.queueItemId]);
    expect(leaseReleaseCalls).toContain('crun-h38-cancel');

    // Late winning completion arriving after block Cancel must leave Run and Ledger canceled
    const lateWinPath = path.join(h.tmpRoot, 'review-h38-cancel.json');
    await fsp.writeFile(
      lateWinPath,
      JSON.stringify({
        attemptId:
          h.store.getConnectedRun('crun-h38-cancel')?.invocations?.[cancelRootInvId]
            ?.attemptsByNodeId['cand-primary-claude']?.[0]?.attemptId ?? 'att-late',
        fields: { done: true, approved: true }
      }),
      'utf8'
    );
    const lateSuccessLeaf = makeTerminalLeafRun(
      launchedCancel.queueItemId,
      'completed',
      Date.now() + 1_600,
      'review-h38-cancel.json'
    );
    await h.queue.finish(launchedCancel.queueItemId, 'completed');
    await recordConnectedWorkflowTransition(
      {
        store: h.store,
        workspaceRoot: h.tmpRoot,
        logger: h.logger,
        getGuardedRun: () => h.guardedRun,
        productionComposition: h.composition
      },
      lateSuccessLeaf
    );
    expect(h.composition.ledgerStore.getRoot('crun-h38-cancel')?.status).toBe('canceled');
    expect(h.composition.ledgerStore.getRoot('crun-h38-cancel')?.framesByKey[cancelRootInvId]?.status).toBe('canceled');
    expect(h.store.getConnectedRun('crun-h38-cancel')?.invocations?.[cancelRootInvId]?.status).toBe('canceled');

    // 3) O05: Run-level Pause + Resume on an active candidate block stops the active leaf,
    // resets the in-flight candidate slot in ControlLedger, and Resume enqueues a fresh Task!
    const launchedO05 = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 'crun-o05-pause-resume',
        workflow: rootWorkflow,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: workflows,
        effectivePhases: phases,
        startNodeId: rootWorkflow.startNodeIds[0]!,
        request: {
          pipelineId: rootWorkflow.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'Run-level Pause/Resume O05' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: 'review-o05.json' }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now() + 2_000,
        queueId: 'default'
      }
    );
    expect(launchedO05.outcome).toBe('started');
    if (launchedO05.outcome !== 'started') return;

    const o05Run0 = h.store.getConnectedRun('crun-o05-pause-resume')!;
    const o05RootInvId = resolveRootInvocationId(o05Run0);
    const o05EndLeafCalls: string[] = [];
    const wfControl = h.composition.createControlService({
      connectedRuns: {
        get: (id) => h.store.getConnectedRun(id),
        compareAndSetConnectedRun: (next, rev) => h.store.compareAndSetConnectedRun(next, rev)
      },
      abortActiveLeaf: async (leaf) => {
        if (leaf.queueItemId !== undefined) {
          o05EndLeafCalls.push(leaf.queueItemId);
          await h.queue.finish(leaf.queueItemId, 'canceled');
        }
      },
      dispatchPhase: async (phaseInput) => {
        const started = await startPhaseAttempt(
          { guardedRun: h.guardedRun, logger: h.logger },
          phaseInput,
          h.tmpRoot,
          { continuesWorkflow: true }
        );
        return phaseDispatchResultOf(started);
      }
    });

    const runPaused = await wfControl.executeCommand({
      runId: 'crun-o05-pause-resume',
      commandId: '88888888-8888-4888-8888-888888888803',
      expectedRevision: o05Run0.revision,
      operation: 'pause',
      targetInvocationId: o05RootInvId,
      now: Date.now() + 2_500
    });
    expect(runPaused.accepted).toBe(true);
    if (!runPaused.accepted) return;
    expect(o05EndLeafCalls).toEqual([launchedO05.queueItemId]);
    expect(
      h.composition.ledgerStore.getRoot('crun-o05-pause-resume')?.framesByKey[o05RootInvId]
        ?.candidateSlots?.at(0)?.status
    ).toBe('eligible');

    const queueBeforeO05Resume = h.queue.list('default').length;
    const runResumed = await wfControl.executeCommand({
      runId: 'crun-o05-pause-resume',
      commandId: '88888888-8888-4888-8888-888888888804',
      expectedRevision: runPaused.run.revision,
      operation: 'resume',
      targetInvocationId: o05RootInvId,
      now: Date.now() + 3_000
    });
    expect(runResumed.accepted).toBe(true);
    expect(h.queue.list('default').length).toBe(queueBeforeO05Resume + 1);
  });

  it('refuses shipped example 02 with strict-cost-unsupported at launch when no cost estimate resolver is configured, storing nothing (H31)', async () => {
    const h = await createCandidateHarness({ omitCandidateSpecResolver: true });
    activeHarnesses.push(h);
    const { rootWorkflow, workflows, phases } = await loadShippedCandidateBlockWorkflow();

    const result = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 'crun-h31-refused',
        workflow: rootWorkflow,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: workflows,
        effectivePhases: phases,
        startNodeId: rootWorkflow.startNodeIds[0]!,
        request: {
          pipelineId: rootWorkflow.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'Should refuse unpriced strict-usd' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: 'review-h31.json' }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now(),
        queueId: 'default'
      }
    );

    expect(result.outcome).toBe('rejected-queue');
    if (result.outcome === 'rejected-queue') {
      expect(result.detail).toBe('strict-cost-unsupported');
      expect(result.refusal?.category).toBe('unsupported-capability');
      expect(result.refusal?.reasonCode).toBe('strict-cost-unsupported');
      expect(result.refusal?.attemptsConsumed).toBe(0);
    }
    expect(h.composition.ledgerStore.getRoot('crun-h31-refused')).toBeNull();
    expect(h.store.getConnectedRun('crun-h31-refused')).toBeNull();
    expect(h.queue.list('default')).toHaveLength(0);
  });

  it('records verified and unpriced candidate attempt spend into the control usage rollup at settlement (M101)', async () => {
    const h = await createCandidateHarness({ upperBoundMicrousd: 100_000 });
    activeHarnesses.push(h);
    const { rootWorkflow, workflows, phases } = await loadShippedCandidateBlockWorkflow();

    const launched = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 'crun-m101-spend',
        workflow: rootWorkflow,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: workflows,
        effectivePhases: phases,
        startNodeId: rootWorkflow.startNodeIds[0]!,
        request: {
          pipelineId: rootWorkflow.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'Record candidate spend' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: 'review-m101.json' }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt: Date.now(),
        queueId: 'default'
      }
    );
    expect(launched.outcome).toBe('started');
    if (launched.outcome !== 'started') return;

    // 1) First attempt fails after $0.05 enforced USD spend -> verifiedMicrousd === 50_000
    await h.composition.recordAvailabilityWakeup({
      quotaId: 'claude/default',
      backend: 'claude',
      ready: false,
      capacity: 0,
      resetAtWallMs: Date.now() + 120_000
    });
    const firstLeaf = makeTerminalLeafRun(launched.queueItemId, 'failed', Date.now() + 500);
    await h.queue.finish(launched.queueItemId, 'failed');
    await recordConnectedWorkflowTransition(
      {
        store: h.store,
        workspaceRoot: h.tmpRoot,
        logger: h.logger,
        getGuardedRun: () => h.guardedRun,
        productionComposition: h.composition,
        observedSpend: {
          observed: {
            costUsd: 0.05,
            totalTokens: 1_000,
            completeness: { kind: 'complete' },
            countedRowIds: new Set(['r1'])
          },
          trust: 'enforced'
        }
      },
      firstLeaf
    );

    const rollupAfterFirst = h.composition.ledgerStore.getRoot('crun-m101-spend')?.usageRollup;
    expect(rollupAfterFirst?.verifiedMicrousd).toBe(50_000);
    expect(rollupAfterFirst?.unpricedAttemptCount).toBe(0);

    // 2) Second attempt settles without a dollar price -> unpricedAttemptCount rises to 1
    const afterFirst = h.store.getConnectedRun('crun-m101-spend')!;
    const rootInvId = resolveRootInvocationId(afterFirst);
    const secondQueueItemId =
      afterFirst.invocations?.[rootInvId]?.attemptsByNodeId['cand-second-codex']?.at(0)?.queueItemId;
    expect(secondQueueItemId).toBeDefined();
    if (secondQueueItemId === undefined) return;
    const secondLeaf = makeTerminalLeafRun(secondQueueItemId, 'failed', Date.now() + 1_000);
    await h.queue.finish(secondQueueItemId, 'failed');
    await recordConnectedWorkflowTransition(
      {
        store: h.store,
        workspaceRoot: h.tmpRoot,
        logger: h.logger,
        getGuardedRun: () => h.guardedRun,
        productionComposition: h.composition,
        observedSpend: {
          observed: {
            costUsd: undefined,
            totalTokens: 2_000,
            completeness: { kind: 'complete' },
            countedRowIds: new Set(['r2'])
          },
          trust: 'not-trustworthy'
        }
      },
      secondLeaf
    );

    const rollupAfterSecond = h.composition.ledgerStore.getRoot('crun-m101-spend')?.usageRollup;
    expect(rollupAfterSecond?.verifiedMicrousd).toBe(50_000);
    expect(rollupAfterSecond?.unpricedAttemptCount).toBe(1);
  });
});
