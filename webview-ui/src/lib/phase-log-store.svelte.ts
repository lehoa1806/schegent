// Feature 020 — phase-log selection + entries store (Svelte 5 $state
// runes). Entries are NOT persisted across dashboard re-mount; all fields
// default to null/empty on construction. Live Mode (Feature 067) and the
// applied live-log cursor (FR-R6-F07, `live-log-resume.ts`) are. Tail-session lifecycle and
// auto-attach land in US2 (T051/T056); this module currently exposes
// only the read surface (load a manifest, cascade selectors, iteration
// stepper).
//
// The store has no awareness of the host snapshot beyond the
// `setSelection` callback path. Consumers (PhaseLogFeed.svelte +
// PhaseLogSelectors.svelte) read the snapshot from `snapshotStore`
// and drive the cascade through this store's `setQueue`, `setTask`,
// `setPhase`, `setIteration` methods.
//
// Cascade-clear discipline (FR-009..FR-013): changing queue clears
// task/pipeline/phase/iteration; changing task clears pipeline/phase/
// iteration; changing phase clears iteration. The store enforces this
// regardless of caller-supplied values.

import type {
  PhaseLogDisplayEntry,
  PhaseLogReadResult,
  PhaseLogSelection,
  PhaseLogTailStartResult,
  PhaseLogTailStopResult,
  VerboseDiagnosticsBanner
} from '../../../src/services/phase-log/types';
import {
  ackPhaseLogTail,
  readPhaseLog,
  startPhaseLogTail,
  type WithRefusalText,
  stopPhaseLogTail,
  subscribePhaseLogBatch,
  type StartPhaseLogTailRequest,
  type StopPhaseLogTailRequest
} from './phase-log-ipc';
import type { AckPhaseLogTailRequest } from './messages';
import {
  FRESH_CONSUMER_STATE,
  LIVE_LOG_INCOMPATIBLE_TEXT,
  applyLiveLogBatch,
  type LiveLogBatchInput,
  type LiveLogBatchVerdict
} from './live-log-consumer';
import {
  createLiveLogResumeWriter,
  readLiveLogResume,
  resumeCursorFor
} from './live-log-resume';
import { PHASE_LOG_WINDOW_MAX_ENTRIES, appendBatchToWindow } from './phase-log-window';
import type { IntentWaitOptions } from './intent-ledger';
import {
  IDLE_FRAGMENT,
  UNKNOWN_TUPLE_TEXT,
  isTransientTailFailure,
  persistLiveMode,
  projectInFlightIdentity,
  readInitialLiveMode,
  type JumpToCurrentSnapshot,
  type PhaseLogSelectionDraft
} from './phase-log-tail-helpers';

export {
  isTransientTailFailure,
  projectInFlightIdentity,
  type JumpToCurrentSnapshot,
  type PhaseLogSelectionDraft
};

export interface PhaseLogStoreState {
  readonly selection: PhaseLogSelectionDraft;
  readonly tailSessionId: string | null;
  readonly entries: readonly PhaseLogDisplayEntry[];
  readonly iterations: readonly number[];
  readonly verboseDiagnosticsState: VerboseDiagnosticsBanner | null;
  readonly isInFlight: boolean;
  readonly skippedLines: number;
  readonly truncatedCount: number;
  readonly loading: boolean;
  readonly errorReason: string | null;
  /**
   * Feature 067 — operator intent for Live Mode auto-follow. When
   * `true`, the snapshot observer cascades the selection to the
   * in-flight task/phase whenever the identity tuple changes. When
   * `false`, the operator's pinned selection is preserved across
   * snapshot pushes. Persisted to `vscode.setState`; survives webview
   * reload but not VS Code restart (per-instance webview state).
   */
  readonly isLiveMode: boolean;
}

/**
 * Origin annotation for selection mutations. `'manual'` represents an
 * operator-initiated change (queue/task/phase click, iteration step) —
 * Live Mode flips OFF. `'cascade'` represents a programmatic cascade
 * (snapshot observer, cold-start fallback, jumpToCurrent internals) —
 * Live Mode is untouched.
 */
export type SelectionOrigin = 'manual' | 'cascade';

export interface PhaseLogStore {
  readonly state: PhaseLogStoreState;
  setSelection(
    selection: PhaseLogSelectionDraft,
    options?: { readonly origin?: SelectionOrigin }
  ): void;
  setQueue(
    queueId: string | null,
    options?: { readonly origin?: SelectionOrigin }
  ): void;
  setTask(
    taskId: string | null,
    pipelineId: string | null,
    options?: { readonly origin?: SelectionOrigin }
  ): void;
  setPhase(
    phaseId: string | null,
    options?: { readonly origin?: SelectionOrigin }
  ): void;
  setIteration(
    iterationN: number | null,
    options?: { readonly origin?: SelectionOrigin }
  ): void;
  reload(): Promise<void>;
  reset(): void;
  // Feature 020 T051 — tail lifecycle. `startTail` posts
  // CMD_START_PHASE_LOG_TAIL and registers a push listener;
  // `stopTail` posts CMD_STOP_PHASE_LOG_TAIL and tears down the
  // listener. Both are idempotent: a duplicate start replaces the
  // prior session (the host's cap-of-1 invariant matches), and stop
  // is a no-op when no session is active.
  startTail(
    req: StartPhaseLogTailRequest
  ): Promise<WithRefusalText<PhaseLogTailStartResult>>;
  stopTail(): Promise<PhaseLogTailStopResult | null>;
  // Feature 020 T056 — atomic "Jump to current phase" cascade.
  // Reads `snapshot.queue.inFlight` and, if present, sets all five
  // selection fields in a single setState (so the dependent
  // PhaseLogFeed `$effect` sees the tuple resolved on the first
  // re-run, NOT mid-cascade as five sequential `set*` calls would).
  // Returns the resolved selection on success or null when there is
  // no in-flight task.
  //
  // Feature 067 — widened with Live Mode options. When
  // `setLiveModeOn === true` (default), `isLiveMode` is set to `true`
  // BEFORE the cascade so the internal `setSelection({ origin:
  // 'cascade' })` cannot undo it. When `setLiveModeOn === false`, the
  // boolean is untouched. The `origin` parameter is forwarded to the
  // internal `setSelection` call but is always overridden to
  // `'cascade'` to preserve the explicit ON.
  jumpToCurrent(
    snapshot: JumpToCurrentSnapshot,
    options?: {
      readonly setLiveModeOn?: boolean;
      readonly origin?: SelectionOrigin;
    }
  ): Promise<PhaseLogSelectionDraft | null>;
  /**
   * Feature 067 — set the operator's Live Mode intent. Persists via
   * `vscode.setState`. MUST NOT trigger cascade, tail teardown, or any
   * other side effect beyond the persistence write.
   */
  setLiveMode(next: boolean): void;
  /** Feature 067 — read the current Live Mode boolean. */
  isLiveMode(): boolean;
  /**
   * Feature 067 — snapshot observer entry point. Compares the
   * in-flight identity tuple against the last observed value and
   * triggers a cascade when Live Mode is ON AND the tuple has changed
   * AND the new tuple is non-null. Idempotent on identity-stable
   * snapshots. Safe to call unconditionally from a Svelte `$effect`.
   */
  applyInFlightIdentityChange(snapshot: JumpToCurrentSnapshot | null): void;
  /**
   * Round 10 H27 — reconcile whether the currently selected phase is still
   * executing. When a tail ran (or an in-flight empty phase was observed)
   * since the last read and the phase is no longer in flight, issues one
   * final `reload()` so records written while hidden, on another tab, or
   * right as the Run ended are never missed.
   */
  reconcileInFlight(isSelectionInFlight: boolean): void;
}

// R2-24 — Per-instance identity-tracker reset hooks so multiple store instances
// remain isolated while `__resetLiveModeForTests()` still resets live test stores.
const liveModeTestResetHooks: Array<() => void> = [];

/**
 * Test-only helper. Resets live store identity trackers so each `beforeEach`
 * hook starts from a deterministic baseline. Production code MUST NOT call this.
 */
export function __resetLiveModeForTests(): void {
  for (const resetHook of liveModeTestResetHooks) {
    resetHook();
  }
}

export function createPhaseLogStore(
  read: (
    req: { readonly selection: PhaseLogSelection },
    wait?: IntentWaitOptions<WithRefusalText<PhaseLogReadResult>>
  ) => Promise<WithRefusalText<PhaseLogReadResult>> = readPhaseLog,
  // T051 — tail IPC seam. Defaults wire to the real IPC helpers; tests
  // overwrite via vi.mock on the underlying module. Keeping the
  // constructor surface stable so existing call sites
  // (`createPhaseLogStore()`) continue to work without arguments.
  tail: {
    readonly start: (
      req: StartPhaseLogTailRequest
    ) => Promise<PhaseLogTailStartResult>;
    readonly stop: (
      req: StopPhaseLogTailRequest
    ) => Promise<PhaseLogTailStopResult>;
    readonly subscribe: (
      cb: (payload: LiveLogBatchInput) => void
    ) => () => void;
    readonly ack: (req: AckPhaseLogTailRequest) => void;
  } = {
    start: startPhaseLogTail,
    stop: stopPhaseLogTail,
    subscribe: subscribePhaseLogBatch,
    ack: ackPhaseLogTail
  }
): PhaseLogStore {
  // Hold the state in a single `$state.raw` signal so closures (notably
  // `handleBatch`, registered with `tail.subscribe` from outside the
  // reactive system) always read the *current* value, while replacing the
  // snapshot whole avoids wrapping up to 500 log entries in deep reactive
  // proxies (matching `snapshot-store.svelte.ts`, Round 10 L077).
  const initialLiveMode = readInitialLiveMode();
  const initialState: PhaseLogStoreState = Object.freeze({
    ...IDLE_FRAGMENT,
    isLiveMode: initialLiveMode
  });
  let current = $state.raw<PhaseLogStoreState>(initialState);
  const getState = (): PhaseLogStoreState => current;
  const setState = (next: PhaseLogStoreState): void => {
    current = next;
  };
  // Monotonic token to defend against stale in-flight reads when the
  // user cascades the selection mid-await. Each `reload()` captures
  // the current token; on resolution it only applies if the token is
  // still the latest.
  let loadToken = 0;
  let tailToken = 0;
  let pendingStopSessionId: string | null = null;
  let tailedSinceLastRead = false;
  let lastObservedInFlightIdentity: string | null = null;
  liveModeTestResetHooks.push(() => {
    lastObservedInFlightIdentity = null;
  });
  function rememberTailForStop(): void {
    const cur = getState().tailSessionId;
    if (cur !== null) pendingStopSessionId = cur;
  }
  // T051 — push-listener handle. The subscription owns its own
  // lifecycle: dispose on `stopTail()`, dispose on a duplicate
  // `startTail()`, dispose on `reset()`.
  let pushUnsubscribe: (() => void) | null = null;
  let visibilityUnsubscribe: (() => void) | null = null;
  const resumeWriter = createLiveLogResumeWriter();
  // FR-R6-F07 (FR-001, FR-004) — the consumer's sequence state for the
  // current session, and the cursor the next start resumes from: the read's,
  // then each applied batch's. A new read or a reset of the entries clears both.
  let consumer = FRESH_CONSUMER_STATE;
  let resumeCursor: string | null = null;
  // FR-R6-F07 (FR-005) — what a previous view of this webview applied. A start
  // uses it only for the same selection, and only when there is no newer cursor.
  const persistedResume = readLiveLogResume();
  let tailSelection: PhaseLogSelection | null = null;

  function handleBatch(payload: LiveLogBatchInput): void {
    // Defense against late delivery after navigate-away (T044
    // contract): drop batches whose session does not match the
    // currently-active tail. The message bus is not guaranteed to be
    // quiesced — a stale envelope can still arrive in flight.
    const cur = getState();
    if (cur.tailSessionId === null) return;
    if (payload.tailSessionId !== cur.tailSessionId) return;
    const verdict = applyLiveLogBatch(consumer, payload);
    if (verdict.kind === 'incompatible') {
      // FR-R6-F07 (FR-011) — apply nothing and acknowledge nothing.
      setState({ ...cur, errorReason: LIVE_LOG_INCOMPATIBLE_TEXT });
      return;
    }
    consumer = verdict.state;
    if (verdict.kind === 'apply') showBatch(cur, verdict, payload.generation);
    if (verdict.ack !== null) tail.ack({ sessionId: payload.tailSessionId, ...verdict.ack });
  }

  function showBatch(
    cur: PhaseLogStoreState,
    verdict: Extract<LiveLogBatchVerdict, { kind: 'apply' }>,
    generation: string
  ): void {
    if (verdict.cursor !== null) {
      resumeCursor = verdict.cursor;
      if (tailSelection !== null) {
        resumeWriter.schedule({ selection: tailSelection, cursor: verdict.cursor, generation });
      }
    }
    const baseEntries = verdict.replace ? [] : cur.entries;
    // FR-R4-F08 (L3) — windowed: the newest 499 entries plus one marker counting the rest.
    const entries = appendBatchToWindow(
      baseEntries,
      verdict.entries,
      PHASE_LOG_WINDOW_MAX_ENTRIES
    );
    // Feature 203 (T043, D8) — the classification describes the log on screen,
    // so appending to that log has to move it too; a batch that appends nothing
    // leaves it alone. A terminal `tail-ended` entry is not shown: the LIVE
    // badge going away is the cue.
    if (verdict.ended) teardownPush();
    setState({
      ...cur,
      entries,
      ...(verdict.entries.length > 0 ? { verboseDiagnosticsState: { kind: 'entries-present' } } : {}),
      ...(verdict.ended ? { tailSessionId: null } : {})
    });
  }

  function teardownPush(): void {
    resumeWriter.flush();
    if (visibilityUnsubscribe !== null) {
      try {
        visibilityUnsubscribe();
      } catch {
        // listener errors must not leak out of teardown
      }
      visibilityUnsubscribe = null;
    }
    if (pushUnsubscribe === null) return;
    try {
      pushUnsubscribe();
    } catch {
      // listener errors must not leak out of teardown
    }
    pushUnsubscribe = null;
  }

  function attachVisibilityFlush(): void {
    if (typeof document === 'undefined' || visibilityUnsubscribe !== null) return;
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') {
        resumeWriter.flush();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    visibilityUnsubscribe = () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }

  function patchSelection(next: Partial<PhaseLogSelectionDraft>): void {
    const cur = getState();
    setState({
      ...cur,
      selection: { ...cur.selection, ...next }
    });
  }

  function resetEntries(): void {
    tailToken++;
    rememberTailForStop();
    teardownPush();
    resumeCursor = null;
    consumer = FRESH_CONSUMER_STATE;
    const cur = getState();
    setState({
      ...cur,
      entries: [],
      iterations: [],
      verboseDiagnosticsState: null,
      isInFlight: false,
      skippedLines: 0,
      truncatedCount: 0,
      errorReason: null,
      tailSessionId: null
    });
  }

  let terminalReconcilePending = false;

  async function loadIfComplete(opts?: { readonly terminalReconcile?: boolean }): Promise<void> {
    const sel = getState().selection;
    if (
      sel.queueId === null ||
      sel.taskId === null ||
      sel.pipelineId === null ||
      sel.phaseId === null
    ) {
      resetEntries();
      return;
    }
    const token = ++loadToken;
    tailedSinceLastRead = false;
    if (opts?.terminalReconcile) terminalReconcilePending = false;
    setState({ ...getState(), loading: true, errorReason: null });
    // FR-R4-F05 (I6, FR-024) — a late answer to THIS read replaces the not-yet-known text through
    // the same path; a newer read or a `reset()` makes it stale, as it does an on-time answer.
    const result = await read(
      {
        selection: {
          queueId: sel.queueId,
          taskId: sel.taskId,
          pipelineId: sel.pipelineId,
          phaseId: sel.phaseId,
          iterationN: sel.iterationN
        }
      },
      { onLateOutcome: (late) => applyRead(token, sel, late, opts) }
    );
    applyRead(token, sel, result, opts);
  }

  function applyRead(
    token: number,
    sel: PhaseLogSelectionDraft,
    result: WithRefusalText<PhaseLogReadResult>,
    opts?: { readonly terminalReconcile?: boolean }
  ): void {
    if (token !== loadToken) return; // stale
    resumeCursor = result.outcome === 'success' ? (result.manifest.cursor ?? null) : null;
    consumer = FRESH_CONSUMER_STATE;
    if (result.outcome === 'success') {
      const manifest = result.manifest;
      const before = getState();
      setState({
        ...before,
        loading: false,
        entries: manifest.entries,
        iterations: manifest.iterations,
        verboseDiagnosticsState: manifest.verboseDiagnosticsState,
        isInFlight: manifest.isInFlight,
        skippedLines: manifest.skippedLines,
        truncatedCount: manifest.truncatedCount,
        errorReason: null,
        // When the host snapped to a specific iteration (because the
        // caller passed null), reflect that back into the selection so
        // the stepper renders the right label.
        selection:
          sel.iterationN === null && manifest.selectedIteration !== null
            ? { ...sel, iterationN: manifest.selectedIteration }
            : sel
      });
      if (terminalReconcilePending) {
        terminalReconcilePending = false;
        tailedSinceLastRead = false;
        if (!opts?.terminalReconcile) {
          void loadIfComplete({ terminalReconcile: true });
        }
      }
    } else {
      terminalReconcilePending = false;
      setState({
        ...getState(),
        loading: false,
        entries: [],
        iterations: [],
        verboseDiagnosticsState: null,
        isInFlight: false,
        skippedLines: 0,
        truncatedCount: 0,
        // FR-R4-F05 (O1, O7) — a refusal is shown as its sentence, not as `internal-error`.
        // BUG-002 (FR-028a) — and `unknown-tuple`, which has no refusal text, as its own.
        errorReason:
          result.refusalText ??
          (result.reason === 'unknown-tuple' ? UNKNOWN_TUPLE_TEXT : result.reason)
      });
    }
  }

  // Feature 067 — internal `setLiveMode` so the public methods can
  // call it before the `return { ... }` literal binds the API. Persists
  // via `vscode.setState`, merging with any prior persisted state so
  // unrelated webview keys are not clobbered.
  function setLiveModeInternal(next: boolean): void {
    setState({ ...getState(), isLiveMode: next });
    persistLiveMode(next);
  }

  // Feature 067 — apply `setLiveMode(false)` on operator-initiated
  // selection mutations. The `origin === 'cascade'` branch is the
  // single escape hatch used by the snapshot observer, the cold-start
  // adapter, and `jumpToCurrent`'s internal setSelection call.
  function maybeFlipLiveModeOff(
    options?: { readonly origin?: SelectionOrigin }
  ): void {
    const origin = options?.origin ?? 'manual';
    if (origin === 'cascade') return;
    if (!getState().isLiveMode) return;
    setLiveModeInternal(false);
  }

  return {
    get state() {
      return current;
    },
    setSelection(selection, options) {
      tailToken++;
      tailedSinceLastRead = false;
      terminalReconcilePending = false;
      rememberTailForStop();
      maybeFlipLiveModeOff(options);
      setState({
        ...getState(),
        selection,
        entries: [],
        iterations: [],
        verboseDiagnosticsState: null,
        isInFlight: false,
        skippedLines: 0,
        truncatedCount: 0,
        errorReason: null,
        tailSessionId: null
      });
      teardownPush();
      void loadIfComplete();
    },
    setQueue(queueId, options) {
      tailedSinceLastRead = false;
      terminalReconcilePending = false;
      maybeFlipLiveModeOff(options);
      // Cascade-clear: pick a queue → wipe task/pipeline/phase/iter.
      patchSelection({
        queueId,
        taskId: null,
        pipelineId: null,
        phaseId: null,
        iterationN: null
      });
      resetEntries();
    },
    setTask(taskId, pipelineId, options) {
      tailedSinceLastRead = false;
      terminalReconcilePending = false;
      maybeFlipLiveModeOff(options);
      // Cascade-clear: pick a task → wipe phase/iter (pipeline is
      // derived from the task, not user-selected).
      patchSelection({
        taskId,
        pipelineId,
        phaseId: null,
        iterationN: null
      });
      resetEntries();
    },
    setPhase(phaseId, options) {
      tailToken++;
      tailedSinceLastRead = false;
      terminalReconcilePending = false;
      teardownPush();
      maybeFlipLiveModeOff(options);
      // Cascade-clear: pick a phase → wipe iter (latest-by-default
      // wins on next reload).
      patchSelection({ phaseId, iterationN: null });
      void loadIfComplete();
    },
    setIteration(iterationN, options) {
      tailToken++;
      tailedSinceLastRead = false;
      terminalReconcilePending = false;
      teardownPush();
      maybeFlipLiveModeOff(options);
      patchSelection({ iterationN });
      void loadIfComplete();
    },
    setLiveMode(next) {
      setLiveModeInternal(next);
    },
    isLiveMode() {
      return getState().isLiveMode;
    },
    applyInFlightIdentityChange(snapshot) {
      // Step 1: compute the next identity tuple.
      const nextIdentity = projectInFlightIdentity(snapshot);
      // Step 2: bail when the identity is stable (heartbeat update,
      // pure pendingPositions update, etc.).
      if (nextIdentity === lastObservedInFlightIdentity) return;
      // Step 3: record the new identity BEFORE the conditional branches
      // so subsequent identity-stable calls are no-ops regardless of
      // whether the cascade fired this time.
      lastObservedInFlightIdentity = nextIdentity;
      // Step 4: Live Mode OFF → preserve the operator's pinned view.
      if (!getState().isLiveMode) return;
      // Step 5: no in-flight task → leave selection alone (idle gap).
      if (nextIdentity === null) return;
      // Step 6: cascade to the new in-flight identity. The cast is safe
      // because nextIdentity !== null implies snapshot.queue.inFlight is
      // non-null per `projectInFlightIdentity`'s contract.
      void this.jumpToCurrent(snapshot as JumpToCurrentSnapshot, {
        setLiveModeOn: false,
        origin: 'cascade'
      });
    },
    reconcileInFlight(isSelectionInFlight) {
      const cur = getState();
      if (isSelectionInFlight) {
        terminalReconcilePending = false;
        if (cur.selection.phaseId !== null) {
          tailedSinceLastRead = true;
        }
        return;
      }
      if (!tailedSinceLastRead) return;
      tailedSinceLastRead = false;
      if (cur.loading) {
        terminalReconcilePending = true;
        return;
      }
      terminalReconcilePending = false;
      void loadIfComplete({ terminalReconcile: true });
    },
    reload() {
      return loadIfComplete();
    },
    reset() {
      loadToken++;
      tailToken++;
      tailedSinceLastRead = false;
      terminalReconcilePending = false;
      pendingStopSessionId = null;
      lastObservedInFlightIdentity = null;
      teardownPush();
      // Preserve `isLiveMode` across `reset()` — the operator's intent
      // is independent of the in-memory cache; resetting the cache MUST
      // NOT clobber a deliberate OFF.
      setState(Object.freeze({
        ...IDLE_FRAGMENT,
        isLiveMode: getState().isLiveMode
      }));
    },
    async startTail(req) {
      // Cap-of-1 mirror + FR-R5-F18 (T18.2) request-token supersession:
      // tear down any existing subscription before starting a new one and
      // ignore late responses if the selection moved or stopTail/reset ran.
      const token = ++tailToken;
      pendingStopSessionId = null;
      teardownPush();
      resumeWriter.resetWindow();
      const prior = getState().tailSessionId;
      if (prior !== null) {
        setState({ ...getState(), tailSessionId: null });
      }
      // FR-R6-F07 (FR-009) — subscribe before the start, so no batch can
      // land between the answer and the listener; the host posts nothing
      // until ack 0 in any case. Batches before `tailSessionId` is set are
      // dropped by the session filter.
      // The sequence restarts; the applied position stays, so a resume from a
      // cursor behind the shown entries adds none of them twice (a `reset`
      // batch still clears it).
      consumer = { ...FRESH_CONSUMER_STATE, position: consumer.position };
      pushUnsubscribe = tail.subscribe(handleBatch);
      attachVisibilityFlush();
      const fromCursor =
        req.fromCursor ?? resumeCursor ?? resumeCursorFor(persistedResume, req.selection) ?? undefined;
      let result: WithRefusalText<PhaseLogTailStartResult>;
      try {
        result = await tail.start(fromCursor === undefined ? req : { ...req, fromCursor });
      } catch {
        if (token === tailToken) teardownPush();
        return { outcome: 'failure', reason: 'internal-error' };
      }
      if (token !== tailToken) {
        if (result.outcome === 'success') {
          void tail.stop({ sessionId: result.sessionId }).catch(() => {});
        }
        return result;
      }
      if (result.outcome !== 'success') {
        teardownPush();
        return result;
      }
      const { queueId, taskId, pipelineId, phaseId, iterationN } = req.selection;
      tailSelection = { queueId, taskId, pipelineId, phaseId, iterationN };
      tailedSinceLastRead = true;
      setState({ ...getState(), tailSessionId: result.sessionId });
      tail.ack({ sessionId: result.sessionId, batchSeq: 0 });
      return result;
    },
    async stopTail() {
      tailToken++;
      const sessionId = getState().tailSessionId ?? pendingStopSessionId;
      pendingStopSessionId = null;
      teardownPush();
      if (sessionId === null) return null;
      // Clear locally first so a late `tail-ended` push for this
      // session is also dropped (handlePush early-returns on
      // sessionId === null).
      setState({ ...getState(), tailSessionId: null });
      return tail.stop({ sessionId });
    },
    async jumpToCurrent(snapshot, options) {
      tailToken++;
      tailedSinceLastRead = false;
      rememberTailForStop();
      const setLiveModeOn = options?.setLiveModeOn ?? true;
      // Feature 067 — call `setLiveMode(true)` BEFORE the early-return
      // path so the no-inFlight case still sets intent ON for the next
      // non-null push (FR-008). The cascade itself only runs when
      // there is a meaningful target.
      if (setLiveModeOn) {
        setLiveModeInternal(true);
      }
      // T056 — atomic cascade. The in-flight QueueItem may have a
      // null `currentPhase` if the run is between phases; in that
      // case there is nothing meaningful to jump to.
      const inFlight = snapshot.queue.inFlight;
      if (inFlight === null) return null;
      if (inFlight.currentPhase === null) return null;
      const queueId = inFlight.queueId ?? null;
      const pipelineId = inFlight.currentPipelineId ?? null;
      if (queueId === null || pipelineId === null) return null;
      const next: PhaseLogSelectionDraft = {
        queueId,
        taskId: inFlight.id,
        pipelineId,
        phaseId: inFlight.currentPhase,
        // iterationN stays null — the read pass will snap to the
        // latest iteration the host reports.
        iterationN: null
      };
      // Atomic write so the dependent `$effect` in PhaseLogFeed sees
      // the fully-resolved tuple on its next re-run, instead of five
      // intermediate states from the discrete `set*` setters. The
      // `origin: 'cascade'` is forced internally so the prior
      // `setLiveMode(true)` (if any) is not undone by the manual-flip
      // path.
      setState({
        ...getState(),
        selection: next,
        // Also reset the per-iteration buffers — a fresh read is
        // about to repopulate them.
        entries: [],
        iterations: [],
        verboseDiagnosticsState: null,
        isInFlight: false,
        skippedLines: 0,
        truncatedCount: 0,
        errorReason: null,
        // Drop any stale tail session id; the auto-attach `$effect`
        // will re-attach once the read completes if conditions hold.
        tailSessionId: null
      });
      teardownPush();
      resumeCursor = null;
      consumer = FRESH_CONSUMER_STATE;
      await loadIfComplete();
      return next;
    }
  };
}
