/**
 * FR-R9-04 (Wave 2.1) — Configurable age, count, and total-byte retention sweep +
 * explicit opt-out `pinned` toggle for operator-created SQLite store backups under
 * `<globalStorage>/sqlite/<scopeId>/backups/`.
 *
 * Security invariants:
 * - Strict containment under `trustedRootDir` via `resolveContainedLink` + `walkDirectoriesWithinRoot`.
 * - Rejects symlinks and non-owner-only directories.
 * - Never deletes backups whose manifest declares `pinned: true`.
 * - Never deletes files with missing or unparseable manifests (retains unknown/corrupt files).
 * - Unlinks `.db` before `.db.manifest.json` so interrupted deletion stays recognizable on retry.
 *
 * Zero `vscode` imports (host-agnostic service module).
 */

import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

import type { BackupDependencyManifest } from '../../contracts/sqlite-store/schema-types';
import { readBoundedRange } from '../../lib/bounded-read';
import { resolveContainedLink } from '../../lib/path-containment';
import { openWithinRoot } from '../../lib/safe-open';
import { serializeManifestJson } from './backup-dependency-collector';
import {
  isOwnerOnlyDirMode,
  isOwnerOnlyFileMode,
  listBackupsInRoot,
  manifestFileNameFor,
  MAX_BACKUP_MANIFEST_BYTES,
  parseAndValidateBackupManifest,
  SAFE_BACKUP_FILENAME_PATTERN,
  type ListedBackupEntry
} from './backup-manifest-store';

export const DEFAULT_BACKUP_RETENTION_MAX_AGE_DAYS = 30;
export const DEFAULT_BACKUP_RETENTION_MAX_COUNT = 10;
export const DEFAULT_BACKUP_RETENTION_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const MS_PER_DAY = 86_400_000;

export interface SqliteBackupRetentionPolicy {
  readonly maxAgeDays: number;
  readonly maxCount: number;
  readonly maxBytes: number;
}

export type BackupEvictionTrigger = 'age' | 'count' | 'total-bytes';

export interface SqliteBackupSweepResult {
  readonly scannedCount: number;
  readonly removedCount: number;
  readonly removedBytes: number;
  readonly removedByTrigger: Readonly<Record<BackupEvictionTrigger, number>>;
  readonly retainedUnpinnedCount: number;
  readonly retainedUnpinnedBytes: number;
  readonly pinnedCount: number;
  readonly skippedUnknownCount: number;
  readonly failures: number;
}

function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('\0')
  );
}

/**
 * Resolves `trustedRootDir` via `realpath`, walks every ancestor directory segment with `lstat`
 * rejecting any symlink or non-directory component, and verifies the exact contained leaf path.
 * Never calls `realpath` on intermediate segments so a symlinked parent directory inside
 * `trustedRootDir` cannot redirect deletion or rename into another workspace's backup directory.
 */
async function resolveStrictBackupDir(
  trustedRootDir: string,
  relativeBackupDirSegments: readonly string[]
): Promise<{ readonly realRoot: string; readonly dirPath: string } | null> {
  if (!path.isAbsolute(trustedRootDir) || trustedRootDir.includes('\0')) return null;
  for (const seg of relativeBackupDirSegments) {
    if (!isSafePathSegment(seg)) return null;
  }
  let realRoot: string;
  try {
    realRoot = await fsp.realpath(trustedRootDir);
  } catch {
    return null;
  }
  let cursor = realRoot;
  for (const seg of relativeBackupDirSegments) {
    cursor = path.join(cursor, seg);
    try {
      const st = await fsp.lstat(cursor);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } catch {
      return null;
    }
  }
  return { realRoot, dirPath: cursor };
}

async function resolveStrictBackupLeaf(
  trustedRootDir: string,
  relativeBackupDirSegments: readonly string[],
  leafName: string
): Promise<string | null> {
  if (!isSafePathSegment(leafName)) return null;
  const dir = await resolveStrictBackupDir(trustedRootDir, relativeBackupDirSegments);
  if (dir === null) return null;
  const target = path.join(dir.dirPath, leafName);
  const contained = await resolveContainedLink(target, [dir.realRoot]);
  if (contained.outcome !== 'contained' || contained.resolved !== target) return null;
  try {
    const leafStat = await fsp.lstat(contained.resolved);
    if (leafStat.isSymbolicLink() || !leafStat.isFile()) return null;
  } catch {
    return null;
  }
  return contained.resolved;
}

async function unlinkContainedLeaf(
  trustedRootDir: string,
  relativeBackupDirSegments: readonly string[],
  leafName: string
): Promise<boolean> {
  const resolved = await resolveStrictBackupLeaf(
    trustedRootDir,
    relativeBackupDirSegments,
    leafName
  );
  if (resolved === null) return false;
  await fsp.unlink(resolved);
  return true;
}

/**
 * Atomically sets or clears `manifest.pinned` for a contained SQLite backup.
 * Omitting `pinned` when `false` preserves backwards-compatible manifest serialization.
 */
export async function setBackupPinned(params: {
  readonly trustedRootDir: string;
  readonly relativeBackupDirSegments: readonly string[];
  readonly backupFileName: string;
  readonly pinned: boolean;
}): Promise<
  | { readonly ok: true; readonly manifest: BackupDependencyManifest }
  | { readonly ok: false; readonly reason: string }
> {
  if (!path.isAbsolute(params.trustedRootDir) || params.trustedRootDir.includes('\0')) {
    return { ok: false, reason: 'invalid-root' };
  }
  if (
    !SAFE_BACKUP_FILENAME_PATTERN.test(params.backupFileName) ||
    params.backupFileName.includes('/') ||
    params.backupFileName.includes('\\') ||
    params.backupFileName.includes('..')
  ) {
    return { ok: false, reason: 'invalid-backup-filename' };
  }
  const strictDir = await resolveStrictBackupDir(
    params.trustedRootDir,
    params.relativeBackupDirSegments
  );
  if (strictDir === null) {
    return { ok: false, reason: 'manifest-containment-refused' };
  }
  try {
    const dirStat = await fsp.lstat(strictDir.dirPath);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || !isOwnerOnlyDirMode(dirStat.mode)) {
      return { ok: false, reason: 'manifest-mode-unsafe' };
    }
  } catch {
    return { ok: false, reason: 'manifest-unavailable' };
  }
  const manifestName = manifestFileNameFor(params.backupFileName);
  const manifestSegments = [...params.relativeBackupDirSegments, manifestName];
  const opened = await openWithinRoot(params.trustedRootDir, manifestSegments, { flags: 'r' });
  if (opened.outcome !== 'opened') {
    return { ok: false, reason: 'manifest-unavailable' };
  }
  let raw: string;
  try {
    const st = await opened.handle.stat();
    if (!st.isFile() || !isOwnerOnlyFileMode(st.mode)) {
      return { ok: false, reason: 'manifest-mode-unsafe' };
    }
    if (st.size > MAX_BACKUP_MANIFEST_BYTES) {
      return { ok: false, reason: 'manifest-too-large' };
    }
    const { bytes } = await readBoundedRange(opened.handle, 0, st.size, MAX_BACKUP_MANIFEST_BYTES);
    raw = Buffer.from(bytes).toString('utf8');
  } finally {
    await opened.handle.close();
  }
  const parsed = parseAndValidateBackupManifest(raw);
  if (parsed === null) {
    return { ok: false, reason: 'manifest-invalid' };
  }
  const expectedBackupId = params.backupFileName.replace(/\.(?:db|sqlite|sqlite3)$/, '');
  if (parsed.backupId !== expectedBackupId) {
    return { ok: false, reason: 'manifest-backup-id-mismatch' };
  }
  const { pinned: _drop, ...base } = parsed;
  const nextManifest: BackupDependencyManifest = params.pinned
    ? { ...base, pinned: true }
    : base;
  const serialized = serializeManifestJson(nextManifest);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_BACKUP_MANIFEST_BYTES) {
    return { ok: false, reason: 'manifest-too-large' };
  }

  const nonce = randomBytes(6).toString('hex');
  const tmpName = `${manifestName}.pin-tmp-${process.pid}-${Date.now()}-${nonce}`;
  const tmpSegments = [...params.relativeBackupDirSegments, tmpName];
  const tmpOpened = await openWithinRoot(params.trustedRootDir, tmpSegments, {
    flags: 'wx',
    fileMode: 0o600
  });
  if (tmpOpened.outcome !== 'opened') {
    return { ok: false, reason: 'manifest-write-refused' };
  }
  try {
    await tmpOpened.handle.writeFile(serialized, 'utf8');
    await tmpOpened.handle.sync();
  } catch {
    await tmpOpened.handle.close();
    await unlinkContainedLeaf(params.trustedRootDir, params.relativeBackupDirSegments, tmpName).catch(
      () => false
    );
    return { ok: false, reason: 'manifest-write-failed' };
  }
  await tmpOpened.handle.close();

  try {
    const resolvedTmp = await resolveStrictBackupLeaf(
      params.trustedRootDir,
      params.relativeBackupDirSegments,
      tmpName
    );
    const resolvedTarget = await resolveStrictBackupLeaf(
      params.trustedRootDir,
      params.relativeBackupDirSegments,
      manifestName
    );
    if (resolvedTmp === null || resolvedTarget === null) {
      await unlinkContainedLeaf(params.trustedRootDir, params.relativeBackupDirSegments, tmpName).catch(
        () => false
      );
      return { ok: false, reason: 'manifest-containment-refused' };
    }
    await fsp.rename(resolvedTmp, resolvedTarget);
    return { ok: true, manifest: nextManifest };
  } catch {
    await unlinkContainedLeaf(params.trustedRootDir, params.relativeBackupDirSegments, tmpName).catch(
      () => false
    );
    return { ok: false, reason: 'manifest-rename-failed' };
  }
}

export async function sweepSqliteBackups(params: {
  readonly trustedRootDir: string;
  readonly relativeBackupDirSegments: readonly string[];
  readonly policy: SqliteBackupRetentionPolicy;
  readonly nowMs?: () => number;
}): Promise<SqliteBackupSweepResult> {
  const entries = await listBackupsInRoot(
    params.trustedRootDir,
    params.relativeBackupDirSegments
  );
  const removedByTrigger: Record<BackupEvictionTrigger, number> = {
    age: 0,
    count: 0,
    'total-bytes': 0
  };
  if (entries.length === 0) {
    return {
      scannedCount: 0,
      removedCount: 0,
      removedBytes: 0,
      removedByTrigger,
      retainedUnpinnedCount: 0,
      retainedUnpinnedBytes: 0,
      pinnedCount: 0,
      skippedUnknownCount: 0,
      failures: 0
    };
  }

  const now = params.nowMs ? params.nowMs() : Date.now();
  const maxAgeDays =
    Number.isFinite(params.policy.maxAgeDays) && params.policy.maxAgeDays >= 1
      ? params.policy.maxAgeDays
      : DEFAULT_BACKUP_RETENTION_MAX_AGE_DAYS;
  const maxCount =
    Number.isFinite(params.policy.maxCount) && params.policy.maxCount >= 1
      ? Math.floor(params.policy.maxCount)
      : DEFAULT_BACKUP_RETENTION_MAX_COUNT;
  const maxBytes =
    Number.isFinite(params.policy.maxBytes) && params.policy.maxBytes >= 0
      ? params.policy.maxBytes
      : DEFAULT_BACKUP_RETENTION_MAX_BYTES;
  const maxAgeMs = maxAgeDays * MS_PER_DAY;

  let pinnedCount = 0;
  let skippedUnknownCount = 0;
  const unpinned: Array<ListedBackupEntry & { readonly createdAtMs: number; readonly manifest: BackupDependencyManifest }> = [];

  for (const entry of entries) {
    if (entry.manifestStatus !== 'valid' || entry.manifest === undefined || entry.createdAtMs === null) {
      skippedUnknownCount += 1;
      continue;
    }
    if (entry.manifest.pinned === true) {
      pinnedCount += 1;
      continue;
    }
    unpinned.push({ ...entry, createdAtMs: entry.createdAtMs, manifest: entry.manifest });
  }

  // Deterministic newest-first ordering: newest createdAtMs first, then backupId DESC.
  unpinned.sort((a, b) =>
    b.createdAtMs !== a.createdAtMs
      ? b.createdAtMs - a.createdAtMs
      : b.backupId.localeCompare(a.backupId)
  );

  const toRemove: Array<{ readonly entry: ListedBackupEntry; readonly trigger: BackupEvictionTrigger }> = [];
  let retainedUnpinnedCount = 0;
  let retainedUnpinnedBytes = 0;
  let byteBudgetExhausted = false;

  for (const entry of unpinned) {
    if (now - entry.createdAtMs > maxAgeMs) {
      toRemove.push({ entry, trigger: 'age' });
      continue;
    }
    if (retainedUnpinnedCount >= maxCount) {
      toRemove.push({ entry, trigger: 'count' });
      continue;
    }
    if (byteBudgetExhausted || retainedUnpinnedBytes + entry.databaseBytes > maxBytes) {
      byteBudgetExhausted = true;
      toRemove.push({ entry, trigger: 'total-bytes' });
      continue;
    }
    retainedUnpinnedCount += 1;
    retainedUnpinnedBytes += entry.databaseBytes;
  }

  let removedCount = 0;
  let removedBytes = 0;
  let failures = 0;

  for (const { entry, trigger } of toRemove) {
    try {
      const dbRemoved = await unlinkContainedLeaf(
        params.trustedRootDir,
        params.relativeBackupDirSegments,
        entry.fileName
      );
      if (!dbRemoved) {
        failures += 1;
        retainedUnpinnedCount += 1;
        retainedUnpinnedBytes += entry.databaseBytes;
        continue;
      }
      await unlinkContainedLeaf(
        params.trustedRootDir,
        params.relativeBackupDirSegments,
        manifestFileNameFor(entry.fileName)
      ).catch(() => false);
      removedCount += 1;
      removedBytes += entry.databaseBytes;
      removedByTrigger[trigger] += 1;
    } catch {
      failures += 1;
      retainedUnpinnedCount += 1;
      retainedUnpinnedBytes += entry.databaseBytes;
    }
  }

  return {
    scannedCount: entries.length,
    removedCount,
    removedBytes,
    removedByTrigger,
    retainedUnpinnedCount,
    retainedUnpinnedBytes,
    pinnedCount,
    skippedUnknownCount,
    failures
  };
}
