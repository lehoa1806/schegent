// R2-24 — Pure phase-log selection, tail-failure classification, in-flight identity
// projection, and Live Mode persistence helpers extracted from `phase-log-store.svelte.ts`.

import type {
  PhaseLogDisplayEntry,
  PhaseLogTailStartResult,
  VerboseDiagnosticsBanner
} from '../../../src/services/phase-log/types';
import type { WithRefusalText } from './phase-log-ipc';
import { getWebviewState, setWebviewState } from './vscode-api';
import { OUTCOME_NOT_YET_KNOWN_TEXT } from './boundary-refusal-text';

export type PhaseLogSelectionDraft = {
  readonly queueId: string | null;
  readonly taskId: string | null;
  readonly pipelineId: string | null;
  readonly phaseId: string | null;
  readonly iterationN: number | null;
};

export interface JumpToCurrentSnapshot {
  readonly queue: {
    readonly inFlight: {
      readonly id: string;
      readonly queueId?: string;
      readonly currentPipelineId?: string | null;
      readonly currentPhase: string | null;
    } | null;
  };
}

export const IDLE_SELECTION: PhaseLogSelectionDraft = Object.freeze({
  queueId: null,
  taskId: null,
  pipelineId: null,
  phaseId: null,
  iterationN: null
});

export const IDLE_FRAGMENT = Object.freeze({
  selection: IDLE_SELECTION,
  tailSessionId: null,
  entries: Object.freeze([]) as readonly PhaseLogDisplayEntry[],
  iterations: Object.freeze([]) as readonly number[],
  verboseDiagnosticsState: null as VerboseDiagnosticsBanner | null,
  isInFlight: false,
  skippedLines: 0,
  truncatedCount: 0,
  loading: false,
  errorReason: null as string | null
});

/**
 * BUG-002 (FR-028a) — what the pane says when the host refuses a selection as
 * `unknown-tuple`. Neither of `readPhaseLog`'s ack paths gives that reason
 * refusal text, since it is the phase-log module's own reason and not a gate
 * refusal, so without this sentence the read fallback showed the bare code.
 */
export const UNKNOWN_TUPLE_TEXT =
  'This selection does not match a Task or Phase the host knows. Choose again.';

/**
 * FR-R5-F18 (T18.2) — classify whether a failed `startTail` result is a
 * transient start race (`not-in-flight` or `internal-error` without a router
 * gate refusal sentence) that may be retried once on a subsequent snapshot, vs
 * a permanent refusal (`unknown-tuple`, `permission-denied`, or workspace trust
 * refusal) that must not auto-retry on duplicate snapshots.
 */
export function isTransientTailFailure(
  res: WithRefusalText<PhaseLogTailStartResult>
): boolean {
  if (res.outcome === 'success') return false;
  if (
    res.refusalText !== undefined &&
    res.refusalText !== OUTCOME_NOT_YET_KNOWN_TEXT
  ) {
    return false;
  }
  return res.reason === 'not-in-flight' || res.reason === 'internal-error';
}

/**
 * Project the in-flight identity tuple onto a stable string. Returns
 * `null` when there is no in-flight task. Missing fields fall through
 * to empty-string components so distinct missing-field combinations
 * produce distinct tuples.
 */
export function projectInFlightIdentity(
  snapshot: JumpToCurrentSnapshot | null
): string | null {
  const inFlight = snapshot?.queue?.inFlight ?? null;
  if (inFlight === null) return null;
  const queueId = inFlight.queueId ?? 'default';
  const taskId = inFlight.id;
  const pipelineId = inFlight.currentPipelineId ?? '';
  const phaseId = inFlight.currentPhase ?? '';
  return `${queueId}|${taskId}|${pipelineId}|${phaseId}`;
}

interface PersistedWebviewState {
  readonly isLiveMode?: boolean;
}

export function readInitialLiveMode(): boolean {
  const persisted = getWebviewState<PersistedWebviewState>();
  if (persisted && typeof persisted.isLiveMode === 'boolean') {
    return persisted.isLiveMode;
  }
  return true;
}

export function persistLiveMode(next: boolean): void {
  const prior = getWebviewState<Record<string, unknown>>();
  const merged: Record<string, unknown> = {
    ...(prior ?? {}),
    isLiveMode: next
  };
  setWebviewState(merged);
}
