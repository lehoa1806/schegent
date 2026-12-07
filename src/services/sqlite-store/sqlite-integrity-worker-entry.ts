/**
 * FR-R9-02 — Self-contained, read-only `node:worker_threads` entry module for
 * off-thread SQLite integrity verification (`dist/sqlite-integrity.worker.js` when
 * bundled by esbuild; executed directly from `.ts` source via Node's native
 * erasable-TS type stripping under Vitest).
 *
 * Erasable-only TypeScript syntax and zero runtime relative imports (`import type`
 * only) are mandatory so Node can execute this module directly without a loader.
 *
 * Security & privacy invariants:
 * - Opens SQLite strictly read-only with `PRAGMA query_only = ON`.
 * - Returns metadata-only counts/status (never host paths or row payload bytes).
 * - Zero `vscode` imports (docs/hard-rules.md rule 13).
 * - Zero `node:fs` write primitives (docs/hard-rules.md rule 69).
 */

import { lstatSync } from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';

export interface SqliteIntegrityWorkerInput {
  readonly databasePath: string;
  readonly busyTimeoutMs: number;
  readonly runForeignKeyCheck: boolean;
  readonly trustedRootDir?: string | undefined;
  /**
   * Explicit opt-in for offline/closed database inspection using `file://...?immutable=1`
   * (zero `-shm` sidecar creation). MUST remain `false` (default) for live databases open
   * by a concurrent writer so SQLite file locking stays enabled.
   */
  readonly immutable?: boolean | undefined;
}

export interface SqliteIntegrityWorkerOutput {
  readonly ok: boolean;
  readonly quickCheckIssueCount: number;
  readonly fkViolationCount: number;
  readonly durationMs: number;
  readonly reason: string | null;
}

const MAX_BUSY_TIMEOUT_MS = 30_000;
const MAX_QUICK_CHECK_ISSUES_COUNTED = 100;
const MAX_FK_VIOLATIONS_COUNTED = 1_000;

function errnoCode(err: unknown): string {
  return typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
    ? err.code
    : 'unknown';
}

function readScalar(db: DatabaseSync, pragmaSql: string): unknown {
  const row = db.prepare(pragmaSql).get() as Record<string, unknown> | undefined;
  if (row === undefined) return undefined;
  const firstKey = Object.keys(row).at(0);
  return firstKey !== undefined ? row[firstKey] : undefined;
}

function verifyDatabasePathAndSidecars(
  databasePath: unknown,
  trustedRootDir: unknown,
  requestImmutable: boolean
):
  | { readonly ok: true; readonly resolvedPath: string; readonly immutable: boolean }
  | { readonly ok: false; readonly reason: string } {
  if (
    typeof databasePath !== 'string' ||
    databasePath.length === 0 ||
    databasePath.includes('\0') ||
    databasePath.startsWith('file:')
  ) {
    return { ok: false, reason: 'invalid-database-path' };
  }
  const resolvedPath = path.resolve(databasePath);
  if (trustedRootDir !== undefined) {
    if (typeof trustedRootDir !== 'string' || trustedRootDir.length === 0 || trustedRootDir.includes('\0')) {
      return { ok: false, reason: 'invalid-trusted-root' };
    }
    const resolvedRoot = path.resolve(trustedRootDir);
    const rel = path.relative(resolvedRoot, resolvedPath);
    if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, reason: 'database-path-outside-root' };
    }
    const segments = rel.split(path.sep);
    let cursor = resolvedRoot;
    for (let i = 0; i < segments.length - 1; i += 1) {
      cursor = path.join(cursor, segments[i]!);
      try {
        const st = lstatSync(cursor);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          return { ok: false, reason: 'database-parent-symlink-or-non-dir' };
        }
      } catch (err: unknown) {
        return { ok: false, reason: `database-parent-stat-failed:${errnoCode(err)}` };
      }
    }
  }
  try {
    const dbStat = lstatSync(resolvedPath);
    if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
      return { ok: false, reason: 'database-symlink-or-non-regular' };
    }
  } catch (err: unknown) {
    return { ok: false, reason: `database-stat-failed:${errnoCode(err)}` };
  }
  let hasWalOrShm = false;
  for (const suffix of ['-wal', '-shm'] as const) {
    try {
      const sidecar = lstatSync(`${resolvedPath}${suffix}`);
      if (sidecar.isSymbolicLink() || !sidecar.isFile()) {
        return { ok: false, reason: `sidecar${suffix}-symlink-or-non-regular` };
      }
      hasWalOrShm = true;
    } catch (err: unknown) {
      if (errnoCode(err) !== 'ENOENT') {
        return { ok: false, reason: `sidecar${suffix}-stat-failed:${errnoCode(err)}` };
      }
    }
  }
  if (requestImmutable && hasWalOrShm) {
    return { ok: false, reason: 'immutable-requested-with-wal-present' };
  }
  return { ok: true, resolvedPath, immutable: requestImmutable };
}

function runIntegrityChecks(input: SqliteIntegrityWorkerInput): SqliteIntegrityWorkerOutput {
  const startedAt = Date.now();
  let db: DatabaseSync | null = null;
  try {
    const verified = verifyDatabasePathAndSidecars(
      input.databasePath,
      input.trustedRootDir,
      input.immutable === true
    );
    if (!verified.ok) {
      return {
        ok: false,
        quickCheckIssueCount: 0,
        fkViolationCount: 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        reason: verified.reason
      };
    }
    const timeout =
      Number.isFinite(input.busyTimeoutMs) && input.busyTimeoutMs > 0
        ? Math.min(MAX_BUSY_TIMEOUT_MS, Math.max(1, Math.floor(input.busyTimeoutMs)))
        : 250;
    const openTarget = verified.immutable
      ? `${pathToFileURL(verified.resolvedPath).href}?immutable=1`
      : verified.resolvedPath;
    db = new DatabaseSync(openTarget, {
      readOnly: true,
      timeout,
      enableDoubleQuotedStringLiterals: false
    });
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(`PRAGMA busy_timeout = ${String(timeout)}`);
    db.exec('PRAGMA trusted_schema = OFF');
    db.exec('PRAGMA temp_store = MEMORY');
    db.exec('PRAGMA query_only = ON');

    if (
      Number(readScalar(db, 'PRAGMA foreign_keys') ?? 0) !== 1 ||
      Number(readScalar(db, 'PRAGMA trusted_schema') ?? 1) !== 0 ||
      Number(readScalar(db, 'PRAGMA temp_store') ?? 0) !== 2 ||
      Number(readScalar(db, 'PRAGMA query_only') ?? 0) !== 1
    ) {
      return {
        ok: false,
        quickCheckIssueCount: 0,
        fkViolationCount: 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        reason: 'pragma-verification-failed'
      };
    }

    let totalQuickRows = 0;
    let quickCheckIssueCount = 0;
    let quickCapped = false;
    for (const row of db.prepare(`PRAGMA quick_check(${MAX_QUICK_CHECK_ISSUES_COUNTED + 1})`).iterate() as Iterable<{
      quick_check?: unknown;
    }>) {
      totalQuickRows += 1;
      if (String(row.quick_check ?? '').trim().toLowerCase() !== 'ok') {
        if (quickCheckIssueCount >= MAX_QUICK_CHECK_ISSUES_COUNTED) {
          quickCapped = true;
          break;
        }
        quickCheckIssueCount += 1;
      }
    }
    if (totalQuickRows === 0) quickCheckIssueCount = 1;

    let fkViolationCount = 0;
    let fkCapped = false;
    if (input.runForeignKeyCheck) {
      for (const _row of db.prepare('PRAGMA foreign_key_check').iterate()) {
        if (fkViolationCount >= MAX_FK_VIOLATIONS_COUNTED) {
          fkCapped = true;
          break;
        }
        fkViolationCount += 1;
      }
    }

    const ok = quickCheckIssueCount === 0 && fkViolationCount === 0;
    const quickLabel = `quick_check(${quickCheckIssueCount}${quickCapped ? '+' : ''})`;
    const fkLabel = `foreign_key_check(${fkViolationCount}${fkCapped ? '+' : ''})`;
    let reason: string | null = null;
    if (quickCheckIssueCount > 0 && fkViolationCount > 0) {
      reason = `${quickLabel},${fkLabel}`;
    } else if (quickCheckIssueCount > 0) {
      reason = quickLabel;
    } else if (fkViolationCount > 0) {
      reason = fkLabel;
    }

    return {
      ok,
      quickCheckIssueCount,
      fkViolationCount,
      durationMs: Math.max(0, Date.now() - startedAt),
      reason
    };
  } catch (err: unknown) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
        ? err.code
        : err instanceof Error
          ? err.name
          : 'sqlite-integrity-error';
    return {
      ok: false,
      quickCheckIssueCount: 0,
      fkViolationCount: 0,
      durationMs: Math.max(0, Date.now() - startedAt),
      reason: `worker-open-or-query-failed:${code}`
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore read-only handle close failure.
    }
  }
}

if (!isMainThread && parentPort !== null) {
  const input = workerData as SqliteIntegrityWorkerInput;
  parentPort.postMessage(runIntegrityChecks(input));
}
