/**
 * Shared idle-shutdown and termination lifecycle for read-only worker-thread clients
 * (`accounting-query-worker.ts` and `run-snapshot-worker.ts`, Round 10 M139).
 *
 * Centralizes only the identical worker lifetime mechanics — tracked terminations,
 * active-deadline timer cleanup, idle-TTL shutdown, and clearing the active worker
 * reference before calling `terminate()` so late messages/exits from a dying worker
 * stay ignored. Queueing, deadlines, and message protocols remain in each client.
 *
 * Zero `vscode` imports (keeps module headless-testable).
 */

export interface ManagedWorkerHandle {
  terminate(): Promise<number>;
  ref(): void;
  unref(): void;
}

export interface LifecycleTimerHandle {
  unref(): unknown;
}

export interface WorkerLifecycleOptions {
  readonly idleTtlMs: number;
  /** Returns true when no request is active and no requests are queued. */
  readonly isIdle: () => boolean;
  readonly scheduleTimeout?: ((fn: () => void, ms: number) => LifecycleTimerHandle) | undefined;
  readonly cancelTimeout?: ((timer: LifecycleTimerHandle) => void) | undefined;
}

export interface WorkerLifecycle<TWorker extends ManagedWorkerHandle> {
  readonly current: TWorker | null;
  readonly spawnCount: number;
  readonly terminationCount: number;
  isCurrent(candidate: TWorker): boolean;
  attach(spawned: TWorker): TWorker;
  detachIfCurrent(candidate: TWorker): boolean;
  clearIdleTimer(): void;
  clearActiveTimer(): void;
  setActiveTimer(onTimeout: () => void, ms: number): void;
  scheduleIdleShutdown(): void;
  terminateCurrent(): Promise<number>;
  close(): Promise<void>;
}

export function createWorkerLifecycle<TWorker extends ManagedWorkerHandle>(
  options: WorkerLifecycleOptions
): WorkerLifecycle<TWorker> {
  const scheduleTimeout =
    options.scheduleTimeout ??
    ((fn: () => void, ms: number): LifecycleTimerHandle => setTimeout(fn, ms));
  const cancelTimeout =
    options.cancelTimeout ??
    ((timer: LifecycleTimerHandle): void => {
      clearTimeout(timer as ReturnType<typeof setTimeout>);
    });

  let worker: TWorker | null = null;
  let activeTimer: LifecycleTimerHandle | null = null;
  let idleTimer: LifecycleTimerHandle | null = null;
  let spawns = 0;
  let terminations = 0;
  let closePromise: Promise<void> | null = null;
  const pendingTerminations = new Set<Promise<unknown>>();

  function trackTermination(dying: TWorker): Promise<number> {
    const p = dying.terminate();
    const settled = p.finally(() => {
      pendingTerminations.delete(settled);
    });
    pendingTerminations.add(settled);
    return p;
  }

  function clearIdleTimer(): void {
    if (idleTimer !== null) {
      cancelTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function clearActiveTimer(): void {
    if (activeTimer !== null) {
      cancelTimeout(activeTimer);
      activeTimer = null;
    }
  }

  function setActiveTimer(onTimeout: () => void, ms: number): void {
    clearActiveTimer();
    activeTimer = scheduleTimeout(onTimeout, ms);
  }

  function scheduleIdleShutdown(): void {
    clearIdleTimer();
    if (worker === null || !options.isIdle()) return;
    worker.unref();
    idleTimer = scheduleTimeout(() => {
      idleTimer = null;
      if (worker !== null && options.isIdle()) {
        const dying = worker;
        worker = null;
        void trackTermination(dying);
      }
    }, options.idleTtlMs);
    idleTimer.unref();
  }

  function terminateCurrent(): Promise<number> {
    clearIdleTimer();
    const dying = worker;
    worker = null;
    if (dying === null) return Promise.resolve(0);
    terminations += 1;
    return trackTermination(dying);
  }

  function close(): Promise<void> {
    if (closePromise !== null) return closePromise;
    clearIdleTimer();
    clearActiveTimer();
    const dying = worker;
    worker = null;
    if (dying !== null) {
      void trackTermination(dying);
    }
    closePromise = Promise.allSettled([...pendingTerminations]).then(() => undefined);
    return closePromise;
  }

  return {
    get current(): TWorker | null {
      return worker;
    },
    get spawnCount(): number {
      return spawns;
    },
    get terminationCount(): number {
      return terminations;
    },
    isCurrent(candidate: TWorker): boolean {
      return worker === candidate;
    },
    attach(spawned: TWorker): TWorker {
      spawns += 1;
      worker = spawned;
      return spawned;
    },
    detachIfCurrent(candidate: TWorker): boolean {
      if (worker !== candidate) return false;
      worker = null;
      return true;
    },
    clearIdleTimer,
    clearActiveTimer,
    setActiveTimer,
    scheduleIdleShutdown,
    terminateCurrent,
    close
  };
}
