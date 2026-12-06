// 239 BUG-003 (FR-006, FR-008, SC-012) — Carries `updateRun` refusal metadata
// out of `WorkflowController.persistTransition` without mutating cached/frozen
// `WorkflowRun` snapshots or changing their serialized JSON shape.

import { errorMessage } from '../lib/errors';
import { canceledRunPatch, type WorkflowRun } from '../state/workflow-run';
import { isRunRaceRefusal, type WorkspaceStateStore } from '../state/workspace-state';
import { isOwnershipRefusal, type TerminalTransitionCoordinator } from './terminal-transition-coordinator';
export { isOwnershipRefusal };

export type TerminalRefusalReason =
  | 'ownership-lost'
  | 'fence-superseded'
  | 'stale-run-id'
  | 'run-status-precondition';

const refusedReasons = new WeakMap<WorkflowRun, TerminalRefusalReason>();

/**
 * Tag a shallow clone of `run` with the refusal reason returned by `updateRun`.
 * Cloning ensures a shared persisted `WorkflowRun` reference inside the store
 * cache is never mutated or accidentally marked refused for unrelated readers.
 */
export function markRefusedTerminalRun(
  run: WorkflowRun,
  reason: TerminalRefusalReason
): WorkflowRun {
  const tagged: WorkflowRun = { ...run };
  refusedReasons.set(tagged, reason);
  return tagged;
}

export function terminalRefusalReasonOf(run: WorkflowRun): TerminalRefusalReason | null {
  return refusedReasons.get(run) ?? null;
}

/**
 * True when a driver transition was refused because an operator or sibling
 * already committed `status: 'canceled'` (`run-status-precondition`), so
 * downstream sinks must settle as `'canceled'` rather than `'failed'`/`'completed'`.
 */
export function isPreemptedByCancelRefusal(run: WorkflowRun): boolean {
  return (
    terminalRefusalReasonOf(run) === 'run-status-precondition' &&
    run.status === 'canceled'
  );
}

/**
 * True when a returned Run represents a refused terminal write whose downstream
 * effects (`settleTerminalRun`, `terminalTransitions.complete`, `onRunTerminal`)
 * must be suppressed entirely: lost ownership, superseded fence, stale Run id,
 * or a precondition mismatch against a non-canceled status.
 */
export function isSuppressedTerminalRefusal(run: WorkflowRun): boolean {
  const reason = terminalRefusalReasonOf(run);
  if (reason === null) return false;
  return !(reason === 'run-status-precondition' && run.status === 'canceled');
}

export type PersistTransitionTerminalPort = Pick<
  TerminalTransitionCoordinator,
  'begin' | 'complete' | 'abandonRefused'
> &
  Partial<Pick<TerminalTransitionCoordinator, 'abandonRaceRefused'>>;

/**
 * Shared refusal handler for `WorkflowController.persistTransition` (239 BUG-003).
 * Withdraws the journalled terminal intent on both ownership and race refusals
 * and returns a tagged authoritative `WorkflowRun` (never leaking unpersisted
 * `next` as committed). Rethrows unrecognized errors.
 */
export async function handlePersistTransitionRefusal(
  deps: {
    readonly store: Pick<WorkspaceStateStore, 'findRunById'>;
    readonly terminalTransitions?: PersistTransitionTerminalPort | undefined;
  },
  error: unknown,
  next: WorkflowRun,
  createdAt: number | null | undefined,
  queueId: string
): Promise<WorkflowRun> {
  if (isOwnershipRefusal(error)) {
    if (typeof createdAt === 'number') {
      await deps.terminalTransitions?.abandonRefused(next, createdAt, error.reason, queueId);
    }
    return markRefusedTerminalRun(next, error.reason);
  }
  if (isRunRaceRefusal(error) && (error.reason === 'stale-run-id' || error.reason === 'run-status-precondition')) {
    if (typeof createdAt === 'number') {
      await deps.terminalTransitions?.abandonRaceRefused?.(next, createdAt);
    }
    const persisted = deps.store.findRunById(next.id)?.run;
    const authoritative =
      error.reason === 'run-status-precondition' && persisted?.status === 'canceled'
        ? persisted
        : next;
    return markRefusedTerminalRun(authoritative, error.reason);
  }
  throw error;
}

/**
 * Returns a clean `canceled` transition when the runner exited with
 * `terminationReason === 'cancel'` under an active abort signal (closing the
 * fast-exit window before `markCanceled` commits); otherwise returns `failed`.
 */
export function selectFailOrCancelRun(
  prev: WorkflowRun,
  failed: WorkflowRun,
  terminationReason: string,
  aborted: boolean
): WorkflowRun {
  if (terminationReason !== 'cancel' || !aborted) {
    return failed;
  }
  const next = { ...prev, ...canceledRunPatch(Date.now()) };
  delete next.failureCause;
  return next as WorkflowRun;
}

/**
 * Handles refused or operator-canceled Runs at the top of `settleTerminalRun`.
 * Returns `true` when the caller must stop (either suppressed entirely or
 * settled as `'canceled'` without `queue.finish(..., 'failed')`).
 */
export async function settleRefusedOrCanceledRun(
  deps: {
    readonly emitRunEndedBreakpointAudit: (run: WorkflowRun) => Promise<void>;
    readonly historyRecorder: {
      record(run: WorkflowRun, description: string, outcome: string): Promise<unknown>;
    };
    readonly emitTerminalOutcome: (
      run: WorkflowRun,
      terminalStatus: 'completed' | 'failed' | 'canceled',
      extra?: Readonly<Record<string, unknown>>
    ) => Promise<void>;
    readonly logger: { warn(message: string): void };
  },
  run: WorkflowRun,
  description: string
): Promise<boolean> {
  if (isSuppressedTerminalRefusal(run)) return true;
  if (!isPreemptedByCancelRefusal(run) && run.status !== 'canceled') return false;
  await deps.emitRunEndedBreakpointAudit(run);
  try {
    await deps.historyRecorder.record(run, description, 'canceled');
  } catch (historyError) {
    deps.logger.warn(
      `run-driver: history record (canceled) failed: ${errorMessage(historyError)}`
    );
  }
  await deps.emitTerminalOutcome(run, 'canceled');
  return true;
}
