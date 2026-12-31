/**
 * FR-R5-F31 (SPEC-09, D8, D1, D4, D5; WF-09, WF-19; AC-10, AC-11, AC-14, AC-26, AC-29) —
 * Shared legal workflow/candidate control command service for editor and headless parity.
 *
 * Responsibilities:
 * - Validate version-1 `ControlCommandEnvelope` payloads before any effect.
 * - Correlate `commandId` with canonical payload digest (`<= 256` receipts per root
 *   plus monotonic `receiptHighWaterGeneration` protection against evicted replay).
 * - Enforce `expectedGeneration`, ownership fence, workspace trust, and legal-state matrix
 *   across `check-now`, `try-now`, `select-candidate`, `set-policy`,
 *   `set-allowed-candidates`, `renew-monitoring`, `pause`, `resume`, and `cancel`.
 * - Redirect generic `retry-phase` on block-owned leaves through this authority.
 *
 * Zero `vscode` imports.
 */

import { createHash } from 'node:crypto';
import { isQuotaObservationFreshReady } from '../../contracts/backend-availability';
import {
  executionFencesEqual,
  MAX_CONTROL_COMMAND_RECEIPTS_PER_ROOT,
  type ControlClockPort,
  type ControlCommandReceiptRecord,
  type ControlFrame,
  type ControlFrameStatus,
  type ControlLedger,
  type ControlPolicyOverrideRecord,
  type ExecutionFence,
  type RootControlState
} from '../../contracts/control-ledger';
import {
  CONTROL_ACTION_KINDS,
  CONTROL_COMMAND_VERSION,
  validateControlCommandEnvelope,
  type ControlAction,
  type ControlActionKind,
  type ControlCandidateProjection,
  type ControlCommandAcknowledgement,
  type ControlCommandEnvelope,
  type ControlCommandRefusalReason,
  type ControlLegalActionEntry,
  type ControlProjection
} from '../../contracts/sidebar-ipc/workflow-run';
import { MAX_ROOT_CONTROL_DISPATCHES } from '../../contracts/workflow-controls';
import {
  PAUSED_FRAME_STATES,
  checkNowTargets,
  evaluateControlActionLegality,
  isCandidateSlotRetired,
  quotaKeyOfSlot,
  type CandidateCostEstimateFn,
  type ControlActionLegalityDecision,
  type EvaluateControlActionLegalityInput
} from './control-command-legality';
import { tryReplayLegacyRetryPhase } from './control-command-replay';
import { fromObservationRecord } from '../backend-availability-service';
import { ControlLedgerStore, lookupRecord } from './control-ledger-store';
import { notificationsInOrder } from './control-notification-service';
import type { ControlWakeupPlanner } from './control-wakeup-planner';
import { serializeOnWorkflowQueue } from './queue-serialization';
import type { QuotaPermitArbiter } from './quota-permit-arbiter';
import type { TryNowDispatcher } from './candidate-block-types';
import {
  computePermitWaitPosition,
  findUncertainPermitsForRoot,
  isPermitUncertain,
  projectUncertainPermitsForRoot,
  verifyUncertainPermitsStopped,
  type VerifyAttemptProcessStoppedFn
} from './uncertain-permit-recovery';

export {
  evaluateControlActionLegality,
  type CandidateCostEstimateFn,
  type ControlActionLegalityDecision,
  type EvaluateControlActionLegalityInput
};

const DEFAULT_RENEW_MONITORING_SAMPLE_MS = 60_000;

const DEFAULT_CLOCK: ControlClockPort = {
  nowWallMs: () => Date.now(),
  nowMonotonicMs: () => Math.floor(performance.now()),
  hostEpoch: 'default-epoch'
};

function teardownActiveAttemptInLedger(
  attemptsById: RootControlState['attemptsById'],
  permits: ControlLedger['permits'],
  activeAttemptId: string | undefined,
  nowWallMs: number
): {
  readonly attemptsById: RootControlState['attemptsById'];
  readonly permits: ControlLedger['permits'];
  readonly releasedReservedMicrousd: number;
  readonly releasedPermitCount: number;
} {
  if (activeAttemptId === undefined) {
    return { attemptsById, permits, releasedReservedMicrousd: 0, releasedPermitCount: 0 };
  }
  let nextAttemptsById = attemptsById;
  let releasedReservedMicrousd = 0;
  const activeAttempt = lookupRecord(attemptsById, activeAttemptId);
  if (activeAttempt !== undefined && activeAttempt.stage !== 'settled') {
    releasedReservedMicrousd = activeAttempt.reservedMicrousd;
    nextAttemptsById = Object.freeze({
      ...attemptsById,
      [activeAttempt.attemptId]: Object.freeze({
        ...activeAttempt,
        stage: 'settled',
        terminalStatus: 'canceled',
        settledAt: nowWallMs
      })
    });
  }
  const releasedPermits = { ...permits };
  let releasedPermitCount = 0;
  for (const [pid, permit] of Object.entries(releasedPermits)) {
    if (
      permit.attemptId === activeAttemptId &&
      permit.status !== 'released' &&
      permit.state !== 'released' &&
      !isPermitUncertain(permit)
    ) {
      releasedPermits[pid] = Object.freeze({
        ...permit,
        status: 'released',
        state: 'released',
        releasedAt: nowWallMs
      });
      releasedPermitCount += 1;
    }
  }
  return {
    attemptsById: nextAttemptsById,
    permits: Object.freeze(releasedPermits),
    releasedReservedMicrousd,
    releasedPermitCount
  };
}

export function computeControlCommandDigest(envelope: ControlCommandEnvelope): string {
  const canonical = JSON.stringify({
    version: envelope.version,
    rootRunId: envelope.rootRunId,
    queueId: envelope.queueId,
    invocationId: envelope.invocationId,
    expectedGeneration: envelope.expectedGeneration,
    action: envelope.action
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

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

export interface ControlCommandServiceDeps {
  readonly ledgerStore: ControlLedgerStore;
  readonly clock?: ControlClockPort | undefined;
  readonly isTrusted?: (() => boolean) | undefined;
  readonly verifyFence?: ((root: RootControlState) => boolean | Promise<boolean>) | undefined;
  readonly sanitize?: ((value: string) => string) | undefined;
  readonly onTeardownActiveAttempt?:
    | ((input: {
        readonly rootRunId: string;
        readonly invocationId: string;
        readonly attemptId: string;
        readonly reason: 'pause' | 'cancel';
      }) => Promise<void> | void)
    | undefined;
  readonly onCheckNow?:
    | ((input: {
        readonly rootRunId: string;
        readonly invocationId: string;
        readonly candidateIds: readonly string[];
      }) => Promise<void> | void)
    | undefined;
  readonly onDispatchTryNow?: TryNowDispatcher | undefined;
  readonly verifyAttemptProcessStopped?: VerifyAttemptProcessStoppedFn | undefined;
  readonly onPermitReleased?: ((queueId: string) => Promise<void> | void) | undefined;
  readonly wakeupPlanner?: ControlWakeupPlanner | undefined;
  readonly permitArbiter?: QuotaPermitArbiter | undefined;
  readonly estimateCandidateCost?: CandidateCostEstimateFn | undefined;
  readonly readLiveHostCapMicrousd?: (() => number | undefined) | undefined;
}

export interface ControlCommandRuntimeHooks {
  readonly onTeardownActiveAttempt?: ControlCommandServiceDeps['onTeardownActiveAttempt'];
  readonly onDispatchTryNow?: TryNowDispatcher | undefined;
  readonly verifyAttemptProcessStopped?: VerifyAttemptProcessStoppedFn | undefined;
  readonly onPermitReleased?: ((queueId: string) => Promise<void> | void) | undefined;
  readonly estimateCandidateCost?: CandidateCostEstimateFn | undefined;
  readonly liveHostCapMicrousd?: number | undefined;
  /** True when the caller already holds `serializeOnWorkflowQueue(queueId)` to avoid re-entrant deadlock. */
  readonly alreadySerializedOnQueue?: boolean | undefined;
}

export class ControlCommandService {
  private readonly clock: ControlClockPort;

  constructor(private readonly deps: ControlCommandServiceDeps) {
    this.clock = deps.clock ?? DEFAULT_CLOCK;
  }

  private serializeOnQueue<T>(queueId: string, fn: () => Promise<T>): Promise<T> {
    return serializeOnWorkflowQueue(queueId, fn);
  }

  public async executeControlCommand(
    rawInput: unknown,
    runtimeHooks?: ControlCommandRuntimeHooks
  ): Promise<ControlCommandAcknowledgement> {
    const validated = validateControlCommandEnvelope(rawInput);
    if (!validated.ok) {
      return Object.freeze({
        version: CONTROL_COMMAND_VERSION,
        commandId: validated.commandId ?? '00000000-0000-0000-0000-000000000000',
        outcome: 'refused',
        generation: 0,
        reason: validated.reason
      });
    }

    const envelope = validated.envelope;
    return this.serializeOnQueue(envelope.queueId, () =>
      this.executeValidatedLocked(envelope, runtimeHooks)
    );
  }

  /**
   * Redirect a generic `retry-phase` command targeting a candidate-block invocation
   * through the shared candidate control authority so it cannot spawn separately
   * or restore exhausted counters.
   */
  public async redirectLegacyRetryPhase(
    input: {
      readonly commandId: string;
      readonly rootRunId: string;
      readonly queueId: string;
      readonly invocationId: string;
      readonly candidateId?: string | undefined;
      readonly expectedGeneration?: number | undefined;
    },
    runtimeHooks?: ControlCommandRuntimeHooks
  ): Promise<ControlCommandAcknowledgement> {
    const runLocked = (): Promise<ControlCommandAcknowledgement> => {
      const replayed = tryReplayLegacyRetryPhase({
        input,
        ledgerStore: this.deps.ledgerStore,
        findFrame: (r, invId) => this.findFrame(r, invId),
        computeDigest: computeControlCommandDigest,
        buildProjection: (r, f, ledger) => {
          let trusted = true;
          if (this.deps.isTrusted !== undefined) {
            try { trusted = this.deps.isTrusted() === true; } catch { trusted = false; }
          }
          return buildControlProjection({
            root: r, frame: f, ledger, nowWallMs: this.clock.nowWallMs(),
            currentHostEpoch: this.clock.hostEpoch ?? 'default-epoch', isTrusted: trusted, sanitize: this.deps.sanitize,
            hasTryNowDispatcher: Boolean(runtimeHooks?.onDispatchTryNow ?? this.deps.onDispatchTryNow),
            estimateCandidateCost: runtimeHooks?.estimateCandidateCost ?? this.deps.estimateCandidateCost,
            liveHostCapMicrousd: runtimeHooks?.liveHostCapMicrousd ?? this.deps.readLiveHostCapMicrousd?.()
          });
        }
      });
      if (replayed !== null) return Promise.resolve(replayed);

      const root = this.deps.ledgerStore.getRoot(input.rootRunId);
      const frame = root !== null ? this.findFrame(root, input.invocationId) : undefined;
      const currentGen =
        input.expectedGeneration ??
        frame?.frameGeneration ??
        root?.fence.rootGeneration ??
        0;
      const targetCandidateId =
        input.candidateId ??
        frame?.selectedCandidateId ??
        frame?.candidateSlots?.[0]?.candidateId ??
        'default';

      // If the frame is paused/intervention/monitoring-expired, redirect to 'resume';
      // otherwise redirect to 'try-now' so it must pass all candidate/block/root budget & trial gates.
      const action: ControlAction =
        frame !== undefined && PAUSED_FRAME_STATES.has(frame.status)
          ? { kind: 'resume' }
          : { kind: 'try-now', candidateId: targetCandidateId };

      return this.executeValidatedLocked(
        {
          version: 1,
          commandId: input.commandId,
          rootRunId: input.rootRunId,
          queueId: input.queueId,
          invocationId: input.invocationId,
          expectedGeneration: currentGen,
          action
        },
        runtimeHooks
      );
    };
    return runtimeHooks?.alreadySerializedOnQueue === true
      ? runLocked()
      : this.serializeOnQueue(input.queueId, runLocked);
  }

  public hasCandidateFrame(rootRunId: string, invocationId: string): boolean {
    const root = this.deps.ledgerStore.getRoot(rootRunId);
    if (root === null) return false;
    const frame = this.findFrame(root, invocationId);
    return frame !== undefined && frame.kind === 'candidate-block';
  }

  private findFrame(
    root: RootControlState,
    invocationId: string
  ): ControlFrame | undefined {
    const direct = lookupRecord(root.framesByKey, invocationId);
    if (direct !== undefined) return direct;
    return Object.values(root.framesByKey).find(
      (f) => f.invocationId === invocationId
    );
  }

  private async executeValidatedLocked(
    envelope: ControlCommandEnvelope,
    runtimeHooks?: ControlCommandRuntimeHooks
  ): Promise<ControlCommandAcknowledgement> {
    const nowWallMs = this.clock.nowWallMs();
    const nowMonoMs = this.clock.nowMonotonicMs();
    const hostEpoch = this.clock.hostEpoch ?? 'default-epoch';
    const payloadDigest = computeControlCommandDigest(envelope);
    const tryNowDispatcher = runtimeHooks?.onDispatchTryNow ?? this.deps.onDispatchTryNow;
    const hasTryNowDispatcher = tryNowDispatcher !== undefined;
    const estimateCandidateCost =
      runtimeHooks?.estimateCandidateCost ?? this.deps.estimateCandidateCost;
    const liveHostCapMicrousd =
      runtimeHooks?.liveHostCapMicrousd ?? this.deps.readLiveHostCapMicrousd?.();

    let trusted = true;
    if (this.deps.isTrusted !== undefined) {
      try {
        trusted = this.deps.isTrusted() === true;
      } catch {
        trusted = false;
      }
    }

    const readRes = this.deps.ledgerStore.read();
    if (!readRes.ok) {
      return Object.freeze({
        version: CONTROL_COMMAND_VERSION,
        commandId: envelope.commandId,
        outcome: 'refused',
        generation: envelope.expectedGeneration,
        reason:
          readRes.code === 'unsupported-control-ledger-version'
            ? 'unsupported-control-version'
            : 'invalid-command'
      });
    }

    const initialRoot = lookupRecord(readRes.ledger.roots, envelope.rootRunId);
    if (initialRoot === undefined || initialRoot.queueId !== envelope.queueId) {
      return Object.freeze({
        version: CONTROL_COMMAND_VERSION,
        commandId: envelope.commandId,
        outcome: 'refused',
        generation: 0,
        reason: trusted ? 'unknown-target' : 'trust-denied'
      });
    }

    const initialFrame = this.findFrame(initialRoot, envelope.invocationId);
    if (initialFrame === undefined) {
      return Object.freeze({
        version: CONTROL_COMMAND_VERSION,
        commandId: envelope.commandId,
        outcome: 'refused',
        generation: initialRoot.fence.rootGeneration,
        reason: trusted ? 'unknown-target' : 'trust-denied'
      });
    }

    const currentGeneration =
      initialFrame.frameGeneration ?? initialRoot.fence.rootGeneration;
    const refuseWithProjection = (
      reason: ControlCommandRefusalReason,
      isTrustedForProjection: boolean
    ): ControlCommandAcknowledgement =>
      Object.freeze({
        version: CONTROL_COMMAND_VERSION,
        commandId: envelope.commandId,
        outcome: 'refused',
        generation: currentGeneration,
        reason,
        projection: buildControlProjection({
          root: initialRoot,
          frame: initialFrame,
          ledger: readRes.ledger,
          nowWallMs,
          currentHostEpoch: hostEpoch,
          isTrusted: isTrustedForProjection,
          sanitize: this.deps.sanitize,
          hasTryNowDispatcher,
          estimateCandidateCost,
          liveHostCapMicrousd
        })
      });

    // 1. Check command receipt deduplication BEFORE generation check so identical retries
    //    return their original persisted acknowledgement.
    const existingReceipt = (initialRoot.commandReceipts ?? []).find(
      (r) => r.commandId === envelope.commandId
    );
    if (existingReceipt !== undefined) {
      if (existingReceipt.payloadDigest !== payloadDigest) {
        return refuseWithProjection('invalid-command', trusted);
      }
      const projection = buildControlProjection({
        root: initialRoot,
        frame: initialFrame,
        ledger: readRes.ledger,
        nowWallMs,
        currentHostEpoch: hostEpoch,
        isTrusted: trusted,
        sanitize: this.deps.sanitize,
        hasTryNowDispatcher,
        estimateCandidateCost,
        liveHostCapMicrousd
      });
      return Object.freeze({
        version: CONTROL_COMMAND_VERSION,
        commandId: envelope.commandId,
        outcome: existingReceipt.acknowledgement.outcome,
        generation: existingReceipt.acknowledgement.generation,
        ...(existingReceipt.acknowledgement.reason !== undefined
          ? {
              reason: existingReceipt.acknowledgement
                .reason as ControlCommandRefusalReason
            }
          : {}),
        projection
      });
    }

    // 2. Check workspace trust
    if (!trusted) {
      return refuseWithProjection('trust-denied', false);
    }

    // 3. Check generation high-water mark, expectedGeneration, and ownership fence
    const fenceValid =
      this.deps.verifyFence === undefined ? true : (await this.deps.verifyFence(initialRoot)) === true;
    if (
      !fenceValid ||
      (initialRoot.receiptHighWaterGeneration !== undefined &&
        envelope.expectedGeneration <= initialRoot.receiptHighWaterGeneration) ||
      envelope.expectedGeneration !== currentGeneration
    ) {
      return refuseWithProjection('stale-generation', true);
    }

    // 4. Evaluate action legality against current state, candidates, deadlines, and budgets
    const legality = evaluateControlActionLegality({
      root: initialRoot,
      frame: initialFrame,
      ledger: readRes.ledger,
      action: envelope.action,
      nowWallMs,
      isTrusted: true,
      hasTryNowDispatcher,
      estimateCandidateCost,
      liveHostCapMicrousd
    });
    if (!legality.allowed) {
      return refuseWithProjection(legality.reason, true);
    }

    // 4b. Feature 350 (H32) — route `try-now` through the atomic admission + dispatch seam.
    if (envelope.action.kind === 'try-now') {
      if (tryNowDispatcher === undefined) {
        return refuseWithProjection('candidate-ineligible', true);
      }
      const nextGeneration = currentGeneration + 1;
      const commandReceipt: ControlCommandReceiptRecord = Object.freeze({
        commandId: envelope.commandId,
        payloadDigest,
        invocationId: initialFrame.invocationId,
        generation: nextGeneration,
        acceptedAt: nowWallMs,
        acknowledgement: Object.freeze({
          version: CONTROL_COMMAND_VERSION,
          commandId: envelope.commandId,
          outcome: 'accepted' as const,
          generation: nextGeneration
        })
      });
      return tryNowDispatcher({
        envelope,
        root: initialRoot,
        frame: initialFrame,
        candidateId: envelope.action.candidateId,
        nextGeneration,
        commandReceipt,
        nowWallMs,
        hostEpoch,
        buildProjection: (r, f) => {
          const latest = this.deps.ledgerStore.read();
          if (!latest.ok) return undefined;
          return buildControlProjection({
            root: r,
            frame: f,
            ledger: latest.ledger,
            nowWallMs,
            currentHostEpoch: hostEpoch,
            isTrusted: true,
            sanitize: this.deps.sanitize,
            hasTryNowDispatcher,
            estimateCandidateCost,
            liveHostCapMicrousd
          });
        }
      });
    }

    // 4c. Feature 351 (S03 — L187 Gap 2): verify target process(es) are stopped BEFORE
    // releasing any held-uncertain permit (fail-closed with 'uncertain-effect' if alive).
    if (envelope.action.kind === 'release-uncertain-permit') {
      const targetPermitId = envelope.action.permitId;
      const allUncertain = findUncertainPermitsForRoot(readRes.ledger, initialRoot.ledgerRunId);
      const targets =
        targetPermitId !== undefined
          ? allUncertain.filter((p) => p.permitId === targetPermitId)
          : allUncertain;
      const stoppedOk = await verifyUncertainPermitsStopped({
        ledger: readRes.ledger,
        rootRunId: initialRoot.ledgerRunId,
        targetPermits: targets,
        verifyAttemptProcessStopped:
          runtimeHooks?.verifyAttemptProcessStopped ?? this.deps.verifyAttemptProcessStopped
      });
      if (!stoppedOk) {
        return refuseWithProjection('uncertain-effect', true);
      }
    }

    // 5. Commit accepted command mutation, generation advance, and receipt in one ledger write
    // BEFORE invoking process teardown (Round 10 H38): a stale-generation command never kills a
    // newer process, and any settlement raced by teardown observes the committed paused/canceled state.
    const activeAttemptId = initialFrame.activeAttemptId;
    const nextGeneration = currentGeneration + 1;
    const mutated = await this.deps.ledgerStore.mutate<{
      readonly ack: ControlCommandAcknowledgement;
      readonly checkCandidateIds?: readonly string[];
      readonly releasedPermitCount?: number;
    }>({ targetRootId: envelope.rootRunId, expectedFence: initialRoot.fence }, ({ ledger }) => {
      const root = lookupRecord(ledger.roots, envelope.rootRunId);
      const frame = root !== undefined ? this.findFrame(root, envelope.invocationId) : undefined;
      if (root === undefined || frame === undefined) {
        return { commit: false, code: 'control-ledger-corrupt', message: 'Target root or frame disappeared before commit.' };
      }
      const liveGen = frame.frameGeneration ?? root.fence.rootGeneration;
      if (
        !executionFencesEqual(root.fence, initialRoot.fence) ||
        liveGen !== currentGeneration ||
        (root.commandReceipts ?? []).some((r) => r.commandId === envelope.commandId) ||
        !evaluateControlActionLegality({ root, frame, ledger, action: envelope.action, nowWallMs, isTrusted: true }).allowed
      ) {
        return { commit: false, code: 'stale-execution-fence', message: 'Target root or frame changed concurrently before commit.' };
      }

      const slots = frame.candidateSlots ?? [];
      let nextFrame: ControlFrame = {
        ...frame,
        frameGeneration: nextGeneration,
        updatedAt: nowWallMs
      };
      let nextRootStatus = root.status;
      let nextRootPauseCause = root.pauseCause;
      let nextAttemptsById = root.attemptsById;
      let nextPermits = ledger.permits;
      let nextChecks = ledger.checks;
      let nextObservations = ledger.quotaObservations;
      let releasedReservedMicrousd = 0;
      let releasedPermitCount = 0;
      let checkCandidateIds: readonly string[] | undefined;

      const appendOverride = (
        override: Omit<ControlPolicyOverrideRecord, 'commandId' | 'generation' | 'appliedAt'>
      ): readonly ControlPolicyOverrideRecord[] =>
        Object.freeze([
          ...(frame.policyOverrides ?? []),
          Object.freeze({
            commandId: envelope.commandId,
            generation: nextGeneration,
            appliedAt: nowWallMs,
            ...override
          })
        ]);

      switch (envelope.action.kind) {
        case 'select-candidate': {
          nextFrame = Object.freeze({
            ...nextFrame,
            selectedCandidateId: envelope.action.candidateId,
            manualSelectionCandidateId: envelope.action.candidateId,
            policyOverrides: appendOverride({
              manualSelectionCandidateId: envelope.action.candidateId
            })
          });
          break;
        }
        case 'set-policy': {
          nextFrame = Object.freeze({
            ...nextFrame,
            selectionPolicy: envelope.action.availabilityPolicy,
            policyOverrides: appendOverride({
              availabilityPolicy: envelope.action.availabilityPolicy
            })
          });
          break;
        }
        case 'set-allowed-candidates': {
          const allowed = Object.freeze([...envelope.action.candidateIds]);
          const currentManual = frame.manualSelectionCandidateId;
          const keepManual =
            currentManual !== undefined &&
            allowed.includes(currentManual);
          const { manualSelectionCandidateId: _prevManual, ...restFrame } = nextFrame;
          nextFrame = Object.freeze({
            ...restFrame,
            ...(keepManual ? { manualSelectionCandidateId: currentManual } : {}),
            allowedCandidateIds: allowed,
            policyOverrides: appendOverride({
              allowedCandidateIds: allowed
            })
          });
          break;
        }
        case 'renew-monitoring': {
          nextFrame = Object.freeze({
            ...nextFrame,
            monitoringStartedAt: frame.monitoringStartedAt ?? nowWallMs,
            monitoringExpiresAt: nowWallMs + envelope.action.durationMs,
            monitoringRenewals: (frame.monitoringRenewals ?? 0) + 1,
            lastClockWallMs: nowWallMs,
            lastClockMonotonicMs: nowMonoMs,
            lastClockHostEpoch: hostEpoch,
            policyOverrides: appendOverride({
              monitoringDurationMs: envelope.action.durationMs
            })
          });
          break;
        }
        case 'check-now': {
          const allowedSet =
            frame.allowedCandidateIds !== undefined
              ? new Set(frame.allowedCandidateIds)
              : undefined;
          const resolved = checkNowTargets(slots, allowedSet, envelope.action.candidateId);
          const targetSlots = resolved.kind === 'targets' ? resolved.slots : [];
          checkCandidateIds = Object.freeze(targetSlots.map((s) => s.candidateId));
          const updatedChecks = { ...nextChecks };
          const updatedObservations = { ...nextObservations };
          for (const slot of targetSlots) {
            const obsId = quotaKeyOfSlot(slot);
            if (obsId === undefined) continue;
            const alreadyInFlight = Object.values(updatedChecks).some(
              (c) =>
                (c.stage === 'pending' || c.stage === 'started') &&
                (c.observationId === obsId || c.quotaKey === obsId)
            );
            if (!alreadyInFlight) {
              const checkId = `chk:${envelope.commandId}:${slot.candidateId}`;
              updatedChecks[checkId] = Object.freeze({
                checkId,
                quotaKey: obsId,
                observationId: obsId,
                backend: slot.backend,
                sponsorLedgerRunId: root.ledgerRunId,
                sponsorRootRunId: root.ledgerRunId,
                generation: nextGeneration,
                startedAt: nowWallMs,
                deadlineAt: nowWallMs + 10_000,
                stage: 'settled' as const,
                completedAt: nowWallMs,
                status: 'completed' as const
              });
              const prevObs = lookupRecord(updatedObservations, obsId);
              if (prevObs !== undefined) {
                updatedObservations[obsId] = Object.freeze({
                  ...prevObs,
                  checkAttempts: prevObs.checkAttempts + 1,
                  lastCheckStartedAt: nowWallMs
                });
              }
            }
          }
          nextChecks = Object.freeze(updatedChecks);
          nextObservations = Object.freeze(updatedObservations);
          nextFrame = Object.freeze(nextFrame);
          break;
        }
        case 'try-now': {
          // Unreachable: `try-now` returns early at Step 4b above (Feature 350 / S02).
          break;
        }
        case 'pause': {
          const tornDown = teardownActiveAttemptInLedger(
            root.attemptsById,
            nextPermits,
            frame.activeAttemptId,
            nowWallMs
          );
          nextAttemptsById = tornDown.attemptsById;
          nextPermits = tornDown.permits;
          releasedReservedMicrousd = tornDown.releasedReservedMicrousd;
          releasedPermitCount = tornDown.releasedPermitCount;
          const resetSlots = frame.candidateSlots?.map((s) =>
            s.status === 'in-flight' ? Object.freeze({ ...s, status: 'eligible' as const }) : s
          );
          const { activeAttemptId: _clearedActive, ...restFrame } = nextFrame;
          nextFrame = Object.freeze({
            ...restFrame,
            ...(resetSlots !== undefined ? { candidateSlots: Object.freeze(resetSlots) } : {}),
            status: 'paused',
            pauseCause: 'operator-pause',
            waitStateReleasedSlot: true
          });
          nextRootStatus = 'paused';
          nextRootPauseCause = 'operator-pause';
          break;
        }
        case 'resume': {
          const { pauseCause: _clearedPause, ...restFrame } = nextFrame;
          const resumedStatus: ControlFrameStatus =
            frame.status === 'monitoring-expired' ? 'waiting-availability' : 'selecting';
          nextFrame = Object.freeze({
            ...restFrame,
            status: resumedStatus,
            lastClockWallMs: nowWallMs,
            lastClockMonotonicMs: nowMonoMs,
            lastClockHostEpoch: hostEpoch
          });
          nextRootStatus = 'in-flight';
          nextRootPauseCause = undefined;
          break;
        }
        case 'cancel': {
          const tornDown = teardownActiveAttemptInLedger(
            root.attemptsById,
            nextPermits,
            frame.activeAttemptId,
            nowWallMs
          );
          nextAttemptsById = tornDown.attemptsById;
          nextPermits = tornDown.permits;
          releasedReservedMicrousd = tornDown.releasedReservedMicrousd;
          releasedPermitCount = tornDown.releasedPermitCount;
          const {
            activeAttemptId: _clearedActive,
            manualSelectionCandidateId: _clearedManual,
            ...restFrame
          } = nextFrame;
          nextFrame = Object.freeze({
            ...restFrame,
            status: 'canceled',
            completedAt: nowWallMs,
            waitStateReleasedSlot: true
          });
          nextRootStatus = 'canceled';
          break;
        }
        case 'release-uncertain-permit': {
          const updatedPermits = { ...nextPermits };
          const targetPermitId = envelope.action.permitId;
          for (const [pid, permit] of Object.entries(updatedPermits)) {
            if (
              (permit.rootRunId ?? permit.ledgerRunId) === root.ledgerRunId &&
              permit.status !== 'released' &&
              permit.state !== 'released' &&
              isPermitUncertain(permit) &&
              (targetPermitId === undefined || pid === targetPermitId)
            ) {
              updatedPermits[pid] = Object.freeze({
                ...permit,
                status: 'released',
                state: 'released',
                releasedAt: nowWallMs
              });
              releasedPermitCount += 1;
            }
          }
          nextPermits = Object.freeze(updatedPermits);
          const remainingUncertain = Object.values(updatedPermits).some(
            (p) =>
              (p.rootRunId ?? p.ledgerRunId) === root.ledgerRunId &&
              p.status !== 'released' &&
              p.state !== 'released' &&
              isPermitUncertain(p)
          );
          if (
            !remainingUncertain &&
            (frame.pauseCause === 'recovery-uncertain-effect' ||
              frame.pauseCause === 'uncertain-effect')
          ) {
            const { pauseCause: _clearedUncertain, ...restFrame } = nextFrame;
            const isTerminal =
              frame.status === 'completed' ||
              frame.status === 'failed' ||
              frame.status === 'canceled';
            nextFrame = Object.freeze({
              ...restFrame,
              ...(!isTerminal && frame.status === 'intervention-required'
                ? { status: 'paused' as const, pauseCause: 'operator-pause' }
                : {})
            });
            if (
              nextRootPauseCause === 'recovery-uncertain-effect' ||
              nextRootPauseCause === 'uncertain-effect'
            ) {
              nextRootPauseCause = isTerminal ? undefined : 'operator-pause';
            }
          } else {
            nextFrame = Object.freeze(nextFrame);
          }
          break;
        }
        default: {
          const unhandled: never = envelope.action;
          void unhandled;
          break;
        }
      }

      const newReceipt: ControlCommandReceiptRecord = Object.freeze({
        commandId: envelope.commandId,
        payloadDigest,
        invocationId: frame.invocationId,
        generation: nextGeneration,
        acceptedAt: nowWallMs,
        acknowledgement: Object.freeze({
          version: CONTROL_COMMAND_VERSION,
          commandId: envelope.commandId,
          outcome: 'accepted' as const,
          generation: nextGeneration
        })
      });

      let receipts = [...(root.commandReceipts ?? []), newReceipt];
      let highWater = root.receiptHighWaterGeneration;
      if (receipts.length > MAX_CONTROL_COMMAND_RECEIPTS_PER_ROOT) {
        const overflow = receipts.length - MAX_CONTROL_COMMAND_RECEIPTS_PER_ROOT;
        const evicted = receipts.slice(0, overflow);
        receipts = receipts.slice(overflow);
        for (const ev of evicted) {
          highWater =
            highWater !== undefined
              ? Math.max(highWater, ev.generation)
              : ev.generation;
        }
      }

      const nextFence: ExecutionFence = Object.freeze({
        ...root.fence,
        rootGeneration: Math.max(root.fence.rootGeneration, nextGeneration)
      });

      const { pauseCause: _oldPauseCause, ...restRoot } = root;
      const nextReserved = Math.max(0, root.reservedMicrousd - releasedReservedMicrousd);
      const nextUsageRollup =
        root.usageRollup !== undefined && releasedReservedMicrousd > 0
          ? Object.freeze({
              ...root.usageRollup,
              reservedMicrousd: Math.max(
                0,
                root.usageRollup.reservedMicrousd - releasedReservedMicrousd
              )
            })
          : root.usageRollup;
      const nextRoot: RootControlState = Object.freeze({
        ...restRoot,
        status: nextRootStatus,
        reservedMicrousd: nextReserved,
        ...(nextUsageRollup !== undefined ? { usageRollup: nextUsageRollup } : {}),
        ...(nextRootPauseCause !== undefined ? { pauseCause: nextRootPauseCause } : {}),
        ...(nextRootStatus === 'canceled'
          ? { linkState: 'terminal' as const, completedAt: nowWallMs }
          : {}),
        fence: nextFence,
        attemptsById: nextAttemptsById,
        framesByKey: Object.freeze({
          ...root.framesByKey,
          [frame.frameKey]: nextFrame
        }),
        commandReceipts: Object.freeze(receipts),
        ...(highWater !== undefined ? { receiptHighWaterGeneration: highWater } : {}),
        updatedAt: nowWallMs
      });

      const nextLedger: ControlLedger = Object.freeze({
        ...ledger,
        roots: Object.freeze({
          ...ledger.roots,
          [envelope.rootRunId]: nextRoot
        }),
        quotaObservations: nextObservations,
        permits: nextPermits,
        checks: nextChecks
      });

      const projection = buildControlProjection({
        root: nextRoot,
        frame: nextFrame,
        ledger: nextLedger,
        nowWallMs,
        currentHostEpoch: hostEpoch,
        isTrusted: true,
        sanitize: this.deps.sanitize,
        hasTryNowDispatcher,
        estimateCandidateCost,
        liveHostCapMicrousd
      });

      const ack: ControlCommandAcknowledgement = Object.freeze({
        version: CONTROL_COMMAND_VERSION,
        commandId: envelope.commandId,
        outcome: 'accepted',
        generation: nextGeneration,
        projection
      });

      return {
        commit: true,
        plan: {
          nextLedger,
          targetRootId: envelope.rootRunId,
          expectedFence: initialRoot.fence,
          allowSettlementReserve:
            envelope.action.kind === 'pause' ||
            envelope.action.kind === 'cancel' ||
            envelope.action.kind === 'release-uncertain-permit',
          result: {
            ack,
            ...(checkCandidateIds !== undefined ? { checkCandidateIds } : {}),
            ...(releasedPermitCount > 0 ? { releasedPermitCount } : {})
          }
        }
      };
    });

    if (!mutated.ok) {
      return Object.freeze({
        version: CONTROL_COMMAND_VERSION,
        commandId: envelope.commandId,
        outcome: 'refused',
        generation: currentGeneration,
        reason: 'stale-generation'
      });
    }

    if (envelope.action.kind === 'pause' || envelope.action.kind === 'cancel') {
      this.deps.wakeupPlanner?.disarmFrame(
        envelope.rootRunId,
        initialFrame.frameKey,
        envelope.action.kind === 'cancel'
      );
      await this.deps.permitArbiter?.setWaiterPaused({
        rootRunId: envelope.rootRunId,
        invocationId: initialFrame.invocationId,
        paused: true,
        generation: nextGeneration
      });
    } else if (envelope.action.kind === 'resume') {
      await this.deps.permitArbiter?.setWaiterPaused({
        rootRunId: envelope.rootRunId,
        invocationId: initialFrame.invocationId,
        paused: false,
        generation: nextGeneration
      });
    }

    if (
      (envelope.action.kind === 'pause' || envelope.action.kind === 'cancel') &&
      activeAttemptId !== undefined
    ) {
      const teardownHook =
        runtimeHooks?.onTeardownActiveAttempt ?? this.deps.onTeardownActiveAttempt;
      await teardownHook?.({
        rootRunId: envelope.rootRunId,
        invocationId: initialFrame.invocationId,
        attemptId: activeAttemptId,
        reason: envelope.action.kind
      });
    }

    if ((mutated.result.releasedPermitCount ?? 0) > 0) {
      const onReleased = runtimeHooks?.onPermitReleased ?? this.deps.onPermitReleased;
      await onReleased?.(initialRoot.queueId);
    }

    if (
      envelope.action.kind === 'check-now' &&
      mutated.result.checkCandidateIds !== undefined
    ) {
      await this.deps.onCheckNow?.({
        rootRunId: envelope.rootRunId,
        invocationId: envelope.invocationId,
        candidateIds: mutated.result.checkCandidateIds
      });
    }

    return mutated.result.ack;
  }
}
