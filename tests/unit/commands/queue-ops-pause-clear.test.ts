import { describe, expect, it, vi } from 'vitest';
import {
  runClearCompleted,
  runClearFailed,
  runPauseQueue,
  runResumeQueue,
  type QueueOpsCtx
} from '../../../src/commands/queue-ops';
import { QueueManager } from '../../../src/queue/queue-manager';
import { WorkspaceStateStore } from '../../../src/state/workspace-state';
import { SanitizedLogger } from '../../../src/lib/logger';
import { DEFAULT_QUEUE_ID } from '../../../src/contracts/queue-identity';
import { FakeMemento } from '../../fixtures/state/ownership-harness';

function makeNotifier() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  };
}

describe('Round 10 M020 — Pause Queue and Resume Queue surface refusals instead of reporting success', () => {
  for (const reason of ['already-paused', 'persistence-error', 'unknown-queue-id'] as const) {
    it(`runPauseQueue warns and skips success toast when setQueuePausedState refuses (${reason})`, async () => {
      const notifier = makeNotifier();
      const ctx: QueueOpsCtx = {
        queue: {
          setQueuePausedState: vi.fn(async () => ({ ok: false, reason }))
        } as unknown as QueueManager,
        lock: { hasPrimacy: vi.fn(async () => true) } as never,
        notifier: notifier as never,
        logger: new SanitizedLogger()
      };

      await runPauseQueue(undefined, ctx);

      expect(notifier.warn).toHaveBeenCalledTimes(1);
      expect(notifier.info).not.toHaveBeenCalled();
    });
  }

  for (const reason of ['not-paused', 'persistence-error', 'unknown-queue-id'] as const) {
    it(`runResumeQueue warns, skips success toast, and skips onQueueResumed when setQueuePausedState refuses (${reason})`, async () => {
      const notifier = makeNotifier();
      const onQueueResumed = vi.fn(async () => undefined);
      const ctx: QueueOpsCtx = {
        queue: {
          setQueuePausedState: vi.fn(async () => ({ ok: false, reason }))
        } as unknown as QueueManager,
        lock: { hasPrimacy: vi.fn(async () => true) } as never,
        notifier: notifier as never,
        logger: new SanitizedLogger(),
        onQueueResumed
      };

      await runResumeQueue(ctx);

      expect(notifier.warn).toHaveBeenCalledTimes(1);
      expect(notifier.info).not.toHaveBeenCalled();
      expect(onQueueResumed).not.toHaveBeenCalled();
    });
  }
});

describe('Round 10 L015 — Clear Completed / Clear Failed target the configured default queue like Pause', () => {
  it('clears and pauses the configured non-default queue, names it in toasts, and leaves built-in default untouched', async () => {
    const store = new WorkspaceStateStore(new FakeMemento());
    await store.initialize();
    const logger = new SanitizedLogger();
    const queue = new QueueManager(store, logger);

    const created = await queue.createQueue('Release');
    expect(created.ok).toBe(true);
    const q2Id = created.queueId!;
    await store.setDefaultQueueId(q2Id);

    const dComp = await queue.enqueue('default completed', { queueId: DEFAULT_QUEUE_ID });
    await queue.markInFlight(dComp.id, 'r-dc');
    await queue.finish(dComp.id, 'completed');
    const dFail = await queue.enqueue('default failed', { queueId: DEFAULT_QUEUE_ID });
    await queue.markInFlight(dFail.id, 'r-df');
    await queue.finish(dFail.id, 'failed', 'err');

    const q2Comp = await queue.enqueue('q2 completed', { queueId: q2Id });
    await queue.markInFlight(q2Comp.id, 'r-q2c');
    await queue.finish(q2Comp.id, 'completed');
    const q2Fail = await queue.enqueue('q2 failed', { queueId: q2Id });
    await queue.markInFlight(q2Fail.id, 'r-q2f');
    await queue.finish(q2Fail.id, 'failed', 'err');

    const notifier = makeNotifier();
    const ctx: QueueOpsCtx = {
      queue,
      store,
      lock: { hasPrimacy: vi.fn(async () => true) } as never,
      notifier: notifier as never,
      logger
    };

    await runClearCompleted(ctx);
    await runClearFailed(ctx);
    await runPauseQueue(undefined, ctx);

    // Configured default queue (Release / q2Id) was cleared and paused.
    expect(store.getQueue(q2Id).requests).toHaveLength(0);
    expect(store.getQueue(q2Id).queueLifecycle).toBe('operator-paused');

    // Built-in default queue is completely untouched.
    expect(store.getQueue(DEFAULT_QUEUE_ID).requests).toHaveLength(2);
    expect(store.getQueue(DEFAULT_QUEUE_ID).queueLifecycle).not.toBe('operator-paused');

    // Clear toasts name the configured queue.
    const infoMessages = notifier.info.mock.calls.map((c) => String(c[0]));
    expect(infoMessages[0]).toContain('Release');
    expect(infoMessages[1]).toContain('Release');
  });
});
