import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  abortIfPostCutoverDatabaseMissing,
  initializeOperationalStoreForActivation
} from '../../src/activation/sqlite-cutover-helpers';
import { WorkspaceStateStore } from '../../src/state/workspace-state';
import { AuditLogWriter } from '../../src/audit/audit-log-writer';
import { runPurgeWorkspaceStore, type PurgeWorkspaceStoreUi } from '../../src/commands/purge-workspace-store';
import { SanitizedLogger } from '../../src/lib/logger';
import {
  CHECKPOINT_OWNER_MARKER_FILE,
  purgeWorkspaceGlobalStorage
} from '../../src/services/global-storage-purge';
import { RUN_CHECKPOINT_DIRECTORY, safeRunSegment } from '../../src/services/run-checkpoint-paths';
import { SqliteApplicationStore } from '../../src/services/sqlite-store';
import {
  createTelemetrySpoolStore,
  TELEMETRY_SPOOL_SUBDIR
} from '../../src/services/telemetry-host/telemetry-durable-store';
import { createSwitchableOperationalMemento } from '../../src/state/sqlite-operational-backing';
import {
  ACCEPTANCE_BINDINGS_KEY,
  SCANNER_ACCEPTANCE_BINDINGS_KEY
} from '../../src/contracts/containment-qualification';
import {
  clearLegacyOperationalStateAfterPurge,
  SQLITE_PURGE_INTENT_KEY
} from '../../src/state/sqlite-purge-intent';
import { KEYS } from '../../src/state/workspace-state';
import type { Memento } from '../../src/state/workspace-state-types';

function createMemoryMemento(initial: Record<string, unknown> = {}): Memento & {
  readonly backing: Map<string, unknown>;
} {
  const backing = new Map<string, unknown>(Object.entries(initial));
  return {
    backing,
    get<T>(key: string, defaultValue?: T): T {
      return backing.has(key) ? (backing.get(key) as T) : (defaultValue as T);
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) backing.delete(key);
      else backing.set(key, value);
    }
  };
}

async function exists(target: string): Promise<boolean> {
  try {
    await fsp.lstat(target);
    return true;
  } catch {
    return false;
  }
}

function makeUi(confirmResult: boolean): PurgeWorkspaceStoreUi & {
  readonly confirmSpy: ReturnType<typeof vi.fn>;
  readonly infoSpy: ReturnType<typeof vi.fn>;
  readonly warnSpy: ReturnType<typeof vi.fn>;
  readonly errorSpy: ReturnType<typeof vi.fn>;
} {
  const confirmSpy = vi.fn(async () => confirmResult);
  const infoSpy = vi.fn();
  const warnSpy = vi.fn();
  const errorSpy = vi.fn();
  return {
    confirmModal: confirmSpy,
    info: infoSpy,
    warn: warnSpy,
    error: errorSpy,
    confirmSpy,
    infoSpy,
    warnSpy,
    errorSpy
  };
}

describe('FR-R9-04 — Schegent: Purge Workspace Store Data (isolation, refusals, interrupt/retry, reopen)', () => {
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

  async function makeTmp(prefix: string): Promise<string> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    await fsp.chmod(dir, 0o700);
    tempDirs.push(dir);
    return dir;
  }

  it('refuses before showing modal when not primary or when any Run is active/paused, and cancels cleanly when declined', async () => {
    const executePurge = vi.fn();

    const uiNoPrimacy = makeUi(true);
    const res1 = await runPurgeWorkspaceStore({
      ui: uiNoPrimacy,
      hasPrimacy: async () => false,
      hasActiveOrPausedRun: () => false,
      executePurge
    });
    expect(res1).toEqual({ ok: false, reason: 'not-primary' });
    expect(uiNoPrimacy.confirmSpy).not.toHaveBeenCalled();
    expect(executePurge).not.toHaveBeenCalled();

    const uiActive = makeUi(true);
    const res2 = await runPurgeWorkspaceStore({
      ui: uiActive,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => true,
      executePurge
    });
    expect(res2).toEqual({ ok: false, reason: 'active-or-paused-run' });
    expect(uiActive.confirmSpy).not.toHaveBeenCalled();
    expect(executePurge).not.toHaveBeenCalled();

    const uiDeclined = makeUi(false);
    const res3 = await runPurgeWorkspaceStore({
      ui: uiDeclined,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      executePurge
    });
    expect(res3).toEqual({ ok: false, reason: 'cancelled' });
    expect(uiDeclined.confirmSpy).toHaveBeenCalledTimes(1);
    expect(executePurge).not.toHaveBeenCalled();
  });

  it('isolates workspace B and unknown-owner files while purging workspace A (canonical + legacy root, pinned backups, owned checkpoints, scoped + legacy flat spool)', async () => {
    const globalRoot = await makeTmp('schegent-purge-global-');
    const legacyRoot = await makeTmp('schegent-purge-legacy-');
    const workspaceA = await makeTmp('schegent-purge-ws-a-');
    const scopeA = '1111111111111111';
    const scopeB = '2222222222222222';

    const dbDirA = path.join(globalRoot, 'sqlite', scopeA);
    const dbDirB = path.join(globalRoot, 'sqlite', scopeB);
    const legacyDbDirA = path.join(legacyRoot, 'sqlite', scopeA);
    await fsp.mkdir(path.join(dbDirA, 'backups'), { recursive: true, mode: 0o700 });
    await fsp.mkdir(path.join(dbDirB, 'backups'), { recursive: true, mode: 0o700 });
    await fsp.mkdir(path.join(legacyDbDirA, 'backups'), { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(legacyDbDirA, 'schegent-state.db'), 'legacy-db-a', { mode: 0o600 });

    const dbPathA = path.join(dbDirA, 'schegent-state.db');
    const dbPathB = path.join(dbDirB, 'schegent-state.db');
    const storeA = new SqliteApplicationStore({ databasePath: dbPathA });
    const storeB = new SqliteApplicationStore({ databasePath: dbPathB });
    openStores.push(storeA, storeB);

    // Seed stale legacy memento keys + operatorPseudonym (which must be preserved).
    const rawMementoA = createMemoryMemento({
      [KEYS.operatorPseudonym]: 'pseudonym-deadbeef12345678',
      [KEYS.queue]: { default: { requests: [{ id: 'stale-task', runId: 'run-stale-legacy' }] } },
      [KEYS.history]: [{ id: 'run-hist-legacy', status: 'completed' }]
    });
    const opMementoA = createSwitchableOperationalMemento(rawMementoA, new SanitizedLogger());
    opMementoA.attachSqlite(storeA, scopeA);

    // Seed workspace A SQLite operational rows (history + task).
    storeA.writerConnection.run(
      `INSERT INTO operational_tasks (scope_id, queue_id, task_id, revision, position, status, run_id, enqueued_at_ms, updated_at_ms, payload_json)
       VALUES (?, 'default', 't-a', 1, 0, 'completed', 'run-a-indexed', 1000, 1000, '{}')`,
      scopeA
    );
    storeA.writerConnection.run(
      `INSERT INTO operational_history_entries (scope_id, queue_id, position, row_revision, run_id, feature_id, terminal_status, updated_at_ms, payload_json)
       VALUES (?, 'default', 0, 1, 'run-a-history', 'feat-a', 'completed', 1000, '{}')`,
      scopeA
    );

    // Create both pinned and unpinned backups for A, and a backup for B.
    await storeA.backupRestore.createOnlineBackup({
      backupId: 'bkp-a-pinned',
      scopeId: scopeA,
      trustedRootDir: globalRoot,
      relativeBackupDirSegments: ['sqlite', scopeA, 'backups'],
      pinned: true
    });
    await storeA.backupRestore.createOnlineBackup({
      backupId: 'bkp-a-unpinned',
      scopeId: scopeA,
      trustedRootDir: globalRoot,
      relativeBackupDirSegments: ['sqlite', scopeA, 'backups']
    });
    const backupB = await storeB.backupRestore.createOnlineBackup({
      backupId: 'bkp-b-keep',
      scopeId: scopeB,
      trustedRootDir: globalRoot,
      relativeBackupDirSegments: ['sqlite', scopeB, 'backups']
    });

    // Checkpoints under shared <globalStorage>/checkpoints/:
    const cpRoot = path.join(globalRoot, RUN_CHECKPOINT_DIRECTORY);
    const makeCp = async (runId: string, marker?: string): Promise<string> => {
      const dir = path.join(cpRoot, safeRunSegment(runId));
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      await fsp.writeFile(path.join(dir, 'patch.diff'), `diff-${runId}`, { mode: 0o600 });
      if (marker !== undefined) {
        await fsp.writeFile(path.join(dir, CHECKPOINT_OWNER_MARKER_FILE), marker, { mode: 0o600 });
      }
      return dir;
    };
    const cpAOwnedMarker = await makeCp('run-a-marker-only', JSON.stringify({ schemaVersion: 1, scopeId: scopeA }));
    const cpAOwnedNoMarker = await makeCp('run-a-indexed');
    const cpAHistoryNoMarker = await makeCp('run-a-history');
    // Colliding ID with conflicting owner marker MUST be retained (fail-closed).
    storeA.writerConnection.run(
      `INSERT INTO operational_history_entries (scope_id, queue_id, position, row_revision, run_id, feature_id, terminal_status, updated_at_ms, payload_json)
       VALUES (?, 'default', 1, 1, 'run-collision-b', 'feat-c', 'completed', 1000, '{}')`,
      scopeA
    );
    const cpCollisionB = await makeCp('run-collision-b', JSON.stringify({ schemaVersion: 1, scopeId: scopeB }));
    const cpUnreadableMarker = await makeCp('run-unreadable', '{bad-json');
    const cpBOwned = await makeCp('run-b-only', JSON.stringify({ schemaVersion: 1, scopeId: scopeB }));
    const cpUnknown = await makeCp('run-unknown-legacy');

    // Telemetry spool under shared <globalStorage>/telemetry-spool/:
    const spoolA = createTelemetrySpoolStore({
      sqliteStore: storeA,
      storageRoot: globalRoot,
      scopeId: scopeA
    });
    const spoolB = createTelemetrySpoolStore({
      sqliteStore: storeB,
      storageRoot: globalRoot,
      scopeId: scopeB
    });
    const dest = {
      profileId: 'p1',
      profileRevision: 1,
      endpoint: 'http://127.0.0.1:4318/v1/metrics',
      plaintextLoopback: true,
      credential: null
    };
    await spoolA.spoolBatch({
      batchId: 'batch-a-1',
      destination: dest,
      authorizationGeneration: 1,
      body: new TextEncoder().encode('{"a":1}')
    });
    await spoolB.spoolBatch({
      batchId: 'batch-b-1',
      destination: dest,
      authorizationGeneration: 1,
      body: new TextEncoder().encode('{"b":1}')
    });

    // Legacy flat spool file indexed by A + unindexed unknown-owner flat file.
    const spoolRoot = path.join(globalRoot, TELEMETRY_SPOOL_SUBDIR);
    const legacyFlatA = path.join(spoolRoot, 'legacy-flat-a.json');
    await fsp.writeFile(legacyFlatA, '{"legacyA":true}', { mode: 0o600 });
    storeA.writerConnection.run(
      `INSERT INTO telemetry_spool_batches (batch_id, profile_id, signal, payload_json, payload_bytes, attempt_count, next_attempt_at_ms, created_at_ms)
       VALUES ('legacy-flat-a', 'p1', 'metrics', ?, 16, 0, 1000, 1000)`,
      JSON.stringify({
        relPath: 'telemetry-spool/legacy-flat-a.json',
        profileRevision: 1,
        authorizationGeneration: 1
      })
    );
    const unknownFlat = path.join(spoolRoot, 'unknown-flat.json');
    await fsp.writeFile(unknownFlat, '{"unknown":true}', { mode: 0o600 });

    const auditDir = path.join(workspaceA, '.schegent');
    await fsp.mkdir(auditDir, { recursive: true, mode: 0o700 });
    const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());

    const result = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      legacyStorageRoot: legacyRoot,
      operationalMemento: opMementoA,
      getSqliteConnection: () => (storeA.writerConnection.isClosed() ? null : storeA.writerConnection),
      closeHandlesForPurge: async () => {
        opMementoA.detachSqlite();
        if (!storeA.writerConnection.isClosed()) storeA.close();
      },
      areHandlesClosed: () => storeA.writerConnection.isClosed(),
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(storeA.writerConnection.isClosed()).toBe(true);
    expect(result.summary.scopeId).toBe(scopeA);
    expect(result.summary.removedDatabaseDirs).toBe(2); // canonical + legacy
    expect(result.summary.removedBackupCount).toBe(2); // pinned + unpinned
    expect(result.summary.removedCheckpointDirs).toBe(3); // marker-only + indexed + history
    expect(result.summary.removedSpoolFiles).toBe(2); // scoped batch-a-1 + legacy-flat-a
    expect(result.summary.hadInterruptedPriorPurge).toBe(false);
    // 4 preserved checkpoint dirs (collision-b, unreadable, b-only, unknown) + 1 unknown flat spool file.
    expect(result.summary.preservedUnknownCount).toBe(5);

    // Workspace A deleted.
    expect(await exists(dbDirA)).toBe(false);
    expect(await exists(legacyDbDirA)).toBe(false);
    expect(await exists(cpAOwnedMarker)).toBe(false);
    expect(await exists(cpAOwnedNoMarker)).toBe(false);
    expect(await exists(cpAHistoryNoMarker)).toBe(false);
    expect(await exists(path.join(spoolRoot, scopeA))).toBe(false);
    expect(await exists(legacyFlatA)).toBe(false);

    // Workspace B and unknown/conflicting files preserved intact.
    expect(await exists(dbPathB)).toBe(true);
    expect(await exists(backupB.backupDatabasePath)).toBe(true);
    expect(await exists(cpCollisionB)).toBe(true);
    expect(await exists(cpUnreadableMarker)).toBe(true);
    expect(await exists(cpBOwned)).toBe(true);
    expect(await exists(cpUnknown)).toBe(true);
    expect(await exists(path.join(spoolRoot, scopeB, 'batch-b-1.json'))).toBe(true);
    expect(await exists(unknownFlat)).toBe(true);

    // Operator pseudonym preserved; stale operational keys + cutover authority + purge intent cleared.
    expect(rawMementoA.backing.get(KEYS.operatorPseudonym)).toBe('pseudonym-deadbeef12345678');
    expect(rawMementoA.backing.has(KEYS.queue)).toBe(false);
    expect(rawMementoA.backing.has(KEYS.history)).toBe(false);
    expect(rawMementoA.backing.has(KEYS.sqliteCutoverAuthority)).toBe(false);
    expect(rawMementoA.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(false);

    // Audit log contains metadata-only workspace-store-purged row with ZERO filesystem paths.
    const auditRaw = await fsp.readFile(path.join(auditDir, 'audit.log'), 'utf8');
    expect(auditRaw).toContain('"workspace-store-purged"');
    expect(auditRaw).not.toContain(globalRoot);
    expect(auditRaw).not.toContain(legacyRoot);
    expect(auditRaw).not.toContain(workspaceA);

    // Clean reopen after authorized purge does NOT fail closed and starts empty & writable without legacy repopulation.
    const reopenedMemento = createSwitchableOperationalMemento(rawMementoA, new SanitizedLogger());
    const aborted = await abortIfPostCutoverDatabaseMissing({
      operationalMemento: reopenedMemento,
      scopeId: scopeA,
      activeDatabasePath: dbPathA,
      logger: new SanitizedLogger(),
      notify: vi.fn()
    });
    expect(aborted).toBe(false);

    await fsp.mkdir(dbDirA, { recursive: true, mode: 0o700 });
    const freshStore = new SqliteApplicationStore({ databasePath: dbPathA });
    openStores.push(freshStore);
    reopenedMemento.attachSqlite(freshStore, scopeA);
    expect(reopenedMemento.get(KEYS.queue)).toBeUndefined();
    expect(reopenedMemento.get(KEYS.history)).toBeUndefined();
    const taskCount = Number(
      freshStore.writerConnection.scalar(`SELECT COUNT(*) FROM operational_tasks`) ?? -1
    );
    expect(taskCount).toBe(0);

    // Execute a real write on the reopened workspace and verify it persists across reopen.
    await reopenedMemento.updateBatch([
      { key: KEYS.watchdog, value: { lastCheckedAt: 1_765_000_000_000 } }
    ]);
    freshStore.close();
    const freshStore2 = new SqliteApplicationStore({ databasePath: dbPathA });
    openStores.push(freshStore2);
    const reopenedMemento2 = createSwitchableOperationalMemento(rawMementoA, new SanitizedLogger());
    reopenedMemento2.attachSqlite(freshStore2, scopeA);
    expect(reopenedMemento2.get(KEYS.watchdog)).toEqual({ lastCheckedAt: 1_765_000_000_000 });
    expect(reopenedMemento2.get(KEYS.queue)).toBeUndefined();
  });

  it('stays fail-closed when interrupted mid-purge and resumes cleanly from persisted sqlitePurgeIntent on retry', async () => {
    const globalRoot = await makeTmp('schegent-purge-int-global-');
    const workspaceA = await makeTmp('schegent-purge-int-ws-');
    const scopeA = 'aaaaaaaaaaaaaaaa';

    const dbDirA = path.join(globalRoot, 'sqlite', scopeA);
    await fsp.mkdir(dbDirA, { recursive: true, mode: 0o700 });
    const dbPathA = path.join(dbDirA, 'schegent-state.db');
    const storeA = new SqliteApplicationStore({ databasePath: dbPathA });
    openStores.push(storeA);

    const rawMemento = createMemoryMemento({
      [KEYS.operatorPseudonym]: 'pseudonym-1122334455667788'
    });
    const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());
    opMemento.attachSqlite(storeA, scopeA);

    storeA.writerConnection.run(
      `INSERT INTO operational_tasks (scope_id, queue_id, task_id, revision, position, status, run_id, enqueued_at_ms, updated_at_ms, payload_json)
       VALUES (?, 'default', 't-int', 1, 0, 'completed', 'run-interrupted-no-marker', 1000, 1000, '{}')`,
      scopeA
    );

    const cpDir = path.join(globalRoot, RUN_CHECKPOINT_DIRECTORY, safeRunSegment('run-interrupted-no-marker'));
    await fsp.mkdir(cpDir, { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(cpDir, 'state.json'), '{}', { mode: 0o600 });

    const spoolDirA = path.join(globalRoot, TELEMETRY_SPOOL_SUBDIR, scopeA);
    await fsp.mkdir(spoolDirA, { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(spoolDirA, 'b1.json'), '{}', { mode: 0o600 });

    const auditDir = path.join(workspaceA, '.schegent');
    await fsp.mkdir(auditDir, { recursive: true, mode: 0o700 });
    const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());

    // First attempt crashes after remove-databases, right before remove-checkpoints.
    const failed = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      operationalMemento: opMemento,
      getSqliteConnection: () => (storeA.writerConnection.isClosed() ? null : storeA.writerConnection),
      closeHandlesForPurge: async () => {
        opMemento.detachSqlite();
        if (!storeA.writerConnection.isClosed()) storeA.close();
      },
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter,
      beforeStep: (step) => {
        if (step === 'remove-checkpoints') {
          throw new Error('simulated crash mid-purge');
        }
      }
    });

    expect(failed).toEqual({
      ok: false,
      reason: 'partial-failure',
      failedStep: 'remove-checkpoints'
    });
    // DB was deleted, checkpoints/spool still remain, cutover authority AND purgeIntent remain intact.
    expect(await exists(dbDirA)).toBe(false);
    expect(await exists(cpDir)).toBe(true);
    expect(rawMemento.backing.has(KEYS.sqliteCutoverAuthority)).toBe(true);
    expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(true);
    expect(
      (rawMemento.backing.get(SQLITE_PURGE_INTENT_KEY) as { ownedRunIds: readonly string[] }).ownedRunIds
    ).toContain('run-interrupted-no-marker');

    // Simulated restart mid-purge: initializeOperationalStoreForActivation MUST succeed (so Stage 2 registers
    // schegent.purgeWorkspaceStoreData) while keeping writes fail-closed and abortIfPostCutoverDatabaseMissing=true!
    const restartMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger(), {
      requireDurableBatch: true
    });
    const restartStore = new WorkspaceStateStore(restartMemento, new SanitizedLogger());
    const initRes = await initializeOperationalStoreForActivation({
      globalStorageRoot: globalRoot,
      scopeId: scopeA,
      operationalMemento: restartMemento,
      store: restartStore,
      logger: new SanitizedLogger()
    });
    expect(initRes.completedResetGeneration).toBeNull();
    expect(restartMemento.getCutoverAuthorityStatus().reason).toBe('sqlite-unavailable-post-cutover');

    const aborted = await abortIfPostCutoverDatabaseMissing({
      operationalMemento: restartMemento,
      scopeId: scopeA,
      activeDatabasePath: dbPathA,
      logger: new SanitizedLogger(),
      notify: vi.fn()
    });
    expect(aborted).toBe(true);

    // Retry with NO live SQLite connection left — finishes deleting the marker-less checkpoint via persisted intent!
    const retry = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      operationalMemento: restartMemento,
      getSqliteConnection: () => null,
      closeHandlesForPurge: async () => undefined,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });

    expect(retry, JSON.stringify(retry)).toMatchObject({ ok: true });
    if (!retry.ok) return;
    expect(retry.summary.hadInterruptedPriorPurge).toBe(true);
    expect(retry.summary.removedCheckpointDirs).toBe(1);
    expect(retry.summary.removedSpoolFiles).toBe(1);
    expect(await exists(cpDir)).toBe(false);
    expect(await exists(spoolDirA)).toBe(false);
    expect(rawMemento.backing.has(KEYS.sqliteCutoverAuthority)).toBe(false);
    expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(false);
    expect(rawMemento.backing.get(KEYS.operatorPseudonym)).toBe('pseudonym-1122334455667788');

    // Reopen workspace after interrupted + retried purge: starts clean, empty, writable, with no stale repopulation.
    const postRetryMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());
    const postRetryAborted = await abortIfPostCutoverDatabaseMissing({
      operationalMemento: postRetryMemento,
      scopeId: scopeA,
      activeDatabasePath: dbPathA,
      logger: new SanitizedLogger(),
      notify: vi.fn()
    });
    expect(postRetryAborted).toBe(false);
    await fsp.mkdir(dbDirA, { recursive: true, mode: 0o700 });
    const postRetryStore = new SqliteApplicationStore({ databasePath: dbPathA });
    openStores.push(postRetryStore);
    postRetryMemento.attachSqlite(postRetryStore, scopeA);
    expect(postRetryMemento.get(KEYS.queue)).toBeUndefined();
    expect(
      Number(postRetryStore.writerConnection.scalar(`SELECT COUNT(*) FROM operational_tasks`) ?? -1)
    ).toBe(0);
    await postRetryMemento.updateBatch([
      { key: KEYS.watchdog, value: { lastCheckedAt: 1_765_000_123_000 } }
    ]);
    expect(postRetryMemento.get(KEYS.watchdog)).toEqual({ lastCheckedAt: 1_765_000_123_000 });
  });

  it('clears legacy acceptance bindings, preserves live lock/leases, fences post-purge writes, re-verifies primacy, and keeps cutover authority on audit failure', async () => {
    const globalRoot = await makeTmp('schegent-purge-hardening-global-');
    const workspaceA = await makeTmp('schegent-purge-hardening-ws-');
    const scopeA = 'bbbbbbbbbbbbbbbb';

    const dbDirA = path.join(globalRoot, 'sqlite', scopeA);
    await fsp.mkdir(dbDirA, { recursive: true, mode: 0o700 });
    const dbPathA = path.join(dbDirA, 'schegent-state.db');
    const storeA = new SqliteApplicationStore({ databasePath: dbPathA });
    openStores.push(storeA);

    const rawMemento = createMemoryMemento({
      [KEYS.operatorPseudonym]: 'pseudonym-aabbccdd11223344',
      [KEYS.lock]: { ownerId: 'win-1', acquiredAt: 1000, heartbeatAt: 1000 },
      [KEYS.executionLeases]: { leases: {} },
      [ACCEPTANCE_BINDINGS_KEY]: { schemaVersion: 1, bindings: { codex: { origin: 'operator' } } },
      [SCANNER_ACCEPTANCE_BINDINGS_KEY]: { schemaVersion: 1, bindings: {} }
    });
    const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger(), {
      requireDurableBatch: true
    });
    opMemento.attachSqlite(storeA, scopeA);

    // Seed relational `runs` and `recovery_manifests` rows beyond operational_history_entries cap.
    storeA.writerConnection.run(
      `INSERT INTO runs (run_id, workspace_id, workflow_id, status, revision, created_at_ms, updated_at_ms)
       VALUES ('run-relational-only', ?, 'wf-1', 'succeeded', 1, 1000, 1000)`,
      scopeA
    );
    storeA.writerConnection.run(
      `INSERT INTO runs (run_id, workspace_id, workflow_id, status, revision, created_at_ms, updated_at_ms)
       VALUES ('run-recovery-manifest-only', ?, 'wf-1', 'succeeded', 1, 1000, 1000)`,
      scopeA
    );
    storeA.writerConnection.run(
      `INSERT INTO recovery_manifests (manifest_id, run_id, classification, action_taken, created_at_ms)
       VALUES ('rm-1', 'run-recovery-manifest-only', 'terminal_verified', 'verified', 1000)`
    );
    const cpRel = path.join(globalRoot, RUN_CHECKPOINT_DIRECTORY, safeRunSegment('run-relational-only'));
    const cpRm = path.join(globalRoot, RUN_CHECKPOINT_DIRECTORY, safeRunSegment('run-recovery-manifest-only'));
    await fsp.mkdir(cpRel, { recursive: true, mode: 0o700 });
    await fsp.mkdir(cpRm, { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(cpRel, 'p.patch'), 'diff', { mode: 0o600 });
    await fsp.writeFile(path.join(cpRm, 'p.patch'), 'diff', { mode: 0o600 });

    // 1. Scope mismatch on clearLegacyOperationalStateAfterPurge is refused.
    await expect(
      clearLegacyOperationalStateAfterPurge(rawMemento, 'cccccccccccccccc')
    ).rejects.toThrow(/scope mismatch/);
    expect(rawMemento.backing.has(KEYS.sqliteCutoverAuthority)).toBe(true);

    // 2. handles-still-open clears fresh purgeIntent so no stale intent is left behind.
    const auditDir = path.join(workspaceA, '.schegent');
    await fsp.mkdir(auditDir, { recursive: true, mode: 0o700 });
    const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());
    const openHandleRes = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      operationalMemento: opMemento,
      getSqliteConnection: () => storeA.writerConnection,
      closeHandlesForPurge: async () => undefined,
      areHandlesClosed: () => false,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });
    expect(openHandleRes).toEqual({ ok: false, reason: 'handles-still-open', failedStep: 'close-handles' });
    expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(false);

    // 3. Primacy lost during closeHandlesForPurge refuses destructive removal and keeps DB intact.
    let primacy = true;
    const lostPrimacyRes = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      operationalMemento: opMemento,
      getSqliteConnection: () => storeA.writerConnection,
      closeHandlesForPurge: async () => {
        primacy = false;
      },
      areHandlesClosed: () => true,
      hasPrimacy: async () => primacy,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });
    expect(lostPrimacyRes).toEqual({ ok: false, reason: 'not-primary', failedStep: 'close-handles' });
    expect(await exists(dbPathA)).toBe(true);
    expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(false);

    // 4. Audit append failure keeps KEYS.sqliteCutoverAuthority & sqlitePurgeIntent intact (no uncaught reject).
    primacy = true;
    const failingAudit = {
      append: vi.fn(async () => {
        throw new Error('audit blocked');
      })
    };
    const auditFailRes = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      operationalMemento: opMemento,
      getSqliteConnection: () => (storeA.writerConnection.isClosed() ? null : storeA.writerConnection),
      closeHandlesForPurge: async () => {
        opMemento.detachSqlite();
        if (!storeA.writerConnection.isClosed()) storeA.close();
      },
      areHandlesClosed: () => storeA.writerConnection.isClosed(),
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter: failingAudit
    });
    expect(auditFailRes).toEqual({ ok: false, reason: 'partial-failure', failedStep: 'release-authority' });
    expect(rawMemento.backing.has(KEYS.sqliteCutoverAuthority)).toBe(true);
    expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(true);
    // Relational `runs` and `recovery_manifests` checkpoints were already deleted!
    expect(await exists(cpRel)).toBe(false);
    expect(await exists(cpRm)).toBe(false);

    // 5. Retry with healthy audit succeeds, clears acceptance bindings, preserves lock & executionLeases, and fences post-purge writes.
    const retryRes = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      operationalMemento: opMemento,
      getSqliteConnection: () => null,
      closeHandlesForPurge: async () => undefined,
      areHandlesClosed: () => true,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });
    expect(retryRes.ok).toBe(true);
    expect(rawMemento.backing.has(ACCEPTANCE_BINDINGS_KEY)).toBe(false);
    expect(rawMemento.backing.has(SCANNER_ACCEPTANCE_BINDINGS_KEY)).toBe(false);
    expect(rawMemento.backing.has(KEYS.sqliteCutoverAuthority)).toBe(false);
    expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(false);
    expect(rawMemento.backing.has(KEYS.lock)).toBe(true);
    expect(rawMemento.backing.has(KEYS.executionLeases)).toBe(true);

    // Post-purge single-key AND batch writes in the still-open window MUST be refused (no legacyMemento leakage).
    await expect(opMemento.update(KEYS.gitPlanGrants, { hacked: true })).rejects.toThrow();
    await expect(opMemento.update(ACCEPTANCE_BINDINGS_KEY, { hacked: true })).rejects.toThrow();
    await expect(
      opMemento.updateBatch([{ key: KEYS.queue, value: { default: {} } }])
    ).rejects.toThrow();
    expect(rawMemento.backing.has(KEYS.gitPlanGrants)).toBe(false);
    expect(rawMemento.backing.has(ACCEPTANCE_BINDINGS_KEY)).toBe(false);
    expect(rawMemento.backing.has(KEYS.queue)).toBe(false);

    // Switching active scope to a different folder clears purgedScopeId so the new folder can initialize.
    opMemento.setActiveScope('dddddddddddddddd');
    expect(opMemento.getCutoverAuthorityStatus().reason).not.toBe('workspace-store-purged');
    await expect(opMemento.update(KEYS.queueDefaultId, 'default')).resolves.toBeUndefined();
  });

  it('discovers and purges sibling workspaceStorage legacy SQLite stores and refuses symlinked checkpoints root fail-closed', async () => {
    const tmpBase = await makeTmp('schegent-purge-siblings-');
    const globalRoot = path.join(tmpBase, 'globalStorage', 'schegent.schegent');
    const wsStorageParent = path.join(tmpBase, 'workspaceStorage');
    const currentLegacyRoot = path.join(wsStorageParent, 'window-hash-1', 'schegent.schegent');
    const siblingLegacyRoot = path.join(wsStorageParent, 'window-hash-2', 'schegent.schegent');
    const extraFallbackRoot = path.join(tmpBase, 'fallback-root');
    const workspaceA = path.join(tmpBase, 'ws-a');
    const scopeA = 'eeeeeeeeeeeeeeee';
    const scopeB = 'ffffffffffffffff';

    await fsp.mkdir(path.join(globalRoot, 'sqlite', scopeA), { recursive: true, mode: 0o700 });
    await fsp.mkdir(path.join(currentLegacyRoot, 'sqlite', scopeA), { recursive: true, mode: 0o700 });
    await fsp.mkdir(path.join(siblingLegacyRoot, 'sqlite', scopeA), { recursive: true, mode: 0o700 });
    await fsp.mkdir(path.join(siblingLegacyRoot, 'sqlite', scopeB), { recursive: true, mode: 0o700 });
    await fsp.mkdir(path.join(extraFallbackRoot, 'sqlite', scopeA), { recursive: true, mode: 0o700 });
    await fsp.mkdir(path.join(workspaceA, '.schegent'), { recursive: true, mode: 0o700 });

    await fsp.writeFile(path.join(currentLegacyRoot, 'sqlite', scopeA, 'schegent-state.db'), 'cur-legacy', { mode: 0o600 });
    await fsp.writeFile(path.join(siblingLegacyRoot, 'sqlite', scopeA, 'schegent-state.db'), 'sib-legacy-a', { mode: 0o600 });
    await fsp.writeFile(path.join(siblingLegacyRoot, 'sqlite', scopeB, 'schegent-state.db'), 'sib-legacy-b', { mode: 0o600 });
    await fsp.writeFile(path.join(extraFallbackRoot, 'sqlite', scopeA, 'schegent-state.db'), 'fallback-a', { mode: 0o600 });

    const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());
    const rawMemento = createMemoryMemento();
    const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());

    // 1. Symlinked <globalStorage>/checkpoints MUST fail closed with containment-refused (not silently succeed).
    const outsideTarget = await makeTmp('schegent-purge-cp-outside-');
    const cpSymlink = path.join(globalRoot, RUN_CHECKPOINT_DIRECTORY);
    await fsp.symlink(outsideTarget, cpSymlink);
    const symlinkRes = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      legacyStorageRoot: currentLegacyRoot,
      additionalStorageRoots: [extraFallbackRoot],
      operationalMemento: opMemento,
      getSqliteConnection: () => null,
      closeHandlesForPurge: async () => undefined,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });
    expect(symlinkRes).toEqual({
      ok: false,
      reason: 'containment-refused',
      failedStep: 'remove-checkpoints'
    });
    expect(await exists(outsideTarget)).toBe(true);

    // 2. Remove symlink and retry: ALL 4 roots for scopeA (global, currentLegacy, siblingLegacy, extraFallback) are purged; scopeB in sibling is preserved.
    await fsp.unlink(cpSymlink);
    const cleanRes = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      legacyStorageRoot: currentLegacyRoot,
      additionalStorageRoots: [extraFallbackRoot],
      operationalMemento: opMemento,
      getSqliteConnection: () => null,
      closeHandlesForPurge: async () => undefined,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });
    expect(cleanRes.ok).toBe(true);
    expect(await exists(path.join(globalRoot, 'sqlite', scopeA))).toBe(false);
    expect(await exists(path.join(currentLegacyRoot, 'sqlite', scopeA))).toBe(false);
    expect(await exists(path.join(siblingLegacyRoot, 'sqlite', scopeA))).toBe(false);
    expect(await exists(path.join(extraFallbackRoot, 'sqlite', scopeA))).toBe(false);
    expect(await exists(path.join(siblingLegacyRoot, 'sqlite', scopeB, 'schegent-state.db'))).toBe(true);
  });

  it('serializes overlapping purge calls for the same scopeId and deduplicates symlinked storageRoot aliases without double-counting preservedUnknownCount', async () => {
    const tmpBase = await makeTmp('schegent-purge-sf-');
    const globalRoot = path.join(tmpBase, 'real-global');
    const symlinkAliasRoot = path.join(tmpBase, 'alias-global');
    const workspaceA = path.join(tmpBase, 'ws-a');
    const scopeA = '1234123412341234';

    await fsp.mkdir(path.join(globalRoot, TELEMETRY_SPOOL_SUBDIR), { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(globalRoot, TELEMETRY_SPOOL_SUBDIR, 'unknown-1.json'), '{}', { mode: 0o600 });
    await fsp.symlink(globalRoot, symlinkAliasRoot);
    await fsp.mkdir(path.join(workspaceA, '.schegent'), { recursive: true, mode: 0o700 });

    const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());
    const rawMemento = createMemoryMemento();
    const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());

    let releaseFirstClose!: () => void;
    let markEnteredFirstClose!: () => void;
    const gateFirstClose = new Promise<void>((resolve) => {
      releaseFirstClose = resolve;
    });
    const enteredFirstClose = new Promise<void>((resolve) => {
      markEnteredFirstClose = resolve;
    });

    const firstPromise = purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      additionalStorageRoots: [symlinkAliasRoot],
      operationalMemento: opMemento,
      getSqliteConnection: () => null,
      closeHandlesForPurge: async () => {
        markEnteredFirstClose();
        await gateFirstClose;
      },
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });

    // Deterministically synchronize on entry into closeHandlesForPurge (after writePurgeIntent).
    await enteredFirstClose;
    expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(true);

    const overlap = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      operationalMemento: opMemento,
      getSqliteConnection: () => null,
      closeHandlesForPurge: async () => undefined,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });
    expect(overlap).toEqual({ ok: false, reason: 'purge-in-progress' });
    // Overlapping refusal MUST NOT clear the active purge's intent journal.
    expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(true);

    releaseFirstClose();
    const firstRes = await firstPromise;
    expect(firstRes.ok).toBe(true);
    if (!firstRes.ok) return;
    // Symlink alias deduplicated via realpath -> unknown-1.json counted ONCE, not twice.
    expect(firstRes.summary.preservedUnknownCount).toBe(1);
  });

  it('returns containment-refused without leaking raw paths or stranding sqlitePurgeIntent when realpath hits a symlink loop (ELOOP)', async () => {
    const tmpBase = await makeTmp('schegent-purge-eloop-');
    const globalRoot = path.join(tmpBase, 'global');
    const workspaceA = path.join(tmpBase, 'ws-a');
    const loopA = path.join(tmpBase, 'loop-a');
    const loopB = path.join(tmpBase, 'loop-b');
    const scopeA = '5678567856785678';

    await fsp.mkdir(globalRoot, { recursive: true, mode: 0o700 });
    await fsp.mkdir(path.join(workspaceA, '.schegent'), { recursive: true, mode: 0o700 });
    await fsp.symlink(loopB, loopA);
    await fsp.symlink(loopA, loopB);

    const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());
    const rawMemento = createMemoryMemento();
    const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());

    const res = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      additionalStorageRoots: [loopA],
      operationalMemento: opMemento,
      getSqliteConnection: () => null,
      closeHandlesForPurge: async () => undefined,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });

    expect(res).toEqual({
      ok: false,
      reason: 'containment-refused',
      failedStep: 'remove-databases'
    });
    // Fresh purge intent MUST be cleared because no handles were closed and no files were touched.
    expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(false);
  });

  it('re-checks active-or-paused runs after async root discovery before invoking closeHandlesForPurge and surfaces clearPurgeIntent failures as partial-failure', async () => {
    const tmpBase = await makeTmp('schegent-purge-preclose-');
    const globalRoot = path.join(tmpBase, 'global');
    const workspaceA = path.join(tmpBase, 'ws-a');
    const scopeA = '4321432143214321';
    await fsp.mkdir(globalRoot, { recursive: true, mode: 0o700 });
    await fsp.mkdir(path.join(workspaceA, '.schegent'), { recursive: true, mode: 0o700 });

    const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());
    const rawMemento = createMemoryMemento();
    const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());

    // 1. Run becomes active after initial preflight check while async legacy-root discovery runs.
    let activeChecks = 0;
    const closeSpy = vi.fn(async () => undefined);
    const activeRes = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      operationalMemento: opMemento,
      getSqliteConnection: () => null,
      closeHandlesForPurge: closeSpy,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => {
        activeChecks += 1;
        return activeChecks >= 2;
      },
      auditWriter
    });
    expect(activeRes).toEqual({ ok: false, reason: 'active-or-paused-run' });
    expect(closeSpy).not.toHaveBeenCalled();
    expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(false);

    // 2. If clearPurgeIntent throws during release-authority, purge MUST return partial-failure (not ok: true)
    // and keep SQLITE_PURGE_INTENT_KEY persisted so restart stays fail-closed via activePurgeIntent().
    const failingMemento = {
      ...opMemento,
      clearPurgeIntent: async () => {
        throw new Error('simulated memento write failure clearing purge intent');
      }
    };
    const clearFailRes = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      operationalMemento: failingMemento,
      getSqliteConnection: () => null,
      closeHandlesForPurge: async () => undefined,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });
    expect(clearFailRes).toEqual({
      ok: false,
      reason: 'partial-failure',
      failedStep: 'release-authority'
    });
    expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(true);
  });

  it('refuses before mutation when a foreign scope purge intent is pending, preserves foreign cutover authority when active scope differs, and recovers SQLite-only inventory via read-only fallback when getSqliteConnection is null', async () => {
    const tmpBase = await makeTmp('schegent-purge-multiscope-');
    const globalRoot = path.join(tmpBase, 'global');
    const workspaceB = path.join(tmpBase, 'ws-b');
    const scopeA = 'aaaa1111aaaa1111';
    const scopeB = 'bbbb2222bbbb2222';
    await fsp.mkdir(path.join(workspaceB, '.schegent'), { recursive: true, mode: 0o700 });

    const dbDirB = path.join(globalRoot, 'sqlite', scopeB);
    await fsp.mkdir(dbDirB, { recursive: true, mode: 0o700 });
    const dbPathB = path.join(dbDirB, 'schegent-state.db');
    const storeB = new SqliteApplicationStore({ databasePath: dbPathB });
    storeB.writerConnection.run(
      `INSERT INTO runs (run_id, workspace_id, workflow_id, status, revision, created_at_ms, updated_at_ms)
       VALUES ('run-ro-fallback-b', ?, 'wf-1', 'succeeded', 1, 1000, 1000)`,
      scopeB
    );
    storeB.writerConnection.run(
      `INSERT INTO telemetry_spool_batches (batch_id, profile_id, signal, payload_json, payload_bytes, attempt_count, next_attempt_at_ms, created_at_ms)
       VALUES ('flat-ro-b', 'p1', 'metrics', ?, 16, 0, 1000, 1000)`,
      JSON.stringify({ relPath: 'telemetry-spool/flat-ro-b.json', profileRevision: 1, authorizationGeneration: 1 })
    );
    storeB.close();

    const cpDirB = path.join(globalRoot, RUN_CHECKPOINT_DIRECTORY, safeRunSegment('run-ro-fallback-b'));
    await fsp.mkdir(cpDirB, { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(cpDirB, 'state.json'), '{}', { mode: 0o600 });
    const flatSpoolB = path.join(globalRoot, TELEMETRY_SPOOL_SUBDIR, 'flat-ro-b.json');
    await fsp.mkdir(path.join(globalRoot, TELEMETRY_SPOOL_SUBDIR), { recursive: true, mode: 0o700 });
    await fsp.writeFile(flatSpoolB, '{"b":1}', { mode: 0o600 });

    const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceB }, new SanitizedLogger());
    const foreignTombstone = {
      schemaVersion: 1,
      scopeId: scopeA,
      cutoverAt: 1_700_000_000_000,
      authority: 'sqlite'
    };
    const foreignIntent = {
      schemaVersion: 1,
      scopeId: scopeA,
      startedAtMs: 1_700_000_000_000,
      ownedRunIds: ['run-a-interrupted'],
      ownedLegacySpoolRelPaths: []
    };
    const rawMemento = createMemoryMemento({
      [KEYS.sqliteCutoverAuthority]: foreignTombstone,
      [SQLITE_PURGE_INTENT_KEY]: foreignIntent
    });
    const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());
    opMemento.setActiveScope(scopeB);

    // 1. Foreign pending purge intent for scopeA refuses purging scopeB BEFORE touching anything.
    const refusedForeign = await purgeWorkspaceGlobalStorage({
      scopeId: scopeB,
      globalStorageRoot: globalRoot,
      operationalMemento: opMemento,
      getSqliteConnection: () => null,
      closeHandlesForPurge: async () => undefined,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });
    expect(refusedForeign).toEqual({ ok: false, reason: 'foreign-purge-intent-pending' });
    expect(rawMemento.backing.get(SQLITE_PURGE_INTENT_KEY)).toEqual(foreignIntent);
    expect(await exists(dbPathB)).toBe(true);

    // 2. Once scopeA's intent is gone (leaving scopeA's cutover authority tombstone in shared workspaceState),
    // purging scopeB succeeds cleanly with getSqliteConnection() === null:
    // - read-only SQLite fallback collects run-ro-fallback-b + flat-ro-b.json and deletes both!
    // - scopeA's cutover authority tombstone is preserved intact!
    // - scopeB's purge intent is cleared!
    rawMemento.backing.delete(SQLITE_PURGE_INTENT_KEY);
    const okB = await purgeWorkspaceGlobalStorage({
      scopeId: scopeB,
      globalStorageRoot: globalRoot,
      operationalMemento: opMemento,
      getSqliteConnection: () => null,
      closeHandlesForPurge: async () => undefined,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });
    expect(okB.ok).toBe(true);
    expect(await exists(dbDirB)).toBe(false);
    expect(await exists(cpDirB)).toBe(false);
    expect(await exists(flatSpoolB)).toBe(false);
    expect(rawMemento.backing.get(KEYS.sqliteCutoverAuthority)).toEqual(foreignTombstone);
    expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(false);
  });

  it('refuses with active-or-paused-run before writing purgeIntent or closing handles when getSqliteConnection is null and on-disk DB has a paused Run', async () => {
    const tmpBase = await makeTmp('schegent-purge-ondisk-live-');
    const globalRoot = path.join(tmpBase, 'global');
    const workspaceA = path.join(tmpBase, 'ws-a');
    const scopeA = '9876987698769876';
    await fsp.mkdir(path.join(workspaceA, '.schegent'), { recursive: true, mode: 0o700 });

    const dbDirA = path.join(globalRoot, 'sqlite', scopeA);
    await fsp.mkdir(dbDirA, { recursive: true, mode: 0o700 });
    const dbPathA = path.join(dbDirA, 'schegent-state.db');
    const storeA = new SqliteApplicationStore({ databasePath: dbPathA });
    storeA.writerConnection.run(
      `INSERT INTO runs (run_id, workspace_id, workflow_id, status, revision, created_at_ms, updated_at_ms)
       VALUES ('run-paused-on-disk', ?, 'wf-1', 'paused', 1, 1000, 1000)`,
      scopeA
    );
    storeA.close();

    const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());
    const rawMemento = createMemoryMemento();
    const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());
    const closeSpy = vi.fn(async () => undefined);

    const res = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      operationalMemento: opMemento,
      getSqliteConnection: () => null,
      closeHandlesForPurge: closeSpy,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });

    expect(res).toEqual({ ok: false, reason: 'active-or-paused-run' });
    expect(closeSpy).not.toHaveBeenCalled();
    expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(false);
    expect(await exists(dbPathA)).toBe(true);
  });

  it('allows purge with completed legacy pipeline-node connected run (no invocations) when getSqliteConnection is null, while refusing live pre-v10 operational_kv_documents runs/queues', async () => {
    const tmpBase = await makeTmp('schegent-purge-kv-legacy-');
    const globalRoot = path.join(tmpBase, 'global');
    const workspaceA = path.join(tmpBase, 'ws-a');
    const scopeA = '1111222233334444';
    const scopeB = '5555666677778888';
    await fsp.mkdir(path.join(workspaceA, '.schegent'), { recursive: true, mode: 0o700 });
    const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());

    // 1. Scope A: completed legacy pipeline-node ConnectedWorkflowRun (`nodes` populated, `invocations` omitted) -> MUST allow purge!
    const dbDirA = path.join(globalRoot, 'sqlite', scopeA);
    await fsp.mkdir(dbDirA, { recursive: true, mode: 0o700 });
    const storeA = new SqliteApplicationStore({ databasePath: path.join(dbDirA, 'schegent-state.db') });
    storeA.writerConnection.run(
      `INSERT INTO operational_connected_runs (scope_id, connected_run_id, row_revision, updated_at_ms, payload_json)
       VALUES (?, 'conn-pipeline-done', 1, 1000, ?)`,
      scopeA,
      JSON.stringify({
        connectedRunId: 'conn-pipeline-done',
        workflowId: 'wf-legacy',
        startedAt: 1000,
        graph: { nodes: [] },
        pipelines: {},
        decisions: [],
        nodes: {
          n1: { attempts: [{ queueItemId: 'feat-done-1', attemptNumber: 1 }] }
        }
      })
    );
    storeA.close();

    const rawA = createMemoryMemento();
    const opA = createSwitchableOperationalMemento(rawA, new SanitizedLogger());
    const resA = await purgeWorkspaceGlobalStorage({
      scopeId: scopeA,
      globalStorageRoot: globalRoot,
      operationalMemento: opA,
      getSqliteConnection: () => null,
      closeHandlesForPurge: async () => undefined,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });
    expect(resA.ok).toBe(true);
    expect(await exists(dbDirA)).toBe(false);

    // 2. Scope B: pre-v10 operational_kv_documents has an in-flight `schegent.queue` -> MUST refuse with active-or-paused-run!
    const dbDirB = path.join(globalRoot, 'sqlite', scopeB);
    await fsp.mkdir(dbDirB, { recursive: true, mode: 0o700 });
    const storeB = new SqliteApplicationStore({ databasePath: path.join(dbDirB, 'schegent-state.db') });
    const kvQueuePayload = JSON.stringify({ default: { requests: [], inFlightId: 'task-live-1' } });
    storeB.writerConnection.run(
      `INSERT INTO operational_kv_documents (doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms)
       VALUES (?, 'schegent.queue', 1, 8, ?, ?, 0, 1000)`,
      scopeB,
      kvQueuePayload,
      Buffer.byteLength(kvQueuePayload, 'utf8')
    );
    storeB.close();

    const rawB = createMemoryMemento();
    const opB = createSwitchableOperationalMemento(rawB, new SanitizedLogger());
    const closeSpyB = vi.fn(async () => undefined);
    const resB = await purgeWorkspaceGlobalStorage({
      scopeId: scopeB,
      globalStorageRoot: globalRoot,
      operationalMemento: opB,
      getSqliteConnection: () => null,
      closeHandlesForPurge: closeSpyB,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });
    expect(resB).toEqual({ ok: false, reason: 'active-or-paused-run' });
    expect(closeSpyB).not.toHaveBeenCalled();
    expect(await exists(path.join(dbDirB, 'schegent-state.db'))).toBe(true);

    // 3. Scope C: pre-v9 KV `schegent.queue` has paused/pending child task (`inFlightId: null`) linked to
    // a legacy pipeline-node connected run in `schegent.connectedRuns`, plus Scope D with a `null` quarantine
    // tombstone in `schegent.connectedRuns` -> BOTH must refuse with active-or-paused-run!
    const scopeC = 'cccc3333cccc3333';
    const dbDirC = path.join(globalRoot, 'sqlite', scopeC);
    await fsp.mkdir(dbDirC, { recursive: true, mode: 0o700 });
    const storeC = new SqliteApplicationStore({ databasePath: path.join(dbDirC, 'schegent-state.db') });
    const kvQueueC = JSON.stringify({ default: { inFlightId: null, requests: [{ id: 'feat-pending-c', status: 'pending' }] } });
    const kvConnC = JSON.stringify({
      'conn-c': {
        connectedRunId: 'conn-c',
        workflowId: 'wf-legacy',
        startedAt: 1000,
        graph: { nodes: [] },
        pipelines: {},
        decisions: [],
        nodes: { n1: { attempts: [{ queueItemId: 'feat-pending-c', attemptNumber: 1 }] } }
      }
    });
    storeC.writerConnection.run(
      `INSERT INTO operational_kv_documents (doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms)
       VALUES (?, 'schegent.connectedRuns', 1, 8, ?, ?, 0, 1000), (?, 'schegent.queue', 1, 8, ?, ?, 0, 1000)`,
      scopeC,
      kvConnC,
      Buffer.byteLength(kvConnC, 'utf8'),
      scopeC,
      kvQueueC,
      Buffer.byteLength(kvQueueC, 'utf8')
    );
    storeC.close();
    const resC = await purgeWorkspaceGlobalStorage({
      scopeId: scopeC,
      globalStorageRoot: globalRoot,
      operationalMemento: createSwitchableOperationalMemento(createMemoryMemento(), new SanitizedLogger()),
      getSqliteConnection: () => null,
      closeHandlesForPurge: async () => undefined,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });
    expect(resC).toEqual({ ok: false, reason: 'active-or-paused-run' });

    const scopeD = 'dddd4444dddd4444';
    const dbDirD = path.join(globalRoot, 'sqlite', scopeD);
    await fsp.mkdir(dbDirD, { recursive: true, mode: 0o700 });
    const storeD = new SqliteApplicationStore({ databasePath: path.join(dbDirD, 'schegent-state.db') });
    const kvQuarantineD = JSON.stringify({ 'conn-corrupt': null });
    storeD.writerConnection.run(
      `INSERT INTO operational_kv_documents (doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms)
       VALUES (?, 'schegent.connectedRuns', 1, 8, ?, ?, 0, 1000)`,
      scopeD,
      kvQuarantineD,
      Buffer.byteLength(kvQuarantineD, 'utf8')
    );
    storeD.close();
    const resD = await purgeWorkspaceGlobalStorage({
      scopeId: scopeD,
      globalStorageRoot: globalRoot,
      operationalMemento: createSwitchableOperationalMemento(createMemoryMemento(), new SanitizedLogger()),
      getSqliteConnection: () => null,
      closeHandlesForPurge: async () => undefined,
      hasPrimacy: async () => true,
      hasActiveOrPausedRun: () => false,
      auditWriter
    });
    expect(resD).toEqual({ ok: false, reason: 'active-or-paused-run' });
  });

  describe('M059/M133 refusal safety net across primacy, active-run, containment, and I/O fault checkpoints', () => {
    const eligibilityCheckpointCases = [
      {
        label: 'entry check — not-primary (checkpoint 1)',
        failAtPrimacyCall: 1,
        failAtActiveCall: null,
        expected: { ok: false, reason: 'not-primary' },
        expectCloseCalled: false,
        expectPurgeIntentRemains: false
      },
      {
        label: 'entry check — active-or-paused-run (checkpoint 1)',
        failAtPrimacyCall: null,
        failAtActiveCall: 1,
        expected: { ok: false, reason: 'active-or-paused-run' },
        expectCloseCalled: false,
        expectPurgeIntentRemains: false
      },
      {
        label: 'post-discovery check — not-primary (checkpoint 2)',
        failAtPrimacyCall: 2,
        failAtActiveCall: null,
        expected: { ok: false, reason: 'not-primary' },
        expectCloseCalled: false,
        expectPurgeIntentRemains: false
      },
      {
        label: 'post-discovery check — active-or-paused-run (checkpoint 2)',
        failAtPrimacyCall: null,
        failAtActiveCall: 2,
        expected: { ok: false, reason: 'active-or-paused-run' },
        expectCloseCalled: false,
        expectPurgeIntentRemains: false
      },
      {
        label: 'post-inventory check — not-primary (checkpoint 3)',
        failAtPrimacyCall: 3,
        failAtActiveCall: null,
        expected: { ok: false, reason: 'not-primary' },
        expectCloseCalled: false,
        expectPurgeIntentRemains: false
      },
      {
        label: 'post-inventory check — active-or-paused-run (checkpoint 3)',
        failAtPrimacyCall: null,
        failAtActiveCall: 3,
        expected: { ok: false, reason: 'active-or-paused-run' },
        expectCloseCalled: false,
        expectPurgeIntentRemains: false
      },
      {
        label: 'post-intent-write check — not-primary clears fresh intent (checkpoint 4)',
        failAtPrimacyCall: 4,
        failAtActiveCall: null,
        expected: { ok: false, reason: 'not-primary' },
        expectCloseCalled: false,
        expectPurgeIntentRemains: false
      },
      {
        label: 'post-intent-write check — active-or-paused-run clears fresh intent (checkpoint 4)',
        failAtPrimacyCall: null,
        failAtActiveCall: 4,
        expected: { ok: false, reason: 'active-or-paused-run' },
        expectCloseCalled: false,
        expectPurgeIntentRemains: false
      },
      {
        label: 'post-close-handles check — not-primary clears fresh intent (checkpoint 5)',
        failAtPrimacyCall: 5,
        failAtActiveCall: null,
        expected: { ok: false, reason: 'not-primary', failedStep: 'close-handles' },
        expectCloseCalled: true,
        expectPurgeIntentRemains: false
      },
      {
        label: 'post-close-handles check — active-or-paused-run clears fresh intent and keeps DB (checkpoint 5)',
        failAtPrimacyCall: null,
        failAtActiveCall: 5,
        expected: { ok: false, reason: 'active-or-paused-run', failedStep: 'close-handles' },
        expectCloseCalled: true,
        expectPurgeIntentRemains: false
      },
      {
        label: 'release-authority check — not-primary preserves purgeIntent and cutover authority (checkpoint 6)',
        failAtPrimacyCall: 6,
        failAtActiveCall: null,
        expected: { ok: false, reason: 'not-primary', failedStep: 'release-authority' },
        expectCloseCalled: true,
        expectPurgeIntentRemains: true
      }
    ] as const;

    it.each(eligibilityCheckpointCases)(
      'refuses at $label',
      async ({
        failAtPrimacyCall,
        failAtActiveCall,
        expected,
        expectCloseCalled,
        expectPurgeIntentRemains
      }) => {
        const tmpBase = await makeTmp('schegent-purge-elig-');
        const globalRoot = path.join(tmpBase, 'global');
        const workspaceA = path.join(tmpBase, 'ws-a');
        const scopeA = 'a1b2c3d4e5f60718';
        const dbDir = path.join(globalRoot, 'sqlite', scopeA);
        const dbFile = path.join(dbDir, 'schegent-state.db');
        await fsp.mkdir(dbDir, { recursive: true, mode: 0o700 });
        await fsp.writeFile(dbFile, 'sentinel-db', { mode: 0o600 });
        await fsp.mkdir(path.join(workspaceA, '.schegent'), { recursive: true, mode: 0o700 });

        const rawMemento = createMemoryMemento({
          [KEYS.sqliteCutoverAuthority]: {
            schemaVersion: 1,
            scopeId: scopeA,
            cutoverAt: 1_700_000_000_000,
            authority: 'sqlite'
          }
        });
        const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());
        const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());

        let primacyCalls = 0;
        let activeCalls = 0;
        const closeSpy = vi.fn(async () => undefined);

        const res = await purgeWorkspaceGlobalStorage({
          scopeId: scopeA,
          globalStorageRoot: globalRoot,
          operationalMemento: opMemento,
          getSqliteConnection: () => null,
          closeHandlesForPurge: closeSpy,
          hasPrimacy: async () => {
            primacyCalls += 1;
            return failAtPrimacyCall === null ? true : primacyCalls < failAtPrimacyCall;
          },
          hasActiveOrPausedRun: () => {
            activeCalls += 1;
            return failAtActiveCall !== null && activeCalls >= failAtActiveCall;
          },
          auditWriter
        });

        expect(res).toEqual(expected);
        expect(closeSpy.mock.calls.length > 0).toBe(expectCloseCalled);
        expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(expectPurgeIntentRemains);
        expect(rawMemento.backing.has(KEYS.sqliteCutoverAuthority)).toBe(true);
        // For every refusal before remove-databases, the database file stays untouched.
        if (failAtPrimacyCall !== 6) {
          expect(await exists(dbFile)).toBe(true);
        }
      }
    );

    it('preserves an interrupted prior purgeIntent when refused after writePurgeIntent or after close-handles', async () => {
      const tmpBase = await makeTmp('schegent-purge-prior-refusal-');
      const globalRoot = path.join(tmpBase, 'global');
      const workspaceA = path.join(tmpBase, 'ws-a');
      const scopeA = 'b2c3d4e5f6071829';
      const dbDir = path.join(globalRoot, 'sqlite', scopeA);
      const dbFile = path.join(dbDir, 'schegent-state.db');
      await fsp.mkdir(dbDir, { recursive: true, mode: 0o700 });
      await fsp.writeFile(dbFile, 'sentinel-db', { mode: 0o600 });
      await fsp.mkdir(path.join(workspaceA, '.schegent'), { recursive: true, mode: 0o700 });

      const priorIntent = {
        schemaVersion: 1,
        scopeId: scopeA,
        startedAtMs: 1_700_000_000_000,
        ownedRunIds: ['run-prior-1'],
        ownedLegacySpoolRelPaths: []
      };
      const rawMemento = createMemoryMemento({ [SQLITE_PURGE_INTENT_KEY]: priorIntent });
      const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());
      const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());

      let activeCalls = 0;
      const res = await purgeWorkspaceGlobalStorage({
        scopeId: scopeA,
        globalStorageRoot: globalRoot,
        operationalMemento: opMemento,
        getSqliteConnection: () => null,
        closeHandlesForPurge: async () => undefined,
        hasPrimacy: async () => true,
        hasActiveOrPausedRun: () => {
          activeCalls += 1;
          return activeCalls >= 5;
        },
        auditWriter
      });

      expect(res).toEqual({
        ok: false,
        reason: 'active-or-paused-run',
        failedStep: 'close-handles'
      });
      expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(true);
      expect(await exists(dbFile)).toBe(true);
    });

    it('refuses invalid scopeId and relative or NUL-containing storage roots before touching state or files', async () => {
      const tmpBase = await makeTmp('schegent-purge-roots-');
      const globalRoot = path.join(tmpBase, 'global');
      const workspaceA = path.join(tmpBase, 'ws-a');
      await fsp.mkdir(globalRoot, { recursive: true, mode: 0o700 });
      await fsp.mkdir(path.join(workspaceA, '.schegent'), { recursive: true, mode: 0o700 });
      const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());
      const rawMemento = createMemoryMemento();
      const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());

      const badCases = [
        { scopeId: '../escape', globalStorageRoot: globalRoot, legacyStorageRoot: undefined, additionalStorageRoots: undefined, reason: 'invalid-scope' },
        { scopeId: 'c3d4e5f60718293a', globalStorageRoot: 'relative/path', legacyStorageRoot: undefined, additionalStorageRoots: undefined, reason: 'containment-refused' },
        { scopeId: 'c3d4e5f60718293a', globalStorageRoot: globalRoot, legacyStorageRoot: 'relative/legacy', additionalStorageRoots: undefined, reason: 'containment-refused' },
        { scopeId: 'c3d4e5f60718293a', globalStorageRoot: globalRoot, legacyStorageRoot: undefined, additionalStorageRoots: [`${globalRoot}\0bad`], reason: 'containment-refused' }
      ] as const;

      for (const tc of badCases) {
        const res = await purgeWorkspaceGlobalStorage({
          scopeId: tc.scopeId,
          globalStorageRoot: tc.globalStorageRoot,
          legacyStorageRoot: tc.legacyStorageRoot,
          additionalStorageRoots: tc.additionalStorageRoots,
          operationalMemento: opMemento,
          getSqliteConnection: () => null,
          closeHandlesForPurge: async () => undefined,
          hasPrimacy: async () => true,
          hasActiveOrPausedRun: () => false,
          auditWriter
        });
        expect(res).toEqual({ ok: false, reason: tc.reason });
        expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(false);
      }
    });

    it('refuses symlinked sqlite/<scope> folder, keeps symlink target intact, and preserves purgeIntent', async () => {
      const tmpBase = await makeTmp('schegent-purge-symlink-db-');
      const globalRoot = path.join(tmpBase, 'global');
      const outsideDir = path.join(tmpBase, 'outside-db');
      const workspaceA = path.join(tmpBase, 'ws-a');
      const scopeA = 'd4e5f60718293a4b';

      await fsp.mkdir(path.join(globalRoot, 'sqlite'), { recursive: true, mode: 0o700 });
      await fsp.mkdir(outsideDir, { recursive: true, mode: 0o700 });
      const outsideSentinel = path.join(outsideDir, 'precious.db');
      await fsp.writeFile(outsideSentinel, 'keep-me', { mode: 0o600 });
      await fsp.symlink(outsideDir, path.join(globalRoot, 'sqlite', scopeA));
      await fsp.mkdir(path.join(workspaceA, '.schegent'), { recursive: true, mode: 0o700 });

      const rawMemento = createMemoryMemento();
      const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());
      const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());

      const res = await purgeWorkspaceGlobalStorage({
        scopeId: scopeA,
        globalStorageRoot: globalRoot,
        operationalMemento: opMemento,
        getSqliteConnection: () => null,
        closeHandlesForPurge: async () => undefined,
        hasPrimacy: async () => true,
        hasActiveOrPausedRun: () => false,
        auditWriter
      });

      expect(res).toEqual({
        ok: false,
        reason: 'containment-refused',
        failedStep: 'remove-databases'
      });
      expect(await exists(outsideSentinel)).toBe(true);
      expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(true);
    });

    it('refuses symlinked telemetry-spool folder, keeps target files intact, and preserves purgeIntent', async () => {
      const tmpBase = await makeTmp('schegent-purge-symlink-spool-');
      const globalRoot = path.join(tmpBase, 'global');
      const outsideSpool = path.join(tmpBase, 'outside-spool');
      const workspaceA = path.join(tmpBase, 'ws-a');
      const scopeA = 'e5f60718293a4b5c';

      await fsp.mkdir(globalRoot, { recursive: true, mode: 0o700 });
      await fsp.mkdir(outsideSpool, { recursive: true, mode: 0o700 });
      const outsideFile = path.join(outsideSpool, 'external.json');
      await fsp.writeFile(outsideFile, '{"keep":true}', { mode: 0o600 });
      await fsp.symlink(outsideSpool, path.join(globalRoot, TELEMETRY_SPOOL_SUBDIR));
      await fsp.mkdir(path.join(workspaceA, '.schegent'), { recursive: true, mode: 0o700 });

      const rawMemento = createMemoryMemento();
      const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());
      const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());

      const res = await purgeWorkspaceGlobalStorage({
        scopeId: scopeA,
        globalStorageRoot: globalRoot,
        operationalMemento: opMemento,
        getSqliteConnection: () => null,
        closeHandlesForPurge: async () => undefined,
        hasPrimacy: async () => true,
        hasActiveOrPausedRun: () => false,
        auditWriter
      });

      expect(res).toEqual({
        ok: false,
        reason: 'containment-refused',
        failedStep: 'remove-spool'
      });
      expect(await exists(outsideFile)).toBe(true);
      expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(true);
    });

    it('surfaces non-ENOENT filesystem error during contained target check as partial-failure and preserves purgeIntent', async () => {
      const tmpBase = await makeTmp('schegent-purge-eacces-');
      const globalRoot = path.join(tmpBase, 'global');
      const sqliteParent = path.join(globalRoot, 'sqlite');
      const dbDir = path.join(sqliteParent, 'f60718293a4b5c6d');
      const dbFile = path.join(dbDir, 'schegent-state.db');
      const workspaceA = path.join(tmpBase, 'ws-a');
      const scopeA = 'f60718293a4b5c6d';

      await fsp.mkdir(dbDir, { recursive: true, mode: 0o700 });
      await fsp.writeFile(dbFile, 'protected', { mode: 0o600 });
      await fsp.mkdir(path.join(workspaceA, '.schegent'), { recursive: true, mode: 0o700 });

      const rawMemento = createMemoryMemento();
      const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());
      const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());

      // Remove traverse/search permission on `sqlite/` so `lstat(sqlite/<scope>)` throws EACCES (non-ENOENT).
      await fsp.chmod(sqliteParent, 0o000);
      try {
        const res = await purgeWorkspaceGlobalStorage({
          scopeId: scopeA,
          globalStorageRoot: globalRoot,
          operationalMemento: opMemento,
          getSqliteConnection: () => null,
          closeHandlesForPurge: async () => undefined,
          hasPrimacy: async () => true,
          hasActiveOrPausedRun: () => false,
          auditWriter
        });

        expect(res).toEqual({
          ok: false,
          reason: 'partial-failure',
          failedStep: 'remove-databases'
        });
        expect(rawMemento.backing.has(SQLITE_PURGE_INTENT_KEY)).toBe(true);
      } finally {
        await fsp.chmod(sqliteParent, 0o700);
      }
      expect(await exists(dbFile)).toBe(true);
    });

    it('refuses purge when a secondary legacy storageRoot holds an active/paused run (R2-05)', async () => {
      const tmpBase = await makeTmp('schegent-purge-legacy-active-');
      const globalRoot = path.join(tmpBase, 'global');
      const legacyRoot = path.join(tmpBase, 'legacy');
      const workspaceA = path.join(tmpBase, 'ws-a');
      const scopeA = 'a1b2c3d4e5f60718';

      await fsp.mkdir(path.join(globalRoot, 'sqlite', scopeA), { recursive: true, mode: 0o700 });
      await fsp.mkdir(path.join(legacyRoot, 'sqlite', scopeA), { recursive: true, mode: 0o700 });
      await fsp.mkdir(path.join(workspaceA, '.schegent'), { recursive: true, mode: 0o700 });

      const canonicalStore = new SqliteApplicationStore({
        databasePath: path.join(globalRoot, 'sqlite', scopeA, 'schegent-state.db')
      });
      canonicalStore.close();

      const legacyStore = new SqliteApplicationStore({
        databasePath: path.join(legacyRoot, 'sqlite', scopeA, 'schegent-state.db')
      });
      legacyStore.writerConnection.run(
        `INSERT INTO operational_runs (
           scope_id, queue_id, run_id, revision, feature_id, status, current_phase,
           started_at_ms, last_transition_at_ms, failure_cause, payload_json
         ) VALUES (?, 'default', 'run-legacy-active', 1, 'feat-1', 'running', 'implement', 1000, 1000, NULL, '{}')`,
        scopeA
      );
      legacyStore.close();

      const rawMemento = createMemoryMemento();
      const opMemento = createSwitchableOperationalMemento(rawMemento, new SanitizedLogger());
      const auditWriter = new AuditLogWriter({ workspaceRoot: workspaceA }, new SanitizedLogger());

      const res = await purgeWorkspaceGlobalStorage({
        scopeId: scopeA,
        globalStorageRoot: globalRoot,
        legacyStorageRoot: legacyRoot,
        operationalMemento: opMemento,
        getSqliteConnection: () => null,
        closeHandlesForPurge: async () => undefined,
        hasPrimacy: async () => true,
        hasActiveOrPausedRun: () => false,
        auditWriter
      });

      expect(res).toEqual({ ok: false, reason: 'active-or-paused-run' });
      expect(await exists(path.join(legacyRoot, 'sqlite', scopeA, 'schegent-state.db'))).toBe(true);
    });
  });
});
