/**
 * Feature 034 Item 047 — RetryHandler isolation tests.
 *
 * These tests exercise `src/controller/retry-handler.ts` directly with stub
 * deps. They complement the existing controller-driven coverage in
 * `delayed-retry.test.ts` and `workflow-controller-dynamic-backoff.test.ts`,
 * which exercise the handler through the full `driveRun()` pipeline.
 *
 * Coverage matrix:
 *   - handleDelayedRetry (under cap)  — persists `paused`, increments count,
 *     keeps the `pendingRetryAt`/`Cause` invariant, emits `retry-scheduled`
 *     with pre-buffer `resetsAtMs`, arms the retry deadline with the
 *     computed backoff.
 *   - handleDelayedRetry (at cap)     — delegates to `scheduleQueuePauseAndFail`.
 *   - scheduleQueuePauseAndFail       — pauses the queue with
 *     `retry-cap-exhausted:<runId>`, emits `queue-paused`, notifies operator,
 *     resets `pendingRetryAt`/`Cause` to null.
 *   - maybeEmitRetryRecovered         — clean+priorCount>0 path resets +
 *     audits; non-clean / count-0 paths are no-ops.
 *   - appendManualRetryAudit          — emits `retry-manual` with operator
 *     payload.
 *   - nothing armable                 — the handler still persists the state;
 *     whether a deadline can physically be armed is the coordinator's.
 *
 * Note: `RateLimitBackoff` is covered by `rate-limit-backoff.test.ts`. The
 * handler's `handleDelayedRetry` consumes `backoffForCause` and we assert the
 * audit payload reflects the pre-buffer epoch.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RetryHandler, type RetryHandlerDeps } from '../../../src/controller/retry-handler';
import {
  computeDelayedRetryJitterMs,
  DELAYED_RETRY_JITTER_MAX_MS
} from '../../../src/lib/rate-limit-backoff';
import type { WorkflowRun, PhaseResult } from '../../../src/state/workflow-run';
import {
  DELAYED_RETRY_CAP,
  RATE_LIMIT_BACKOFF_MS,
  TRANSIENT_BACKOFF_MS
} from '../../../src/contracts/retry-bounds';

function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: 'run-1',
    featureId: 'feat-1',
    featureDir: '/tmp/feat-1',
    status: 'running',
    currentPhase: 'specify',
    currentIteration: 0,
    startedAt: 1_700_000_000_000,
    lastTransitionAt: 1_700_000_000_000,
    phasesCompleted: [],
    lastError: null,
    delayedRetryCount: 0,
    pendingRetryAt: null,
    pendingRetryCause: null,
    phaseOverrides: [],
    manualPauseAt: null,
    manualPauseCause: null,
    phaseBreakpoints: [],
    resumeTargetPhaseId: null,
    ...overrides
  };
}

function makePhaseResult(overrides: Partial<PhaseResult> = {}): PhaseResult {
  const now = Date.now();
  return {
    phase: 'specify',
    iteration: 1,
    startedAt: now - 1_000,
    endedAt: now,
    result: 'transient_error',
    terminationReason: 'error',
    exitCode: 1,
    stdoutSummary: '',
    stderrSummary: '',
    auditEntryId: null,
    ...overrides
  } as PhaseResult;
}

interface TestDeps {
  retryCap: number;
  /** Feature 093 (T045) — the queue the fake `queueIdForTask` reports. */
  queueId: string;
  /**
   * Feature 093 (T045) — what the handler armed, and for which queue. The handler calls
   * `armDelayedRetry`; `RetryCoordinator` turns that into a deadline on its own timer
   * (FR-R4-F02, U5 G16), which tests/unit/services/retry-coordinator.test.ts owns.
   */
  armCalls: Array<{ queueId: string; cause: string; delayMs: number }>;
  storeCalls: Array<{ prev: WorkflowRun; next: WorkflowRun }>;
  setQueuePausedStateCalls: Array<[boolean, string | undefined, string | null | undefined, string | undefined]>;
  pauseTaskCalls: Array<[string, string]>;
  auditAppendCalls: Array<Record<string, unknown>>;
  warnCalls: string[];
  debugCalls: Array<{ msg: string; ctx?: unknown }>;
  statusBarCalls: Array<unknown>;
  notifierWarnCalls: string[];
}

function makeHandler(opts: Partial<TestDeps> = {}): { handler: RetryHandler; tracker: TestDeps; deps: RetryHandlerDeps } {
  const tracker: TestDeps = {
    retryCap: opts.retryCap ?? DELAYED_RETRY_CAP,
    queueId: opts.queueId ?? 'queue-a',
    armCalls: [],
    storeCalls: [],
    setQueuePausedStateCalls: [],
    pauseTaskCalls: [],
    auditAppendCalls: [],
    warnCalls: [],
    debugCalls: [],
    statusBarCalls: [],
    notifierWarnCalls: []
  };

  const deps: RetryHandlerDeps = {
    store: {} as RetryHandlerDeps['store'],
    queue: {
      setQueuePausedState: vi.fn(
        async (
          paused: boolean,
          queueId: string | undefined,
          reason: string | null | undefined,
          pauseSource: string | undefined
        ) => {
          tracker.setQueuePausedStateCalls.push([paused, queueId, reason, pauseSource]);
          return { ok: true, queueId: queueId ?? 'default' };
        }
      ),
      pause: vi.fn(async (featureId: string, cause: string) => {
        tracker.pauseTaskCalls.push([featureId, cause]);
        return { ok: true };
      }),
      // Feature 093 (T045) — the handler derives the queue from the Run's task.
      queueIdForTask: vi.fn(() => tracker.queueId)
    } as unknown as RetryHandlerDeps['queue'],
    statusBar: {
      update: vi.fn((arg: unknown) => {
        tracker.statusBarCalls.push(arg);
      })
    } as unknown as RetryHandlerDeps['statusBar'],
    notifier: {
      info: vi.fn(),
      warn: vi.fn((msg: string) => {
        tracker.notifierWarnCalls.push(msg);
      }),
      error: vi.fn()
    } as unknown as RetryHandlerDeps['notifier'],
    logger: {
      debug: vi.fn((msg: string, ctx?: unknown) => {
        tracker.debugCalls.push({ msg, ctx });
      }),
      warn: vi.fn((msg: string) => {
        tracker.warnCalls.push(msg);
      }),
      info: vi.fn(),
      error: vi.fn()
    } as unknown as RetryHandlerDeps['logger'],
    // Feature 093 (T045) — stands in for `RetryCoordinator.armDelayedRetry`: it records the arm.
    armDelayedRetry: async (queueId: string, cause: string, delayMs: number) => {
      tracker.armCalls.push({ queueId, cause, delayMs });
    },
    auditWriter: {
      append: vi.fn(async (entry: Record<string, unknown>) => {
        tracker.auditAppendCalls.push(entry);
      })
    } as unknown as RetryHandlerDeps['auditWriter'],
    getRetryCap: () => tracker.retryCap,
    persistTransition: async (prev: WorkflowRun, next: WorkflowRun) => {
      tracker.storeCalls.push({ prev, next });
      return next;
    }
  };
  return { handler: new RetryHandler(deps), tracker, deps };
}

describe('Feature 034 Item 047 — RetryHandler (extracted from workflow-controller)', () => {
  describe('handleDelayedRetry — under cap', () => {
    let beforeMs: number;

    beforeEach(() => {
      beforeMs = Date.now();
    });

    it('persists paused state, appends phase result, increments delayedRetryCount, arms the retry deadline (transient_error)', async () => {
      const { handler, tracker } = makeHandler();
      const run = makeRun({ delayedRetryCount: 0 });
      const phaseResult = makePhaseResult();

      const result = await handler.handleDelayedRetry(run, 1, phaseResult, 'transient_error', null, null);

      expect(result.status).toBe('paused');
      expect(result.delayedRetryCount).toBe(1);
      expect(result.pendingRetryCause).toBe('transient_error');
      expect(result.pendingRetryAt).not.toBeNull();
      expect(result.phasesCompleted).toHaveLength(1);
      expect(result.phasesCompleted[0]).toBe(phaseResult);

      // Backoff is fixed for transient errors.
      const offset = result.pendingRetryAt! - beforeMs;
      expect(offset).toBeGreaterThanOrEqual(TRANSIENT_BACKOFF_MS - 50);

      // The deadline is armed with the computed backoff.
      expect(tracker.armCalls).toHaveLength(1);
      expect(tracker.armCalls[0]).toMatchObject({
        cause: 'transient_error',
        delayMs: TRANSIENT_BACKOFF_MS
      });
    });

    it('uses the fixed RATE_LIMIT_BACKOFF_MS fallback when resetsAtMs is null', async () => {
      const { handler, tracker } = makeHandler();
      const run = makeRun({ delayedRetryCount: 0 });
      const phaseResult = makePhaseResult({ result: 'rate_limited' });

      const result = await handler.handleDelayedRetry(run, 1, phaseResult, 'rate_limit', null, 'over rate limit');

      expect(result.pendingRetryCause).toBe('rate_limit');
      expect(tracker.armCalls[0].delayMs).toBe(RATE_LIMIT_BACKOFF_MS);
    });

    it('uses the dynamic delta + buffer when resetsAtMs is parseable', async () => {
      const { handler, tracker } = makeHandler();
      const run = makeRun({ delayedRetryCount: 0 });
      const phaseResult = makePhaseResult({ result: 'rate_limited' });
      // 10 minutes in the future.
      const resetsAtMs = Date.now() + 10 * 60 * 1000;

      await handler.handleDelayedRetry(run, 1, phaseResult, 'rate_limit', resetsAtMs, 'over rate limit');

      const armedFor = tracker.armCalls[0].delayMs;
      // dynamicWait = (resetsAtMs - now) + RETRY_BUFFER_MS ≈ 10min + 60s.
      expect(armedFor).toBeGreaterThan(10 * 60 * 1000);
      expect(armedFor).toBeLessThan(12 * 60 * 1000);
    });

    it('emits retry-scheduled audit with the pre-buffer resetsAtMs (NOT + RETRY_BUFFER_MS) — CLAUDE.md hard rule', async () => {
      const { handler, tracker } = makeHandler();
      const run = makeRun({ delayedRetryCount: 0 });
      const phaseResult = makePhaseResult({ result: 'rate_limited' });
      const resetsAtMs = Date.now() + 5 * 60 * 1000;

      await handler.handleDelayedRetry(run, 1, phaseResult, 'rate_limit', resetsAtMs, 'over rate limit');

      const audit = tracker.auditAppendCalls.find((c) => c.eventType === 'retry-scheduled');
      expect(audit).toBeDefined();
      const payload = audit!.payload as Record<string, unknown>;
      expect(payload.cause).toBe('rate_limit');
      expect(payload.resetsAtMs).toBe(resetsAtMs);
      // scheduledAt should equal Date.now()+backoff at the moment of mutation
      // but importantly should differ from resetsAtMs by RETRY_BUFFER_MS.
      const scheduledAt = payload.scheduledAt as number;
      expect(scheduledAt).toBeGreaterThan(resetsAtMs);
      expect(payload.delayedRetryCount).toBe(1);
    });

    it('logs a single DEBUG line carrying the rate-limit message + parsed epoch + computed backoff (BUG-002 / FR-017)', async () => {
      const { handler, tracker } = makeHandler();
      const run = makeRun({ delayedRetryCount: 0 });
      const phaseResult = makePhaseResult({ result: 'rate_limited' });
      const resetsAtMs = Date.now() + 3 * 60 * 1000;
      const cliMessage = 'rate-limit reached; please retry after 1:10am';

      await handler.handleDelayedRetry(run, 1, phaseResult, 'rate_limit', resetsAtMs, cliMessage);

      const retryDebug = tracker.debugCalls.find((c) =>
        c.msg.includes('delayed-retry: scheduling backoff')
      );
      expect(retryDebug).toBeDefined();
      const ctx = retryDebug!.ctx as Record<string, unknown>;
      expect(ctx.cause).toBe('rate_limit');
      expect(ctx.resetsAtMs).toBe(resetsAtMs);
      expect(ctx.rateLimitMessage).toBe(cliMessage);
      expect(typeof ctx.backoffMs).toBe('number');
      expect(typeof ctx.scheduledAt).toBe('number');
    });

    it('arms the deadline against the queue that owns the Run (Feature 093 FR-024)', async () => {
      const { handler, tracker } = makeHandler({ queueId: 'queue-b' });
      const run = makeRun({ delayedRetryCount: 0 });
      const phaseResult = makePhaseResult();

      await handler.handleDelayedRetry(run, 1, phaseResult, 'transient_error', null, null);

      // The arm names a queue. Unaddressed, N Runs collapse onto one deadline
      // and the last one to schedule silently owns the window's only timer.
      expect(tracker.armCalls).toHaveLength(1);
      expect(tracker.armCalls[0].queueId).toBe('queue-b');
    });

    it('persists the retry state; whether a deadline can be armed is the coordinator\'s', async () => {
      // The handler's job is the state mutation; arming is the coordinator's
      // (see tests/unit/services/retry-coordinator.test.ts).
      const { handler, tracker } = makeHandler();
      const run = makeRun({ delayedRetryCount: 0 });
      const phaseResult = makePhaseResult();

      const result = await handler.handleDelayedRetry(run, 1, phaseResult, 'transient_error', null, null);

      expect(result.status).toBe('paused');
      expect(result.delayedRetryCount).toBe(1);
      expect(result.pendingRetryAt).not.toBeNull();
      expect(tracker.warnCalls).toEqual([]);
    });
  });

  describe('handleDelayedRetry — at cap', () => {
    it('delegates to scheduleQueuePauseAndFail when delayedRetryCount === cap - 1', async () => {
      const { handler, tracker } = makeHandler();
      const run = makeRun({ delayedRetryCount: DELAYED_RETRY_CAP - 1, currentPhase: 'plan' });
      const phaseResult = makePhaseResult({ phase: 'plan' });

      const result = await handler.handleDelayedRetry(run, 3, phaseResult, 'transient_error', null, null);

      // Cap path: count reaches cap, pending fields are null, queue is paused.
      expect(result.status).toBe('paused');
      expect(result.delayedRetryCount).toBe(DELAYED_RETRY_CAP);
      expect(result.pendingRetryAt).toBeNull();
      expect(result.pendingRetryCause).toBeNull();

      // Queue paused with the owning queue id, reason format, and pauseSource (Round 10 H24).
      expect(tracker.setQueuePausedStateCalls).toEqual([
        [true, 'queue-a', `retry-cap-exhausted:${run.id}`, 'retry-cap']
      ]);
      // In-flight task paused with `phase-paused`.
      expect(tracker.pauseTaskCalls).toEqual([[run.featureId, 'phase-paused']]);

      // Audit event emitted.
      const audit = tracker.auditAppendCalls.find((c) => c.eventType === 'queue-paused');
      expect(audit).toBeDefined();
      const payload = audit!.payload as Record<string, unknown>;
      expect(payload.reason).toBe('retry-cap-exhausted');
      expect(payload.cause).toBe('transient_error');
      expect(payload.delayedRetryCount).toBe(DELAYED_RETRY_CAP);

      // Operator notified.
      expect(tracker.notifierWarnCalls).toHaveLength(1);
      expect(tracker.notifierWarnCalls[0]).toContain('delayed-retry cap');
      expect(tracker.notifierWarnCalls[0]).toContain(String(DELAYED_RETRY_CAP));
    });

    it('honors a custom retryCap from getRetryCap', async () => {
      const { handler, tracker } = makeHandler({ retryCap: 2 });
      const run = makeRun({ delayedRetryCount: 1 });
      const phaseResult = makePhaseResult();

      const result = await handler.handleDelayedRetry(run, 1, phaseResult, 'transient_error', null, null);

      expect(result.delayedRetryCount).toBe(2);
      expect(tracker.setQueuePausedStateCalls).toEqual([
        [true, 'queue-a', `retry-cap-exhausted:${run.id}`, 'retry-cap']
      ]);
    });
  });

  describe('scheduleQueuePauseAndFail', () => {
    it('clears the pending pair when the cap is reached (CLAUDE.md pair invariant)', async () => {
      const { handler, tracker } = makeHandler();
      const run = makeRun({
        delayedRetryCount: DELAYED_RETRY_CAP - 1,
        pendingRetryAt: 1_700_000_001_000,
        pendingRetryCause: 'rate_limit'
      });
      const phaseResult = makePhaseResult();

      const result = await handler.scheduleQueuePauseAndFail(run, 2, phaseResult, 'rate_limit');

      expect(result.pendingRetryAt).toBeNull();
      expect(result.pendingRetryCause).toBeNull();
      expect(result.delayedRetryCount).toBe(DELAYED_RETRY_CAP);
      expect(tracker.statusBarCalls).toHaveLength(1);
    });

    it('Round 10 H24 — forwards the owning non-default queueId to transitionToScheduledRestore', async () => {
      const transitionToScheduledRestore = vi.fn(async () => undefined);
      const emitSystemPauseRestoreUnavailable = vi.fn(async () => undefined);
      const { deps } = makeHandler({ queueId: 'queue-b' });
      const nowMs = 1_750_000_000_000;
      const handler = new RetryHandler({
        ...deps,
        clock: () => nowMs,
        getGuardedRunService: () => ({
          transitionToScheduledRestore,
          emitSystemPauseRestoreUnavailable
        })
      });
      const resetsAtSec = Math.floor((nowMs + 60 * 60 * 1000) / 1000);
      const stdout = `{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":${resetsAtSec}}}`;
      const run = makeRun({ delayedRetryCount: DELAYED_RETRY_CAP - 1 });
      const phaseResult = makePhaseResult({ result: 'rate_limited', stdoutSummary: stdout, stderrSummary: '' });

      await handler.scheduleQueuePauseAndFail(run, 1, phaseResult, 'rate_limit');

      expect(transitionToScheduledRestore).toHaveBeenCalledTimes(1);
      expect(transitionToScheduledRestore).toHaveBeenCalledWith(
        expect.objectContaining({ queueId: 'queue-b' })
      );
      expect(emitSystemPauseRestoreUnavailable).not.toHaveBeenCalled();
    });

    it('Round 10 H24 — forwards the owning non-default queueId to setQueuePausedState and emitSystemPauseRestoreUnavailable on fallback', async () => {
      const transitionToScheduledRestore = vi.fn(async () => undefined);
      const emitSystemPauseRestoreUnavailable = vi.fn(async () => undefined);
      const { deps, tracker } = makeHandler({ queueId: 'queue-b' });
      const handler = new RetryHandler({
        ...deps,
        clock: () => 1_750_000_000_000,
        getGuardedRunService: () => ({
          transitionToScheduledRestore,
          emitSystemPauseRestoreUnavailable
        })
      });
      const run = makeRun({ delayedRetryCount: DELAYED_RETRY_CAP - 1 });
      const phaseResult = makePhaseResult({
        result: 'rate_limited',
        stdoutSummary: 'unparseable reset',
        stderrSummary: ''
      });

      await handler.scheduleQueuePauseAndFail(run, 1, phaseResult, 'rate_limit');

      expect(transitionToScheduledRestore).not.toHaveBeenCalled();
      expect(tracker.setQueuePausedStateCalls).toEqual([
        [true, 'queue-b', `retry-cap-exhausted:${run.id}`, 'retry-cap']
      ]);
      expect(emitSystemPauseRestoreUnavailable).toHaveBeenCalledTimes(1);
      expect(emitSystemPauseRestoreUnavailable).toHaveBeenCalledWith(
        expect.objectContaining({ queueId: 'queue-b', fallbackReason: 'unparseable-reset' })
      );
    });
  });

  describe('maybeEmitRetryRecovered', () => {
    it('is a no-op when outcome !== "clean"', async () => {
      const { handler, tracker } = makeHandler();
      const run = makeRun({ delayedRetryCount: 3 });

      const result = await handler.maybeEmitRetryRecovered(run, 'transient_error');

      expect(result).toBe(run);
      expect(tracker.storeCalls).toHaveLength(0);
      expect(tracker.auditAppendCalls).toHaveLength(0);
    });

    it('is a no-op when delayedRetryCount === 0', async () => {
      const { handler, tracker } = makeHandler();
      const run = makeRun({ delayedRetryCount: 0 });

      const result = await handler.maybeEmitRetryRecovered(run, 'clean');

      expect(result).toBe(run);
      expect(tracker.storeCalls).toHaveLength(0);
      expect(tracker.auditAppendCalls).toHaveLength(0);
    });

    it('resets counters and emits retry-recovered with priorDelayedRetryCount when clean after retry', async () => {
      const { handler, tracker } = makeHandler();
      const run = makeRun({
        delayedRetryCount: 2,
        pendingRetryAt: 1_700_000_001_000,
        pendingRetryCause: 'transient_error'
      });

      const result = await handler.maybeEmitRetryRecovered(run, 'clean');

      expect(result.delayedRetryCount).toBe(0);
      expect(result.pendingRetryAt).toBeNull();
      expect(result.pendingRetryCause).toBeNull();

      const audit = tracker.auditAppendCalls.find((c) => c.eventType === 'retry-recovered');
      expect(audit).toBeDefined();
      const payload = audit!.payload as Record<string, unknown>;
      expect(payload.priorDelayedRetryCount).toBe(2);
      expect(payload.runId).toBe(run.id);
    });
  });

  describe('appendManualRetryAudit', () => {
    it('emits a retry-manual audit event with outcome=info', async () => {
      const { handler, tracker } = makeHandler();

      await handler.appendManualRetryAudit({
        runId: 'run-9',
        phase: 'tasks',
        iteration: 4,
        payload: { runId: 'run-9', phaseId: 'tasks', prevDelayedRetryCount: 1, queueUnpaused: true }
      });

      expect(tracker.auditAppendCalls).toHaveLength(1);
      const entry = tracker.auditAppendCalls[0];
      expect(entry.eventType).toBe('retry-manual');
      expect(entry.outcome).toBe('info');
      expect(entry.runId).toBe('run-9');
      expect(entry.phase).toBe('tasks');
      const payload = entry.payload as Record<string, unknown>;
      expect(payload.queueUnpaused).toBe(true);
    });
  });

  describe('audit-writer absent', () => {
    it('does not throw when auditWriter is null (no-op for audit emission)', async () => {
      const { tracker, deps } = makeHandler();
      (deps as { auditWriter: unknown }).auditWriter = null;
      const handlerWithoutAudit = new RetryHandler(deps);

      const run = makeRun({ delayedRetryCount: 0 });
      const phaseResult = makePhaseResult();
      const result = await handlerWithoutAudit.handleDelayedRetry(run, 1, phaseResult, 'transient_error', null, null);

      expect(result.delayedRetryCount).toBe(1);
      // No audits were appended (we replaced the writer).
      expect(tracker.auditAppendCalls).toHaveLength(0);
    });

    it('swallows audit-writer.append errors with a WARN', async () => {
      const { tracker, deps } = makeHandler();
      (deps as { auditWriter: unknown }).auditWriter = {
        append: async () => {
          throw new Error('write failed');
        }
      };
      const handlerWithFailingAudit = new RetryHandler(deps);

      const run = makeRun({ delayedRetryCount: 0 });
      const phaseResult = makePhaseResult();
      // Should not throw despite the failing audit writer.
      await expect(
        handlerWithFailingAudit.handleDelayedRetry(run, 1, phaseResult, 'transient_error', null, null)
      ).resolves.toBeDefined();
      expect(tracker.warnCalls.some((m) => m.includes('audit append failed'))).toBe(true);
    });
  });

  describe('Round 9 Wave 2.4 — deterministic multi-queue delayed-retry jitter', () => {
    it('adds bounded deterministic [0, 5000] ms jitter ONLY when globalConcurrencyCap > 1, preserving reset deadlines, out-of-credits fallback, retry caps, and blockOwnedRetry', async () => {
      const jitterA = computeDelayedRetryJitterMs('run-queue-alpha', 0);
      const jitterB = computeDelayedRetryJitterMs('run-queue-beta', 0);
      expect(jitterA).toBe(computeDelayedRetryJitterMs('run-queue-alpha', 0));
      expect(jitterA).toBeGreaterThanOrEqual(0);
      expect(jitterA).toBeLessThanOrEqual(DELAYED_RETRY_JITTER_MAX_MS);
      expect(jitterB).toBeGreaterThanOrEqual(0);
      expect(jitterB).toBeLessThanOrEqual(DELAYED_RETRY_JITTER_MAX_MS);
      expect(jitterA).not.toBe(jitterB);

      const { deps, tracker } = makeHandler();
      (deps.store as unknown as { getGlobalConcurrencyCap: () => number }).getGlobalConcurrencyCap =
        () => 3;
      const multiHandler = new RetryHandler(deps);

      const resetsAtMs = Date.now() + 5 * 60 * 1000;
      const runA = makeRun({ id: 'run-queue-alpha', delayedRetryCount: 0 });
      const runB = makeRun({ id: 'run-queue-beta', delayedRetryCount: 0 });

      await multiHandler.handleDelayedRetry(
        runA,
        1,
        makePhaseResult({ result: 'rate_limited' }),
        'rate_limit',
        resetsAtMs,
        'rate limited'
      );
      await multiHandler.handleDelayedRetry(
        runB,
        1,
        makePhaseResult({ result: 'rate_limited' }),
        'rate_limit',
        resetsAtMs,
        'rate limited'
      );

      const armA = tracker.armCalls[0];
      const armB = tracker.armCalls[1];
      expect(armA).toBeDefined();
      expect(armB).toBeDefined();
      // Provider reset deadline + RETRY_BUFFER_MS is never shortened.
      expect(armA!.delayMs).toBeGreaterThanOrEqual(5 * 60 * 1000 + 60_000 - 1_000);
      expect(armB!.delayMs).toBeGreaterThanOrEqual(5 * 60 * 1000 + 60_000 - 1_000);
      // Concurrent runs spread apart by their deterministic jitter difference.
      expect(Math.abs(armA!.delayMs - armB!.delayMs)).toBeGreaterThan(0);

      // Past-timestamp `out-of-credits` still takes full 60-min RATE_LIMIT_BACKOFF_MS + jitter (Hard Rule 37).
      const pastReset = Date.now() - 60_000;
      await multiHandler.handleDelayedRetry(
        runA,
        1,
        makePhaseResult({ result: 'rate_limited' }),
        'rate_limit',
        pastReset,
        'out of credits',
        'out-of-credits'
      );
      expect(tracker.armCalls[2]?.delayMs).toBe(RATE_LIMIT_BACKOFF_MS + jitterA);

      // Audit payload still carries pre-buffer resetsAtMs unchanged (Hard Rule 27).
      const firstAudit = tracker.auditAppendCalls[0]?.payload as Record<string, unknown> | undefined;
      expect(firstAudit?.resetsAtMs).toBe(resetsAtMs);

      // Workflow block-owned availability retries remain a no-op (never double-jittered).
      const blocked = await multiHandler.handleDelayedRetry(
        runA,
        1,
        makePhaseResult({ result: 'rate_limited' }),
        'rate_limit',
        resetsAtMs,
        'rate limited',
        undefined,
        { blockOwnedRetry: true }
      );
      expect(blocked).toBe(runA);
      expect(tracker.armCalls).toHaveLength(3);
    });
  });
});
