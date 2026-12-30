/**
 * Feature 350 (`FR-R10-08` `S02`) — Pure legality evaluator for version-1
 * candidate/workflow `ControlCommandEnvelope` actions, factored out of
 * `control-command-service.ts` so both editor/headless projection and command
 * validation share one zero-`vscode` authority well below the LOC budget.
 */

import { MIN_QUOTA_CHECK_INTERVAL_MS } from '../../contracts/backend-availability';
import {
  MAX_ACTIVE_AVAILABILITY_CHECKS,
  type CandidateRuntimeSlot,
  type ControlFrame,
  type ControlFrameStatus,
  type ControlLedger,
  type RootControlState
} from '../../contracts/control-ledger';
import type {
  ControlAction,
  ControlCommandRefusalReason
} from '../../contracts/sidebar-ipc/workflow-run';
import { MAX_ROOT_CONTROL_DISPATCHES } from '../../contracts/workflow-controls';
import { lookupRecord } from './control-ledger-store';
import { checkStrictUsdAdmission } from './control-usage-accounting';
import {
  findUncertainPermitsForRoot,
  isPermitUncertain
} from './uncertain-permit-recovery';

export const TERMINAL_FRAME_STATES: ReadonlySet<ControlFrameStatus> = new Set([
  'completed',
  'failed',
  'canceled'
]);

export const PAUSED_FRAME_STATES: ReadonlySet<ControlFrameStatus> = new Set([
  'paused',
  'monitoring-expired',
  'intervention-required'
]);

export const QUIESCENT_MUTABLE_STATES: ReadonlySet<ControlFrameStatus> = new Set([
  'in-flight',
  'selecting',
  'retry-delayed',
  'waiting-availability',
  'waiting-permit',
  'waiting-handoff',
  'monitoring-expired',
  'intervention-required',
  'paused'
]);

export type CandidateCostEstimateFn = (
  slot: CandidateRuntimeSlot,
  frame: ControlFrame,
  root?: RootControlState
) =>
  | {
      readonly upperBoundMicrousd?: number | undefined;
      readonly upperBoundQuality?: 'verified' | 'estimated' | 'unavailable' | undefined;
    }
  | undefined;

export type ControlActionLegalityDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: ControlCommandRefusalReason };

export interface EvaluateControlActionLegalityInput {
  readonly root: RootControlState;
  readonly frame: ControlFrame;
  readonly ledger: ControlLedger;
  readonly action: ControlAction;
  readonly nowWallMs: number;
  readonly isTrusted?: boolean | undefined;
  readonly hasTryNowDispatcher?: boolean | undefined;
  readonly estimateCandidateCost?: CandidateCostEstimateFn | undefined;
  readonly liveHostCapMicrousd?: number | undefined;
}

export function isCandidateSlotRetired(slot: CandidateRuntimeSlot): boolean {
  return (
    slot.retirementReason !== undefined ||
    slot.status === 'exhausted' ||
    slot.status === 'disabled' ||
    slot.dispatchedAttempts >= slot.maxAttempts
  );
}

export function quotaKeyOfSlot(slot: CandidateRuntimeSlot): string | undefined {
  return slot.observationIds?.[0] ?? slot.quotaIds?.[0];
}

export function checkNowTargets(
  slots: readonly CandidateRuntimeSlot[],
  allowedSet: ReadonlySet<string> | undefined,
  candidateId: string | undefined
):
  | { readonly kind: 'unknown-target' }
  | { readonly kind: 'targets'; readonly slots: readonly CandidateRuntimeSlot[] } {
  if (candidateId !== undefined) {
    const found = slots.find((s) => s.candidateId === candidateId);
    if (found === undefined) return { kind: 'unknown-target' };
    return { kind: 'targets', slots: [found] };
  }
  return {
    kind: 'targets',
    slots: slots.filter(
      (s) =>
        !isCandidateSlotRetired(s) &&
        (allowedSet === undefined || allowedSet.has(s.candidateId)) &&
        quotaKeyOfSlot(s) !== undefined
    )
  };
}

export function evaluateControlActionLegality(
  input: EvaluateControlActionLegalityInput
): ControlActionLegalityDecision {
  const { root, frame, ledger, action, nowWallMs } = input;
  if (input.isTrusted === false) {
    return { allowed: false, reason: 'trust-denied' };
  }

  const uncertainPermits = findUncertainPermitsForRoot(ledger, root.ledgerRunId);

  // Feature 351 (S03 — L187 Gap 2): release-uncertain-permit is legal on paused,
  // intervention-required, monitoring-expired, waiting, failed, or canceled frames
  // whenever an uncertain permit is still held for this root (Hard Rule 30).
  if (action.kind === 'release-uncertain-permit') {
    if ((action.confirmedProcessStopped as unknown) !== true) {
      return { allowed: false, reason: 'invalid-command' };
    }
    if (action.permitId !== undefined) {
      const permit = lookupRecord(ledger.permits, action.permitId);
      if (permit === undefined || (permit.rootRunId ?? permit.ledgerRunId) !== root.ledgerRunId) {
        return { allowed: false, reason: 'unknown-target' };
      }
      if (
        permit.status === 'released' ||
        permit.state === 'released' ||
        !isPermitUncertain(permit)
      ) {
        return { allowed: false, reason: 'illegal-state' };
      }
      return { allowed: true };
    }
    if (uncertainPermits.length === 0) {
      return { allowed: false, reason: 'illegal-state' };
    }
    return { allowed: true };
  }

  if (
    TERMINAL_FRAME_STATES.has(frame.status) ||
    root.status === 'completed' ||
    root.status === 'failed' ||
    root.status === 'canceled'
  ) {
    return { allowed: false, reason: 'illegal-state' };
  }

  const slots = frame.candidateSlots ?? [];
  const allowedSet =
    frame.allowedCandidateIds !== undefined
      ? new Set(frame.allowedCandidateIds)
      : undefined;

  const hasUncertainPermitOrAttempt =
    frame.pauseCause === 'recovery-uncertain-effect' ||
    frame.pauseCause === 'uncertain-effect' ||
    (root.uncertainSpendCount ?? 0) > 0 ||
    uncertainPermits.length > 0;

  switch (action.kind) {
    case 'pause': {
      if (PAUSED_FRAME_STATES.has(frame.status)) {
        return { allowed: false, reason: 'illegal-state' };
      }
      return { allowed: true };
    }
    case 'resume': {
      if (
        !PAUSED_FRAME_STATES.has(frame.status) ||
        frame.pauseCause === 'repeat-exhausted' ||
        frame.repeatState?.exhaustionReason === 'repeat-exhausted'
      ) {
        return { allowed: false, reason: 'illegal-state' };
      }
      if (
        frame.status === 'monitoring-expired' &&
        (frame.monitoringExpiresAt === undefined || frame.monitoringExpiresAt <= nowWallMs)
      ) {
        return { allowed: false, reason: 'monitoring-expired' };
      }
      if (hasUncertainPermitOrAttempt) {
        return { allowed: false, reason: 'uncertain-effect' };
      }
      if (frame.pauseCause === 'spend-limit-reached') {
        return { allowed: false, reason: 'spend-limit-reached' };
      }
      if (
        frame.pauseCause === 'spend-unverifiable' ||
        frame.pauseCause === 'spend-bound-exceeded'
      ) {
        return { allowed: false, reason: 'spend-unverifiable' };
      }
      return { allowed: true };
    }
    case 'cancel': {
      return { allowed: true };
    }
    case 'renew-monitoring': {
      if (!QUIESCENT_MUTABLE_STATES.has(frame.status)) {
        return { allowed: false, reason: 'illegal-state' };
      }
      return { allowed: true };
    }
    case 'set-policy': {
      if (!QUIESCENT_MUTABLE_STATES.has(frame.status)) {
        return { allowed: false, reason: 'illegal-state' };
      }
      return { allowed: true };
    }
    case 'set-allowed-candidates': {
      if (!QUIESCENT_MUTABLE_STATES.has(frame.status)) {
        return { allowed: false, reason: 'illegal-state' };
      }
      for (const id of action.candidateIds) {
        if (!slots.some((s) => s.candidateId === id)) {
          return { allowed: false, reason: 'unknown-target' };
        }
      }
      const nonRetiredInSet = slots.filter(
        (s) => action.candidateIds.includes(s.candidateId) && !isCandidateSlotRetired(s)
      );
      if (nonRetiredInSet.length === 0) {
        return { allowed: false, reason: 'candidate-ineligible' };
      }
      return { allowed: true };
    }
    case 'select-candidate': {
      if (!QUIESCENT_MUTABLE_STATES.has(frame.status)) {
        return { allowed: false, reason: 'illegal-state' };
      }
      const slot = slots.find((s) => s.candidateId === action.candidateId);
      if (slot === undefined) {
        return { allowed: false, reason: 'unknown-target' };
      }
      if (
        isCandidateSlotRetired(slot) ||
        (allowedSet !== undefined && !allowedSet.has(slot.candidateId))
      ) {
        return { allowed: false, reason: 'candidate-ineligible' };
      }
      return { allowed: true };
    }
    case 'check-now': {
      if (!QUIESCENT_MUTABLE_STATES.has(frame.status)) {
        return { allowed: false, reason: 'illegal-state' };
      }
      const resolved = checkNowTargets(slots, allowedSet, action.candidateId);
      if (resolved.kind === 'unknown-target') {
        return { allowed: false, reason: 'unknown-target' };
      }
      const targetSlots = resolved.slots;
      if (targetSlots.length === 0) {
        return { allowed: false, reason: 'candidate-ineligible' };
      }
      const allChecks = Object.values(ledger.checks);
      const activeChecks = allChecks.filter(
        (c) => c.stage === 'pending' || c.stage === 'started'
      );
      for (const slot of targetSlots) {
        if (
          isCandidateSlotRetired(slot) ||
          (allowedSet !== undefined && !allowedSet.has(slot.candidateId))
        ) {
          return { allowed: false, reason: 'candidate-ineligible' };
        }
        const obsId = quotaKeyOfSlot(slot);
        if (obsId === undefined) {
          return { allowed: false, reason: 'candidate-ineligible' };
        }
        const obs = lookupRecord(ledger.quotaObservations, obsId);
        if (obs?.status === 'check-unsupported') {
          return { allowed: false, reason: 'candidate-ineligible' };
        }
        const joinable = activeChecks.some(
          (c) => c.observationId === obsId || c.quotaKey === obsId
        );
        if (!joinable) {
          let latestCheckStartedAt: number | undefined;
          for (const check of allChecks) {
            if (check.observationId !== obsId && check.quotaKey !== obsId) continue;
            if (latestCheckStartedAt === undefined || check.startedAt > latestCheckStartedAt) {
              latestCheckStartedAt = check.startedAt;
            }
          }
          if (
            latestCheckStartedAt !== undefined &&
            nowWallMs - latestCheckStartedAt < MIN_QUOTA_CHECK_INTERVAL_MS
          ) {
            return { allowed: false, reason: 'check-rate-limited' };
          }
          if (activeChecks.length >= MAX_ACTIVE_AVAILABILITY_CHECKS) {
            return { allowed: false, reason: 'check-rate-limited' };
          }
        }
      }
      return { allowed: true };
    }
    case 'try-now': {
      if (
        frame.status === 'paused' ||
        frame.activeAttemptId !== undefined ||
        slots.some((s) => s.status === 'in-flight') ||
        !QUIESCENT_MUTABLE_STATES.has(frame.status)
      ) {
        return { allowed: false, reason: 'illegal-state' };
      }
      if (
        frame.status === 'monitoring-expired' ||
        (frame.monitoringExpiresAt !== undefined && frame.monitoringExpiresAt <= nowWallMs)
      ) {
        return { allowed: false, reason: 'monitoring-expired' };
      }
      const slot = slots.find((s) => s.candidateId === action.candidateId);
      if (slot === undefined) {
        return { allowed: false, reason: 'unknown-target' };
      }
      const maxPhaseAttempts =
        root.rootBudget.maxPhaseAttempts > 0
          ? Math.min(root.rootBudget.maxPhaseAttempts, MAX_ROOT_CONTROL_DISPATCHES)
          : MAX_ROOT_CONTROL_DISPATCHES;
      if (
        isCandidateSlotRetired(slot) ||
        (allowedSet !== undefined && !allowedSet.has(slot.candidateId)) ||
        slot.allowUnverifiedTrial !== true ||
        (frame.maxDispatches !== undefined && frame.dispatchedCount >= frame.maxDispatches) ||
        root.dispatchedAttempts >= maxPhaseAttempts
      ) {
        return { allowed: false, reason: 'candidate-ineligible' };
      }
      const obsId = quotaKeyOfSlot(slot);
      const obs = obsId !== undefined ? lookupRecord(ledger.quotaObservations, obsId) : undefined;
      if (obs?.status === 'top-up-required') {
        return { allowed: false, reason: 'candidate-ineligible' };
      }
      const notBefore = Math.max(slot.nextEligibleAt ?? 0, obs?.notBefore ?? 0);
      if (notBefore > nowWallMs) {
        return { allowed: false, reason: 'not-before' };
      }
      if (hasUncertainPermitOrAttempt) {
        return { allowed: false, reason: 'uncertain-effect' };
      }
      if (frame.pauseCause === 'spend-limit-reached') {
        return { allowed: false, reason: 'spend-limit-reached' };
      }
      if (
        frame.pauseCause === 'spend-unverifiable' ||
        frame.pauseCause === 'spend-bound-exceeded'
      ) {
        return { allowed: false, reason: 'spend-unverifiable' };
      }
      const isStrictUsd =
        root.rootBudget.budgetMode === 'strict-usd' ||
        root.rootBudget.strictUsdBudget !== undefined ||
        root.rootBudget.maxMicrousd !== undefined;
      const hasEstimatorOrDispatcher =
        input.estimateCandidateCost !== undefined || input.hasTryNowDispatcher === true;
      if (
        (hasEstimatorOrDispatcher && (isStrictUsd || input.liveHostCapMicrousd !== undefined)) ||
        root.usageRollup !== undefined
      ) {
        const effectiveRollup = root.usageRollup ?? {
          verifiedMicrousd: root.settledMicrousd,
          estimatedMicrousd: 0,
          unpricedAttemptCount: 0,
          reservedMicrousd: root.reservedMicrousd,
          uncertainReservationCount: root.uncertainSpendCount ?? 0,
          sharedCheckMicrousd: root.sharedCheckMicrousd ?? 0,
          tokensByBackend: Object.freeze({}),
          usageRecordsByRef: Object.freeze({})
        };
        const estimate = input.estimateCandidateCost?.(slot, frame, root);
        const upperBoundMicrousd =
          hasEstimatorOrDispatcher ? estimate?.upperBoundMicrousd : 0;
        const upperBoundQuality = hasEstimatorOrDispatcher
          ? (estimate?.upperBoundQuality ?? (isStrictUsd ? 'unavailable' : 'verified'))
          : 'verified';
        const strictRes = checkStrictUsdAdmission({
          rootBudget: root.rootBudget,
          rollup: effectiveRollup,
          upperBoundMicrousd,
          upperBoundQuality,
          ...(input.liveHostCapMicrousd !== undefined
            ? { liveHostCapMicrousd: input.liveHostCapMicrousd }
            : {})
        });
        if (!strictRes.allowed) {
          return {
            allowed: false,
            reason:
              strictRes.pauseReason === 'spend-unverifiable'
                ? 'spend-unverifiable'
                : 'spend-limit-reached'
          };
        }
      }
      if (input.hasTryNowDispatcher !== true) {
        return { allowed: false, reason: 'candidate-ineligible' };
      }
      return { allowed: true };
    }
  }
}
