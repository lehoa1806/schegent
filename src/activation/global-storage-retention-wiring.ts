// FR-R3-136 (T1525a) — TRUST CLASSIFICATION: GATED HERE.
// Arms best-effort retention sweeps for SQLite `phase_handoff_records` content payloads,
// terminal `steps`/`attempts` rows (90-day / 100,000-row retention, `S01`), and unpinned
// SQLite store backups on activation, `schegent.storage.*` settings changes, and an hourly
// maintenance interval. Every pass re-reads `isWorkspaceTrusted()`, `hasPrimacy()`, and the
// uncached settings before touching SQLite or disk.

import { createHash } from 'node:crypto';
import * as vscode from 'vscode';

import type { SanitizedLogger } from '../lib/logger';
import {
  sweepHandoffContentRetention,
  tryTruncateHandoffWal
} from '../services/phase-context/handoff-content-retention';
import { sweepSqliteBackups } from '../services/sqlite-store/backup-retention';
import {
  DEFAULT_ATTEMPT_RETENTION_MAX_AGE_DAYS,
  DEFAULT_ATTEMPT_RETENTION_MAX_ROWS,
  type SqliteApplicationStore
} from '../services/sqlite-store';
import { ATTEMPT_LIFECYCLE_SCOPE_KIND } from '../services/sqlite-store/attempt-lifecycle-units';
import {
  readHandoffContentRetentionPolicy,
  readSqliteBackupRetentionPolicy
} from './uncached-settings-accessors';

const SWEEP_INTERVAL_MS = 3_600_000;
const WAL_TRUNCATE_RETRY_BASE_MS = 5_000;
const WAL_TRUNCATE_RETRY_MAX_MS = 60_000;
const MAX_WAL_TRUNCATE_RETRIES = 6;

export interface GlobalStorageRetentionWiringDeps {
  readonly sqliteStore: SqliteApplicationStore;
  readonly storageRoot: string;
  readonly scopeId: string;
  readonly workspaceRoot?: string;
  readonly isWorkspaceTrusted: () => boolean;
  readonly hasPrimacy: () => Promise<boolean>;
  readonly getProtectedRunIds: () => ReadonlySet<string>;
  readonly isClosed: () => boolean;
  readonly logger: Pick<SanitizedLogger, 'warn'>;
}

export interface GlobalStorageRetentionSweepsHandle extends vscode.Disposable {
  disposeAsync(): Promise<void>;
}

export function wireGlobalStorageRetentionSweeps(
  deps: GlobalStorageRetentionWiringDeps
): GlobalStorageRetentionSweepsHandle {
  let disposed = false;
  let sweepInProgress = false;
  let rerunRequested = false;
  let pendingWalTruncate = false;
  let walRetryAttempts = 0;
  let walRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let activeSweepPromise: Promise<void> | null = null;
  let activeWalRetryPromise: Promise<void> | null = null;
  const isInactive = (): boolean =>
    disposed || deps.isClosed() || deps.sqliteStore.writerConnection.isClosed();
  const isRerunRequested = (): boolean => rerunRequested;
  const isPendingWalTruncate = (): boolean => pendingWalTruncate;
  const isSweepInProgress = (): boolean => sweepInProgress;

  const scheduleWalTruncateRetry = (): void => {
    if (walRetryTimer !== null || isInactive() || !isPendingWalTruncate()) return;
    if (walRetryAttempts >= MAX_WAL_TRUNCATE_RETRIES) return;
    const delayMs = Math.min(
      WAL_TRUNCATE_RETRY_MAX_MS,
      WAL_TRUNCATE_RETRY_BASE_MS * 2 ** walRetryAttempts
    );
    walRetryTimer = setTimeout(() => {
      walRetryTimer = null;
      void runWalTruncateRetry();
    }, delayMs);
    walRetryTimer.unref();
  };

  const runWalTruncateRetry = (): Promise<void> => {
    if (!isPendingWalTruncate() || isInactive()) return Promise.resolve();
    if (activeWalRetryPromise !== null) return activeWalRetryPromise;
    if (!isSweepInProgress() && !deps.isWorkspaceTrusted()) return Promise.resolve();
    let settled = false;
    const isSettled = (): boolean => settled;
    const retryTask = (async (): Promise<void> => {
      try {
        if (isSweepInProgress() && activeSweepPromise !== null) {
          await Promise.allSettled([activeSweepPromise]);
        }
        if (!isPendingWalTruncate() || isInactive()) return;
        if (!deps.isWorkspaceTrusted() || !(await deps.hasPrimacy())) return;
        if (!isPendingWalTruncate() || isInactive()) return;
        if (isSweepInProgress()) {
          scheduleWalTruncateRetry();
          return;
        }
        let truncated = false;
        try {
          truncated = tryTruncateHandoffWal(deps.sqliteStore.writerConnection);
        } catch (err) {
          deps.logger.warn('handoff-content-retention: deferred wal truncate failed', {
            reason: err instanceof Error ? err.name : typeof err
          });
        }
        if (truncated) {
          pendingWalTruncate = false;
          walRetryAttempts = 0;
        } else if (isPendingWalTruncate() && !isInactive()) {
          walRetryAttempts += 1;
          scheduleWalTruncateRetry();
        }
      } finally {
        settled = true;
        activeWalRetryPromise = null;
      }
    })();
    if (!isSettled()) activeWalRetryPromise = retryTask;
    return retryTask;
  };

  const runOnce = (): Promise<void> => {
    if (isInactive()) {
      return Promise.resolve();
    }
    if (sweepInProgress) {
      rerunRequested = true;
      return activeSweepPromise ?? Promise.resolve();
    }
    sweepInProgress = true;
    let settled = false;
    const isSettled = (): boolean => settled;
    const loop = (async (): Promise<void> => {
      try {
        do {
          rerunRequested = false;
          if (!deps.isWorkspaceTrusted() || !(await deps.hasPrimacy()) || isInactive()) {
            return;
          }
          try {
            const protectedIds = deps.getProtectedRunIds();
            const now = Date.now();
            const cutoffTimestampMs =
              now - DEFAULT_ATTEMPT_RETENTION_MAX_AGE_DAYS * 24 * 60 * 60 * 1_000;
            const hasPrunableAttempts =
              deps.sqliteStore.writerConnection.get<{ readonly c: number }>(
                `SELECT 1 AS c
                 FROM runs r
                 JOIN steps s ON s.run_id = r.run_id
                 WHERE r.workspace_id = ?
                   AND r.status IN ('succeeded', 'failed', 'cancelled', 'aborted')
                 LIMIT 1`,
                deps.scopeId
              ) !== undefined ||
              deps.sqliteStore.writerConnection.get<{ readonly c: number }>(
                `SELECT 1 AS c
                 FROM operation_receipts
                 WHERE scope_kind = ? AND committed_at_ms <= ?
                 LIMIT 1`,
                ATTEMPT_LIFECYCLE_SCOPE_KIND,
                cutoffTimestampMs
              ) !== undefined;
            if (hasPrunableAttempts) {
              const pruneBody = {
                workspaceId: deps.scopeId,
                cutoffTimestampMs,
                maxAttempts: DEFAULT_ATTEMPT_RETENTION_MAX_ROWS,
                protectedRunIds: [...protectedIds]
              };
              deps.sqliteStore.transactions.pruneExpiredAttemptRows({
                ...pruneBody,
                idempotency: {
                  scopeKind: ATTEMPT_LIFECYCLE_SCOPE_KIND,
                  scopeId: deps.scopeId,
                  idempotencyKey: `attempt-prune:${now}`,
                  requestSha256: createHash('sha256')
                    .update(JSON.stringify(pruneBody), 'utf8')
                    .digest('hex')
                }
              });
            }
          } catch (err) {
            deps.logger.warn('attempt-retention: sweep failed', {
              reason: err instanceof Error ? err.name : typeof err
            });
          }
          if (isInactive()) return;
          try {
            const protectedIds = deps.getProtectedRunIds();
            const handoffRes = sweepHandoffContentRetention(deps.sqliteStore.writerConnection, {
              policy: readHandoffContentRetentionPolicy(deps.workspaceRoot),
              activeOrPausedRunIds: protectedIds
            });
            if (handoffRes.walCheckpointPending) {
              pendingWalTruncate = true;
              walRetryAttempts = 0;
              scheduleWalTruncateRetry();
            } else if (handoffRes.expiredByAgeCount > 0 || handoffRes.evictedBySizeCount > 0) {
              pendingWalTruncate = false;
              walRetryAttempts = 0;
            } else if (pendingWalTruncate) {
              if (tryTruncateHandoffWal(deps.sqliteStore.writerConnection)) {
                pendingWalTruncate = false;
                walRetryAttempts = 0;
              } else {
                walRetryAttempts = 0;
                scheduleWalTruncateRetry();
              }
            }
          } catch (err) {
            deps.logger.warn('handoff-content-retention: sweep failed', {
              reason: err instanceof Error ? err.name : typeof err
            });
          }
          if (isInactive()) return;
          try {
            await sweepSqliteBackups({
              trustedRootDir: deps.storageRoot,
              relativeBackupDirSegments: ['sqlite', deps.scopeId, 'backups'],
              policy: readSqliteBackupRetentionPolicy(deps.workspaceRoot)
            });
          } catch (err) {
            deps.logger.warn('sqlite-backup-retention: sweep failed', {
              reason: err instanceof Error ? err.name : typeof err
            });
          }
        } while (isRerunRequested() && !isInactive());
      } finally {
        settled = true;
        sweepInProgress = false;
        activeSweepPromise = null;
      }
    })();
    if (!isSettled()) activeSweepPromise = loop;
    return loop;
  };

  const initialTimer = setImmediate(() => {
    void runOnce();
  });
  const interval = setInterval(() => {
    void runOnce();
  }, SWEEP_INTERVAL_MS);
  interval.unref();
  const configSub = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('schegent.storage')) {
      void runOnce();
    }
  });

  const dispose = (): void => {
    disposed = true;
    rerunRequested = false;
    pendingWalTruncate = false;
    walRetryAttempts = 0;
    clearImmediate(initialTimer);
    clearInterval(interval);
    if (walRetryTimer !== null) {
      clearTimeout(walRetryTimer);
      walRetryTimer = null;
    }
    try {
      configSub.dispose();
    } catch {
      // Best-effort configuration listener teardown.
    }
  };

  return {
    dispose,
    async disposeAsync(): Promise<void> {
      dispose();
      await Promise.allSettled([activeSweepPromise, activeWalRetryPromise]);
    }
  };
}
