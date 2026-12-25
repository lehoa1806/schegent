/**
 * Round 10 M139 — Unit tests for the shared read-only worker lifecycle helper
 * (`worker-lifecycle.ts`): idle shutdown, tracked close, reference clearing before
 * `terminate()`, and late-exit isolation.
 */
import { describe, expect, it } from 'vitest';
import {
  createWorkerLifecycle,
  type LifecycleTimerHandle,
  type ManagedWorkerHandle
} from '../../../src/services/worker-lifecycle';

interface FakeTimer extends LifecycleTimerHandle {
  readonly ms: number;
  readonly fire: () => void;
  cancelled: boolean;
  unrefCalls: number;
}

function createFakeScheduler() {
  const timers: FakeTimer[] = [];
  return {
    timers,
    scheduleTimeout(fn: () => void, ms: number): LifecycleTimerHandle {
      const handle: FakeTimer = {
        ms,
        cancelled: false,
        unrefCalls: 0,
        unref() {
          handle.unrefCalls += 1;
          return handle;
        },
        fire() {
          if (!handle.cancelled) fn();
        }
      };
      timers.push(handle);
      return handle;
    },
    cancelTimeout(timer: LifecycleTimerHandle): void {
      (timer as FakeTimer).cancelled = true;
    }
  };
}

function createFakeWorker(onTerminate?: () => Promise<number>) {
  let refCalls = 0;
  let unrefCalls = 0;
  let terminateCalls = 0;
  const worker: ManagedWorkerHandle & {
    readonly refCalls: number;
    readonly unrefCalls: number;
    readonly terminateCalls: number;
  } = {
    get refCalls() {
      return refCalls;
    },
    get unrefCalls() {
      return unrefCalls;
    },
    get terminateCalls() {
      return terminateCalls;
    },
    ref() {
      refCalls += 1;
    },
    unref() {
      unrefCalls += 1;
    },
    terminate() {
      terminateCalls += 1;
      return onTerminate ? onTerminate() : Promise.resolve(0);
    }
  };
  return worker;
}

describe('worker-lifecycle (Round 10 M139)', () => {
  it('unrefs and shuts down an idle worker after idleTtlMs without bumping terminationCount', async () => {
    const scheduler = createFakeScheduler();
    let idle = true;
    const lifecycle = createWorkerLifecycle({
      idleTtlMs: 30_000,
      isIdle: () => idle,
      scheduleTimeout: scheduler.scheduleTimeout,
      cancelTimeout: scheduler.cancelTimeout
    });

    let currentDuringTerminate: ManagedWorkerHandle | null | undefined;
    const worker = createFakeWorker(() => {
      currentDuringTerminate = lifecycle.current;
      return Promise.resolve(0);
    });
    lifecycle.attach(worker);
    expect(lifecycle.spawnCount).toBe(1);
    expect(lifecycle.isCurrent(worker)).toBe(true);

    lifecycle.scheduleIdleShutdown();
    expect(worker.unrefCalls).toBe(1);
    expect(scheduler.timers).toHaveLength(1);
    expect(scheduler.timers[0]?.ms).toBe(30_000);
    expect(scheduler.timers[0]?.unrefCalls).toBe(1);

    // If work starts before timer fires, idle shutdown is a no-op
    idle = false;
    scheduler.timers[0]?.fire();
    expect(worker.terminateCalls).toBe(0);
    expect(lifecycle.current).toBe(worker);

    // Once truly idle again, firing the timer clears current BEFORE terminate()
    idle = true;
    lifecycle.scheduleIdleShutdown();
    scheduler.timers[1]?.fire();
    expect(worker.terminateCalls).toBe(1);
    expect(currentDuringTerminate).toBeNull();
    expect(lifecycle.current).toBeNull();
    expect(lifecycle.isCurrent(worker)).toBe(false);
    expect(lifecycle.terminationCount).toBe(0);

    await lifecycle.close();
  });

  it('clears the active worker reference before terminateCurrent() so late exits are ignored', async () => {
    const scheduler = createFakeScheduler();
    const lifecycle = createWorkerLifecycle({
      idleTtlMs: 30_000,
      isIdle: () => false,
      scheduleTimeout: scheduler.scheduleTimeout,
      cancelTimeout: scheduler.cancelTimeout
    });

    let sawLateExitAsCurrent = false;
    const first = createFakeWorker(() => {
      // Simulate a synchronous or late exit event firing during terminate()
      sawLateExitAsCurrent = lifecycle.isCurrent(first) || lifecycle.detachIfCurrent(first);
      return Promise.resolve(1);
    });
    lifecycle.attach(first);

    await lifecycle.terminateCurrent();
    expect(sawLateExitAsCurrent).toBe(false);
    expect(lifecycle.terminationCount).toBe(1);
    expect(lifecycle.current).toBeNull();

    // Terminating again when no worker is attached is a no-op
    await lifecycle.terminateCurrent();
    expect(lifecycle.terminationCount).toBe(1);

    // A replacement worker becomes current; late exit from first does not detach second
    const second = createFakeWorker();
    lifecycle.attach(second);
    expect(lifecycle.spawnCount).toBe(2);
    expect(lifecycle.detachIfCurrent(first)).toBe(false);
    expect(lifecycle.isCurrent(second)).toBe(true);
    expect(lifecycle.detachIfCurrent(second)).toBe(true);
    expect(lifecycle.current).toBeNull();
  });

  it('close() clears timers, awaits all tracked terminations, and stays idempotent', async () => {
    const scheduler = createFakeScheduler();
    const lifecycle = createWorkerLifecycle({
      idleTtlMs: 10_000,
      isIdle: () => true,
      scheduleTimeout: scheduler.scheduleTimeout,
      cancelTimeout: scheduler.cancelTimeout
    });

    let resolveFirst!: (code: number) => void;
    const first = createFakeWorker(() => new Promise<number>((r) => { resolveFirst = r; }));
    lifecycle.attach(first);
    void lifecycle.terminateCurrent();

    let resolveSecond!: (code: number) => void;
    const second = createFakeWorker(() => new Promise<number>((r) => { resolveSecond = r; }));
    lifecycle.attach(second);
    lifecycle.setActiveTimer(() => {
      throw new Error('active timer should have been cleared on close');
    }, 5_000);
    lifecycle.scheduleIdleShutdown();

    let closedDone = false;
    const p1 = lifecycle.close().then(() => {
      closedDone = true;
    });
    const p2 = lifecycle.close();
    expect(lifecycle.current).toBeNull();
    expect(lifecycle.terminationCount).toBe(1);
    expect(scheduler.timers.every((t) => t.cancelled)).toBe(true);

    // Close waits until both the earlier terminateCurrent() AND close's worker finish terminating
    await Promise.resolve();
    expect(closedDone).toBe(false);
    resolveFirst(0);
    await Promise.resolve();
    expect(closedDone).toBe(false);
    resolveSecond(0);
    await Promise.all([p1, p2]);
    expect(closedDone).toBe(true);
  });
});
