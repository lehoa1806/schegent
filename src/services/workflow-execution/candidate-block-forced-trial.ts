/**
 * Feature 350 (`FR-R10-08` `S02` — `H32`) — Pure forced-trial action resolver for
 * `CandidateBlockExecutor.stepCandidateBlock` when executing an explicit counted
 * `Try now` command on an `allowUnverifiedTrial: true` candidate slot.
 *
 * Factored out of `candidate-block-executor.ts` so that module stays well below
 * its `source-loc-budget` ceiling. Zero `vscode` imports.
 */

import { isQuotaObservationFreshReady } from '../../contracts/backend-availability';
import type {
  CandidateRuntimeSlot,
  ControlFrame,
  ControlLedger,
  RootControlState
} from '../../contracts/control-ledger';
import { fromObservationRecord } from '../backend-availability-service';
import { lookupRecord } from './control-ledger-store';

export type ForcedTrialResolution =
  | {
      readonly ok: true;
      readonly candidate: CandidateRuntimeSlot;
      readonly attemptOrdinal: number;
      readonly switchedFromCandidateId?: string | undefined;
    }
  | {
      readonly ok: false;
      readonly kind: 'pause-intervention' | 'pause-monitoring-expired' | 'fail-exhausted';
      readonly reason: string;
      readonly message: string;
    };

function isSlotRetired(slot: CandidateRuntimeSlot): boolean {
  return (
    slot.status === 'exhausted' ||
    slot.status === 'failed' ||
    slot.status === 'disabled' ||
    slot.dispatchedAttempts >= slot.maxAttempts
  );
}

export function evaluateCandidateSlotReadiness(
  ledger: ControlLedger,
  slot: CandidateRuntimeSlot,
  nowWallMs: number,
  options?: {
    readonly hostEpoch?: string | undefined;
    readonly statusCheckUnsupported?: boolean | undefined;
  }
): {
  readonly ready: boolean;
  readonly topUpRequired: boolean;
  readonly nextCheckAt?: number | undefined;
} {
  const obsIds = slot.observationIds ?? slot.quotaIds ?? [];
  if (obsIds.length === 0) {
    return { ready: true, topUpRequired: false };
  }
  const allowOptimisticWhenUnsupported =
    slot.allowUnverifiedTrial === true || options?.statusCheckUnsupported === true;
  let ready = true;
  let topUpRequired = false;
  let nextCheckAt: number | undefined;

  for (const obsId of obsIds) {
    const rec = lookupRecord(ledger.quotaObservations, obsId);
    if (rec === undefined) {
      if (!allowOptimisticWhenUnsupported) {
        ready = false;
      }
      continue;
    }
    if (rec.status === 'top-up-required') {
      topUpRequired = true;
      ready = false;
      continue;
    }
    if (rec.notBefore !== undefined && rec.notBefore > nowWallMs) {
      ready = false;
      nextCheckAt =
        nextCheckAt !== undefined
          ? Math.min(nextCheckAt, rec.notBefore)
          : rec.notBefore;
      continue;
    }
    if (rec.status === 'check-unsupported' || rec.status === 'unsupported') {
      if (!allowOptimisticWhenUnsupported) {
        ready = false;
      }
      continue;
    }
    const obs = fromObservationRecord(rec);
    const effectiveEpoch = options?.hostEpoch ?? rec.hostEpoch ?? 'default-epoch';
    const isFreshReady = isQuotaObservationFreshReady(obs, nowWallMs, effectiveEpoch);
    if (!isFreshReady) {
      ready = false;
      const due = rec.nextCheckAt ?? rec.resetAt;
      if (due !== undefined) {
        nextCheckAt =
          nextCheckAt !== undefined ? Math.min(nextCheckAt, due) : due;
      }
    }
  }

  return {
    ready,
    topUpRequired,
    ...(nextCheckAt !== undefined ? { nextCheckAt } : {})
  };
}

export function resolveForcedTrialAction(input: {
  readonly ledger: ControlLedger;
  readonly root: RootControlState;
  readonly frame: ControlFrame;
  readonly candidateId: string;
  readonly bypassReadiness: boolean;
  readonly nowWallMs: number;
  readonly evaluateSlotReadiness: (
    ledger: ControlLedger,
    slot: CandidateRuntimeSlot
  ) => {
    readonly ready: boolean;
    readonly topUpRequired: boolean;
    readonly nextCheckAt?: number | undefined;
  };
}): ForcedTrialResolution {
  const { ledger, root, frame, candidateId, nowWallMs } = input;
  const slots = frame.candidateSlots ?? [];
  const slot = slots.find((s) => s.candidateId === candidateId);
  const allowedSet =
    frame.allowedCandidateIds !== undefined ? new Set(frame.allowedCandidateIds) : undefined;
  if (
    slot === undefined ||
    isSlotRetired(slot) ||
    slot.allowUnverifiedTrial !== true ||
    (allowedSet !== undefined && !allowedSet.has(slot.candidateId)) ||
    frame.activeAttemptId !== undefined ||
    slots.some((s) => s.status === 'in-flight')
  ) {
    return {
      ok: false,
      kind: 'pause-intervention',
      reason: 'candidate-ineligible',
      message: `Candidate '${candidateId}' is not eligible for Try now.`
    };
  }
  if (frame.monitoringExpiresAt !== undefined && frame.monitoringExpiresAt <= nowWallMs) {
    return {
      ok: false,
      kind: 'pause-monitoring-expired',
      reason: 'monitoring-window-expired',
      message: 'Candidate monitoring window has expired.'
    };
  }
  if (
    root.dispatchedAttempts >= root.rootBudget.maxPhaseAttempts ||
    (frame.maxDispatches !== undefined && frame.dispatchedCount >= frame.maxDispatches)
  ) {
    return {
      ok: false,
      kind: 'fail-exhausted',
      reason: 'block-attempt-cap-exhausted',
      message: 'Attempt dispatch budget is exhausted.'
    };
  }
  const readiness = input.evaluateSlotReadiness(ledger, slot);
  const obsId = slot.observationIds?.[0] ?? slot.quotaIds?.[0];
  const obs = obsId !== undefined ? lookupRecord(ledger.quotaObservations, obsId) : undefined;
  const notBefore = Math.max(slot.nextEligibleAt ?? 0, obs?.notBefore ?? 0);
  if (notBefore > nowWallMs) {
    return {
      ok: false,
      kind: 'pause-intervention',
      reason: 'not-before',
      message: 'Candidate notBefore floor has not elapsed.'
    };
  }
  if (readiness.topUpRequired) {
    return {
      ok: false,
      kind: 'pause-intervention',
      reason: 'credit-top-up-required',
      message: 'Candidate requires credit top-up before dispatch.'
    };
  }
  if (!readiness.ready && !input.bypassReadiness) {
    return {
      ok: false,
      kind: 'pause-intervention',
      reason: 'candidate-ineligible',
      message: 'Candidate is not ready.'
    };
  }
  return {
    ok: true,
    candidate: slot,
    attemptOrdinal: slot.dispatchedAttempts + 1,
    ...(frame.selectedCandidateId !== undefined &&
    frame.selectedCandidateId !== slot.candidateId
      ? { switchedFromCandidateId: frame.selectedCandidateId }
      : {})
  };
}
