/**
 * Feature 351 (`FR-R10-08` `S03`) — Pure coordinator helpers factored out of
 * `candidate-block-coordinator.ts` so that module stays well below the 1,000-line
 * `source-loc-budget` ceiling. Zero `vscode` imports.
 */

import type { ControlFrame } from '../../contracts/control-ledger';
import type { DecisionFieldValue } from '../../contracts/decision-results';
import type { ResolvedPortValue } from '../../contracts/run-request';
import {
  DEFAULT_CANDIDATE_INITIAL_DELAY_MS,
  DEFAULT_CANDIDATE_MAX_DELAY_MS,
  DEFAULT_CANDIDATE_RETRY_MULTIPLIER,
  type CandidateBlockControl,
  type ResolvedCandidateSpec
} from '../../contracts/workflow-controls';
import type { WorkflowNodeTerminalStatus } from '../../contracts/workflow-definitions';
import {
  pauseInvocationControlMarkers,
  upsertInvocationFrame,
  type ConnectedWorkflowRun,
  type WorkflowInvocationFrame,
  type WorkflowPauseCause
} from '../../state/connected-workflow-run';
import type {
  CandidateBlockExecutorLedgerPort,
  SettleCandidateAttemptInput
} from './candidate-block-types';

export interface CandidateSettlementExtras {
  readonly outcomeOverride?: SettleCandidateAttemptInput['outcome'] | undefined;
  readonly resetsAtMs?: number | null | undefined;
  readonly topUpRequired?: boolean | undefined;
  readonly usageRecord?: SettleCandidateAttemptInput['usageRecord'] | undefined;
}

export function computeCandidateRetryDelayMs(
  spec: ResolvedCandidateSpec | undefined,
  attemptOrdinal: number
): number {
  const initial = spec?.retry.initialDelayMs ?? DEFAULT_CANDIDATE_INITIAL_DELAY_MS;
  const multiplier = spec?.retry.multiplier ?? DEFAULT_CANDIDATE_RETRY_MULTIPLIER;
  const maxDelay = spec?.retry.maxDelayMs ?? DEFAULT_CANDIDATE_MAX_DELAY_MS;
  const raw = Math.round(initial * Math.pow(multiplier, Math.max(0, attemptOrdinal - 1)));
  return Math.min(maxDelay, Math.max(0, raw));
}

export function classifyCandidateSettlementOutcome(input: {
  readonly status: WorkflowNodeTerminalStatus;
  readonly failureCode?: string | undefined;
  readonly verdict?: 'pass' | 'fail' | null | undefined;
  readonly extras?: CandidateSettlementExtras | undefined;
}): SettleCandidateAttemptInput['outcome'] {
  if (input.extras?.outcomeOverride !== undefined) {
    return input.extras.outcomeOverride;
  }
  if (input.status === 'completed' && input.verdict !== 'fail') {
    return 'succeeded';
  }
  if (input.status === 'canceled') {
    return 'canceled';
  }
  const code = (input.failureCode ?? '').toLowerCase();
  if (code.includes('uncertain') || code.includes('recovery-uncertain-effect')) {
    return 'uncertain-effect';
  }
  if (
    code.startsWith('typed-result-') ||
    code.includes('invalid-output') ||
    code.includes('missing-required-output')
  ) {
    return 'invalid-output';
  }
  if (
    code.includes('rate-limit') ||
    code.includes('availability') ||
    code.includes('credit') ||
    code.includes('quota') ||
    code.includes('cooldown') ||
    code.includes('unavailable') ||
    input.extras?.topUpRequired === true ||
    input.extras?.resetsAtMs !== undefined
  ) {
    return 'retryable-availability';
  }
  if (
    code.includes('permanent') ||
    code.includes('auth') ||
    code.includes('denied') ||
    code.includes('uncontained') ||
    code.includes('fatal') ||
    code.includes('ineligible')
  ) {
    return 'permanent-failure';
  }
  return 'retryable-transient';
}

export function mapPauseCauseForFrame(raw: string): WorkflowPauseCause {
  if (raw === 'credit-top-up-required' || raw === 'rate-limit' || raw === 'out-of-credits') {
    return 'credit-exhausted';
  }
  if (raw === 'spend-limit-reached' || raw === 'spend-unverifiable' || raw === 'spend-bound-exceeded') {
    return 'spend-bound-exceeded';
  }
  if (raw === 'recovery-uncertain-effect' || raw === 'uncertain-effect') {
    return 'recovery-uncertain-effect';
  }
  return 'operator-pause';
}

export function pauseRunForCandidateBlock(
  run: ConnectedWorkflowRun,
  frame: WorkflowInvocationFrame,
  pauseCause: string,
  pausedAt: number
): ConnectedWorkflowRun {
  const mappedCause = mapPauseCauseForFrame(pauseCause);
  const pausedFrame: WorkflowInvocationFrame = {
    ...frame,
    status: 'paused',
    controlMarkers: pauseInvocationControlMarkers(frame.controlMarkers, pausedAt, mappedCause)
  };
  let nextRun = upsertInvocationFrame(run, pausedFrame);
  let cursor = pausedFrame;
  while (cursor.parentInvocationId !== null) {
    const parent = nextRun.invocations?.[cursor.parentInvocationId];
    if (parent === undefined) break;
    const pausedParent: WorkflowInvocationFrame = {
      ...parent,
      status: 'paused',
      controlMarkers: pauseInvocationControlMarkers(parent.controlMarkers, pausedAt, mappedCause)
    };
    nextRun = upsertInvocationFrame(nextRun, pausedParent);
    cursor = pausedParent;
  }
  return nextRun;
}

export function findCandidateIdForNode(
  control: CandidateBlockControl,
  nodeId: string
): string | undefined {
  return control.candidates.find((c) => c.nodeId === nodeId)?.candidateId;
}

export function extractValidatedOutputStrings(
  declaredOutputs?: Readonly<Record<string, ResolvedPortValue>>
): Readonly<Record<string, string>> | undefined {
  if (declaredOutputs === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [key, port] of Object.entries(declaredOutputs)) {
    if (typeof port.value === 'string') out[key] = port.value;
  }
  return Object.keys(out).length > 0 ? Object.freeze(out) : undefined;
}

export function findCandidateBlockRecoveryState(input: {
  readonly executor: CandidateBlockExecutorLedgerPort;
  readonly run: ConnectedWorkflowRun;
  readonly frame: WorkflowInvocationFrame;
}):
  | { readonly kind: 'none' }
  | {
      readonly kind: 'return-already-committed';
      readonly winningCandidateId: string;
      readonly winningAttemptId: string;
      readonly decisionResults?: Readonly<Record<string, DecisionFieldValue>> | undefined;
    }
  | { readonly kind: 'needs-step'; readonly ledgerFrame: ControlFrame }
  | { readonly kind: 'needs-wakeup-reconcile'; readonly ledgerFrame: ControlFrame } {
  const rootRunId = input.run.controlState?.ledgerRunId ?? input.run.connectedRunId;
  const root = input.executor.getLedgerStore().getRoot(rootRunId);
  const ledgerFrame = root?.framesByKey[input.frame.invocationId];
  if (ledgerFrame === undefined || ledgerFrame.kind !== 'candidate-block') {
    return { kind: 'none' };
  }
  if (
    ledgerFrame.returnCommitId !== undefined &&
    ledgerFrame.winningCandidateId !== undefined &&
    ledgerFrame.winningAttemptId !== undefined
  ) {
    return {
      kind: 'return-already-committed',
      winningCandidateId: ledgerFrame.winningCandidateId,
      winningAttemptId: ledgerFrame.winningAttemptId,
      decisionResults: ledgerFrame.decisionResults
    };
  }
  const hasInFlightSlot =
    ledgerFrame.candidateSlots?.some((slot) => slot.status === 'in-flight') === true;
  if (!hasInFlightSlot && (ledgerFrame.status === 'selecting' || ledgerFrame.status === 'retry-delayed')) {
    return { kind: 'needs-step', ledgerFrame };
  }
  if (
    !hasInFlightSlot &&
    (ledgerFrame.status === 'waiting-availability' || ledgerFrame.status === 'waiting-permit')
  ) {
    return { kind: 'needs-wakeup-reconcile', ledgerFrame };
  }
  return { kind: 'none' };
}
