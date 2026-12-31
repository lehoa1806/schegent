// Feature 348 (`FR-R10-08` `S05`, `O13`) — direct legacy Pipeline re-runs from
// `runRerunFromHistory` and `runRetryActiveRun`'s history fallback are retired.
// Active-run resume and queue-item retry remain live.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  runRerunFromHistory,
  RERUN_LEGACY_PIPELINE_RETIRED_TOAST
} from '../../../src/commands/rerun-from-history';
import {
  runRetryActiveRun,
  RETRY_HISTORY_LEGACY_RETIRED_TOAST
} from '../../../src/commands/retry-active-run';
import { SanitizedLogger } from '../../../src/lib/logger';
import type { HistoryEntry } from '../../../src/state/history-entry';

function makeNotifier() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  };
}

function makeGuarded() {
  return {
    scheduleOrEnqueue: vi.fn(async () => ({ outcome: 'enqueued', queueItemId: 'q-1' }))
  };
}

function makeLock(held = true) {
  return { hasPrimacy: vi.fn(async () => held) };
}

function makeHistoryStore(entries: HistoryEntry[]) {
  return { list: vi.fn(() => entries) };
}

const baseEntry: HistoryEntry = {
  runId: 'run-1',
  featureId: 'feat-1',
  descriptionPreview: 'A recorded feature run',
  originalDescription: 'A recorded feature run with full text',
  terminalStatus: 'completed',
  startedAt: '2026-05-10T00:00:00.000Z',
  completedAt: '2026-05-10T00:00:01.000Z',
  durationMs: 1_000,
  lastErrorSummary: null,
  auditLogPointer: 'runId:run-1'
};

let notifier: ReturnType<typeof makeNotifier>;
let guarded: ReturnType<typeof makeGuarded>;
let lock: ReturnType<typeof makeLock>;
let logger: SanitizedLogger;
const missingDescriptions = { read: async () => ({ outcome: 'missing' as const }) };

beforeEach(() => {
  notifier = makeNotifier();
  guarded = makeGuarded();
  lock = makeLock(true);
  logger = new SanitizedLogger();
});

describe('runRerunFromHistory (Feature 348 S05 retirement)', () => {
  it('refuses direct history re-enqueue with migration guidance and does not call scheduleOrEnqueue', async () => {
    const history = makeHistoryStore([baseEntry]);
    const res = await runRerunFromHistory(
      { runId: 'run-1' },
      {
        guarded: guarded as never,
        history: history as never,
        descriptions: missingDescriptions as never,
        lock: lock as never,
        notifier: notifier as never,
        logger
      }
    );
    expect(res).toEqual({});
    expect(guarded.scheduleOrEnqueue).not.toHaveBeenCalled();
    expect(notifier.warn).toHaveBeenCalledWith(RERUN_LEGACY_PIPELINE_RETIRED_TOAST);
    expect(notifier.info).not.toHaveBeenCalled();
  });

  it('warns when the runId is not found in history', async () => {
    const history = makeHistoryStore([baseEntry]);
    await runRerunFromHistory(
      { runId: 'does-not-exist' },
      {
        guarded: guarded as never,
        history: history as never,
        descriptions: missingDescriptions as never,
        lock: lock as never,
        notifier: notifier as never,
        logger
      }
    );
    expect(guarded.scheduleOrEnqueue).not.toHaveBeenCalled();
    expect(notifier.warn).toHaveBeenCalledWith(expect.stringContaining('not found'));
  });

  it('rejects when the workspace lock is not held (foreign window)', async () => {
    const history = makeHistoryStore([baseEntry]);
    await runRerunFromHistory(
      { runId: 'run-1' },
      {
        guarded: guarded as never,
        history: history as never,
        descriptions: missingDescriptions as never,
        lock: makeLock(false) as never,
        notifier: notifier as never,
        logger
      }
    );
    expect(guarded.scheduleOrEnqueue).not.toHaveBeenCalled();
    expect(notifier.warn).toHaveBeenCalledWith(expect.stringContaining('workspace lock'));
  });
});

describe('runRetryActiveRun (Feature 348 S05 — queue retry stays live, history fallback retired)', () => {
  function makeQueue(items: { id: string; description: string; updatedAt: number; status: string }[] = []) {
    return {
      hasInFlight: vi.fn(() => false),
      list: vi.fn(() => items),
      retry: vi.fn(async () => ({ ok: true }))
    };
  }

  it('refuses direct retry from history with migration guidance and does not enqueue', async () => {
    const history = makeHistoryStore([baseEntry]);
    const queue = makeQueue([]);
    const res = await runRetryActiveRun(undefined, {
      guarded: guarded as never,
      queue: queue as never,
      history: history as never,
      descriptions: missingDescriptions as never,
      lock: lock as never,
      notifier: notifier as never,
      logger
    });
    expect(res).toEqual({});
    expect(guarded.scheduleOrEnqueue).not.toHaveBeenCalled();
    expect(notifier.warn).toHaveBeenCalledWith(RETRY_HISTORY_LEGACY_RETIRED_TOAST);
  });

  it('still retries the most recent failed queue item and returns drainedQueueId', async () => {
    const history = makeHistoryStore([baseEntry]);
    const queue = makeQueue([
      { id: 'task-1', description: 'retryable task', updatedAt: 1000, status: 'failed' }
    ]);
    const res = await runRetryActiveRun(undefined, {
      guarded: guarded as never,
      queue: queue as never,
      history: history as never,
      descriptions: missingDescriptions as never,
      lock: lock as never,
      notifier: notifier as never,
      logger
    });
    expect(queue.retry).toHaveBeenCalledWith('task-1');
    expect(res.drainedQueueId).toBe('default');
  });

  it('warns when no recent run is available', async () => {
    const history = makeHistoryStore([]);
    const queue = makeQueue([]);
    await runRetryActiveRun(undefined, {
      guarded: guarded as never,
      queue: queue as never,
      history: history as never,
      descriptions: missingDescriptions as never,
      lock: lock as never,
      notifier: notifier as never,
      logger
    });
    expect(guarded.scheduleOrEnqueue).not.toHaveBeenCalled();
    expect(notifier.warn).toHaveBeenCalled();
  });

  it('discovers and retries a failed task on a non-default queue when queue.listAll is present', async () => {
    const history = makeHistoryStore([]);
    const nonDefaultTask = {
      id: 'task-q2',
      description: 'non-default queue failure',
      updatedAt: 2000,
      status: 'failed'
    };
    const queue = {
      hasInFlight: vi.fn(() => false),
      list: vi.fn(() => []),
      listAll: vi.fn(() => [nonDefaultTask]),
      queueIdForTask: vi.fn(() => 'queue-2'),
      retry: vi.fn(async () => ({ ok: true }))
    };
    const res = await runRetryActiveRun(undefined, {
      guarded: guarded as never,
      queue: queue as never,
      history: history as never,
      descriptions: missingDescriptions as never,
      lock: lock as never,
      notifier: notifier as never,
      logger
    });
    expect(queue.listAll).toHaveBeenCalledOnce();
    expect(queue.retry).toHaveBeenCalledWith('task-q2');
    expect(res.drainedQueueId).toBe('queue-2');
  });
});
