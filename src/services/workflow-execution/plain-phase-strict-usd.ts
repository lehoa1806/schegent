/**
 * Feature 350 (`FR-R10-08` `S02` — `M118`) — Strict-USD pre-dispatch admission
 * and post-settlement reconciliation helpers for plain (non-candidate-block) Phases.
 *
 * Keeps `connected-run-coordinator.ts` well within its LOC budget while ensuring
 * plain Phases inside `strict-usd` Workflows enforce the exact same D6 reservation,
 * live host cap tightening, and post-settlement reconciliation rules as candidate blocks.
 *
 * Zero `vscode` imports (docs/hard-rules.md rule 13).
 */

import { DEFAULT_BACKEND } from '../../contracts/backend-kinds';
import type {
  ControlUsageRecord,
  ExecutionFence
} from '../../contracts/control-ledger';
import type { PhaseDefinition } from '../../contracts/process-definitions';
import type { WorkflowDefinition } from '../../contracts/workflow-definitions';
import {
  pauseInvocationControlMarkers,
  upsertInvocationFrame,
  type ConnectedWorkflowRun,
  type WorkflowInvocationFrame
} from '../../state/connected-workflow-run';
import type { AttemptCostEstimator } from './attempt-cost-estimator';
import { lookupRecord, type ControlLedgerStore } from './control-ledger-store';
import type { ControlNotificationService } from './control-notification-service';
import {
  checkStrictUsdAdmission,
  type ControlUsageAccountingService
} from './control-usage-accounting';

export type PlainPhaseStrictUsdDecision =
  | { readonly allowed: true; readonly reservedMicrousd: number }
  | { readonly allowed: false; readonly pauseCause: string; readonly message: string };

export async function admitPlainPhaseStrictUsd(input: {
  readonly ledgerStore?: ControlLedgerStore | undefined;
  readonly usageAccounting?: ControlUsageAccountingService | undefined;
  readonly notificationService?: ControlNotificationService | undefined;
  readonly estimator?: AttemptCostEstimator | undefined;
  readonly rootRunId: string;
  readonly invocationId: string;
  readonly nodeId: string;
  readonly run: ConnectedWorkflowRun;
  readonly workflow: WorkflowDefinition;
  readonly phase: PhaseDefinition;
  readonly fence: ExecutionFence;
  readonly now: number;
}): Promise<PlainPhaseStrictUsdDecision> {
  const { ledgerStore, usageAccounting, estimator } = input;
  if (ledgerStore === undefined || usageAccounting === undefined) {
    return { allowed: true, reservedMicrousd: 0 };
  }
  const root = ledgerStore.getRoot(input.rootRunId);
  if (root === null) {
    return { allowed: true, reservedMicrousd: 0 };
  }
  const liveHostCapMicrousd = estimator?.readLiveHostCapMicrousd?.();
  const isStrictUsd =
    root.rootBudget.budgetMode === 'strict-usd' ||
    root.rootBudget.strictUsdBudget !== undefined ||
    root.rootBudget.maxMicrousd !== undefined;
  if (!isStrictUsd && liveHostCapMicrousd === undefined) {
    return { allowed: true, reservedMicrousd: 0 };
  }

  const rollup = usageAccounting.getRootUsageRollup(input.rootRunId);
  if (rollup === null) {
    return { allowed: true, reservedMicrousd: 0 };
  }

  const backend = input.phase.runner ?? DEFAULT_BACKEND;
  const estimate = estimator?.estimateAttemptUpperBound({
    backend,
    phase: input.phase,
    run: input.run,
    workflow: input.workflow,
    nodeId: input.nodeId
  });

  const decision = checkStrictUsdAdmission({
    rootBudget: root.rootBudget,
    rollup,
    upperBoundMicrousd: estimate?.upperBoundMicrousd,
    upperBoundQuality: estimate?.upperBoundQuality ?? (isStrictUsd ? 'unavailable' : 'verified'),
    ...(liveHostCapMicrousd !== undefined ? { liveHostCapMicrousd } : {})
  });

  if (decision.allowed) {
    return { allowed: true, reservedMicrousd: decision.reservedMicrousd };
  }

  await ledgerStore.mutate(
    { targetRootId: input.rootRunId, expectedFence: input.fence, allowSettlementReserve: true },
    ({ ledger }) => {
      const liveRoot = lookupRecord(ledger.roots, input.rootRunId);
      if (liveRoot === undefined) {
        return { commit: false, code: 'control-root-not-found', message: 'Root missing' };
      }
      const existingFrame = lookupRecord(liveRoot.framesByKey, input.invocationId);
      const nextFrames =
        existingFrame !== undefined
          ? Object.freeze({
              ...liveRoot.framesByKey,
              [input.invocationId]: Object.freeze({
                ...existingFrame,
                status: 'paused' as const,
                pauseCause: decision.pauseReason,
                updatedAt: input.now
              })
            })
          : liveRoot.framesByKey;
      return {
        commit: true,
        plan: {
          nextLedger: {
            ...ledger,
            roots: {
              ...ledger.roots,
              [input.rootRunId]: Object.freeze({
                ...liveRoot,
                status: 'paused' as const,
                pauseCause: decision.pauseReason,
                framesByKey: nextFrames,
                updatedAt: input.now
              })
            }
          },
          targetRootId: input.rootRunId,
          expectedFence: input.fence,
          allowSettlementReserve: true,
          result: true
        }
      };
    }
  );

  await input.notificationService?.recordNotification({
    rootRunId: input.rootRunId,
    invocationId: input.invocationId,
    frameKey: input.invocationId,
    generation: input.fence.rootGeneration,
    reason: decision.pauseReason,
    summary: decision.message
  });

  return {
    allowed: false,
    pauseCause: decision.pauseReason,
    message: decision.message
  };
}

export async function reconcilePlainPhaseUsage(input: {
  readonly usageAccounting?: ControlUsageAccountingService | undefined;
  readonly notificationService?: ControlNotificationService | undefined;
  readonly rootRunId: string;
  readonly invocationId: string;
  readonly attemptId: string;
  readonly fence: ExecutionFence;
  readonly usageRecord?: ControlUsageRecord | undefined;
}): Promise<{ readonly shouldPause: boolean; readonly pauseCause?: string | undefined }> {
  if (input.usageAccounting === undefined || input.usageRecord === undefined) {
    return { shouldPause: false };
  }
  const reconciled = await input.usageAccounting.reconcileAttemptUsage({
    rootRunId: input.rootRunId,
    attemptId: input.attemptId,
    fence: input.fence,
    usageRecord: input.usageRecord
  });
  if (!reconciled.ok || reconciled.pauseReason === undefined) {
    return { shouldPause: false };
  }
  await input.notificationService?.recordNotification({
    rootRunId: input.rootRunId,
    invocationId: input.invocationId,
    frameKey: input.invocationId,
    generation: input.fence.rootGeneration,
    reason: reconciled.pauseReason,
    attemptId: input.attemptId,
    summary: `Paused plain Phase after strict-USD settlement (${reconciled.pauseReason}).`
  });
  return { shouldPause: true, pauseCause: reconciled.pauseReason };
}

export function pauseConnectedRunForStrictUsd(
  run: ConnectedWorkflowRun,
  frame: WorkflowInvocationFrame,
  pausedAt: number
): ConnectedWorkflowRun {
  const pausedFrame: WorkflowInvocationFrame = {
    ...frame,
    status: 'paused',
    controlMarkers: pauseInvocationControlMarkers(
      frame.controlMarkers,
      pausedAt,
      'spend-bound-exceeded'
    )
  };
  let nextRun = upsertInvocationFrame(run, pausedFrame);
  let cursor = pausedFrame;
  while (cursor.parentInvocationId !== null) {
    const parent = nextRun.invocations?.[cursor.parentInvocationId];
    if (parent === undefined) break;
    const pausedParent: WorkflowInvocationFrame = {
      ...parent,
      status: 'paused',
      controlMarkers: pauseInvocationControlMarkers(
        parent.controlMarkers,
        pausedAt,
        'spend-bound-exceeded'
      )
    };
    nextRun = upsertInvocationFrame(nextRun, pausedParent);
    cursor = pausedParent;
  }
  return nextRun;
}
