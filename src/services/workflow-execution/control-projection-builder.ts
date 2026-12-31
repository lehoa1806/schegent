/**
 * R-23 — Extracted control-frame projection builder from `control-command-service.ts`.
 * Builds bounded, sanitized `ControlProjection` snapshots (candidates, legal actions,
 * spend enforcement quality, durable notices, and uncertain permits).
 *
 * Zero `vscode` imports.
 */

import { isQuotaObservationFreshReady } from '../../contracts/backend-availability';
import type {
  ControlFrame,
  ControlLedger,
  RootControlState
} from '../../contracts/control-ledger';
import {
  CONTROL_ACTION_KINDS,
  type ControlAction,
  type ControlActionKind,
  type ControlCandidateProjection,
  type ControlLegalActionEntry,
  type ControlProjection
} from '../../contracts/sidebar-ipc/workflow-run';
import { MAX_ROOT_CONTROL_DISPATCHES } from '../../contracts/workflow-controls';
import { fromObservationRecord } from '../backend-availability-service';
import {
  evaluateControlActionLegality,
  isCandidateSlotRetired,
  quotaKeyOfSlot,
  type CandidateCostEstimateFn
} from './control-command-legality';
import { lookupRecord } from './control-ledger-store';
import { notificationsInOrder } from './control-notification-service';
import {
  computePermitWaitPosition,
  projectUncertainPermitsForRoot
} from './uncertain-permit-recovery';

const DEFAULT_RENEW_MONITORING_SAMPLE_MS = 60_000;

function sanitizeProjectionText(value: string, sanitize?: (s: string) => string): string {
  const cleaned = sanitize !== undefined ? sanitize(value) : value;
  return cleaned
    .replace(/<[a-z!/][^>]*>/gi, '')
    .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\)[^\s"']+/g, '[redacted-path]')
    .slice(0, 256);
}

export interface BuildControlProjectionOptions {
  readonly root: RootControlState;
  readonly frame: ControlFrame;
  readonly ledger: ControlLedger;
  readonly nowWallMs: number;
  readonly currentHostEpoch?: string | undefined;
  readonly isTrusted?: boolean | undefined;
  readonly sanitize?: ((value: string) => string) | undefined;
  readonly recoveryCoverage?: 'complete' | 'partial' | 'unavailable' | undefined;
  readonly effectCertainty?: 'safe' | 'uncertain' | 'unknown' | undefined;
  readonly policyObservations?:
    | readonly Readonly<Record<string, string | number | boolean>>[]
    | undefined;
  readonly evidenceRefs?: readonly string[] | undefined;
  readonly hasTryNowDispatcher?: boolean | undefined;
  readonly estimateCandidateCost?: CandidateCostEstimateFn | undefined;
  readonly liveHostCapMicrousd?: number | undefined;
}

export type BuildControlProjectionInput = BuildControlProjectionOptions;

export function buildControlProjection(options: BuildControlProjectionOptions): ControlProjection {
  const { root, frame, ledger, nowWallMs } = options;
  const hostEpoch = options.currentHostEpoch ?? 'default-epoch';
  const generation = frame.frameGeneration ?? root.fence.rootGeneration;
  const slots = frame.candidateSlots ?? [];
  const allowedIds =
    frame.allowedCandidateIds ??
    slots.map((s) => s.candidateId);
  const allowedSet = new Set(allowedIds);

  const candidates: ControlCandidateProjection[] = slots.map((slot, idx) => {
    const retired = isCandidateSlotRetired(slot);
    const policyExcluded = !allowedSet.has(slot.candidateId);
    const obsId = quotaKeyOfSlot(slot);
    const obs = obsId !== undefined ? lookupRecord(ledger.quotaObservations, obsId) : undefined;
    const isTopUp = obs?.status === 'top-up-required';
    const eligibility: 'eligible' | 'intervention' | 'retired' = retired
      ? 'retired'
      : isTopUp
        ? 'intervention'
        : 'eligible';
    const fresh =
      obs !== undefined &&
      isQuotaObservationFreshReady(fromObservationRecord(obs), nowWallMs, hostEpoch);
    const notBeforeCandidate =
      slot.nextEligibleAt !== undefined && obs?.notBefore !== undefined
        ? Math.max(slot.nextEligibleAt, obs.notBefore)
        : slot.nextEligibleAt ?? obs?.notBefore;

    const tryNowEval = evaluateControlActionLegality({
      root,
      frame,
      ledger,
      action: { kind: 'try-now', candidateId: slot.candidateId },
      nowWallMs,
      isTrusted: options.isTrusted,
      hasTryNowDispatcher: options.hasTryNowDispatcher,
      estimateCandidateCost: options.estimateCandidateCost,
      liveHostCapMicrousd: options.liveHostCapMicrousd
    });

    const quotaIdentity =
      slot.quotaIds !== undefined && slot.quotaIds.length > 0
        ? slot.quotaIds.join(', ')
        : undefined;
    const permitWaitPosition = computePermitWaitPosition(
      ledger,
      root.ledgerRunId,
      frame.invocationId,
      slot.quotaIds
    );

    return Object.freeze({
      candidateId: slot.candidateId,
      nodeId: slot.nodeId,
      backend: slot.backend,
      priority: slot.priority,
      authoredOrder: slot.authoredOrder ?? idx,
      attemptsUsed: slot.dispatchedAttempts,
      maxAttempts: slot.maxAttempts,
      eligibility,
      ...(slot.retirementReason === 'attempts-exhausted' ||
      slot.retirementReason === 'permanent-failure'
        ? { retirementReason: slot.retirementReason }
        : {}),
      policyExcluded,
      ...(obs?.status !== undefined ? { availabilityStatus: obs.status } : {}),
      ...(obs?.source !== undefined ? { availabilitySource: obs.source } : {}),
      ...(obs !== undefined ? { fresh } : {}),
      ...(obs?.resetAt !== undefined ? { resetAt: obs.resetAt } : {}),
      ...(obs?.nextCheckAt !== undefined ? { nextCheckAt: obs.nextCheckAt } : {}),
      ...(notBeforeCandidate !== undefined ? { notBefore: notBeforeCandidate } : {}),
      ...(quotaIdentity !== undefined ? { quotaIdentity } : {}),
      ...(permitWaitPosition !== undefined ? { permitWaitPosition } : {}),
      allowUnverifiedTrial: slot.allowUnverifiedTrial === true,
      tryNowAllowed: tryNowEval.allowed,
      ...(!tryNowEval.allowed ? { tryNowRefusalReason: tryNowEval.reason } : {})
    });
  });

  const defaultCandidateId =
    frame.selectedCandidateId ??
    slots.find((s) => !isCandidateSlotRetired(s) && allowedSet.has(s.candidateId))?.candidateId ??
    slots.at(0)?.candidateId ??
    'default';

  const legalActions: ControlLegalActionEntry[] = CONTROL_ACTION_KINDS.map(
    (kind: ControlActionKind): ControlLegalActionEntry => {
      let sampleAction: ControlAction;
      switch (kind) {
        case 'check-now':
          sampleAction =
            defaultCandidateId !== 'default'
              ? { kind: 'check-now', candidateId: defaultCandidateId }
              : { kind: 'check-now' };
          break;
        case 'try-now':
          sampleAction = { kind: 'try-now', candidateId: defaultCandidateId };
          break;
        case 'select-candidate':
          sampleAction = { kind: 'select-candidate', candidateId: defaultCandidateId };
          break;
        case 'set-policy':
          sampleAction = {
            kind: 'set-policy',
            availabilityPolicy: frame.selectionPolicy ?? 'first-ready'
          };
          break;
        case 'set-allowed-candidates':
          sampleAction = {
            kind: 'set-allowed-candidates',
            candidateIds: allowedIds.length > 0 ? allowedIds : [defaultCandidateId]
          };
          break;
        case 'renew-monitoring':
          sampleAction = { kind: 'renew-monitoring', durationMs: DEFAULT_RENEW_MONITORING_SAMPLE_MS };
          break;
        case 'pause':
        case 'resume':
        case 'cancel':
          sampleAction = { kind };
          break;
        case 'release-uncertain-permit':
          sampleAction = { kind: 'release-uncertain-permit', confirmedProcessStopped: true };
          break;
      }

      const evalRes = evaluateControlActionLegality({
        root,
        frame,
        ledger,
        action: sampleAction,
        nowWallMs,
        isTrusted: options.isTrusted,
        hasTryNowDispatcher: options.hasTryNowDispatcher,
        estimateCandidateCost: options.estimateCandidateCost,
        liveHostCapMicrousd: options.liveHostCapMicrousd
      });
      return Object.freeze({
        kind,
        allowed: evalRes.allowed,
        ...(!evalRes.allowed ? { reason: evalRes.reason } : {})
      });
    }
  );

  const strictMaxMicrousd =
    root.rootBudget.strictUsdBudget?.limitMicrousd ?? root.rootBudget.maxMicrousd;
  const spendMode: 'count-only' | 'strict-usd' =
    root.rootBudget.budgetMode === 'strict-usd' || strictMaxMicrousd !== undefined
      ? 'strict-usd'
      : 'count-only';
  const rollup = root.usageRollup;
  const spendEnforcementQuality: 'verified' | 'estimated' | 'unavailable' | 'count-only' =
    spendMode === 'count-only'
      ? 'count-only'
      : rollup === undefined || rollup.unpricedAttemptCount > 0 || (root.uncertainSpendCount ?? 0) > 0
        ? 'unavailable'
        : rollup.estimatedMicrousd > 0
          ? 'estimated'
          : 'verified';

  const maxDispatches = frame.maxDispatches ?? 40;
  const rootMaxDispatches =
    root.rootBudget.maxPhaseAttempts > 0
      ? Math.min(root.rootBudget.maxPhaseAttempts, MAX_ROOT_CONTROL_DISPATCHES)
      : MAX_ROOT_CONTROL_DISPATCHES;

  const evidenceRefs = Object.freeze(
    (options.evidenceRefs ?? []).map((ref) => sanitizeProjectionText(ref, options.sanitize))
  );
  const durableNotices = notificationsInOrder(root)
    .filter((notice) => notice.invocationId === frame.invocationId)
    .map((notice) =>
      sanitizeProjectionText(notice.summary ?? notice.reason, options.sanitize)
    );
  const uncertainPermits = projectUncertainPermitsForRoot(ledger, root.ledgerRunId);

  return Object.freeze({
    version: 1,
    rootRunId: root.ledgerRunId,
    queueId: root.queueId,
    invocationId: frame.invocationId,
    workflowId: frame.workflowId,
    ...(frame.nodeId !== undefined ? { nodeId: frame.nodeId } : {}),
    generation,
    frameKind: frame.kind,
    state: frame.status,
    ...(frame.selectionPolicy !== undefined
      ? { availabilityPolicy: frame.selectionPolicy }
      : {}),
    ...(frame.selectedCandidateId !== undefined
      ? { selectedCandidateId: frame.selectedCandidateId }
      : {}),
    ...(frame.manualSelectionCandidateId !== undefined
      ? { manualSelectionCandidateId: frame.manualSelectionCandidateId }
      : {}),
    ...(slots.length > 0
      ? {
          allowedCandidateIds: Object.freeze([...allowedIds]),
          candidates: Object.freeze(candidates)
        }
      : {}),
    attemptsUsed: frame.dispatchedCount,
    maxDispatches,
    rootDispatchesUsed: root.dispatchedAttempts,
    rootMaxDispatches,
    ...(frame.monitoringStartedAt !== undefined
      ? { monitoringStartedAt: frame.monitoringStartedAt }
      : {}),
    ...(frame.monitoringExpiresAt !== undefined
      ? { monitoringExpiresAt: frame.monitoringExpiresAt }
      : {}),
    ...(frame.monitoringRenewals !== undefined
      ? { monitoringRenewals: frame.monitoringRenewals }
      : {}),
    ...(frame.winningAttemptId !== undefined
      ? { resultStatus: 'done', resultReason: 'completed' }
      : frame.failureCode !== undefined
        ? {
            resultStatus: 'failed',
            resultReason: sanitizeProjectionText(frame.failureCode, options.sanitize)
          }
        : {}),
    ...(options.recoveryCoverage !== undefined
      ? { recoveryCoverage: options.recoveryCoverage }
      : {}),
    ...(options.effectCertainty !== undefined
      ? { effectCertainty: options.effectCertainty }
      : {}),
    spendMode,
    spendEnforcementQuality,
    ...(rollup !== undefined
      ? {
          verifiedMicrousd: rollup.verifiedMicrousd,
          estimatedMicrousd: rollup.estimatedMicrousd,
          unpricedAttemptCount: rollup.unpricedAttemptCount
        }
      : {}),
    ...(strictMaxMicrousd !== undefined ? { maxMicrousd: strictMaxMicrousd } : {}),
    ...(durableNotices.length > 0
      ? { durableNotices: Object.freeze(durableNotices) }
      : {}),
    ...(options.policyObservations !== undefined
      ? { policyObservations: Object.freeze([...options.policyObservations]) }
      : {}),
    ...(uncertainPermits.length > 0 ? { uncertainPermits } : {}),
    legalActions: Object.freeze(legalActions),
    evidenceRefs
  });
}
