import { describe, expect, it } from 'vitest';
import type { FrozenWorkflowClosure } from '../../../src/contracts/run-request';
import type { PhaseDefinition } from '../../../src/contracts/process-definitions';
import type { WorkflowDefinition } from '../../../src/contracts/workflow-definitions';
import {
  createAttemptCostEstimator,
  verifyStrictClosureFeasibility
} from '../../../src/services/workflow-execution/attempt-cost-estimator';
import { ControlLedgerStore } from '../../../src/services/workflow-execution/control-ledger-store';
import { ControlAttemptAdmissionService } from '../../../src/services/workflow-execution/control-attempt-admission';
import { ControlUsageAccountingService } from '../../../src/services/workflow-execution/control-usage-accounting';
import { createInMemoryMemento } from '../../../src/services/workflow-execution/production-workflow-helpers';
import { WORKFLOW_CONTROL_SCHEMA_VERSION } from '../../../src/contracts/workflow-controls';

function makePhase(
  phaseId: string,
  runner: 'claude' | 'codex' | 'agy',
  spendBoundUsd?: number
): PhaseDefinition {
  return {
    phaseId,
    name: phaseId,
    version: 1,
    runner,
    instruction: `Run ${phaseId}`,
    ...(spendBoundUsd !== undefined ? { spendBoundUsd } : {})
  };
}

describe('Feature 350 (S02) — AttemptCostEstimator & usageRollup reservation sync', () => {
  it('enforces D6: USD-only for claude, always unavailable for codex/agy, raise-only with Phase spendBoundUsd', () => {
    let operatorFloor: number | null = 1_000_000; // $1.00
    const estimator = createAttemptCostEstimator({
      readOperatorFloorMicrousd: () => operatorFloor,
      readLiveHostCapMicrousd: () => 2_500_000
    });

    // Token-only backends never receive an invented USD bound even when floor & spendBoundUsd are set
    const codexEst = estimator.estimateAttemptUpperBound({
      backend: 'codex',
      phase: makePhase('p-codex', 'codex', 2.0)
    });
    expect(codexEst.upperBoundQuality).toBe('unavailable');
    expect(codexEst.upperBoundMicrousd).toBeUndefined();
    expect(codexEst.source).toBe('unsupported-denomination');

    const agyEst = estimator.estimateAttemptUpperBound({
      backend: 'agy',
      phase: makePhase('p-agy', 'agy', 2.0)
    });
    expect(agyEst.upperBoundQuality).toBe('unavailable');
    expect(agyEst.source).toBe('unsupported-denomination');

    // Workspace Phase spendBoundUsd below operator floor CANNOT lower the reservation
    const lowerPhaseEst = estimator.estimateAttemptUpperBound({
      backend: 'claude',
      phase: makePhase('p-low', 'claude', 0.25)
    });
    expect(lowerPhaseEst.upperBoundQuality).toBe('verified');
    expect(lowerPhaseEst.upperBoundMicrousd).toBe(1_000_000);
    expect(lowerPhaseEst.source).toBe('operator-floor');

    // Workspace Phase spendBoundUsd above operator floor RAISES the reservation
    const higherPhaseEst = estimator.estimateAttemptUpperBound({
      backend: 'claude',
      phase: makePhase('p-high', 'claude', 1.75)
    });
    expect(higherPhaseEst.upperBoundQuality).toBe('verified');
    expect(higherPhaseEst.upperBoundMicrousd).toBe(1_750_000);
    expect(higherPhaseEst.source).toBe('raised-phase-bound');

    // With no operator floor and no phase bound, fails closed as unconfigured
    operatorFloor = null;
    const unconfigured = estimator.estimateAttemptUpperBound({
      backend: 'claude',
      phase: makePhase('p-none', 'claude')
    });
    expect(unconfigured.upperBoundQuality).toBe('unavailable');
    expect(unconfigured.source).toBe('unconfigured');

    // With no operator floor but explicit phase spendBoundUsd on claude, uses phase bound
    const phaseOnly = estimator.estimateAttemptUpperBound({
      backend: 'claude',
      phase: makePhase('p-bound', 'claude', 0.8)
    });
    expect(phaseOnly.upperBoundQuality).toBe('verified');
    expect(phaseOnly.upperBoundMicrousd).toBe(800_000);
    expect(phaseOnly.source).toBe('phase-bound');
    expect(estimator.readLiveHostCapMicrousd?.()).toBe(2_500_000);
  });

  it('verifies strict-usd closure feasibility for candidate blocks and plain Phases with live host cap tightening', () => {
    const plainClaudePhase = makePhase('p-claude', 'claude');
    const plainCodexPhase = makePhase('p-codex', 'codex');
    const plainWf: WorkflowDefinition = {
      workflowId: 'wf-plain',
      name: 'Plain Strict',
      version: 1,
      inputs: [],
      outputs: [],
      nodes: [{ nodeId: 'n1', kind: 'phase', phaseId: 'p-claude', label: 'Step 1' }],
      connections: [],
      bindings: [],
      startNodeIds: ['n1']
    };
    const closure: FrozenWorkflowClosure = {
      rootWorkflowId: 'wf-plain',
      entryNodeId: 'n1',
      workflowsById: { 'wf-plain': plainWf },
      phasesById: { 'p-claude': plainClaudePhase, 'p-codex': plainCodexPhase },
      definitionDigestsById: {},
      closureMetrics: { maxDepth: 1, definitionCount: 2, expandedNodeCount: 1 },
      rootBudget: { mode: 'strict-usd', limitMicrousd: 2_000_000 }
    };

    // Unconfigured refuses strict-cost-unsupported
    const unconfiguredRes = verifyStrictClosureFeasibility({
      closure,
      estimator: createAttemptCostEstimator({ readOperatorFloorMicrousd: () => null })
    });
    expect(unconfiguredRes.allowed).toBe(false);
    if (!unconfiguredRes.allowed) {
      expect(unconfiguredRes.refusal.reasonCode).toBe('strict-cost-unsupported');
    }

    // Configured $1.00 fits inside $2.00 limit
    const feasible = verifyStrictClosureFeasibility({
      closure,
      estimator: createAttemptCostEstimator({ readOperatorFloorMicrousd: () => 1_000_000 })
    });
    expect(feasible.allowed).toBe(true);

    // Live host cap tightening to $0.50 refuses before admitting
    const tightened = verifyStrictClosureFeasibility({
      closure,
      estimator: createAttemptCostEstimator({
        readOperatorFloorMicrousd: () => 1_000_000,
        readLiveHostCapMicrousd: () => 500_000
      })
    });
    expect(tightened.allowed).toBe(false);
    if (!tightened.allowed) {
      expect(tightened.refusal.reasonCode).toBe('strict-usd-budget-exceeded');
    }

    // Plain codex Phase under strict-usd refuses strict-cost-unsupported
    const codexClosure: FrozenWorkflowClosure = {
      ...closure,
      workflowsById: {
        'wf-plain': {
          ...plainWf,
          nodes: [{ nodeId: 'n1', kind: 'phase', phaseId: 'p-codex', label: 'Codex Step' }]
        }
      }
    };
    const codexRes = verifyStrictClosureFeasibility({
      closure: codexClosure,
      estimator: createAttemptCostEstimator({ readOperatorFloorMicrousd: () => 500_000 })
    });
    expect(codexRes.allowed).toBe(false);
    if (!codexRes.allowed) {
      expect(codexRes.refusal.reasonCode).toBe('strict-cost-unsupported');
    }
  });

  it('keeps usageRollup.reservedMicrousd and uncertainReservationCount synced across multi-attempt commits, rollbacks, and Crash Point 4/5 recovery', async () => {
    const store = new ControlLedgerStore(createInMemoryMemento());
    const now = 1_700_000_000_000;
    const clock = { nowWallMs: () => now, nowMonotonicMs: () => 10_000, hostEpoch: 'ep-1' };
    const admission = new ControlAttemptAdmissionService({ ledgerStore: store, clock });
    const usage = new ControlUsageAccountingService({ ledgerStore: store, clock });
    const fence = { primacyClaim: 'p1', queueClaim: 'q1', rootGeneration: 1 };

    await admission.prepareRootLink({
      ledgerRunId: 'run-sync',
      connectedRunId: 'run-sync',
      rootWorkflowId: 'wf-sync',
      queueId: 'default',
      fence,
      rootBudget: {
        version: WORKFLOW_CONTROL_SCHEMA_VERSION,
        maxPhaseAttempts: 10,
        budgetMode: 'strict-usd',
        maxMicrousd: 5_000_000,
        strictUsdBudget: { mode: 'strict-usd', limitMicrousd: 5_000_000 }
      },
      rootFrameKey: 'run-sync:root',
      rootInvocationId: 'run-sync:root'
    });
    await admission.activateRootLink({ ledgerRunId: 'run-sync', connectedRunId: 'run-sync', fence });

    // Attempt 1 commits ($1.00 reserved) and settles ($0.40 verified) -> creates usageRollup
    const p1 = await admission.prepareAttempt({
      ledgerRunId: 'run-sync',
      connectedRunId: 'run-sync',
      queueId: 'default',
      frameKey: 'run-sync:root',
      workflowId: 'wf-sync',
      invocationId: 'run-sync:root',
      nodeId: 'n1',
      attemptId: 'att-1',
      attemptIndex: 1,
      backend: 'claude',
      reservedMicrousd: 1_000_000,
      fence
    });
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    const c1 = await admission.commitAttempt(p1.token);
    expect(c1.ok).toBe(true);

    await admission.settleAttempt({
      ledgerRunId: 'run-sync',
      attemptId: 'att-1',
      fence,
      terminalStatus: 'completed',
      settledMicrousd: 400_000
    });
    const rec1 = await usage.reconcileAttemptUsage({
      rootRunId: 'run-sync',
      attemptId: 'att-1',
      fence,
      usageRecord: {
        attemptId: 'att-1',
        backend: 'claude',
        denomination: 'usd',
        quality: 'verified',
        costMicrousd: 400_000,
        upperBoundMicrousd: 1_000_000
      }
    });
    expect(rec1.ok).toBe(true);

    // Attempt 2 commits ($1.20 reserved): BOTH root.reservedMicrousd and usageRollup.reservedMicrousd must rise to 1_200_000!
    const p2 = await admission.prepareAttempt({
      ledgerRunId: 'run-sync',
      connectedRunId: 'run-sync',
      queueId: 'default',
      frameKey: 'run-sync:root',
      workflowId: 'wf-sync',
      invocationId: 'run-sync:root',
      nodeId: 'n2',
      attemptId: 'att-2',
      attemptIndex: 1,
      backend: 'claude',
      reservedMicrousd: 1_200_000,
      fence
    });
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;
    const c2 = await admission.commitAttempt(p2.token);
    expect(c2.ok).toBe(true);
    const rootDuringAtt2 = store.getRoot('run-sync')!;
    expect(rootDuringAtt2.reservedMicrousd).toBe(1_200_000);
    expect(rootDuringAtt2.usageRollup?.reservedMicrousd).toBe(1_200_000);

    // Roll back unspawned Attempt 2 -> BOTH drop back to 0 and attempt is removed
    const rb = await admission.rollbackUnspawnedAttempt({
      ledgerRunId: 'run-sync',
      attemptId: 'att-2',
      fence
    });
    expect(rb.ok).toBe(true);
    const rootAfterRollback = store.getRoot('run-sync')!;
    expect(rootAfterRollback.reservedMicrousd).toBe(0);
    expect(rootAfterRollback.usageRollup?.reservedMicrousd).toBe(0);
    expect(rootAfterRollback.attemptsById['att-2']).toBeUndefined();

    // Attempt 3 reaches spawn-intent, then crashes (Crash Point 4) -> reconcileControlRoot syncs uncertainReservationCount!
    const p3 = await admission.prepareAttempt({
      ledgerRunId: 'run-sync',
      connectedRunId: 'run-sync',
      queueId: 'default',
      frameKey: 'run-sync:root',
      workflowId: 'wf-sync',
      invocationId: 'run-sync:root',
      nodeId: 'n3',
      attemptId: 'att-3',
      attemptIndex: 1,
      backend: 'claude',
      reservedMicrousd: 800_000,
      fence
    });
    expect(p3.ok).toBe(true);
    if (!p3.ok) return;
    await admission.commitAttempt(p3.token);
    await admission.recordSpawnIntent({ ledgerRunId: 'run-sync', attemptId: 'att-3', fence });
    const recCrash = await admission.reconcileControlRoot({
      ledgerRunId: 'run-sync',
      connectedRun: null,
      newFence: { ...fence, rootGeneration: 2 },
      processEvidencePort: {
        inspectAttempt: () => ({ processState: 'not-found' })
      }
    });
    expect(recCrash.ok).toBe(true);
    expect(recCrash.disposition).toBe('paused-uncertain-effect');
    const rootAfterCrash = store.getRoot('run-sync')!;
    expect(rootAfterCrash.reservedMicrousd).toBe(800_000);
    expect(rootAfterCrash.usageRollup?.reservedMicrousd).toBe(800_000);
    expect(rootAfterCrash.usageRollup?.uncertainReservationCount).toBe(1);
    expect(rootAfterCrash.uncertainSpendCount).toBe(1);
  });
});
