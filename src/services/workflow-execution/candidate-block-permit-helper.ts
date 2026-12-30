/**
 * Feature 351 (`FR-R10-08` `S03` — `L187` Gap 1 & `M070`) — Shared quota permit
 * acquisition, default quota target resolution, and wakeup descriptor helpers for
 * `CandidateBlockExecutor` and `ProductionWorkflowComposition`.
 *
 * Keeps `candidate-block-executor.ts` and `candidate-block-coordinator.ts` well
 * below their `source-loc-budget` ceilings. Zero `vscode` imports.
 */

import type { FrozenPhaseQuotaTarget } from '../../contracts/backend-availability';
import { DEFAULT_BACKEND } from '../../contracts/backend-kinds';
import type {
  CandidateRuntimeSlot,
  ControlFrame,
  ControlLedgerErrorCode,
  ExecutionFence,
  RootControlState
} from '../../contracts/control-ledger';
import type { PhaseDefinition } from '../../contracts/process-definitions';
import type { BackendAvailabilityService } from '../backend-availability-service';
import type { CandidateMemberSpec, CandidateSpecResolver } from './candidate-block-types';
import type { CandidateWakeupDescriptor } from './control-wakeup-planner';
import type { PermitGrantProposal, QuotaPermitArbiter } from './quota-permit-arbiter';

export function buildDefaultQuotaTargetForPhase(
  phase: Pick<PhaseDefinition, 'phaseId' | 'runner'>
): FrozenPhaseQuotaTarget {
  return Object.freeze({
    id: phase.phaseId,
    phaseId: phase.phaseId,
    runner: phase.runner ?? DEFAULT_BACKEND
  });
}

/**
 * Composes an existing `CandidateSpecResolver` with default `BackendAvailabilityService`
 * quota targets so every desktop/production candidate block carries canonical `quotaIds`
 * without overriding explicit caller-provided `quotaTarget` or `quotaIds`.
 */
export function composeCandidateSpecResolverWithQuota(
  baseResolver: CandidateSpecResolver | undefined,
  availabilityService: BackendAvailabilityService
): CandidateSpecResolver {
  return (input) => {
    const base = baseResolver?.(input);
    if (base?.quotaTarget !== undefined || (base?.quotaIds !== undefined && base.quotaIds.length > 0)) {
      return base;
    }
    const quotaTarget = buildDefaultQuotaTargetForPhase(input.phase);
    const resolved = availabilityService.resolveCandidateQuotaTarget(
      quotaTarget,
      `${input.run.connectedRunId}:${input.candidateId}`
    );
    return Object.freeze({
      ...base,
      quotaTarget,
      quotaIds: resolved.context.quotaIds
    });
  };
}

export function isSlotStatusCheckUnsupported(
  slot: CandidateRuntimeSlot,
  availabilityService: BackendAvailabilityService | undefined,
  spec: CandidateMemberSpec | undefined
): boolean {
  if (availabilityService === undefined) return false;
  const target: FrozenPhaseQuotaTarget = spec?.quotaTarget ?? {
    id: slot.nodeId,
    phaseId: slot.nodeId,
    runner: slot.backend
  };
  const resolved = availabilityService.resolveCandidateQuotaTarget(
    target,
    slot.candidateOccurrenceId ?? slot.candidateId
  );
  return resolved.context.statusCheck === 'unsupported';
}

export type CandidatePermitAcquisitionOutcome =
  | { readonly kind: 'no-permit-required' }
  | { readonly kind: 'granted'; readonly proposal: PermitGrantProposal; readonly waiterId: string }
  | {
      readonly kind: 'wait-permit';
      readonly reason: string;
      readonly waiterId: string;
      readonly quotaIds: readonly string[];
      readonly message: string;
    }
  | { readonly kind: 'wait-availability'; readonly reason: string; readonly message: string }
  | { readonly kind: 'refused'; readonly code: ControlLedgerErrorCode; readonly message: string };

/**
 * Registers/updates the candidate slot's durable FIFO waiter (preserving `sequence`)
 * and computes an all-or-none `PermitGrantProposal` via `QuotaPermitArbiter`.
 * Contention or queue-head ordering maps cleanly to `'wait-permit'` instead of failing.
 */
export async function acquireCandidatePermitProposal(input: {
  readonly permitArbiter: QuotaPermitArbiter | undefined;
  readonly availabilityService: BackendAvailabilityService | undefined;
  readonly root: RootControlState;
  readonly frame: ControlFrame;
  readonly frameKey: string;
  readonly slot: CandidateRuntimeSlot;
  readonly spec: CandidateMemberSpec | undefined;
  readonly attemptId: string;
  readonly fence: ExecutionFence;
  readonly forcedTrial: boolean;
}): Promise<CandidatePermitAcquisitionOutcome> {
  const { permitArbiter, slot, root, frame, frameKey, fence } = input;
  const quotaIds = slot.quotaIds;
  if (permitArbiter === undefined || quotaIds === undefined || quotaIds.length === 0) {
    return { kind: 'no-permit-required' };
  }

  // S02 + S03: a forced `try-now` trial that cannot acquire capacity must refuse without
  // mutating `ledger.waiters` or bumping `ControlLedger.revision`.
  if (input.forcedTrial) {
    const capCheck = permitArbiter.canGrantCapacityReadOnly({
      rootRunId: root.ledgerRunId,
      invocationId: frame.invocationId,
      quotaIds
    });
    if (!capCheck.ok) {
      return {
        kind: 'refused',
        code: 'quota-capacity-unavailable',
        message: capCheck.message
      };
    }
  }

  const generation = frame.frameGeneration ?? fence.rootGeneration;
  const regOutcome = await permitArbiter.registerWaiter({
    rootRunId: root.ledgerRunId,
    queueId: root.queueId,
    frameKey,
    invocationId: frame.invocationId,
    generation,
    nodeId: slot.nodeId,
    candidateId: slot.candidateId,
    quotaIds,
    ...(slot.candidateOccurrenceId !== undefined
      ? { candidateOccurrenceId: slot.candidateOccurrenceId }
      : {}),
    ...(slot.observationIds !== undefined ? { observationIds: slot.observationIds } : {}),
    paused: false
  });
  if (!regOutcome.ok) {
    return {
      kind: 'refused',
      code:
        regOutcome.reason === 'control-root-not-found'
          ? 'control-root-not-found'
          : regOutcome.reason === 'control-waiter-limit-exceeded'
            ? 'control-waiter-limit-exceeded'
            : 'control-ledger-corrupt',
      message: regOutcome.message
    };
  }

  const waiterId = regOutcome.waiter.waiterId;
  const statusCheckUnsupported = isSlotStatusCheckUnsupported(
    slot,
    input.availabilityService,
    input.spec
  );
  const allowOptimisticTrial =
    input.forcedTrial || slot.allowUnverifiedTrial === true || statusCheckUnsupported;

  const grantOutcome = permitArbiter.preparePermitGrant({
    waiterId,
    rootRunId: root.ledgerRunId,
    invocationId: frame.invocationId,
    attemptId: input.attemptId,
    executionFence: fence,
    ...(allowOptimisticTrial ? { allowUnverifiedTrialByWaiterId: { [waiterId]: true } } : {})
  });

  if (grantOutcome.ok) {
    return { kind: 'granted', proposal: grantOutcome.proposal, waiterId };
  }

  if (
    grantOutcome.reason === 'quota-capacity-exhausted' ||
    grantOutcome.reason === 'preempted-by-older-waiter' ||
    grantOutcome.reason === 'process-capacity-exhausted' ||
    (grantOutcome.reason === 'waiter-inadmissible' &&
      grantOutcome.skipReason === 'queue-head-blocked')
  ) {
    return {
      kind: 'wait-permit',
      reason:
        grantOutcome.reason === 'waiter-inadmissible'
          ? (grantOutcome.skipReason ?? 'queue-head-blocked')
          : grantOutcome.reason,
      waiterId,
      quotaIds: regOutcome.waiter.quotaIds,
      message: grantOutcome.message
    };
  }

  if (
    grantOutcome.reason === 'waiter-inadmissible' &&
    (grantOutcome.skipReason === 'not-ready' || grantOutcome.skipReason === 'not-due')
  ) {
    return {
      kind: 'wait-availability',
      reason: grantOutcome.skipReason,
      message: grantOutcome.message
    };
  }

  if (
    grantOutcome.reason === 'waiter-inadmissible' &&
    (grantOutcome.skipReason === 'stale-fence' || grantOutcome.skipReason === 'stale-generation')
  ) {
    return {
      kind: 'refused',
      code: 'stale-execution-fence',
      message: grantOutcome.message
    };
  }

  return {
    kind: 'wait-permit',
    reason: grantOutcome.reason,
    waiterId,
    quotaIds: regOutcome.waiter.quotaIds,
    message: grantOutcome.message
  };
}

export function buildWakeupDescriptorsForFrame(
  frame: ControlFrame,
  candidateSpecsById?: Readonly<Record<string, CandidateMemberSpec>>
): readonly CandidateWakeupDescriptor[] {
  const slots = frame.candidateSlots ?? [];
  const allowedSet =
    frame.allowedCandidateIds !== undefined ? new Set(frame.allowedCandidateIds) : undefined;
  return Object.freeze(
    slots.map((slot) => {
      const spec = candidateSpecsById?.[slot.candidateId];
      const frozenPhase: FrozenPhaseQuotaTarget = spec?.quotaTarget ?? {
        id: slot.nodeId,
        phaseId: slot.nodeId,
        runner: slot.backend
      };
      const retired =
        slot.retirementReason !== undefined ||
        slot.status === 'exhausted' ||
        slot.status === 'disabled' ||
        slot.status === 'failed' ||
        slot.dispatchedAttempts >= slot.maxAttempts;
      return Object.freeze({
        candidateId: slot.candidateId,
        candidateOccurrenceId: slot.candidateOccurrenceId ?? slot.candidateId,
        frozenPhase,
        priority: slot.priority,
        ...(slot.allowUnverifiedTrial !== undefined
          ? { allowUnverifiedTrial: slot.allowUnverifiedTrial }
          : {}),
        retired,
        policyExcluded: allowedSet !== undefined && !allowedSet.has(slot.candidateId),
        ...(slot.nextEligibleAt !== undefined ? { notBeforeMs: slot.nextEligibleAt } : {})
      });
    })
  );
}
