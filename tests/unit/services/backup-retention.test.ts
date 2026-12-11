import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { SqliteApplicationStore } from '../../../src/services/sqlite-store';
import {
  manifestFileNameFor,
  parseAndValidateBackupManifest
} from '../../../src/services/sqlite-store/backup-manifest-store';
import {
  setBackupPinned,
  sweepSqliteBackups
} from '../../../src/services/sqlite-store/backup-retention';

const DAY_MS = 86_400_000;

async function exists(target: string): Promise<boolean> {
  try {
    await fsp.lstat(target);
    return true;
  } catch {
    return false;
  }
}

describe('FR-R9-04 — SQLite backup retention sweep and pinned opt-out', () => {
  const tempDirs: string[] = [];
  const openStores: SqliteApplicationStore[] = [];

  afterEach(async () => {
    for (const s of openStores.splice(0, openStores.length)) {
      if (!s.writerConnection.isClosed()) s.close();
    }
    for (const d of tempDirs.splice(0, tempDirs.length)) {
      await fsp.rm(d, { recursive: true, force: true });
    }
  });

  async function setupStore(): Promise<{
    readonly root: string;
    readonly backupRel: readonly string[];
    readonly backupDir: string;
    readonly store: SqliteApplicationStore;
    now: number;
  }> {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'schegent-backup-ret-'));
    await fsp.chmod(root, 0o700);
    tempDirs.push(root);
    const scopeDir = path.join(root, 'sqlite', 'scope-a');
    await fsp.mkdir(scopeDir, { recursive: true, mode: 0o700 });
    const backupRel = ['sqlite', 'scope-a', 'backups'] as const;
    const backupDir = path.join(root, ...backupRel);
    await fsp.mkdir(backupDir, { recursive: true, mode: 0o700 });
    const ctx = {
      root,
      backupRel,
      backupDir,
      now: 100 * DAY_MS,
      store: undefined as unknown as SqliteApplicationStore
    };
    const store = new SqliteApplicationStore({
      databasePath: path.join(scopeDir, 'schegent-state.db'),
      nowMs: () => ctx.now
    });
    openStores.push(store);
    ctx.store = store;
    return ctx;
  }

  it('prunes unpinned backups by age, count, and total bytes while preserving pinned and unknown/corrupt files', async () => {
    const ctx = await setupStore();
    const baseNow = 100 * DAY_MS;

    // 1. Old pinned backup (60 days old) — MUST survive age, count, and bytes bounds.
    ctx.now = baseNow - 60 * DAY_MS;
    const oldPinned = await ctx.store.backupRestore.createOnlineBackup({
      backupId: 'bkp-old-pinned',
      scopeId: 'scope-a',
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel,
      pinned: true
    });
    expect(oldPinned.manifest.pinned).toBe(true);

    // 2. Old unpinned backup (45 days old) — pruned by age.
    ctx.now = baseNow - 45 * DAY_MS;
    const oldUnpinned = await ctx.store.backupRestore.createOnlineBackup({
      backupId: 'bkp-old-unpinned',
      scopeId: 'scope-a',
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel
    });
    expect(oldUnpinned.manifest.pinned).toBeUndefined();

    // 3. Four recent unpinned backups (4d, 3d, 2d, 1d old).
    const recent: Array<{ id: string; dbPath: string; manifestPath: string }> = [];
    for (const daysAgo of [4, 3, 2, 1]) {
      ctx.now = baseNow - daysAgo * DAY_MS;
      const id = `bkp-recent-${daysAgo}d`;
      const created = await ctx.store.backupRestore.createOnlineBackup({
        backupId: id,
        scopeId: 'scope-a',
        trustedRootDir: ctx.root,
        relativeBackupDirSegments: ctx.backupRel
      });
      recent.push({ id, dbPath: created.backupDatabasePath, manifestPath: created.manifestPath });
    }

    // 4. Unknown file (missing manifest) and corrupt manifest pair — MUST be retained untouched.
    const orphanDb = path.join(ctx.backupDir, 'manual-orphan.db');
    await fsp.writeFile(orphanDb, 'not-managed-by-manifest', { mode: 0o600 });
    const corruptDb = path.join(ctx.backupDir, 'corrupt-pair.db');
    const corruptManifest = path.join(ctx.backupDir, manifestFileNameFor('corrupt-pair.db'));
    await fsp.writeFile(corruptDb, 'corrupt-db', { mode: 0o600 });
    await fsp.writeFile(corruptManifest, '{ invalid json', { mode: 0o600 });

    // Sweep 1: maxAgeDays=30, maxCount=2, generous maxBytes → removes oldUnpinned (age) + 4d & 3d (count).
    const res1 = await sweepSqliteBackups({
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel,
      policy: { maxAgeDays: 30, maxCount: 2, maxBytes: 1024 * 1024 * 1024 },
      nowMs: () => baseNow
    });

    expect(res1.pinnedCount).toBe(1);
    expect(res1.skippedUnknownCount).toBe(2);
    expect(res1.removedByTrigger.age).toBe(1);
    expect(res1.removedByTrigger.count).toBe(2);
    expect(res1.removedByTrigger['total-bytes']).toBe(0);
    expect(res1.retainedUnpinnedCount).toBe(2);
    expect(res1.failures).toBe(0);

    expect(await exists(oldPinned.backupDatabasePath)).toBe(true);
    expect(await exists(oldPinned.manifestPath)).toBe(true);
    expect(await exists(oldUnpinned.backupDatabasePath)).toBe(false);
    expect(await exists(oldUnpinned.manifestPath)).toBe(false);
    expect(await exists(recent[0]!.dbPath)).toBe(false); // 4d
    expect(await exists(recent[1]!.dbPath)).toBe(false); // 3d
    expect(await exists(recent[2]!.dbPath)).toBe(true); // 2d
    expect(await exists(recent[3]!.dbPath)).toBe(true); // 1d
    expect(await exists(orphanDb)).toBe(true);
    expect(await exists(corruptDb)).toBe(true);
    expect(await exists(corruptManifest)).toBe(true);

    // Sweep 2: tight maxBytes allowing only 1 backup → removes 2d by total-bytes, keeps 1d and oldPinned.
    const newestStat = await fsp.stat(recent[3]!.dbPath);
    const res2 = await sweepSqliteBackups({
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel,
      policy: { maxAgeDays: 30, maxCount: 10, maxBytes: newestStat.size + 16 },
      nowMs: () => baseNow
    });
    expect(res2.removedByTrigger['total-bytes']).toBe(1);
    expect(res2.retainedUnpinnedCount).toBe(1);
    expect(res2.pinnedCount).toBe(1);
    expect(await exists(recent[2]!.dbPath)).toBe(false);
    expect(await exists(recent[2]!.manifestPath)).toBe(false);
    expect(await exists(recent[3]!.dbPath)).toBe(true);
    expect(await exists(oldPinned.backupDatabasePath)).toBe(true);
  });

  it('toggles manifest.pinned atomically and omits pinned when false', async () => {
    const ctx = await setupStore();
    const created = await ctx.store.backupRestore.createOnlineBackup({
      backupId: 'bkp-toggle',
      scopeId: 'scope-a',
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel
    });

    const pinnedRes = await setBackupPinned({
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel,
      backupFileName: 'bkp-toggle.db',
      pinned: true
    });
    expect(pinnedRes.ok).toBe(true);
    if (pinnedRes.ok) expect(pinnedRes.manifest.pinned).toBe(true);

    const rawPinned = await fsp.readFile(created.manifestPath, 'utf8');
    expect(parseAndValidateBackupManifest(rawPinned)?.pinned).toBe(true);

    const unpinnedRes = await setBackupPinned({
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel,
      backupFileName: 'bkp-toggle.db',
      pinned: false
    });
    expect(unpinnedRes.ok).toBe(true);
    if (unpinnedRes.ok) expect(unpinnedRes.manifest.pinned).toBeUndefined();

    const rawUnpinned = await fsp.readFile(created.manifestPath, 'utf8');
    expect(rawUnpinned).not.toContain('"pinned"');

    // Rejects non-boolean pinned values strictly.
    const invalidObj = { ...(JSON.parse(rawUnpinned) as Record<string, unknown>), pinned: 'yes' };
    expect(parseAndValidateBackupManifest(JSON.stringify(invalidObj))).toBeNull();

    // Rejects traversal filenames.
    const badName = await setBackupPinned({
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel,
      backupFileName: '../escape.db',
      pinned: true
    });
    expect(badName.ok).toBe(false);

    // Rejects manifest with mismatched backupId.
    const mismatchedManifest = { ...(JSON.parse(rawUnpinned) as Record<string, unknown>), backupId: 'other-id' };
    await fsp.writeFile(created.manifestPath, JSON.stringify(mismatchedManifest), { mode: 0o600 });
    const mismatchRes = await setBackupPinned({
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel,
      backupFileName: 'bkp-toggle.db',
      pinned: true
    });
    expect(mismatchRes).toEqual({ ok: false, reason: 'manifest-backup-id-mismatch' });

    // Restore valid manifest, widen permissions to 0o644 -> must refuse instead of laundering into 0o600 (POSIX).
    await fsp.writeFile(created.manifestPath, rawUnpinned, { mode: 0o600 });
    if (process.platform !== 'win32') {
      await fsp.chmod(created.manifestPath, 0o644);
      const unsafeModeRes = await setBackupPinned({
        trustedRootDir: ctx.root,
        relativeBackupDirSegments: ctx.backupRel,
        backupFileName: 'bkp-toggle.db',
        pinned: true
      });
      expect(unsafeModeRes).toEqual({ ok: false, reason: 'manifest-mode-unsafe' });
      expect((await fsp.lstat(created.manifestPath)).mode & 0o777).toBe(0o644);
    }
  });

  it('never deletes symlinked backup targets outside the trusted root', async () => {
    const ctx = await setupStore();
    const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'schegent-outside-'));
    tempDirs.push(outsideDir);
    const outsideFile = path.join(outsideDir, 'precious.db');
    await fsp.writeFile(outsideFile, 'do-not-delete', { mode: 0o600 });

    ctx.now = 10 * DAY_MS;
    const created = await ctx.store.backupRestore.createOnlineBackup({
      backupId: 'bkp-sym',
      scopeId: 'scope-a',
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel
    });
    await fsp.unlink(created.backupDatabasePath);
    await fsp.symlink(outsideFile, created.backupDatabasePath);

    const resSym = await sweepSqliteBackups({
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel,
      policy: { maxAgeDays: 1, maxCount: 1, maxBytes: 1 },
      nowMs: () => 100 * DAY_MS
    });

    expect(await exists(outsideFile)).toBe(true);
    expect(await fsp.readFile(outsideFile, 'utf8')).toBe('do-not-delete');
    // Symlinked DB target is excluded before unlink; outside file stays intact with zero removals/failures.
    expect(resSym.scannedCount).toBe(0);
    expect(resSym.removedCount).toBe(0);
    expect(resSym.failures).toBe(0);
    const pinSym = await setBackupPinned({
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel,
      backupFileName: path.basename(created.backupDatabasePath),
      pinned: true
    });
    // Manifest itself is a regular file here, so replace manifest with symlink to verify setBackupPinned refusal.
    expect(pinSym.ok).toBe(true);
    await fsp.unlink(created.manifestPath);
    await fsp.symlink(outsideFile, created.manifestPath);
    const pinSymManifest = await setBackupPinned({
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel,
      backupFileName: path.basename(created.backupDatabasePath),
      pinned: false
    });
    expect(pinSymManifest.ok).toBe(false);
    expect(await fsp.readFile(outsideFile, 'utf8')).toBe('do-not-delete');
  });

  it('evicts monotonically under maxBytes without letting an older smaller backup outlive a newer larger backup', async () => {
    const ctx = await setupStore();
    const baseNow = 100 * DAY_MS;

    // Create oldest (small), middle (large), newest (medium-large) backups by growing DB between backups.
    ctx.now = baseNow - 3 * DAY_MS;
    const oldest = await ctx.store.backupRestore.createOnlineBackup({
      backupId: 'bkp-oldest-small',
      scopeId: 'scope-a',
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel
    });
    const oldestSize = (await fsp.stat(oldest.backupDatabasePath)).size;

    // Inflate DB so middle & newest backups are strictly larger than oldest.
    const bigBlob = JSON.stringify({ blob: 'Z'.repeat(200_000) });
    ctx.store.writerConnection.run(
      `INSERT INTO operational_kv_documents (doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms)
       VALUES ('scope-a', 'inflate-1', 1, 9, ?, ?, 0, ?)`,
      bigBlob,
      Buffer.byteLength(bigBlob, 'utf8'),
      baseNow - 2 * DAY_MS
    );
    ctx.now = baseNow - 2 * DAY_MS;
    const middle = await ctx.store.backupRestore.createOnlineBackup({
      backupId: 'bkp-middle-large',
      scopeId: 'scope-a',
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel
    });
    const middleSize = (await fsp.stat(middle.backupDatabasePath)).size;
    expect(middleSize).toBeGreaterThan(oldestSize);

    ctx.now = baseNow - 1 * DAY_MS;
    const newest = await ctx.store.backupRestore.createOnlineBackup({
      backupId: 'bkp-newest-large',
      scopeId: 'scope-a',
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel
    });
    const newestSize = (await fsp.stat(newest.backupDatabasePath)).size;

    // Budget fits newest + oldest, but NOT newest + middle: MUST evict BOTH middle and oldest!
    const budget = newestSize + oldestSize + 1024;
    expect(newestSize + middleSize).toBeGreaterThan(budget);

    const res = await sweepSqliteBackups({
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel,
      policy: { maxAgeDays: 30, maxCount: 10, maxBytes: budget },
      nowMs: () => baseNow
    });

    expect(res.removedByTrigger['total-bytes']).toBe(2);
    expect(res.retainedUnpinnedCount).toBe(1);
    expect(res.retainedUnpinnedBytes).toBe(newestSize);
    expect(await exists(newest.backupDatabasePath)).toBe(true);
    expect(await exists(middle.backupDatabasePath)).toBe(false);
    expect(await exists(oldest.backupDatabasePath)).toBe(false);
  });

  it('refuses symlinked parent backup directories redirecting to another workspace inside trustedRootDir and handles concurrent setBackupPinned cleanly', async () => {
    const ctx = await setupStore();
    const baseNow = 100 * DAY_MS;

    // Create workspace B's backup directory inside the same trustedRootDir.
    const scopeBDir = path.join(ctx.root, 'sqlite', 'scope-b');
    const scopeBBackupRel = ['sqlite', 'scope-b', 'backups'] as const;
    const scopeBBackupDir = path.join(ctx.root, ...scopeBBackupRel);
    await fsp.mkdir(scopeBBackupDir, { recursive: true, mode: 0o700 });
    const storeB = new SqliteApplicationStore({
      databasePath: path.join(scopeBDir, 'schegent-state.db'),
      nowMs: () => baseNow - 60 * DAY_MS
    });
    openStores.push(storeB);
    const backupB = await storeB.backupRestore.createOnlineBackup({
      backupId: 'bkp-scope-b',
      scopeId: 'scope-b',
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: scopeBBackupRel
    });

    // Replace scope-a/backups with a symlink pointing to scope-b/backups inside trustedRootDir.
    await fsp.rm(ctx.backupDir, { recursive: true, force: true });
    await fsp.symlink(scopeBBackupDir, ctx.backupDir);

    await sweepSqliteBackups({
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel,
      policy: { maxAgeDays: 1, maxCount: 1, maxBytes: 1 },
      nowMs: () => baseNow
    });
    const pinViaSymlink = await setBackupPinned({
      trustedRootDir: ctx.root,
      relativeBackupDirSegments: ctx.backupRel,
      backupFileName: 'bkp-scope-b.db',
      pinned: true
    });

    expect(pinViaSymlink.ok).toBe(false);
    expect(await exists(backupB.backupDatabasePath)).toBe(true);
    expect(await exists(backupB.manifestPath)).toBe(true);

    // Concurrent same-millisecond setBackupPinned calls on real scope-b succeed with no leftover tmp files.
    const [p1, p2] = await Promise.all([
      setBackupPinned({
        trustedRootDir: ctx.root,
        relativeBackupDirSegments: scopeBBackupRel,
        backupFileName: 'bkp-scope-b.db',
        pinned: true
      }),
      setBackupPinned({
        trustedRootDir: ctx.root,
        relativeBackupDirSegments: scopeBBackupRel,
        backupFileName: 'bkp-scope-b.db',
        pinned: true
      })
    ]);
    expect(p1.ok).toBe(true);
    expect(p2.ok).toBe(true);
    const remainingFiles = await fsp.readdir(scopeBBackupDir);
    expect(remainingFiles.filter((f) => f.includes('.pin-tmp-'))).toEqual([]);
  });
});
