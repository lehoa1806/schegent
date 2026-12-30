import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PipelineCatalog } from '../../src/config/pipeline-config';
import type { PhaseDefinition } from '../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../src/contracts/workflow-definitions';
import { SanitizedLogger } from '../../src/lib/logger';
import { QueueManager } from '../../src/queue/queue-manager';
import { GuardedRunService } from '../../src/services/guarded-run-service';
import { phaseDefinitionFromDocument } from '../../src/services/process-yaml/phase-yaml-mapper';
import { parseWorkflowPackage } from '../../src/services/process-yaml/workflow-document';
import { parseDocumentBytes } from '../../src/services/process-yaml/yaml-parser';
import { createAttemptCostEstimator } from '../../src/services/workflow-execution/attempt-cost-estimator';
import { buildAttemptUsageRecord } from '../../src/services/workflow-execution/attempt-usage-record';
import { continueConnectedRun } from '../../src/services/workflow-execution/continuation-service';
import { buildControlProjection } from '../../src/services/workflow-execution/control-command-service';
import { phaseDispatchResultOf, startPhaseAttempt } from '../../src/services/workflow-execution/phase-attempt-start';
import {
  createProductionWorkflowComposition,
  type ProductionWorkflowComposition
} from '../../src/services/workflow-execution/production-workflow-composition';
import { createInMemoryMemento } from '../../src/services/workflow-execution/production-workflow-helpers';
import { launchWorkflow } from '../../src/services/workflow-execution/workflow-launcher';
import type { ConnectedWorkflowRun } from '../../src/state/connected-workflow-run';
import { ExecutionLeaseManager } from '../../src/state/execution-lease';
import { WorkspaceLockManager, type Scheduler } from '../../src/state/lock';
import { createDiskOwnershipFs } from '../../src/state/ownership-fs';
import { WorkspaceStateStore } from '../../src/state/workspace-state';
import { isNodeStartable, projectConnectedRun } from '../../src/ui/sidebar/connected-run-projector';
import { removeTempRoot } from '../temp-root-cleanup';

const noopScheduler: Scheduler = {
  setInterval() {
    return { clear() {} };
  }
};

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

async function loadExample02(): Promise<{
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
  if (!parsedTree.ok) throw new Error('Failed to parse shipped YAML');
  const pkg = parseWorkflowPackage(parsedTree.node);
  if (!pkg.ok) throw new Error('Failed to parse workflow package');
  const workflows: WorkflowDefinition[] = [];
  const phases: PhaseDefinition[] = [];
  for (const res of pkg.resources) {
    if (!res.ok) continue;
    if (res.resourceKind === 'workflow') workflows.push(res.definition);
    if (res.resourceKind === 'phase') phases.push(phaseDefinitionFromDocument(res.document));
  }
  return { rootWorkflow: workflows[0]!, workflows, phases };
}

async function createHarness(options?: {
  readonly readOperatorFloorMicrousd?: () => number | null;
  readonly readLiveHostCapMicrousd?: () => number | null;
}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'schegent-s02-'));
  const ownershipDir = path.join(tmpRoot, '.schegent', 'ownership');
  const store = new WorkspaceStateStore(createInMemoryMemento());
  store.useOwnershipStorage(
    createDiskOwnershipFs({ workspaceRoot: tmpRoot, ownershipDir }),
    ownershipDir
  );
  await store.initialize();
  const lock = new WorkspaceLockManager(store, 'win-s02', { now: () => Date.now() }, noopScheduler);
  await lock.tryAcquire();
  store.bindPrimacyClaimSource(lock);
  const lease = new ExecutionLeaseManager(store, 'win-s02', { now: () => Date.now() }, noopScheduler);
  store.bindRunClaimSource(lease);
  const queue = new QueueManager(store);
  const logger = new SanitizedLogger();
  const guardedRun = new GuardedRunService({
    isWorkspaceTrusted: () => true,
    lock,
    queue,
    controller: { getCatalog: makeEmptyCatalog },
    logger,
    store,
    catalogProvider: makeEmptyCatalog
  });
  const estimator = createAttemptCostEstimator({
    readOperatorFloorMicrousd: options?.readOperatorFloorMicrousd ?? (() => 1_000_000),
    readLiveHostCapMicrousd: options?.readLiveHostCapMicrousd
  });
  const composition: ProductionWorkflowComposition = createProductionWorkflowComposition({
    store,
    workspaceRoot: tmpRoot,
    isWorkspaceTrusted: () => true,
    attemptCostEstimator: estimator,
    clock: {
      nowWallMs: () => 1_700_000_000_000,
      nowMonotonicMs: () => 50_000,
      hostEpoch: 's02-epoch'
    }
  });
  return {
    tmpRoot,
    store,
    lock,
    lease,
    queue,
    logger,
    guardedRun,
    estimator,
    composition,
    close: async () => {
      composition.dispose();
      await lock.release();
      await removeTempRoot(tmpRoot);
    }
  };
}

const activeHarnesses: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
});

describe('Feature 350 (S02) — Strict-USD Cost Estimation & Real Try-Now Dispatch', () => {
  it('launches shipped Example 02 with claude when operator floor is configured, and refuses when unset or tightened (H31)', async () => {
    let operatorFloor: number | null = null;
    let liveHostCap: number | null = null;
    const h = await createHarness({
      readOperatorFloorMicrousd: () => operatorFloor,
      readLiveHostCapMicrousd: () => liveHostCap
    });
    activeHarnesses.push(h);
    const { rootWorkflow, workflows, phases } = await loadExample02();

    // 1. Unconfigured floor refuses with strict-cost-unsupported and stores nothing
    const refusedUnset = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 's02-ex02-unset',
        workflow: rootWorkflow,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: workflows,
        effectivePhases: phases,
        startNodeId: rootWorkflow.startNodeIds[0]!,
        request: {
          pipelineId: rootWorkflow.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'Review PR' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: 'out-unset.json' }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt: 1_700_000_000_000,
        queueId: 'default'
      }
    );
    expect(refusedUnset.outcome).toBe('rejected-queue');
    if (refusedUnset.outcome === 'rejected-queue') {
      expect(refusedUnset.detail).toBe('strict-cost-unsupported');
    }
    expect(h.store.getConnectedRun('s02-ex02-unset')).toBeNull();

    // 2. Configure $1.00 operator floor, tighten live host cap to $0.50 -> refuses budget-exceeded
    operatorFloor = 1_000_000;
    liveHostCap = 500_000;
    const refusedTight = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 's02-ex02-tight',
        workflow: rootWorkflow,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: workflows,
        effectivePhases: phases,
        startNodeId: rootWorkflow.startNodeIds[0]!,
        request: {
          pipelineId: rootWorkflow.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'Review PR' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: 'out-tight.json' }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt: 1_700_000_000_000,
        queueId: 'default'
      }
    );
    expect(refusedTight.outcome).toBe('rejected-queue');
    if (refusedTight.outcome === 'rejected-queue') {
      expect(refusedTight.detail).toBe('strict-usd-budget-exceeded');
    }

    // 3. Lift live host cap -> shipped Example 02 launches and reserves $1.00 on claude primary candidate!
    liveHostCap = null;
    const launched = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 's02-ex02-ok',
        workflow: rootWorkflow,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: workflows,
        effectivePhases: phases,
        startNodeId: rootWorkflow.startNodeIds[0]!,
        request: {
          pipelineId: rootWorkflow.workflowId,
          inputs: [{ portId: 'review-prompt', type: 'text', value: 'Review PR' }],
          supplemental: [],
          outputs: [{ portId: 'review-json', target: 'out-ok.json' }]
        },
        workspaceRoot: h.tmpRoot,
        startedAt: 1_700_000_000_000,
        queueId: 'default'
      }
    );
    expect(launched.outcome).toBe('started');
    const root = h.composition.ledgerStore.getRoot('s02-ex02-ok')!;
    expect(root.reservedMicrousd).toBe(1_000_000);
    expect(root.dispatchedAttempts).toBe(1);
    expect(h.queue.list('default')).toHaveLength(1);
  });

  it('enforces strict-usd pre-dispatch reservation and settlement reconciliation on plain Phases (M118)', async () => {
    const h = await createHarness({
      readOperatorFloorMicrousd: () => 1_000_000
    });
    activeHarnesses.push(h);

    const p1: PhaseDefinition = {
      phaseId: 'plain-step-1',
      name: 'Plain Step 1',
      version: 1,
      runner: 'claude',
      instruction: 'Execute step 1'
    };
    const p2: PhaseDefinition = {
      phaseId: 'plain-step-2',
      name: 'Plain Step 2',
      version: 1,
      runner: 'claude',
      instruction: 'Execute step 2'
    };
    const childCbWf: WorkflowDefinition = {
      workflowId: 'wf-child-strict-cb',
      name: 'Child Strict Candidate Block',
      version: 1,
      inputs: [],
      outputs: [],
      nodes: [{ nodeId: 'cb-n1', kind: 'phase', phaseId: 'plain-step-1', label: 'CB Step' }],
      connections: [],
      bindings: [],
      startNodeIds: ['cb-n1'],
      control: {
        version: 1,
        kind: 'candidate-block',
        candidates: [{ candidateId: 'cb-c1', nodeId: 'cb-n1', priority: 1, maxAttempts: 2 }],
        availabilityPolicy: 'first-ready',
        maxDispatches: 2,
        budget: { mode: 'strict-usd', limitMicrousd: 1_500_000 }
      }
    };
    const wf: WorkflowDefinition = {
      workflowId: 'wf-plain-strict',
      name: 'Two Plain Phases Calling Strict Block',
      version: 1,
      inputs: [],
      outputs: [],
      nodes: [
        { nodeId: 's1', kind: 'phase', phaseId: 'plain-step-1', label: 'Step 1' },
        { nodeId: 's2', kind: 'phase', phaseId: 'plain-step-2', label: 'Step 2' },
        { nodeId: 's3', kind: 'workflow', workflowId: 'wf-child-strict-cb', label: 'Strict Child' }
      ],
      connections: [
        {
          from: { nodeId: 's1' },
          to: { kind: 'node', nodeId: 's2' },
          priority: 1,
          handoff: 'auto'
        },
        {
          from: { nodeId: 's2' },
          to: { kind: 'node', nodeId: 's3' },
          priority: 1,
          handoff: 'auto'
        }
      ],
      bindings: [],
      startNodeIds: ['s1']
    };

    const launched = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 's02-plain-m118',
        workflow: wf,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: [wf, childCbWf],
        effectivePhases: [p1, p2],
        startNodeId: 's1',
        request: {
          pipelineId: wf.workflowId,
          inputs: [],
          supplemental: [],
          outputs: []
        },
        workspaceRoot: h.tmpRoot,
        startedAt: 1_700_000_000_000,
        queueId: 'default'
      }
    );
    expect(launched.outcome).toBe('started');
    const rootAfterS1 = h.composition.ledgerStore.getRoot('s02-plain-m118')!;
    expect(rootAfterS1.reservedMicrousd).toBe(1_000_000);
    expect(rootAfterS1.dispatchedAttempts).toBe(1);

    // Settle step 1 with verified $0.60 cost -> step 2 needs $1.00 reservation, projected $1.60 > $1.50 -> pauses!
    const controlSvc = h.composition.createControlService({
      workspaceRoot: h.tmpRoot,
      connectedRuns: {
        get: (id) => h.store.getConnectedRun(id),
        compareAndSetConnectedRun: (next, rev) => h.store.compareAndSetConnectedRun(next, rev)
      },
      dispatchPhase: async (phaseInput) =>
        phaseDispatchResultOf(
          await startPhaseAttempt(
            { guardedRun: h.guardedRun, logger: h.logger },
            phaseInput,
            h.tmpRoot,
            { continuesWorkflow: true }
          )
        )
    });
    const run1 = h.store.getConnectedRun('s02-plain-m118')!;
    const rootInvId = Object.keys(run1.invocations!)[0]!;
    const s1Att = run1.invocations![rootInvId]!.attemptsByNodeId['s1']![0]!;

    const settled = await controlSvc.completeNodeAttemptSerialized({
      runId: 's02-plain-m118',
      invocationId: rootInvId,
      nodeId: 's1',
      attemptIndex: s1Att.attemptIndex,
      status: 'completed',
      completedAt: 1_700_000_010_000,
      usageRecord: buildAttemptUsageRecord({
        attemptId: s1Att.attemptId,
        backend: 'claude',
        observed: {
          costUsd: 0.6,
          totalTokens: 1000,
          completeness: { kind: 'complete' },
          countedRowIds: new Set(['r1'])
        },
        trust: 'enforced'
      })
    });
    expect(settled.outcome).toBe('workflow-paused');
    if (settled.outcome === 'workflow-paused') {
      expect(settled.pauseCause).toBe('spend-limit-reached');
    }
    const rootAfterPause = h.composition.ledgerStore.getRoot('s02-plain-m118')!;
    expect(rootAfterPause.dispatchedAttempts).toBe(1);
    expect(rootAfterPause.usageRollup?.verifiedMicrousd).toBe(600_000);
    expect(rootAfterPause.usageRollup?.reservedMicrousd).toBe(0);
    expect(h.queue.list('default')).toHaveLength(1);
  });

  it('dispatches real Try now through admission, projects per-candidate legality, replays idempotently, and reconciles Crash Point 3 (H32)', async () => {
    const h = await createHarness({
      readOperatorFloorMicrousd: () => 1_000_000
    });
    activeHarnesses.push(h);

    const p1: PhaseDefinition = {
      phaseId: 'cb-p1',
      name: 'Primary Claude',
      version: 1,
      runner: 'claude',
      instruction: 'Primary'
    };
    const p2: PhaseDefinition = {
      phaseId: 'cb-p2',
      name: 'Trial Claude',
      version: 1,
      runner: 'claude',
      instruction: 'Trial'
    };
    const wf: WorkflowDefinition = {
      workflowId: 'wf-try-now',
      name: 'Try Now Block',
      version: 1,
      inputs: [],
      outputs: [],
      nodes: [
        { nodeId: 'n1', kind: 'phase', phaseId: 'cb-p1', label: 'Primary' },
        { nodeId: 'n2', kind: 'phase', phaseId: 'cb-p2', label: 'Trial' }
      ],
      connections: [],
      bindings: [],
      startNodeIds: ['n1', 'n2'],
      control: {
        version: 1,
        kind: 'candidate-block',
        candidates: [
          { candidateId: 'cand-primary', nodeId: 'n1', priority: 1, maxAttempts: 2, allowUnverifiedTrial: false },
          { candidateId: 'cand-trial', nodeId: 'n2', priority: 2, maxAttempts: 2, allowUnverifiedTrial: true }
        ],
        availabilityPolicy: 'first-ready',
        maxDispatches: 4,
        budget: { mode: 'strict-usd', limitMicrousd: 5_000_000 }
      }
    };

    const launched = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 's02-try-now',
        workflow: wf,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: [wf],
        effectivePhases: [p1, p2],
        startNodeId: 'n1',
        request: { pipelineId: wf.workflowId, inputs: [], supplemental: [], outputs: [] },
        workspaceRoot: h.tmpRoot,
        startedAt: 1_700_000_000_000,
        queueId: 'default'
      }
    );
    expect(launched.outcome).toBe('started');
    const run0 = h.store.getConnectedRun('s02-try-now')!;
    const rootInvId = Object.keys(run0.invocations!)[0]!;

    // Place the block into waiting-availability with no active attempt (simulating cooldown wait)
    await h.composition.ledgerStore.mutate({ targetRootId: 's02-try-now' }, ({ ledger }) => {
      const root = ledger.roots['s02-try-now']!;
      const frame = root.framesByKey[rootInvId]!;
      const { activeAttemptId: _a, ...restFrame } = frame;
      const settledAttempts: Record<string, (typeof root.attemptsById)[string]> = {};
      for (const [k, v] of Object.entries(root.attemptsById)) {
        settledAttempts[k] = Object.freeze({ ...v, stage: 'settled' as const, terminalStatus: 'failed' as const, settledAt: 1_700_000_005_000 });
      }
      const releasedPermits: Record<string, (typeof ledger.permits)[string]> = { ...ledger.permits };
      for (const [pid, p] of Object.entries(releasedPermits)) {
        if ((p.rootRunId ?? p.ledgerRunId) === 's02-try-now') {
          releasedPermits[pid] = Object.freeze({ ...p, status: 'released' as const, state: 'released' as const, releasedAt: 1_700_000_005_000 });
        }
      }
      const nextSlots = (frame.candidateSlots ?? []).map((s) =>
        Object.freeze({ ...s, status: 'waiting-availability' as const })
      );
      return {
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            permits: Object.freeze(releasedPermits),
            roots: {
              ...ledger.roots,
              's02-try-now': Object.freeze({
                ...root,
                status: 'in-flight' as const,
                reservedMicrousd: 0,
                attemptsById: settledAttempts,
                framesByKey: {
                  ...root.framesByKey,
                  [rootInvId]: Object.freeze({
                    ...restFrame,
                    status: 'waiting-availability' as const,
                    candidateSlots: Object.freeze(nextSlots)
                  })
                }
              })
            }
          },
          targetRootId: 's02-try-now',
          result: true
        }
      };
    });

    // Verify per-candidate projection distinguishes ineligible slot 0 from eligible slot 1
    const ledgerSnap = h.composition.ledgerStore.read();
    expect(ledgerSnap.ok).toBe(true);
    if (!ledgerSnap.ok) return;
    const rootBefore = ledgerSnap.ledger.roots['s02-try-now']!;
    const frameBefore = rootBefore.framesByKey[rootInvId]!;
    const projBefore = buildControlProjection({
      root: rootBefore,
      frame: frameBefore,
      ledger: ledgerSnap.ledger,
      nowWallMs: 1_700_000_010_000,
      isTrusted: true,
      hasTryNowDispatcher: true,
      estimateCandidateCost: (slot) =>
        h.estimator.estimateAttemptUpperBound({ backend: slot.backend })
    });
    const candPrimaryProj = projBefore.candidates!.find((c) => c.candidateId === 'cand-primary')!;
    const candTrialProj = projBefore.candidates!.find((c) => c.candidateId === 'cand-trial')!;
    expect(candPrimaryProj.tryNowAllowed).toBe(false);
    expect(candPrimaryProj.tryNowRefusalReason).toBe('candidate-ineligible');
    expect(candTrialProj.tryNowAllowed).toBe(true);
    expect(candTrialProj.tryNowRefusalReason).toBeUndefined();

    // Execute real Try now for cand-trial through continuation-service
    const wokenQueues: string[] = [];
    const queueCountBefore = h.queue.list('default').length;
    const genBefore = frameBefore.frameGeneration ?? rootBefore.fence.rootGeneration;
    const cmdId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const tryRes = await continueConnectedRun(
      {
        connectedRuns: {
          get: (id) => h.store.getConnectedRun(id),
          compareAndSetConnectedRun: (next, rev) => h.store.compareAndSetConnectedRun(next, rev),
          readChildState: () => null
        },
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        wakeWorkflowQueue: (qId) => wokenQueues.push(qId),
        projectRun: (r: ConnectedWorkflowRun, readChild) => projectConnectedRun(r, readChild),
        isNodeStartable: (r, nId, readChild) => isNodeStartable(r, nId, readChild),
        logger: h.logger
      },
      {
        payload: {
          connectedRunId: 's02-try-now',
          expectedRevision: run0.revision,
          nodeId: 'n2',
          invocationId: rootInvId,
          commandId: cmdId,
          controlCommand: {
            version: 1,
            commandId: cmdId,
            rootRunId: 's02-try-now',
            queueId: 'default',
            invocationId: rootInvId,
            expectedGeneration: genBefore,
            action: { kind: 'try-now', candidateId: 'cand-trial' }
          },
          request: { pipelineId: wf.workflowId, inputs: [], supplemental: [], outputs: [] }
        },
        workspaceRoot: h.tmpRoot,
        startedAt: 1_700_000_010_000
      }
    );

    expect(tryRes.outcome).toBe('control-acknowledged');
    if (tryRes.outcome === 'control-acknowledged') {
      expect(tryRes.acknowledgement.outcome).toBe('accepted');
      expect(tryRes.acknowledgement.generation).toBe(genBefore + 1);
      expect(tryRes.acknowledgement.projection?.state).toBe('executing');
    }
    expect(h.queue.list('default')).toHaveLength(queueCountBefore + 1);
    expect(wokenQueues).toEqual(['default']);

    const rootAfterTry = h.composition.ledgerStore.getRoot('s02-try-now')!;
    expect(rootAfterTry.dispatchedAttempts).toBe(2);
    expect(rootAfterTry.reservedMicrousd).toBe(1_000_000);
    expect(rootAfterTry.commandReceipts?.some((r) => r.commandId === cmdId)).toBe(true);
    const tryAttemptId = rootAfterTry.framesByKey[rootInvId]!.activeAttemptId!;
    expect(rootAfterTry.attemptsById[tryAttemptId].queueItemId).toBeDefined();

    // Idempotent commandId replay returns accepted ack without enqueueing a second Task!
    const replayRes = await continueConnectedRun(
      {
        connectedRuns: {
          get: (id) => h.store.getConnectedRun(id),
          compareAndSetConnectedRun: (next, rev) => h.store.compareAndSetConnectedRun(next, rev),
          readChildState: () => null
        },
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        wakeWorkflowQueue: (qId) => wokenQueues.push(qId),
        projectRun: (r: ConnectedWorkflowRun, readChild) => projectConnectedRun(r, readChild),
        isNodeStartable: (r, nId, readChild) => isNodeStartable(r, nId, readChild),
        logger: h.logger
      },
      {
        payload: {
          connectedRunId: 's02-try-now',
          expectedRevision: run0.revision,
          nodeId: 'n2',
          invocationId: rootInvId,
          commandId: cmdId,
          controlCommand: {
            version: 1,
            commandId: cmdId,
            rootRunId: 's02-try-now',
            queueId: 'default',
            invocationId: rootInvId,
            expectedGeneration: genBefore,
            action: { kind: 'try-now', candidateId: 'cand-trial' }
          },
          request: { pipelineId: wf.workflowId, inputs: [], supplemental: [], outputs: [] }
        },
        workspaceRoot: h.tmpRoot,
        startedAt: 1_700_000_011_000
      }
    );
    expect(replayRes.outcome).toBe('control-acknowledged');
    if (replayRes.outcome === 'control-acknowledged') {
      expect(replayRes.acknowledgement.outcome).toBe('accepted');
      expect(replayRes.acknowledgement.generation).toBe(genBefore + 1);
    }
    expect(h.queue.list('default')).toHaveLength(queueCountBefore + 1);
    expect(wokenQueues).toEqual(['default']);

    // Crash Point 3 reconciliation on pending-dispatch with missing queue item resets slot & reservation
    const recCrash3 = await h.composition.controlAdmission.reconcileControlRoot({
      ledgerRunId: 's02-try-now',
      connectedRun: h.store.getConnectedRun('s02-try-now'),
      newFence: { ...rootAfterTry.fence, rootGeneration: genBefore + 2 },
      processEvidencePort: {
        inspectAttempt: () => ({ processState: 'not-found', queueItemPresent: false })
      }
    });
    expect(recCrash3.ok).toBe(true);
    expect(recCrash3.disposition).toBe('failed-pre-spawn-attempt');
    const rootAfterCrash3 = h.composition.ledgerStore.getRoot('s02-try-now')!;
    expect(rootAfterCrash3.reservedMicrousd).toBe(0);
    // Original commandId receipt survives recovery so replaying it never spawns a second attempt
    expect(rootAfterCrash3.commandReceipts?.some((r) => r.commandId === cmdId)).toBe(true);
  });

  it('resolves frozen Phase spendBoundUsd in command-time try-now legality even when global floor is null (H32 / S02)', async () => {
    const h = await createHarness({
      readOperatorFloorMicrousd: () => null
    });
    activeHarnesses.push(h);

    const p1: PhaseDefinition = {
      phaseId: 'cb-phase-bound-p1',
      name: 'Primary Claude With Phase Bound',
      version: 1,
      runner: 'claude',
      spendBoundUsd: 1.5,
      instruction: 'Primary phase with explicit spendBoundUsd.'
    };
    const p2: PhaseDefinition = {
      phaseId: 'cb-phase-bound-p2',
      name: 'Trial Claude With Phase Bound',
      version: 1,
      runner: 'claude',
      spendBoundUsd: 1.5,
      instruction: 'Trial phase with explicit spendBoundUsd.'
    };
    const wf: WorkflowDefinition = {
      workflowId: 'wf-s02-phase-bound-try',
      name: 'Phase Bound Try Now Workflow',
      version: 1,
      inputs: [],
      outputs: [],
      bindings: [],
      control: {
        version: 1,
        kind: 'candidate-block',
        availabilityPolicy: 'wait-for-selected',
        maxDispatches: 4,
        budget: { mode: 'strict-usd', limitMicrousd: 5_000_000 },
        candidates: [
          { candidateId: 'cand-primary', nodeId: 'n1', priority: 1, maxAttempts: 2 },
          { candidateId: 'cand-trial', nodeId: 'n2', priority: 2, maxAttempts: 2, allowUnverifiedTrial: true }
        ]
      },
      nodes: [
        { nodeId: 'n1', kind: 'phase', phaseId: p1.phaseId, label: 'Primary' },
        { nodeId: 'n2', kind: 'phase', phaseId: p2.phaseId, label: 'Trial' }
      ],
      connections: [],
      startNodeIds: ['n1', 'n2']
    };

    const launched = await launchWorkflow(
      {
        connectedRuns: h.store,
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        isChildSettled: () => true,
        logger: h.logger
      },
      {
        connectedRunId: 's02-phase-bound-try',
        workflow: wf,
        catalog: makeEmptyCatalog(),
        effectiveWorkflows: [wf],
        effectivePhases: [p1, p2],
        startNodeId: 'n1',
        request: { pipelineId: wf.workflowId, inputs: [], supplemental: [], outputs: [] },
        workspaceRoot: h.tmpRoot,
        startedAt: 1_700_000_000_000,
        queueId: 'default'
      }
    );
    expect(launched.outcome).toBe('started');
    const run0 = h.store.getConnectedRun('s02-phase-bound-try')!;
    const rootInvId = Object.keys(run0.invocations!)[0]!;
    const root0 = h.composition.ledgerStore.getRoot('s02-phase-bound-try')!;
    const activeAtt = root0.framesByKey[rootInvId]!.activeAttemptId!;

    // Settle primary attempt into waiting-availability so cand-trial is eligible for try-now.
    await h.composition.candidateBlockExecutor.settleCandidateAttempt({
      rootRunId: 's02-phase-bound-try',
      frameKey: rootInvId,
      attemptId: activeAtt,
      candidateId: 'cand-primary',
      fence: root0.fence,
      outcome: 'retryable-transient'
    });
    const rootBeforeTry = h.composition.ledgerStore.getRoot('s02-phase-bound-try')!;
    const frameBeforeTry = rootBeforeTry.framesByKey[rootInvId]!;
    const genBefore = frameBeforeTry.frameGeneration ?? rootBeforeTry.fence.rootGeneration;
    const queueBefore = h.queue.list('default').length;

    const tryRes = await continueConnectedRun(
      {
        connectedRuns: {
          get: (id) => h.store.getConnectedRun(id),
          compareAndSetConnectedRun: (next, rev) => h.store.compareAndSetConnectedRun(next, rev),
          readChildState: () => null
        },
        guardedRun: h.guardedRun,
        productionComposition: h.composition,
        projectRun: (r: ConnectedWorkflowRun, readChild) => projectConnectedRun(r, readChild),
        isNodeStartable: (r, nId, readChild) => isNodeStartable(r, nId, readChild),
        logger: h.logger
      },
      {
        payload: {
          connectedRunId: 's02-phase-bound-try',
          expectedRevision: run0.revision,
          nodeId: 'n2',
          invocationId: rootInvId,
          commandId: '66666666-6666-4666-8666-666666666601',
          controlCommand: {
            version: 1,
            commandId: '66666666-6666-4666-8666-666666666601',
            rootRunId: 's02-phase-bound-try',
            queueId: 'default',
            invocationId: rootInvId,
            expectedGeneration: genBefore,
            action: { kind: 'try-now', candidateId: 'cand-trial' }
          },
          request: { pipelineId: wf.workflowId, inputs: [], supplemental: [], outputs: [] }
        },
        workspaceRoot: h.tmpRoot,
        startedAt: 1_700_000_010_000
      }
    );
    expect(tryRes.outcome).toBe('control-acknowledged');
    if (tryRes.outcome === 'control-acknowledged') {
      expect(tryRes.acknowledgement.outcome).toBe('accepted');
    }
    expect(h.queue.list('default')).toHaveLength(queueBefore + 1);
    expect(h.composition.ledgerStore.getRoot('s02-phase-bound-try')?.reservedMicrousd).toBe(1_500_000);
  });
});
