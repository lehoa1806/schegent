/**
 * Feature 351 (`FR-R10-08` `S03`) — Pure deterministic `CandidateBlockFrame`
 * reducer and monitoring-window evaluator, factored out of
 * `candidate-block-executor.ts` so the executor stays well below its
 * `source-loc-budget` ceiling. Zero `vscode` imports.
 */

import {
  CLOCK_DISCONTINUITY_THRESHOLD_MS,
  DEFAULT_MONITORING_WINDOW_MS
} from '../../contracts/backend-availability';
import type {
  CandidateRuntimeSlot,
  ControlFrame,
  RootControlState
} from '../../contracts/control-ledger';
import type { CandidateSelectionPolicy } from '../../contracts/workflow-controls';

export const MONITORING_WINDOW_DURATION_MS = DEFAULT_MONITORING_WINDOW_MS;

export type CandidateReducerAction =
  | {
      readonly kind: 'noop-active';
      readonly status: 'executing' | 'retry-delayed' | 'completed';
      readonly activeCandidateId?: string | undefined;
      readonly activeAttemptId?: string | undefined;
    }
  | {
      readonly kind: 'dispatch-candidate';
      readonly candidate: CandidateRuntimeSlot;
      readonly attemptOrdinal: number;
      readonly switchedFromCandidateId?: string | undefined;
    }
  | {
      readonly kind: 'wait-backoff';
      readonly candidate: CandidateRuntimeSlot;
      readonly nextEligibleAt: number;
    }
  | {
      readonly kind: 'wait-availability';
      readonly candidateIds: readonly string[];
      readonly nextCheckAt?: number | undefined;
      readonly monitoringExpiresAt: number;
    }
  | {
      readonly kind: 'wait-permit';
      readonly candidate: CandidateRuntimeSlot;
      readonly reason: string;
      readonly waiterId?: string | undefined;
      readonly quotaIds: readonly string[];
    }
  | {
      readonly kind: 'pause-intervention';
      readonly pauseCause: string;
      readonly candidateId?: string | undefined;
    }
  | {
      readonly kind: 'pause-monitoring-expired';
      readonly pauseCause: 'monitoring-window-expired' | 'clock-trust-lost';
    }
  | {
      readonly kind: 'fail-exhausted';
      readonly failureCode:
        | 'all-candidates-exhausted'
        | 'block-attempt-cap-exhausted'
        | 'root-attempt-cap-exhausted';
    };

export function evaluateMonitoringWindow(input: {
  readonly window: {
    readonly startedAt: number;
    readonly expiresAt: number;
    readonly renewalsUsed: number;
    readonly lastWallMs: number;
    readonly lastMonotonicMs: number;
    readonly hostEpoch: string;
  };
  readonly nowWallMs: number;
  readonly nowMonotonicMs: number;
  readonly currentHostEpoch: string;
}): {
  readonly expired: boolean;
  readonly reason?: 'window-elapsed' | 'clock-anomaly' | undefined;
} {
  if (input.nowWallMs >= input.window.expiresAt) {
    return { expired: true, reason: 'window-elapsed' };
  }
  if (input.currentHostEpoch === input.window.hostEpoch) {
    const wallDelta = input.nowWallMs - input.window.lastWallMs;
    const monoDelta = input.nowMonotonicMs - input.window.lastMonotonicMs;
    if (
      wallDelta < -CLOCK_DISCONTINUITY_THRESHOLD_MS ||
      Math.abs(wallDelta - monoDelta) > CLOCK_DISCONTINUITY_THRESHOLD_MS * 12
    ) {
      if (input.window.startedAt + Math.max(0, monoDelta) >= input.window.expiresAt) {
        return { expired: true, reason: 'clock-anomaly' };
      }
    }
  }
  return { expired: false };
}

export function sortCandidateSlots(
  slots: readonly CandidateRuntimeSlot[]
): readonly CandidateRuntimeSlot[] {
  return [...slots].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    const orderA = a.authoredOrder ?? 0;
    const orderB = b.authoredOrder ?? 0;
    if (orderA !== orderB) return orderA - orderB;
    return a.candidateId.localeCompare(b.candidateId);
  });
}

export function isCandidateRetired(slot: CandidateRuntimeSlot): boolean {
  return (
    slot.status === 'exhausted' ||
    slot.status === 'failed' ||
    slot.status === 'disabled' ||
    slot.dispatchedAttempts >= slot.maxAttempts
  );
}

/**
 * Pure deterministic reducer computing the next `CandidateReducerAction` for a
 * `CandidateBlockFrame`.
 */
export function selectNextCandidateAction(input: {
  readonly root: RootControlState;
  readonly frame: ControlFrame;
  readonly nowWallMs: number;
  readonly nowMonotonicMs: number;
  readonly hostEpoch: string;
  readonly isSlotReady: (slot: CandidateRuntimeSlot) => {
    readonly ready: boolean;
    readonly topUpRequired: boolean;
    readonly nextCheckAt?: number | undefined;
  };
}): CandidateReducerAction {
  const { root, frame, nowWallMs, nowMonotonicMs, hostEpoch } = input;

  if (frame.status === 'completed' || frame.returnCommitId !== undefined) {
    return {
      kind: 'noop-active',
      status: 'completed',
      activeCandidateId: frame.winningCandidateId,
      activeAttemptId: frame.winningAttemptId
    };
  }

  if (frame.status === 'executing' && frame.activeAttemptId !== undefined) {
    return {
      kind: 'noop-active',
      status: 'executing',
      activeCandidateId: frame.selectedCandidateId,
      activeAttemptId: frame.activeAttemptId
    };
  }

  const orderedSlots = sortCandidateSlots(frame.candidateSlots ?? []);
  const inFlightSlot = orderedSlots.find((s) => s.status === 'in-flight');
  if (inFlightSlot !== undefined) {
    return {
      kind: 'noop-active',
      status: 'executing',
      activeCandidateId: inFlightSlot.candidateId,
      activeAttemptId: frame.activeAttemptId ?? inFlightSlot.lastAttemptId
    };
  }

  const backoffSlot = orderedSlots.find(
    (s) =>
      s.status === 'waiting-backoff' &&
      s.nextEligibleAt !== undefined &&
      s.nextEligibleAt > nowWallMs
  );
  if (backoffSlot !== undefined && backoffSlot.nextEligibleAt !== undefined) {
    return {
      kind: 'wait-backoff',
      candidate: backoffSlot,
      nextEligibleAt: backoffSlot.nextEligibleAt
    };
  }

  if (root.dispatchedAttempts >= root.rootBudget.maxPhaseAttempts) {
    return { kind: 'fail-exhausted', failureCode: 'root-attempt-cap-exhausted' };
  }
  if (frame.maxDispatches !== undefined && frame.dispatchedCount >= frame.maxDispatches) {
    return { kind: 'fail-exhausted', failureCode: 'block-attempt-cap-exhausted' };
  }

  const allowedSet =
    frame.allowedCandidateIds !== undefined ? new Set(frame.allowedCandidateIds) : undefined;
  const nonRetired = orderedSlots.filter(
    (s) => !isCandidateRetired(s) && (allowedSet === undefined || allowedSet.has(s.candidateId))
  );
  if (nonRetired.length === 0) {
    return { kind: 'fail-exhausted', failureCode: 'all-candidates-exhausted' };
  }

  if (frame.monitoringStartedAt !== undefined && frame.monitoringExpiresAt !== undefined) {
    const monCheck = evaluateMonitoringWindow({
      window: {
        startedAt: frame.monitoringStartedAt,
        expiresAt: frame.monitoringExpiresAt,
        renewalsUsed: frame.monitoringRenewals ?? 0,
        lastWallMs: frame.lastClockWallMs ?? frame.monitoringStartedAt,
        lastMonotonicMs: frame.lastClockMonotonicMs ?? 0,
        hostEpoch: frame.lastClockHostEpoch ?? hostEpoch
      },
      nowWallMs,
      nowMonotonicMs,
      currentHostEpoch: hostEpoch
    });
    if (monCheck.expired) {
      return {
        kind: 'pause-monitoring-expired',
        pauseCause:
          monCheck.reason === 'clock-anomaly' ? 'clock-trust-lost' : 'monitoring-window-expired'
      };
    }
  }

  if (frame.manualSelectionCandidateId !== undefined) {
    const manualTarget = nonRetired.find((s) => s.candidateId === frame.manualSelectionCandidateId);
    if (manualTarget !== undefined) {
      if (manualTarget.nextEligibleAt !== undefined && manualTarget.nextEligibleAt > nowWallMs) {
        return {
          kind: 'wait-backoff',
          candidate: manualTarget,
          nextEligibleAt: manualTarget.nextEligibleAt
        };
      }
      const readiness = input.isSlotReady(manualTarget);
      if (readiness.topUpRequired) {
        return {
          kind: 'pause-intervention',
          pauseCause: 'credit-top-up-required',
          candidateId: manualTarget.candidateId
        };
      }
      if (readiness.ready) {
        const prevSelected = frame.selectedCandidateId;
        return {
          kind: 'dispatch-candidate',
          candidate: manualTarget,
          attemptOrdinal: manualTarget.dispatchedAttempts + 1,
          ...(prevSelected !== undefined && prevSelected !== manualTarget.candidateId
            ? { switchedFromCandidateId: prevSelected }
            : {})
        };
      }
      return {
        kind: 'wait-availability',
        candidateIds: Object.freeze([manualTarget.candidateId]),
        ...(readiness.nextCheckAt !== undefined ? { nextCheckAt: readiness.nextCheckAt } : {}),
        monitoringExpiresAt: frame.monitoringExpiresAt ?? nowWallMs + MONITORING_WINDOW_DURATION_MS
      };
    }
  }

  const policy: CandidateSelectionPolicy = frame.selectionPolicy ?? 'first-ready';

  if (policy === 'wait-for-selected') {
    const target =
      (frame.selectedCandidateId !== undefined
        ? nonRetired.find((s) => s.candidateId === frame.selectedCandidateId)
        : undefined) ?? nonRetired.at(0);
    if (target === undefined) {
      return { kind: 'fail-exhausted', failureCode: 'all-candidates-exhausted' };
    }
    const readiness = input.isSlotReady(target);
    if (readiness.topUpRequired) {
      return {
        kind: 'pause-intervention',
        pauseCause: 'credit-top-up-required',
        candidateId: target.candidateId
      };
    }
    if (
      readiness.ready &&
      (target.nextEligibleAt === undefined || target.nextEligibleAt <= nowWallMs)
    ) {
      const prevSelected = frame.selectedCandidateId;
      return {
        kind: 'dispatch-candidate',
        candidate: target,
        attemptOrdinal: target.dispatchedAttempts + 1,
        ...(prevSelected !== undefined && prevSelected !== target.candidateId
          ? { switchedFromCandidateId: prevSelected }
          : {})
      };
    }
    return {
      kind: 'wait-availability',
      candidateIds: Object.freeze([target.candidateId]),
      ...(readiness.nextCheckAt !== undefined ? { nextCheckAt: readiness.nextCheckAt } : {}),
      monitoringExpiresAt: frame.monitoringExpiresAt ?? nowWallMs + MONITORING_WINDOW_DURATION_MS
    };
  }

  if (policy === 'stop-on-unavailability') {
    const target =
      (frame.selectedCandidateId !== undefined
        ? nonRetired.find((s) => s.candidateId === frame.selectedCandidateId)
        : undefined) ?? nonRetired.at(0);
    if (target === undefined) {
      return { kind: 'fail-exhausted', failureCode: 'all-candidates-exhausted' };
    }
    const readiness = input.isSlotReady(target);
    if (!readiness.ready || readiness.topUpRequired) {
      return {
        kind: 'pause-intervention',
        pauseCause: readiness.topUpRequired
          ? 'credit-top-up-required'
          : 'candidate-unavailable-stop-policy',
        candidateId: target.candidateId
      };
    }
    const prevSelected = frame.selectedCandidateId;
    return {
      kind: 'dispatch-candidate',
      candidate: target,
      attemptOrdinal: target.dispatchedAttempts + 1,
      ...(prevSelected !== undefined && prevSelected !== target.candidateId
        ? { switchedFromCandidateId: prevSelected }
        : {})
    };
  }

  let earliestNextCheckAt: number | undefined;
  let allRequireTopUp = true;
  const waitingIds: string[] = [];

  for (const slot of nonRetired) {
    if (slot.nextEligibleAt !== undefined && slot.nextEligibleAt > nowWallMs) {
      waitingIds.push(slot.candidateId);
      allRequireTopUp = false;
      earliestNextCheckAt =
        earliestNextCheckAt !== undefined
          ? Math.min(earliestNextCheckAt, slot.nextEligibleAt)
          : slot.nextEligibleAt;
      continue;
    }

    const readiness = input.isSlotReady(slot);
    if (readiness.ready && !readiness.topUpRequired) {
      const firstNonRetired = nonRetired.at(0);
      const prevSelected =
        frame.selectedCandidateId ??
        (slot !== firstNonRetired ? firstNonRetired?.candidateId : undefined);
      return {
        kind: 'dispatch-candidate',
        candidate: slot,
        attemptOrdinal: slot.dispatchedAttempts + 1,
        ...(prevSelected !== undefined && prevSelected !== slot.candidateId
          ? { switchedFromCandidateId: prevSelected }
          : {})
      };
    }

    waitingIds.push(slot.candidateId);
    if (!readiness.topUpRequired) {
      allRequireTopUp = false;
    }
    if (readiness.nextCheckAt !== undefined) {
      earliestNextCheckAt =
        earliestNextCheckAt !== undefined
          ? Math.min(earliestNextCheckAt, readiness.nextCheckAt)
          : readiness.nextCheckAt;
    }
  }

  if (allRequireTopUp && waitingIds.length > 0) {
    return {
      kind: 'pause-intervention',
      pauseCause: 'credit-top-up-required',
      candidateId: waitingIds[0]
    };
  }

  return {
    kind: 'wait-availability',
    candidateIds: Object.freeze(waitingIds),
    ...(earliestNextCheckAt !== undefined ? { nextCheckAt: earliestNextCheckAt } : {}),
    monitoringExpiresAt: frame.monitoringExpiresAt ?? nowWallMs + MONITORING_WINDOW_DURATION_MS
  };
}
