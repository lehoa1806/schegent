// 239 BUG-003 (FR-006, FR-008, SC-012) — Carries `updateRun` refusal metadata
// out of `WorkflowController.persistTransition` without mutating cached/frozen
// `WorkflowRun` snapshots or changing their serialized JSON shape.

import { errorMessage } from '../lib/errors';
import type {
  FeatureRequestFailure,
  TerminalRequestStatus
} from '../queue/feature-request';
import { finishTaskRowIfEligible, terminalCapture } from '../queue/terminal-capture';
import {
  canceledRunPatch,
  changedRunFields,
  type WorkflowRun,
  type WorkflowRunStatus
} from '../state/workflow-run';
import {
  QueueMutationRejected,
  isRunRaceRefusal,
  type WorkspaceStateStore
} from '../state/workspace-state';
import type { HistoryRecorder } from './history-recorder';

export type AtomicHistoryRecorderPort = Pick<
  HistoryRecorder,
  'record' | 'prepareRecord' | 'discardEvicted'
> &
  Partial<Pick<HistoryRecorder, 'hasHistoryStore' | 'canPrepareForStore'>>;

/**
 * The two refusals that mean this window no longer owns the queue it is committing
 * to. Shared with the controller's commit point (`persistTransition`), so the two
 * sites cannot disagree about which refusals end a terminal outcome.
 */
export function isOwnershipRefusal(
  error: unknown
): error is QueueMutationRejected & { readonly reason: 'ownership-lost' | 'fence-superseded' } {
  return (
    error instanceof QueueMutationRejected &&
    (error.reason === 'ownership-lost' || error.reason === 'fence-superseded')
  );
}

export interface AtomicProjectedTerminalMeta {
  readonly queueRefusedReason?: string | undefined;
}

const atomicallyProjectedMeta = new WeakMap<WorkflowRun, AtomicProjectedTerminalMeta>();

/**
 * FR-R9-02 — records that `run`'s Run + Task + History + intent clearance already committed
 * in one atomic SQLite batch inside `persistTransition`, so downstream `settleTerminalRun`
 * and `terminalTransitions.complete` keep observable audit/UI/rollup behavior without
 * repeating duplicate state commits.
 */
export function markAtomicallyProjectedTerminalRun(
  run: WorkflowRun,
  meta: AtomicProjectedTerminalMeta = {}
): WorkflowRun {
  const tagged: WorkflowRun = { ...run };
  atomicallyProjectedMeta.set(tagged, meta);
  return tagged;
}

export function isAtomicallyProjectedTerminalRun(run: WorkflowRun): boolean {
  return atomicallyProjectedMeta.has(run);
}

export function atomicProjectedQueueRefusalOf(run: WorkflowRun): string | undefined {
  return atomicallyProjectedMeta.get(run)?.queueRefusedReason;
}

export function canCommitLiveTerminalAtomically(
  store: WorkspaceStateStore,
  queue: { readonly finish: unknown },
  historyRecorder: Pick<HistoryRecorder, 'hasHistoryStore' | 'canPrepareForStore'>,
  terminalTransitions?: PersistTransitionTerminalPort | undefined
): boolean {
  if (
    typeof store.projectTerminalTransitionAtomically !== 'function' ||
    Object.hasOwn(queue, 'finish') ||
    Object.hasOwn(historyRecorder, 'record')
  ) {
    return false;
  }
  if (historyRecorder.hasHistoryStore) {
    return historyRecorder.canPrepareForStore(store);
  }
  if (terminalTransitions?.resolveAtomicHistoryFallback !== undefined) {
    return terminalTransitions.resolveAtomicHistoryFallback(store).kind !== 'incompatible';
  }
  return true;
}

/**
 * FR-R9-02 — live single-batch terminal projection executed by `WorkflowController.persistTransition`
 * after durable `terminalTransitions.begin()`. Writes sidecar history descriptions *before*
 * `BEGIN IMMEDIATE` and commits Run + Task + History + intent clearance in one `writeBatch`.
 */
export async function commitLiveTerminalTransitionAtomically(deps: {
  readonly store: WorkspaceStateStore;
  readonly queue: { readonly finish: unknown };
  readonly historyRecorder?:
    | (Pick<HistoryRecorder, 'prepareRecord' | 'discardEvicted'> &
        Partial<Pick<HistoryRecorder, 'hasHistoryStore' | 'canPrepareForStore'>>)
    | undefined;
  readonly terminalTransitions?: PersistTransitionTerminalPort | undefined;
  readonly allowedLiveStatuses: readonly WorkflowRunStatus[];
}, prev: WorkflowRun, next: WorkflowRun, queueId: string, createdAt: number | null | undefined, description: string, skipHistory?: boolean): Promise<WorkflowRun> {
  const terminalStatus = next.status as TerminalRequestStatus;
  const located = deps.store.findRunById(next.id);
  const likelyLive =
    located !== null &&
    deps.allowedLiveStatuses.includes(located.run.status) &&
    deps.store.runTenureOf(queueId).state !== 'lost';
  const fallback =
    deps.historyRecorder?.hasHistoryStore === false
      ? deps.terminalTransitions?.resolveAtomicHistoryFallback?.(deps.store)
      : undefined;
  const effectiveRecorder =
    fallback?.kind === 'ready' ? fallback.recorder : deps.historyRecorder;
  const preparedHistory =
    skipHistory !== true &&
    likelyLive &&
    effectiveRecorder !== undefined &&
    !Object.hasOwn(effectiveRecorder, 'record')
      ? await effectiveRecorder.prepareRecord(next, description, terminalStatus)
      : { outcome: 'skipped-no-store' as const };
  const queueError: FeatureRequestFailure | null =
    terminalStatus === 'failed' && next.lastError !== null
      ? {
          code: next.lastError.code,
          message: next.lastError.message,
          ...(typeof next.lastError.phase === 'string' ? { phase: next.lastError.phase } : {}),
          correlationId: next.id
        }
      : null;
  try {
    const projected = await deps.store.projectTerminalTransitionAtomically({
      mode: 'live',
      run: next,
      queueId,
      runPatch: changedRunFields(prev, next),
      allowedLiveStatuses: deps.allowedLiveStatuses,
      claim: deps.store.runCommitClaim(queueId),
      finishTaskRow: finishTaskRowIfEligible,
      queueError,
      captured: terminalCapture(next),
      historyEntry:
        preparedHistory.outcome === 'ready'
          ? { queueId: preparedHistory.queueId, entry: preparedHistory.entry }
          : null,
      clearIntent: preparedHistory.outcome !== 'failed'
    });
    if (projected.evictedHistory.length > 0) {
      await effectiveRecorder?.discardEvicted(projected.evictedHistory);
    }
    if (preparedHistory.outcome === 'failed') {
      // History sidecar preparation failed so the durable intent was intentionally kept
      // (`clearIntent: false`); return unmarked so RunDriver's `finally` retries immediately.
      return projected.run;
    }
    return markAtomicallyProjectedTerminalRun(
      projected.run,
      projected.queueRefusedReason !== undefined
        ? { queueRefusedReason: projected.queueRefusedReason }
        : {}
    );
  } catch (error) {
    return handlePersistTransitionRefusal(
      { store: deps.store, terminalTransitions: deps.terminalTransitions },
      error,
      next,
      createdAt,
      queueId
    );
  }
}

export type TerminalRefusalReason =
  | 'ownership-lost'
  | 'fence-superseded'
  | 'stale-run-id'
  | 'run-status-precondition';

const refusedReasons = new WeakMap<WorkflowRun, TerminalRefusalReason>();
const preemptedByCancelRuns = new WeakSet<WorkflowRun>();

/**
 * Tag a shallow clone of `run` with the refusal reason returned by `updateRun`.
 * Cloning ensures a shared persisted `WorkflowRun` reference inside the store
 * cache is never mutated or accidentally marked refused for unrelated readers.
 */
export function markRefusedTerminalRun(
  run: WorkflowRun,
  reason: TerminalRefusalReason,
  preemptedByCancel = false
): WorkflowRun {
  const tagged: WorkflowRun = { ...run };
  refusedReasons.set(tagged, reason);
  if (preemptedByCancel) {
    preemptedByCancelRuns.add(tagged);
  }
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
    preemptedByCancelRuns.has(run)
  );
}

/**
 * True when a returned Run represents a refused terminal write whose downstream
 * effects (`settleTerminalRun`, `terminalTransitions.complete`, `onRunTerminal`)
 * must be suppressed entirely: lost ownership, superseded fence, stale Run id,
 * or a precondition mismatch against a non-canceled status (including a refused
 * `'canceled'` attempt superseded by a live resumed revision).
 */
export function isSuppressedTerminalRefusal(run: WorkflowRun): boolean {
  const reason = terminalRefusalReasonOf(run);
  if (reason === null) return false;
  return !(reason === 'run-status-precondition' && preemptedByCancelRuns.has(run));
}

export interface PersistTransitionTerminalPort {
  begin(run: WorkflowRun, description?: string): Promise<number | null>;
  complete(run: WorkflowRun, description: string): Promise<void>;
  abandonRefused(
    run: WorkflowRun,
    createdAt: number,
    reason: 'ownership-lost' | 'fence-superseded',
    queueId?: string
  ): Promise<void>;
  abandonRaceRefused?(run: WorkflowRun, createdAt: number): Promise<void>;
  resolveAtomicHistoryFallback?(
    store: WorkspaceStateStore
  ):
    | { readonly kind: 'none' }
    | { readonly kind: 'incompatible' }
    | { readonly kind: 'ready'; readonly recorder: AtomicHistoryRecorderPort };
}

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
    const preemptedByCancel =
      error.reason === 'run-status-precondition' && persisted?.status === 'canceled';
    const authoritative = preemptedByCancel ? persisted : next;
    return markRefusedTerminalRun(authoritative, error.reason, preemptedByCancel);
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
export async function finishIfAtomicallyProjected(
  deps: {
    readonly logger: { warn(message: string): void };
    readonly emitTerminalOutcome: (
      run: WorkflowRun,
      terminalStatus: 'completed' | 'failed' | 'canceled',
      extra?: Readonly<Record<string, unknown>>
    ) => Promise<void>;
  },
  run: WorkflowRun,
  terminalStatus: 'completed' | 'failed',
  auditExtra?: Readonly<Record<string, unknown>>
): Promise<boolean> {
  if (!isAtomicallyProjectedTerminalRun(run)) return false;
  const refused = atomicProjectedQueueRefusalOf(run);
  if (refused !== undefined) {
    deps.logger.warn(`run-driver: queue.finish (${terminalStatus}) refused: ${refused}`);
  }
  await deps.emitTerminalOutcome(run, terminalStatus, auditExtra);
  return true;
}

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
  if (!isAtomicallyProjectedTerminalRun(run)) {
    try {
      await deps.historyRecorder.record(run, description, 'canceled');
    } catch (historyError) {
      deps.logger.warn(
        `run-driver: history record (canceled) failed: ${errorMessage(historyError)}`
      );
    }
  }
  await deps.emitTerminalOutcome(run, 'canceled');
  return true;
}
