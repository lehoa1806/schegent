/**
 * FR-R9-02 — Launcher for the off-thread read-only SQLite integrity worker
 * (`dist/sqlite-integrity.worker.js` / `sqlite-integrity-worker-entry.ts`).
 *
 * Uses bounded V8 `resourceLimits`, a `.unref()`'d timeout, and `worker.unref()` so
 * background integrity checks never stall primary activation or hold open host exit.
 *
 * Zero `vscode` imports (docs/hard-rules.md rule 13).
 * Zero raw `node:fs` write primitives (docs/hard-rules.md rule 69).
 */

import { Worker } from 'node:worker_threads';
import type {
  IntegrityCheckSummary,
  ShutdownStateKind
} from '../../contracts/sqlite-store/schema-types';
import {
  extractWorkerErrorCode,
  isWorkerOutOfMemoryError,
  resolveWorkerEntryPath,
  workerExecArgvForEntry
} from '../worker-entry-path';
import type {
  SqliteIntegrityWorkerInput,
  SqliteIntegrityWorkerOutput
} from './sqlite-integrity-worker-entry';

export const SQLITE_INTEGRITY_WORKER_RESOURCE_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 128,
  maxYoungGenerationSizeMb: 16,
  stackSizeMb: 4
});

export const DEFAULT_SQLITE_INTEGRITY_TIMEOUT_MS = 30_000;

export interface RunSqliteIntegrityWorkerOptions {
  readonly databasePath: string;
  readonly shutdownStateAtOpen: ShutdownStateKind;
  readonly trustedRootDir?: string | undefined;
  readonly runForeignKeyCheck?: boolean | undefined;
  /** Opt-in offline-only immutable URI mode (default `false` for live locked verification). */
  readonly immutable?: boolean | undefined;
  readonly busyTimeoutMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface IntegrityWorkerHandle {
  readonly promise: Promise<IntegrityCheckSummary>;
  dispose(): void;
  disposeAsync(): Promise<void>;
}

/**
 * Starts one bounded, read-only integrity check worker for `databasePath`.
 * Returns a disposable handle whose promise always resolves to a metadata-only
 * `IntegrityCheckSummary` (never rejects).
 */
export function startSqliteIntegrityWorker(
  options: RunSqliteIntegrityWorkerOptions
): IntegrityWorkerHandle {
  const nowMs = options.nowMs ?? (() => Date.now());
  if (!options.databasePath || options.databasePath === ':memory:') {
    return {
      promise: Promise.resolve({
        status: 'skipped',
        shutdownStateAtOpen: options.shutdownStateAtOpen,
        checkedAt: nowMs(),
        offloaded: false,
        reason: 'in-memory-store'
      }),
      dispose: () => undefined,
      disposeAsync: async () => undefined
    };
  }

  const entryPath = resolveWorkerEntryPath({
    bundledFilename: 'sqlite-integrity.worker.js',
    sourceEntryStem: 'sqlite-integrity-worker-entry',
    callerDir: __dirname,
    callerFilename: __filename
  });
  const execArgv = workerExecArgvForEntry(entryPath);
  const rawBusy = options.busyTimeoutMs ?? 250;
  const busyTimeoutMs =
    Number.isFinite(rawBusy) && rawBusy > 0
      ? Math.min(DEFAULT_SQLITE_INTEGRITY_TIMEOUT_MS, Math.max(1, Math.floor(rawBusy)))
      : 250;
  const workerInput: SqliteIntegrityWorkerInput = {
    databasePath: options.databasePath,
    busyTimeoutMs,
    runForeignKeyCheck: options.runForeignKeyCheck ?? true,
    ...(options.trustedRootDir !== undefined ? { trustedRootDir: options.trustedRootDir } : {}),
    ...(options.immutable === true ? { immutable: true } : {})
  };
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(DEFAULT_SQLITE_INTEGRITY_TIMEOUT_MS, Math.max(1, Math.floor(options.timeoutMs)))
      : DEFAULT_SQLITE_INTEGRITY_TIMEOUT_MS;

  let worker: Worker | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;
  let resolvePromise!: (summary: IntegrityCheckSummary) => void;

  const finish = (summary: IntegrityCheckSummary): void => {
    if (settled) return;
    settled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    resolvePromise(Object.freeze(summary));
  };

  const promise = new Promise<IntegrityCheckSummary>((resolve) => {
    resolvePromise = resolve;
    try {
      worker = new Worker(entryPath, {
        workerData: workerInput,
        resourceLimits: { ...SQLITE_INTEGRITY_WORKER_RESOURCE_LIMITS },
        ...(execArgv !== undefined ? { execArgv } : {})
      });
      worker.unref();
    } catch (err: unknown) {
      finish({
        status: 'failed',
        shutdownStateAtOpen: options.shutdownStateAtOpen,
        checkedAt: nowMs(),
        offloaded: false,
        reason: `worker-spawn-failed:${extractWorkerErrorCode(err, 'unknown')}`
      });
      return;
    }

    timer = setTimeout(() => {
      void terminateWorker('worker-timeout');
    }, timeoutMs);
    timer.unref();

    worker.once('message', (msg: SqliteIntegrityWorkerOutput) => {
      const ok = msg.ok === true;
      finish({
        status: ok ? 'passed' : 'failed',
        shutdownStateAtOpen: options.shutdownStateAtOpen,
        checkedAt: nowMs(),
        offloaded: true,
        reason: msg.reason
      });
    });

    worker.once('error', (err: unknown) => {
      finish({
        status: 'failed',
        shutdownStateAtOpen: options.shutdownStateAtOpen,
        checkedAt: nowMs(),
        offloaded: true,
        reason: isWorkerOutOfMemoryError(err)
          ? 'worker-out-of-memory'
          : `worker-error:${extractWorkerErrorCode(err, 'unknown')}`
      });
    });

    worker.once('exit', (code) => {
      worker = null;
      finish({
        status: 'failed',
        shutdownStateAtOpen: options.shutdownStateAtOpen,
        checkedAt: nowMs(),
        offloaded: true,
        reason: `worker-exited-without-message:${code}`
      });
    });
  });

  let terminationPromise: Promise<void> | null = null;
  const terminateWorker = (reason: 'disposed' | 'worker-timeout'): Promise<void> => {
    finish({
      status: reason === 'disposed' ? 'skipped' : 'failed',
      shutdownStateAtOpen: options.shutdownStateAtOpen,
      checkedAt: nowMs(),
      offloaded: true,
      reason
    });
    if (terminationPromise !== null) return terminationPromise;
    const active = worker;
    worker = null;
    if (active === null) {
      terminationPromise = Promise.resolve();
      return terminationPromise;
    }
    try {
      terminationPromise = active.terminate().then(
        () => undefined,
        () => undefined
      );
    } catch {
      terminationPromise = Promise.resolve();
    }
    return terminationPromise;
  };

  return {
    promise,
    dispose(): void {
      void terminateWorker('disposed');
    },
    disposeAsync(): Promise<void> {
      return terminateWorker('disposed');
    }
  };
}
