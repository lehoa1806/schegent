/**
 * FR-R9-02 (SC-003, FR-005..FR-008) — Single-batch atomic terminal projection,
 * monotonic `taskRevision` supersession (same-millisecond and legacy fallback),
 * Feature 226 FR-002 missing-row `__unattributed__` history creation, ownership/race
 * refusal leaving zero partial commits, idempotent replay, and bounded primary-only
 * periodic replay.
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_QUEUE_ID, HISTORY_UNATTRIBUTED_QUEUE_ID } from '../../../src/contracts/queue-identity';
import { SanitizedLogger } from '../../../src/lib/logger';
import { QueueManager } from '../../../src/queue/queue-manager';
import { HistoryRecorder } from '../../../src/services/history-recorder';
import { SqliteApplicationStore } from '../../../src/services/sqlite-store';
import { TerminalTransitionCoordinator } from '../../../src/services/terminal-transition-coordinator';
import {
  commitLiveTerminalTransitionAtomically,
  isAtomicallyProjectedTerminalRun,
  isPreemptedByCancelRefusal,
  isSuppressedTerminalRefusal
} from '../../../src/services/terminal-transition-refusal';
import { HistoryStore } from '../../../src/state/history-store';
import { unfencedCommit } from '../../../src/state/ownership-claim';
import { createSwitchableOperationalMemento } from '../../../src/state/sqlite-operational-backing';
import { LIVE_RUN_STATUSES, type WorkflowRun } from '../../../src/state/workflow-run';
import {
  KEYS,
  WorkspaceStateStore,
  type Memento
} from '../../../src/state/workspace-state';
import { removeTempRoot } from '../../temp-root-cleanup';

function createMemoryMemento(): Memento {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string): T | undefined {
      return map.get(key) as T | undefined;
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) map.delete(key);
      else map.set(key, value);
    }
  };
}

function makeRun(id: string, featureId: string, status: WorkflowRun['status'], now: number): WorkflowRun {
  return {
    id,
    featureId,
    featureDir: `specs/${featureId}`,
    status,
    currentPhase: status === 'completed' ? 'done' : 'implement',
    currentIteration: 1,
    startedAt: now - 1_000,
    lastTransitionAt: now,
    phasesCompleted: [],
    lastError:
      status === 'failed'
        ? { code: 'phase-failed', message: 'boom', phase: 'implement', iteration: 1, at: now }
        : null,
    pendingRetryAt: null,
    pendingRetryCause: null,
    delayedRetryCount: 0,
    manualPauseAt: null,
    manualPauseCause: null,
    resumeTargetPhaseId: null,
    creditPause: null,
    phaseBreakpoints: [],
    phaseOverrides: [],
    ...(status === 'failed' ? { failureCause: 'phase_failed' as const } : {})
  } as WorkflowRun;
}

describe('FR-R9-02 — Single-batch terminal projection & bounded periodic replay', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) {
      await removeTempRoot(dir);
    }
  });

  async function buildHarness() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-term-batch-'));
    tempDirs.push(dir);
    const logger = new SanitizedLogger();
    const sqlite = SqliteApplicationStore.openInMemory();
    const memento = createSwitchableOperationalMemento(createMemoryMemento(), logger);
    const backing = memento.attachSqlite(sqlite, 'scope-term');
    const store = new WorkspaceStateStore(memento, logger);
    await store.initialize();
    const queue = new QueueManager(store, logger);
    const historyStore = new HistoryStore(store);
    const writtenDescriptions = new Map<string, string>();
    const historyRecorder = new HistoryRecorder({
      historyStore,
      logger,
      queueIdForTask: (taskId) => queue.queueIdForExistingTask(taskId),
      originForTask: () => null,
      descriptions: {
        write: async (runId, text) => {
          writtenDescriptions.set(runId, text);
          return { kind: 'evidence', runId, sha256: 'a'.repeat(64), bytes: text.length } as never;
        },
        remove: async (runId) => {
          writtenDescriptions.delete(runId);
        }
      }
    });
    const coordinator = new TerminalTransitionCoordinator(store, queue, historyRecorder, logger);
    return { dir, logger, sqlite, memento, backing, store, queue, historyStore, historyRecorder, coordinator };
  }

  it.each(['completed', 'failed', 'canceled'] as const)(
    'commits %s terminal projection (Run + Task + History + intent clear) in exactly 1 atomic batch after durable begin()',
    async (terminalStatus) => {
      const h = await buildHarness();
      try {
        const now = Date.now();
        const enq = await h.queue.enqueue(`Task for ${terminalStatus}`, { queueId: DEFAULT_QUEUE_ID });
        const taskId = enq.id;
        const liveRun = makeRun(`run-${terminalStatus}`, taskId, 'running', now);
        await h.store.admitRunAtomically(
          DEFAULT_QUEUE_ID,
          liveRun,
          (q) => ({
            queue: {
              ...q,
              inFlightId: taskId,
              requests: q.requests.map((r) =>
                r.id === taskId ? { ...r, status: 'in-flight', runId: liveRun.id, startedAt: now, updatedAt: now } : r
              )
            },
            result: undefined
          }),
          unfencedCommit('test-fixture')
        );
        expect(h.store.getRequest(taskId)?.taskRevision).toBe(1);

        const terminalRun = makeRun(liveRun.id, taskId, terminalStatus, now + 50);
        const batchSpy = vi.spyOn(h.backing, 'updateBatch');

        // 1. Durable intent write (`begin`)
        const createdAt = await h.coordinator.begin(terminalRun, `Task for ${terminalStatus}`);
        expect(createdAt).not.toBeNull();
        const intentMap: Readonly<Partial<Record<string, { readonly taskRevision?: number }>>> =
          h.store.getTerminalTransitionIntents();
        expect(intentMap[liveRun.id]?.taskRevision).toBe(1);
        expect(batchSpy).toHaveBeenCalledTimes(1);

        // 2. Single atomic projection batch (Run + Task + History + intent clear)
        const committed = await commitLiveTerminalTransitionAtomically(
          {
            store: h.store,
            queue: h.queue,
            historyRecorder: h.historyRecorder,
            terminalTransitions: h.coordinator,
            allowedLiveStatuses: LIVE_RUN_STATUSES
          },
          liveRun,
          terminalRun,
          DEFAULT_QUEUE_ID,
          createdAt,
          `Task for ${terminalStatus}`
        );
        expect(isAtomicallyProjectedTerminalRun(committed)).toBe(true);
        expect(batchSpy).toHaveBeenCalledTimes(2);
        const secondCallKeys = batchSpy.mock.calls.at(1)?.at(0)?.map((e) => e.key) ?? [];
        expect(new Set(secondCallKeys)).toEqual(
          new Set([KEYS.run, KEYS.queue, KEYS.history, KEYS.terminalTransitionIntent])
        );

        // 3. `complete()` in driver `finally` adds ZERO extra SQLite commits
        await h.coordinator.complete(committed, `Task for ${terminalStatus}`);
        expect(batchSpy).toHaveBeenCalledTimes(2);

        // Verify all 4 durable projections
        expect(h.store.getRun(DEFAULT_QUEUE_ID)?.status).toBe(terminalStatus);
        const finishedTask = h.store.getRequest(taskId);
        expect(finishedTask?.status).toBe(terminalStatus);
        expect(finishedTask?.taskRevision).toBe(2);
        expect(h.store.getTerminalTransitionIntents()).toEqual({});
        const hist = h.store.getHistory() as Array<{ runId: string; terminalStatus: string }>;
        expect(hist.filter((e) => e.runId === liveRun.id && e.terminalStatus === terminalStatus)).toHaveLength(1);
      } finally {
        h.sqlite.close();
      }
    }
  );

  it('replays an interrupted terminal transition atomically in 1 batch and stays idempotent across repeat replay', async () => {
    const h = await buildHarness();
    try {
      const now = Date.now();
      const enq = await h.queue.enqueue('Crash recovery task', { queueId: DEFAULT_QUEUE_ID });
      const taskId = enq.id;
      const liveRun = makeRun('run-crash-1', taskId, 'running', now);
      await h.store.admitRunAtomically(
        DEFAULT_QUEUE_ID,
        liveRun,
        (q) => ({
          queue: {
            ...q,
            inFlightId: taskId,
            requests: q.requests.map((r) =>
              r.id === taskId ? { ...r, status: 'in-flight', runId: liveRun.id, startedAt: now, updatedAt: now } : r
            )
          },
          result: undefined
        }),
        unfencedCommit('test-fixture')
      );
      const terminalRun = makeRun(liveRun.id, taskId, 'completed', now + 10);
      await h.coordinator.begin(terminalRun, 'Crash recovery task');

      const batchSpy = vi.spyOn(h.backing, 'updateBatch');
      await h.coordinator.replay();
      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(h.store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('completed');
      expect(h.store.getRequest(taskId)?.status).toBe('completed');
      expect(h.store.getTerminalTransitionIntents()).toEqual({});
      expect(h.store.getHistory()).toHaveLength(1);

      // Repeat replay is a zero-write no-op
      await h.coordinator.replay();
      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(h.store.getHistory()).toHaveLength(1);
    } finally {
      h.sqlite.close();
    }
  });

  it('rejects a stale terminal replay via monotonic taskRevision even within the exact same millisecond (FR-007)', async () => {
    vi.useFakeTimers();
    const fixedNow = 1_765_100_000_000;
    vi.setSystemTime(fixedNow);
    const h = await buildHarness();
    try {
      const enq = await h.queue.enqueue('Same-ms resume task', { queueId: DEFAULT_QUEUE_ID });
      const taskId = enq.id;
      const run = makeRun('run-same-ms', taskId, 'running', fixedNow);
      await h.store.admitRunAtomically(
        DEFAULT_QUEUE_ID,
        run,
        (q) => ({
          queue: {
            ...q,
            inFlightId: taskId,
            requests: q.requests.map((r) =>
              r.id === taskId ? { ...r, status: 'in-flight', runId: run.id, startedAt: fixedNow, updatedAt: fixedNow } : r
            )
          },
          result: undefined
        }),
        unfencedCommit('test-fixture')
      );
      // Journal stale failure intent at taskRevision = 1, createdAt = fixedNow
      await h.coordinator.begin(makeRun(run.id, taskId, 'failed', fixedNow), 'Same-ms resume task');
      const intentMap: Readonly<Partial<Record<string, { readonly taskRevision?: number }>>> =
        h.store.getTerminalTransitionIntents();
      expect(intentMap[run.id]?.taskRevision).toBe(1);

      // Supersede task within the EXACT SAME millisecond (updatedAt === fixedNow, pause -> resume bumps taskRevision to 3)
      await h.store.updateQueue(
        (q) => ({
          queue: {
            ...q,
            requests: q.requests.map((r) =>
              r.id === taskId ? { ...r, status: 'paused', pauseCause: 'manually-paused-task', updatedAt: fixedNow } : r
            )
          },
          result: undefined
        }),
        DEFAULT_QUEUE_ID,
        unfencedCommit('test-fixture')
      );
      await h.store.updateQueue(
        (q) => ({
          queue: {
            ...q,
            requests: q.requests.map((r) =>
              r.id === taskId ? { ...r, status: 'in-flight', pauseCause: null, updatedAt: fixedNow } : r
            )
          },
          result: undefined
        }),
        DEFAULT_QUEUE_ID,
        unfencedCommit('test-fixture')
      );
      expect(h.store.getRequest(taskId)?.updatedAt).toBe(fixedNow);
      expect(h.store.getRequest(taskId)?.taskRevision).toBe(3);

      await h.coordinator.replay();
      // Stale intent dropped; live task & run stayed active
      expect(h.store.getRequest(taskId)?.status).toBe('in-flight');
      expect(h.store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('running');
      expect(h.store.getTerminalTransitionIntents()).toEqual({});
      expect(h.store.getHistory()).toHaveLength(0);
    } finally {
      h.sqlite.close();
    }
  });

  it('records __unattributed__ history and clears intent when both Run and Task are missing (Feature 226 FR-002)', async () => {
    const h = await buildHarness();
    try {
      const ghostRun = makeRun('run-ghost', 'task-deleted', 'completed', Date.now());
      await h.coordinator.begin(ghostRun, 'Deleted task completion');
      await h.coordinator.replay();
      expect(h.store.getTerminalTransitionIntents()).toEqual({});
      const map = h.store.getHistoryMap();
      const unattributed = (map[HISTORY_UNATTRIBUTED_QUEUE_ID] ?? []) as Array<{ runId: string }>;
      expect(unattributed.map((e) => e.runId)).toEqual(['run-ghost']);
    } finally {
      h.sqlite.close();
    }
  });

  it('leaves zero partial commits and abandons own intent on ownership-lost / race refusal', async () => {
    const h = await buildHarness();
    try {
      const now = Date.now();
      const enq = await h.queue.enqueue('Fenced task', { queueId: DEFAULT_QUEUE_ID });
      const taskId = enq.id;
      const liveRun = makeRun('run-fenced', taskId, 'running', now);
      await h.store.admitRunAtomically(
        DEFAULT_QUEUE_ID,
        liveRun,
        (q) => ({
          queue: {
            ...q,
            inFlightId: taskId,
            requests: q.requests.map((r) =>
              r.id === taskId ? { ...r, status: 'in-flight', runId: liveRun.id, startedAt: now, updatedAt: now } : r
            )
          },
          result: undefined
        }),
        unfencedCommit('test-fixture')
      );
      h.store.bindRunClaimSource({
        claimFor: () => null,
        tenureOf: () => ({
          state: 'lost',
          claim: { resource: 'queue:default', ownerId: 'owner-1', fence: 1 },
          reason: 'superseded',
          lostAt: now
        })
      });
      const terminalRun = makeRun(liveRun.id, taskId, 'completed', now + 5);
      const createdAt = await h.coordinator.begin(terminalRun, 'Fenced task');
      const result = await commitLiveTerminalTransitionAtomically(
        {
          store: h.store,
          queue: h.queue,
          historyRecorder: h.historyRecorder,
          terminalTransitions: h.coordinator,
          allowedLiveStatuses: LIVE_RUN_STATUSES
        },
        liveRun,
        terminalRun,
        DEFAULT_QUEUE_ID,
        createdAt,
        'Fenced task'
      );
      expect(isSuppressedTerminalRefusal(result)).toBe(true);
      expect(h.store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('running');
      expect(h.store.getRequest(taskId)?.status).toBe('in-flight');
      expect(h.store.getHistory()).toHaveLength(0);
      expect(h.store.getTerminalTransitionIntents()).toEqual({});
    } finally {
      h.sqlite.close();
    }
  });

  it('bounds periodic replay per tick and strictly skips replay on non-primary windows (FR-008)', async () => {
    vi.useFakeTimers();
    const h = await buildHarness();
    try {
      const now = Date.now();
      for (let i = 1; i <= 5; i += 1) {
        await h.coordinator.begin(makeRun(`run-p-${i}`, `missing-${i}`, 'completed', now + i), `Task ${i}`);
      }
      expect(Object.keys(h.store.getTerminalTransitionIntents())).toHaveLength(5);

      let primary = false;
      const periodic = h.coordinator.startPeriodicReplay({
        intervalMs: 1_000,
        maxPerTick: 2,
        isPrimary: () => primary
      });
      try {
        // Secondary window: zero intents replayed
        await vi.advanceTimersByTimeAsync(2_500);
        expect(Object.keys(h.store.getTerminalTransitionIntents())).toHaveLength(5);

        // Primary window: replays at most 2 intents on tick 1
        primary = true;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(Object.keys(h.store.getTerminalTransitionIntents())).toHaveLength(3);

        // Next tick replays 2 more
        await vi.advanceTimersByTimeAsync(1_000);
        expect(Object.keys(h.store.getTerminalTransitionIntents())).toHaveLength(1);
      } finally {
        periodic.dispose();
      }

      // After dispose: remaining intent stays untouched
      await vi.advanceTimersByTimeAsync(5_000);
      expect(Object.keys(h.store.getTerminalTransitionIntents())).toHaveLength(1);
    } finally {
      h.sqlite.close();
    }
  });

  it('rejects live projection when taskRevision supersedes terminal intent with zero partial commit', async () => {
    const h = await buildHarness();
    try {
      const now = Date.now();
      const enq = await h.queue.enqueue('Superseded live task', { queueId: DEFAULT_QUEUE_ID });
      const taskId = enq.id;
      const liveRun = makeRun('run-live-sup', taskId, 'running', now);
      await h.store.admitRunAtomically(
        DEFAULT_QUEUE_ID,
        liveRun,
        (q) => ({
          queue: {
            ...q,
            inFlightId: taskId,
            requests: q.requests.map((r) =>
              r.id === taskId ? { ...r, status: 'in-flight', runId: liveRun.id, startedAt: now, updatedAt: now } : r
            )
          },
          result: undefined
        }),
        unfencedCommit('test-fixture')
      );
      const terminalRun = makeRun(liveRun.id, taskId, 'completed', now + 5);
      const createdAt = await h.coordinator.begin(terminalRun, 'Superseded live task');

      // Same-millisecond lifecycle transition bumps taskRevision while run is still live
      await h.store.updateQueue(
        (q) => ({
          queue: {
            ...q,
            requests: q.requests.map((r) =>
              r.id === taskId ? { ...r, retryCount: r.retryCount + 1, updatedAt: now } : r
            )
          },
          result: undefined
        }),
        DEFAULT_QUEUE_ID,
        unfencedCommit('test-fixture')
      );

      const result = await commitLiveTerminalTransitionAtomically(
        {
          store: h.store,
          queue: h.queue,
          historyRecorder: h.historyRecorder,
          terminalTransitions: h.coordinator,
          allowedLiveStatuses: LIVE_RUN_STATUSES
        },
        liveRun,
        terminalRun,
        DEFAULT_QUEUE_ID,
        createdAt,
        'Superseded live task'
      );
      expect(isSuppressedTerminalRefusal(result)).toBe(true);
      expect(isPreemptedByCancelRefusal(result)).toBe(false);
      expect(h.store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('running');
      expect(h.store.getHistory()).toHaveLength(0);

      // Refused live 'canceled' transition (superseded taskRevision while persisted run is still 'running')
      // must be SUPPRESSED, NOT misclassified as preemptedByCancel!
      const cancelRun = makeRun(liveRun.id, taskId, 'canceled', now + 6);
      const cancelCreatedAt = await h.coordinator.begin(cancelRun, 'Superseded live task');
      await h.store.updateQueue(
        (q) => ({
          queue: {
            ...q,
            requests: q.requests.map((r) =>
              r.id === taskId ? { ...r, retryCount: r.retryCount + 1, updatedAt: now } : r
            )
          },
          result: undefined
        }),
        DEFAULT_QUEUE_ID,
        unfencedCommit('test-fixture')
      );
      const cancelResult = await commitLiveTerminalTransitionAtomically(
        {
          store: h.store,
          queue: h.queue,
          historyRecorder: h.historyRecorder,
          terminalTransitions: h.coordinator,
          allowedLiveStatuses: LIVE_RUN_STATUSES
        },
        liveRun,
        cancelRun,
        DEFAULT_QUEUE_ID,
        cancelCreatedAt,
        'Superseded live task'
      );
      expect(isSuppressedTerminalRefusal(cancelResult)).toBe(true);
      expect(isPreemptedByCancelRefusal(cancelResult)).toBe(false);
      expect(h.store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('running');
      expect(h.store.getRequest(taskId)?.status).toBe('in-flight');
      expect(h.store.getHistory()).toHaveLength(0);
      expect(h.store.getTerminalTransitionIntents()).toEqual({});
    } finally {
      h.sqlite.close();
    }
  });

  it('skips history when skipHistory is true and refuses recovery commit when primacy is lost', async () => {
    const h = await buildHarness();
    try {
      const now = Date.now();
      const enq = await h.queue.enqueue('Lock-held start fail', { queueId: DEFAULT_QUEUE_ID });
      const liveRun = makeRun('run-skip-hist', enq.id, 'running', now);
      await h.store.admitRunAtomically(
        DEFAULT_QUEUE_ID,
        liveRun,
        (q) => ({
          queue: {
            ...q,
            inFlightId: enq.id,
            requests: q.requests.map((r) =>
              r.id === enq.id ? { ...r, status: 'in-flight', runId: liveRun.id, startedAt: now, updatedAt: now } : r
            )
          },
          result: undefined
        }),
        unfencedCommit('test-fixture')
      );
      const failedRun = makeRun(liveRun.id, enq.id, 'failed', now + 5);
      const createdAt = await h.coordinator.begin(failedRun, 'Lock-held start fail');
      const res = await commitLiveTerminalTransitionAtomically(
        {
          store: h.store,
          queue: h.queue,
          historyRecorder: h.historyRecorder,
          terminalTransitions: h.coordinator,
          allowedLiveStatuses: LIVE_RUN_STATUSES
        },
        liveRun,
        failedRun,
        DEFAULT_QUEUE_ID,
        createdAt,
        'Lock-held start fail',
        true
      );
      expect(isAtomicallyProjectedTerminalRun(res)).toBe(true);
      expect(h.store.getRequest(enq.id)?.status).toBe('failed');
      expect(h.store.getHistory()).toHaveLength(0);
      expect(h.store.getTerminalTransitionIntents()).toEqual({});

      // Recovery commit refuses when primacy source returns false
      await h.coordinator.begin(makeRun('run-no-primacy', 'gone-task', 'completed', now + 10), 'Gone');
      h.store.bindPrimacyClaimSource({ canCommitConnectedRun: async () => false });
      await h.coordinator.replay();
      // Ownership refusal leaves history unmutated
      expect(h.store.getHistory()).toHaveLength(0);
    } finally {
      h.sqlite.close();
    }
  });

  it('skips periodic replay tick when selfOwnerId getter returns undefined', async () => {
    vi.useFakeTimers();
    const h = await buildHarness();
    try {
      await h.coordinator.begin(makeRun('run-no-owner', 'missing-owner', 'completed', Date.now()), 'No owner');
      const periodic = h.coordinator.startPeriodicReplay({
        intervalMs: 500,
        maxPerTick: 2,
        isPrimary: () => true,
        selfOwnerId: () => undefined
      });
      try {
        await vi.advanceTimersByTimeAsync(1_500);
        expect(Object.keys(h.store.getTerminalTransitionIntents())).toEqual(['run-no-owner']);
      } finally {
        periodic.dispose();
      }
    } finally {
      h.sqlite.close();
    }
  });

  describe('Round 10 M131 — direct recovery-mode outcome coverage before helper extraction', () => {
    it('returns projected + rowGone when recovery replays a missing task row with history and clears intent in one batch', async () => {
      const h = await buildHarness();
      try {
        const now = Date.now();
        const ghostRun = makeRun('run-rec-missing', 'feat-missing', 'completed', now);
        await h.coordinator.begin(ghostRun, 'Missing task');
        const batchSpy = vi.spyOn(h.memento, 'updateBatch');

        const result = await h.store.projectTerminalTransitionAtomically({
          mode: 'recovery',
          run: ghostRun,
          finishTaskRow: () => ({ eligible: false, reason: 'missing' }),
          historyEntry: {
            queueId: HISTORY_UNATTRIBUTED_QUEUE_ID,
            entry: {
              runId: ghostRun.id,
              featureId: ghostRun.featureId,
              featureDir: ghostRun.featureDir,
              description: 'Missing task',
              status: 'completed',
              startedAt: ghostRun.startedAt,
              completedAt: now,
              durationMs: 1_000,
              phasesCompleted: [],
              finalPhase: 'done'
            } as never
          },
          clearIntent: true,
          now
        });

        expect(result.outcome).toBe('projected');
        expect(result.rowGone).toBe(true);
        expect(result.wroteKeys).toEqual([KEYS.history, KEYS.terminalTransitionIntent]);
        expect(batchSpy).toHaveBeenCalledTimes(1);
        expect(h.store.getTerminalTransitionIntents()).toEqual({});
        const unattributed = (h.store.getHistoryMap()[HISTORY_UNATTRIBUTED_QUEUE_ID] ?? []) as Array<{
          runId: string;
        }>;
        expect(unattributed.map((e) => e.runId)).toEqual(['run-rec-missing']);
      } finally {
        h.sqlite.close();
      }
    });

    it('returns projected when recovery replays an already-settled task row, appends history and clears intent in one batch', async () => {
      const h = await buildHarness();
      try {
        const now = Date.now();
        const enq = await h.queue.enqueue('Already settled task', { queueId: DEFAULT_QUEUE_ID });
        const run = makeRun('run-rec-settled', enq.id, 'completed', now);
        await h.store.updateQueue(
          (q) => ({
            queue: {
              ...q,
              requests: q.requests.map((r) =>
                r.id === enq.id
                  ? { ...r, status: 'completed', runId: run.id, completedAt: now, updatedAt: now }
                  : r
              )
            },
            result: undefined
          }),
          DEFAULT_QUEUE_ID,
          unfencedCommit('test-fixture')
        );
        await h.coordinator.begin(run, 'Already settled task');
        const batchSpy = vi.spyOn(h.memento, 'updateBatch');

        const result = await h.store.projectTerminalTransitionAtomically({
          mode: 'recovery',
          run,
          finishTaskRow: () => ({ eligible: false, reason: 'already-terminal' }),
          historyEntry: {
            queueId: DEFAULT_QUEUE_ID,
            entry: {
              runId: run.id,
              featureId: run.featureId,
              featureDir: run.featureDir,
              description: 'Already settled task',
              status: 'completed',
              startedAt: run.startedAt,
              completedAt: now,
              durationMs: 1_000,
              phasesCompleted: [],
              finalPhase: 'done'
            } as never
          },
          clearIntent: true,
          now
        });

        expect(result.outcome).toBe('projected');
        expect(result.wroteKeys).toEqual([KEYS.history, KEYS.terminalTransitionIntent]);
        expect(batchSpy).toHaveBeenCalledTimes(1);
        expect(h.store.getTerminalTransitionIntents()).toEqual({});
        const settledHist = (h.store.getHistoryMap()[DEFAULT_QUEUE_ID] ?? []) as Array<{ runId: string }>;
        expect(settledHist.map((e) => e.runId)).toEqual(['run-rec-settled']);
      } finally {
        h.sqlite.close();
      }
    });

    it('returns pending-history when clearIntent is false during recovery settlement and commits Run + Queue + History in one batch', async () => {
      const h = await buildHarness();
      try {
        const now = Date.now();
        const enq = await h.queue.enqueue('Normal recovery settle', { queueId: DEFAULT_QUEUE_ID });
        const liveRun = makeRun('run-rec-normal', enq.id, 'running', now);
        await h.store.admitRunAtomically(
          DEFAULT_QUEUE_ID,
          liveRun,
          (q) => ({
            queue: {
              ...q,
              inFlightId: enq.id,
              requests: q.requests.map((r) =>
                r.id === enq.id ? { ...r, status: 'in-flight', runId: liveRun.id, startedAt: now, updatedAt: now } : r
              )
            },
            result: undefined
          }),
          unfencedCommit('test-fixture')
        );
        const failedRun = makeRun(liveRun.id, enq.id, 'failed', now + 10);
        await h.coordinator.begin(failedRun, 'Normal recovery settle');
        const batchSpy = vi.spyOn(h.memento, 'updateBatch');

        const result = await h.store.projectTerminalTransitionAtomically({
          mode: 'recovery',
          run: failedRun,
          finishTaskRow: (row, status, at) => ({
            eligible: true,
            request: { ...row, status, completedAt: at, updatedAt: at }
          }),
          historyEntry: {
            queueId: DEFAULT_QUEUE_ID,
            entry: {
              runId: failedRun.id,
              featureId: failedRun.featureId,
              featureDir: failedRun.featureDir,
              description: 'Normal recovery settle',
              status: 'failed',
              startedAt: failedRun.startedAt,
              completedAt: now + 10,
              durationMs: 1_010,
              phasesCompleted: [],
              finalPhase: 'implement'
            } as never
          },
          clearIntent: false,
          now: now + 10
        });

        expect(result.outcome).toBe('pending-history');
        expect(result.wroteKeys).toEqual([KEYS.run, KEYS.queue, KEYS.history]);
        expect(batchSpy).toHaveBeenCalledTimes(1);
        expect(h.store.getRun(DEFAULT_QUEUE_ID)?.status).toBe('failed');
        expect(h.store.getRequest(enq.id)?.status).toBe('failed');
        const normalHist = (h.store.getHistoryMap()[DEFAULT_QUEUE_ID] ?? []) as Array<{ runId: string }>;
        expect(normalHist.map((e) => e.runId)).toEqual(['run-rec-normal']);
        expect(Object.keys(h.store.getTerminalTransitionIntents())).toEqual(['run-rec-normal']);
      } finally {
        h.sqlite.close();
      }
    });
  });
});
