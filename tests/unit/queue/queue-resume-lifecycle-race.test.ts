import { describe, expect, it } from 'vitest';
import { QueueManager } from '../../../src/queue/queue-manager';
import { WorkspaceStateStore } from '../../../src/state/workspace-state';
import { DEFAULT_QUEUE_ID } from '../../../src/contracts/queue-identity';
import { SanitizedLogger } from '../../../src/lib/logger';
import { FakeMemento } from '../../fixtures/state/ownership-harness';
import type { FeatureRequest, QueueState } from '../../../src/queue/feature-request';

function pendingRow(id: string): FeatureRequest {
  return {
    id,
    description: 'arrived during resume',
    enqueuedAt: 1_000,
    createdAt: 1_000,
    startedAt: null,
    updatedAt: 1_000,
    completedAt: null,
    status: 'pending',
    queueId: DEFAULT_QUEUE_ID,
    position: 0,
    pauseCause: null,
    runId: null,
    retryCount: 0,
    lastError: null,
    pausedReason: null
  };
}

describe('Round 10 L107 — queue resume derives next lifecycle from live state inside updateQueue', () => {
  it('setQueuePausedState(false) lands in idle-pending when a pending task arrives between initial read and write', async () => {
    const store = new WorkspaceStateStore(new FakeMemento());
    await store.initialize();
    const queue = new QueueManager(store, new SanitizedLogger());
    await queue.setQueuePausedState(true, DEFAULT_QUEUE_ID, 'operator', 'operator');
    expect(store.getQueue(DEFAULT_QUEUE_ID).requests).toHaveLength(0);

    // Intercept updateQueue to inject a pending task right before the updater runs,
    // simulating an enqueue that committed after the outer `store.getQueue` read.
    const realUpdateQueue = store.updateQueue.bind(store);
    const wrappedUpdateQueue: typeof store.updateQueue = async (fn, qid, claim) => {
      return realUpdateQueue((current: QueueState) => {
        const withArrivedTask: QueueState = {
          ...current,
          requests: [...current.requests, pendingRow('task-raced')]
        };
        return fn(withArrivedTask);
      }, qid, claim);
    };
    store.updateQueue = wrappedUpdateQueue;

    const res = await queue.setQueuePausedState(false, DEFAULT_QUEUE_ID, null, 'operator');
    expect(res.ok).toBe(true);
    expect(store.getQueue(DEFAULT_QUEUE_ID).queueLifecycle).toBe('idle-pending');
  });

  it('cascadedResume lands in idle-pending when a pending task arrives between initial read and write', async () => {
    const store = new WorkspaceStateStore(new FakeMemento());
    await store.initialize();
    const queue = new QueueManager(store, new SanitizedLogger());
    await queue.cascadedPause(DEFAULT_QUEUE_ID);

    const realUpdateQueue = store.updateQueue.bind(store);
    const wrappedUpdateQueue: typeof store.updateQueue = async (fn, qid, claim) => {
      return realUpdateQueue((current: QueueState) => {
        const withArrivedTask: QueueState = {
          ...current,
          requests: [...current.requests, pendingRow('task-raced-cascade')]
        };
        return fn(withArrivedTask);
      }, qid, claim);
    };
    store.updateQueue = wrappedUpdateQueue;

    const res = await queue.cascadedResume(DEFAULT_QUEUE_ID);
    expect(res.ok).toBe(true);
    expect(store.getQueue(DEFAULT_QUEUE_ID).queueLifecycle).toBe('idle-pending');
  });
});
