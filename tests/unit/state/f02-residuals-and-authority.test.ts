/**
 * FR-R9-02 (SC-005, SC-006, FR-011..FR-014) — F-02 durability residuals and
 * `StorageAuthorityDiagnostics` surfacing:
 * 1. Corrupt non-critical KV raw-byte preservation across unrelated writes & reopens,
 *    fail-closed same-key refusal (`kv-document-corrupt:<key>`), metadata-only key reporting.
 * 2. Over-depth terminal transition intent raw-byte preservation across Migration 10,
 *    sibling intent write/clear, empty `{}` write, and double reopen.
 * 3. Revision-fenced async `transactControlLedger` refusing stale out-of-band SQLite
 *    `row_revision` bumps, leaked write handles, revision regressions, and lost primacy.
 * 4. Post-open revalidation inside `writeViaDetachedOrThrow`.
 * 5. All four `CutoverAuthorityStatus` modes exposed identically across
 *    `createDynamicStorageDetailsReader`, `isValidReadStorageDetailsResponse`, and
 *    diagnostics bundle `'host'` item.
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDynamicStorageDetailsReader } from '../../../src/activation/sqlite-cutover-helpers';
import { isValidReadStorageDetailsResponse } from '../../../src/contracts/runtime-validators';
import { MAX_OPERATIONAL_JSON_DEPTH } from '../../../src/lib/operational-value-helpers';
import { collectBundle } from '../../../src/services/diagnostics-bundle/bundle-collect';
import {
  BUILTIN_SCHEMA_MIGRATIONS,
  NodeSqliteConnection,
  SchemaBootstrapService,
  SqliteApplicationStore
} from '../../../src/services/sqlite-store';
import {
  PostCutoverMementoWriteForbiddenError,
  createSwitchableOperationalMemento
} from '../../../src/state/sqlite-operational-backing';
import {
  KEYS,
  QueueMutationRejected,
  WorkspaceStateStore,
  type Memento
} from '../../../src/state/workspace-state';
import { removeTempRoot } from '../../temp-root-cleanup';

const NOW = 1_765_200_000_000;
const MIGRATIONS_UP_TO_9 = BUILTIN_SCHEMA_MIGRATIONS.filter((m) => m.version <= 9);

function createMemoryMemento(initial: Record<string, unknown> = {}): Memento {
  const map = new Map<string, unknown>(Object.entries(initial));
  return {
    get<T>(key: string): T | undefined {
      return map.get(key) as T | undefined;
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) map.delete(key);
      else map.set(key, value);
    }
  };
}

function buildOverDepthJson(depth: number): string {
  return `${'{"n":'.repeat(depth)}"deep-secret-marker"${'}'.repeat(depth)}`;
}

describe('FR-R9-02 — F-02 durability residuals & StorageAuthorityDiagnostics', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await removeTempRoot(dir);
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('preserves corrupt non-critical KV raw bytes across unrelated writes & reopens and fails closed on same-key write (FR-011)', async () => {
    const dir = await makeTempDir('schegent-f02-kv-');
    const dbPath = path.join(dir, 'state.db');
    const scope = 'scope-corrupt-kv';
    const rawCorrupt = '{broken-watchdog-SECRET_TOKEN_XYZ_123';

    {
      const sqlite = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
      const memento = createSwitchableOperationalMemento(createMemoryMemento());
      memento.attachSqlite(sqlite, scope, () => NOW);
      sqlite.writerConnection.run(
        `INSERT INTO operational_kv_documents (
          doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms
        ) VALUES (?, ?, 4, 1, ?, ?, 0, ?)`,
        scope,
        KEYS.watchdog,
        rawCorrupt,
        Buffer.byteLength(rawCorrupt, 'utf8'),
        NOW
      );
      sqlite.close();
    }

    for (let reopen = 0; reopen < 2; reopen += 1) {
      const sqlite = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW + reopen + 1 });
      try {
        const memento = createSwitchableOperationalMemento(createMemoryMemento());
        memento.attachSqlite(sqlite, scope, () => NOW + reopen + 1);
        expect(memento.get(KEYS.watchdog)).toBeUndefined();

        const diag = memento.getStorageAuthorityDiagnostics();
        expect(diag.corruptKvKeys).toEqual([KEYS.watchdog]);
        expect(JSON.stringify(diag)).not.toContain('SECRET_TOKEN_XYZ_123');

        // Unrelated write succeeds without touching the corrupt row
        await memento.update(KEYS.concurrencyNotice, 'dismissed');

        // Same-key write fails closed
        await expect(memento.update(KEYS.watchdog, { ok: true })).rejects.toThrow(
          `kv-document-corrupt:${KEYS.watchdog}`
        );

        const rawRow = sqlite.writerConnection.get<{ payload_json: string; revision: number }>(
          `SELECT payload_json, revision FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = ?`,
          scope,
          KEYS.watchdog
        );
        expect(rawRow).toEqual({ payload_json: rawCorrupt, revision: 4 });
      } finally {
        sqlite.close();
      }
    }
  });

  it('preserves exact raw bytes of over-depth terminalTransitionIntent across Migration 10, sibling writes, empty {}, and double reopen (FR-012)', async () => {
    const dir = await makeTempDir('schegent-f02-depth-');
    const dbPath = path.join(dir, 'state.db');
    const scope = 'scope-depth';
    const overDepthRaw = buildOverDepthJson(MAX_OPERATIONAL_JSON_DEPTH + 10);
    const kvDoc = `{"run-deep":${overDepthRaw},"run-sibling":{"schemaVersion":1,"createdAt":100,"run":{"id":"run-sibling","featureId":"f1","status":"completed"}}}`;

    // Seed pre-migration schema-9 KV blob with over-depth entry
    {
      const conn = new NodeSqliteConnection({ databasePath: dbPath, journalMode: 'wal' });
      try {
        SchemaBootstrapService.bootstrapAndMigrate(conn, () => NOW, MIGRATIONS_UP_TO_9);
        conn.run(
          `INSERT INTO cutover_sentinel (
            scope_id, authority, stage, cutover_epoch, legacy_digest_sha256, sqlite_digest_sha256, updated_at_ms
          ) VALUES (?, 'sqlite', 'retain-source', 1, ?, ?, ?)`,
          scope,
          '0'.repeat(64),
          '0'.repeat(64),
          NOW
        );
        conn.run(
          `INSERT INTO operational_kv_documents (
            doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms
          ) VALUES (?, ?, 1, 1, ?, ?, 0, ?)`,
          scope,
          KEYS.terminalTransitionIntent,
          kvDoc,
          Buffer.byteLength(kvDoc, 'utf8'),
          NOW
        );
      } finally {
        conn.close();
      }
    }

    // Reopen #1 (runs Migration 10), write sibling, clear sibling, write explicit {}
    {
      const sqlite = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW + 10 });
      try {
        const memento = createSwitchableOperationalMemento(createMemoryMemento());
        memento.attachSqlite(sqlite, scope, () => NOW + 10);
        expect(memento.getStorageAuthorityDiagnostics().overDepthTerminalIntentCount).toBe(1);

        const store = new WorkspaceStateStore(memento);
        await store.setTerminalTransitionIntent('run-new-sibling', {
          schemaVersion: 1,
          createdAt: 200,
          run: { id: 'run-new-sibling', featureId: 'f2', status: 'failed' } as never
        });
        await store.setTerminalTransitionIntent('run-sibling', null);
        await store.setTerminalTransitionIntent('run-new-sibling', null);
        // Even an explicit {} drop must not erase raw over-depth bytes
        await memento.update(KEYS.terminalTransitionIntent, {});

        const rawDeep = sqlite.writerConnection.get<{ payload_json: string }>(
          `SELECT payload_json FROM operational_terminal_intents WHERE scope_id = ? AND run_id = 'run-deep'`,
          scope
        );
        expect(rawDeep?.payload_json).toBe(overDepthRaw);
      } finally {
        sqlite.close();
      }
    }

    // Reopen #2: bytes remain verbatim and read-only snapshot reports overDepthTerminalIntentCount = 1
    {
      const ro = createSwitchableOperationalMemento(createMemoryMemento());
      expect(ro.attachReadOnlySnapshotIfPresent(dbPath, scope)).toBe(true);
      expect(ro.getStorageAuthorityDiagnostics().overDepthTerminalIntentCount).toBe(1);

      const sqlite2 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW + 20 });
      try {
        const rawDeep2 = sqlite2.writerConnection.get<{ payload_json: string }>(
          `SELECT payload_json FROM operational_terminal_intents WHERE scope_id = ? AND run_id = 'run-deep'`,
          scope
        );
        expect(rawDeep2?.payload_json).toBe(overDepthRaw);
      } finally {
        sqlite2.close();
      }
    }
  });

  it('fences transactControlLedger against out-of-band SQLite row_revision bump, leaked write handle, regression, and lost primacy (FR-013)', async () => {
    const sqlite = SqliteApplicationStore.openInMemory({ nowMs: () => NOW });
    try {
      const scope = 'scope-ledger';
      const memento = createSwitchableOperationalMemento(createMemoryMemento());
      memento.attachSqlite(sqlite, scope, () => NOW);
      const store = new WorkspaceStateStore(memento);

      const baseLedger = (revision: number) => ({
        version: 1,
        revision,
        nextWaitSequence: 0,
        roots: {},
        quotaObservations: {},
        checks: {},
        waiters: [],
        permits: {}
      });

      await store.transactControlLedger(async (_raw, write) => {
        await write(baseLedger(1));
      });

      // 1. Out-of-band SQLite row_revision bump causes CAS conflict inside BEGIN IMMEDIATE
      await expect(
        store.transactControlLedger(async (_raw, write) => {
          sqlite.writerConnection.run(
            `UPDATE operational_control_ledger_meta SET row_revision = row_revision + 1 WHERE scope_id = ?`,
            scope
          );
          await write(baseLedger(2));
        })
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof QueueMutationRejected && err.reason === 'control-ledger-revision-conflict'
      );

      // 2. Leaked write handle invoked after op() resolves is refused
      let leakedWrite!: (next: unknown) => Promise<void>;
      await store.transactControlLedger(async (_raw, write) => {
        leakedWrite = write;
      });
      await expect(leakedWrite(baseLedger(2))).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof QueueMutationRejected && err.reason === 'control-ledger-revision-conflict'
      );

      // 3. Revision regression is refused
      await expect(
        store.transactControlLedger(async (_raw, write) => {
          await write(baseLedger(0));
        })
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof QueueMutationRejected && err.reason === 'control-ledger-revision-conflict'
      );

      // 4. Primacy lost mid-op or absent before op() is refused
      let hasPrimacy = false;
      store.bindPrimacyClaimSource({ canCommitConnectedRun: async () => hasPrimacy });
      await expect(
        store.transactControlLedger(async (_raw, write) => {
          // Even if primacy flips true mid-op, absent primacy at start fails closed
          hasPrimacy = true;
          await write(baseLedger(2));
        })
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof QueueMutationRejected && err.reason === 'ownership-lost'
      );
    } finally {
      sqlite.close();
    }
  });

  it('revalidates detached writer ownership immediately after openStore() inside writeViaDetachedOrThrow', async () => {
    const dir = await makeTempDir('schegent-detached-');
    const dbPath = path.join(dir, 'state.db');
    const scope = 'scope-detached';
    const seed = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
    const legacy = createMemoryMemento();
    const seedMem = createSwitchableOperationalMemento(legacy);
    seedMem.attachSqlite(seed, scope, () => NOW);
    await seedMem.flushCutoverAuthority();
    seed.close();

    const roMem = createSwitchableOperationalMemento(legacy);
    expect(roMem.attachReadOnlySnapshotIfPresent(dbPath, scope)).toBe(true);
    let canWriteCalls = 0;
    let openedAndClosed = false;
    roMem.configureDetachedTrustedSqliteWriter({
      databasePath: dbPath,
      scopeId: scope,
      canWrite: async () => {
        canWriteCalls += 1;
        // True on initial check, false on post-open revalidation check!
        return canWriteCalls === 1;
      },
      openStore: (p) => {
        const s = new SqliteApplicationStore({ databasePath: p, journalMode: 'wal', nowMs: () => NOW });
        const origClose = s.close.bind(s);
        s.close = () => {
          openedAndClosed = true;
          origClose();
        };
        return s;
      }
    });

    await expect(roMem.update(KEYS.watchdog, { shouldNotLand: true })).rejects.toBeInstanceOf(
      PostCutoverMementoWriteForbiddenError
    );
    expect(canWriteCalls).toBe(2);
    expect(openedAndClosed).toBe(true);
  });

  it('surfaces all four CutoverAuthorityStatus modes distinctly in storage details IPC and diagnostics bundle host item (FR-014)', async () => {
    const dir = await makeTempDir('schegent-auth-modes-');
    const dbPath = path.join(dir, 'state.db');
    const scope = 'scope-modes';
    const legacy = createMemoryMemento();
    const memento = createSwitchableOperationalMemento(legacy);
    const reader = createDynamicStorageDetailsReader(
      () => null,
      () => memento.getStorageAuthorityDiagnostics()
    );

    const readModeAndBundle = async () => {
      const ipcRes = reader.read(undefined);
      expect(isValidReadStorageDetailsResponse(ipcRes)).toBe(true);
      const bundle = await collectBundle(
        {
          workspaceRoot: dir,
          sanitize: (t) => t,
          sanitizeRecord: (r) => r,
          hostVersion: '0.2.0',
          hostBuild: { commit: 'abc1234', dirty: false, mode: 'dev' } as never,
          hostSettings: () => ({}),
          runStatus: () => null,
          runtimeLog: () => null,
          storageAuthority: () => memento.getStorageAuthorityDiagnostics()
        },
        'run-1',
        { included: [{ item: 'host', available: true, bytes: 128 }] } as never
      );
      const hostJson = JSON.parse(bundle.at(0)!.content) as {
        storageAuthority?: { mode: string };
      };
      return {
        ipcMode: ipcRes.ok ? ipcRes.value.authority?.mode : ipcRes.authority?.mode,
        bundleMode: hostJson.storageAuthority?.mode
      };
    };

    // 1. pre-cutover
    expect(await readModeAndBundle()).toEqual({ ipcMode: 'pre-cutover', bundleMode: 'pre-cutover' });

    // 2. sqlite-primary
    const sqlite = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
    memento.attachSqlite(sqlite, scope, () => NOW);
    await memento.flushCutoverAuthority();
    expect(await readModeAndBundle()).toEqual({ ipcMode: 'sqlite-primary', bundleMode: 'sqlite-primary' });

    // 3. sqlite-readonly (after detach)
    memento.detachSqlite(sqlite);
    sqlite.close();
    expect(await readModeAndBundle()).toEqual({ ipcMode: 'sqlite-readonly', bundleMode: 'sqlite-readonly' });

    // 4. sqlite-unavailable-post-cutover (fresh memento with durable tombstone, DB missing)
    const unavailableMem = createSwitchableOperationalMemento(legacy);
    unavailableMem.setDurableBatchUnavailableReason('missing-database-file');
    const unavailableReader = createDynamicStorageDetailsReader(
      () => null,
      () => unavailableMem.getStorageAuthorityDiagnostics()
    );
    const unavailRes = unavailableReader.read(undefined);
    expect(isValidReadStorageDetailsResponse(unavailRes)).toBe(true);
    expect(unavailRes.authority?.mode).toBe('sqlite-unavailable-post-cutover');
    expect(unavailRes.authority?.reason).toBe('missing-database-file');
  });

  it('preserves over-depth connectedRuns across omission/{} and refuses non-map downgrade', async () => {
    const dir = await makeTempDir('schegent-f02-overdepth-cr-');
    const dbPath = path.join(dir, 'state.db');
    const scope = 'scope-od-cr';
    const rawDeep = buildOverDepthJson(MAX_OPERATIONAL_JSON_DEPTH + 10);

    const sqlite = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
    try {
      const memento = createSwitchableOperationalMemento(createMemoryMemento());
      memento.attachSqlite(sqlite, scope, () => NOW);
      sqlite.writerConnection.run(
        `INSERT INTO operational_connected_runs (scope_id, connected_run_id, row_revision, workflow_id, queue_id, run_revision, started_at_ms, updated_at_ms, payload_json)
         VALUES (?, ?, 1, 'wf-deep', 'default', 1, ?, ?, ?)`,
        scope,
        'cr-deep',
        NOW,
        NOW,
        rawDeep
      );
      memento.reloadSqliteCache();

      // Sibling write omitting cr-deep must keep raw SQLite bytes verbatim
      await memento.update(KEYS.connectedRuns, { 'cr-sibling': { connectedRunId: 'cr-sibling', status: 'running' } });
      // Empty {} write must also preserve cr-deep
      await memento.update(KEYS.connectedRuns, {});
      // Non-map downgrade must fail closed rather than dropping quarantined row
      await expect(memento.update(KEYS.connectedRuns, null)).rejects.toThrow(/connected-run-refused/);

      const row = sqlite.writerConnection.get<{ payload_json: string }>(
        `SELECT payload_json FROM operational_connected_runs WHERE scope_id = ? AND connected_run_id = ?`,
        scope,
        'cr-deep'
      );
      expect(row?.payload_json).toBe(rawDeep);
    } finally {
      sqlite.close();
    }
  });

  it('enforces cached row_revision CAS on pre-op out-of-band update, fresh-scope conflict, and detached writer', async () => {
    const dir = await makeTempDir('schegent-f02-ledger-cas-');
    const dbPath = path.join(dir, 'state.db');
    const scope = 'scope-cas';
    const makeLedger = (revision: number) => ({
      version: 1,
      revision,
      nextWaitSequence: 1,
      roots: {},
      quotaObservations: {},
      checks: {},
      waiters: [],
      permits: {}
    });

    const sqlite = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
    const legacy = createMemoryMemento();
    const memento = createSwitchableOperationalMemento(legacy);
    memento.attachSqlite(sqlite, scope, () => NOW);
    await memento.flushCutoverAuthority();
    const store = new WorkspaceStateStore(memento);

    // 1. Fresh-scope (!prevValid) conflict: cached row_revision is 0, out-of-band writer inserts row_revision=1
    sqlite.writerConnection.run(
      `INSERT INTO operational_control_ledger_meta (scope_id, version, revision, next_wait_sequence, row_revision, remainder_json, updated_at_ms)
       VALUES (?, 1, 1, 1, 1, '{}', ?)`,
      scope,
      NOW
    );
    await expect(
      store.transactControlLedger(async (_raw, write) => {
        await write(makeLedger(1));
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof QueueMutationRejected && err.reason === 'control-ledger-revision-conflict'
    );

    // 2. Reload syncs cached row_revision to 1; out-of-band bump BEFORE transactControlLedger is still caught!
    memento.reloadSqliteCache();
    expect(memento.getControlLedgerRowRevision()).toBe(1);
    sqlite.writerConnection.run(
      `UPDATE operational_control_ledger_meta SET row_revision = 2 WHERE scope_id = ?`,
      scope
    );
    await expect(
      store.transactControlLedger(async (_raw, write) => {
        await write(makeLedger(2));
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof QueueMutationRejected && err.reason === 'control-ledger-revision-conflict'
    );

    // 3. Detached read-only writer also reports cached row_revision and enforces CAS
    memento.detachSqlite(sqlite);
    expect(memento.getControlLedgerRowRevision()).toBe(1);
    sqlite.close();

    memento.configureDetachedTrustedSqliteWriter({
      databasePath: dbPath,
      scopeId: scope,
      canWrite: () => true,
      openStore: (p) => new SqliteApplicationStore({ databasePath: p, journalMode: 'wal', nowMs: () => NOW })
    });
    await expect(
      store.transactControlLedger(async (_raw, write) => {
        await write(makeLedger(2));
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof QueueMutationRejected && err.reason === 'control-ledger-revision-conflict'
    );
  });

  it('rejects detached writer when activeSqlite attaches during post-open revalidation', async () => {
    const dir = await makeTempDir('schegent-detached-race-');
    const dbPath = path.join(dir, 'state.db');
    const scope = 'scope-detached-race';
    const seed = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
    const legacy = createMemoryMemento();
    const seedMem = createSwitchableOperationalMemento(legacy);
    seedMem.attachSqlite(seed, scope, () => NOW);
    await seedMem.flushCutoverAuthority();
    seed.close();

    const roMem = createSwitchableOperationalMemento(legacy);
    expect(roMem.attachReadOnlySnapshotIfPresent(dbPath, scope)).toBe(true);
    const openedPrimaries: SqliteApplicationStore[] = [];
    let calls = 0;
    roMem.configureDetachedTrustedSqliteWriter({
      databasePath: dbPath,
      scopeId: scope,
      canWrite: async () => {
        calls += 1;
        if (calls === 2) {
          const primary = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
          openedPrimaries.push(primary);
          roMem.attachSqlite(primary, scope, () => NOW);
        }
        return true;
      },
      openStore: (p) => new SqliteApplicationStore({ databasePath: p, journalMode: 'wal', nowMs: () => NOW })
    });

    try {
      await expect(roMem.update(KEYS.watchdog, { raced: true })).rejects.toBeInstanceOf(
        PostCutoverMementoWriteForbiddenError
      );
      expect(calls).toBe(2);
    } finally {
      for (const s of openedPrimaries) s.close();
    }
  });

  it('refuses detached writer on scope mismatch or revoked Workspace Trust without opening or writing SQLite', async () => {
    const dir = await makeTempDir('schegent-detached-scope-trust-');
    const dbPath = path.join(dir, 'state.db');
    const scope = 'scope-detached-a';
    const seed = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
    const legacy = createMemoryMemento();
    const seedMem = createSwitchableOperationalMemento(legacy);
    seedMem.attachSqlite(seed, scope, () => NOW);
    await seedMem.flushCutoverAuthority();
    seed.close();

    // 1. Scope mismatch: detached writer configured for a different scopeId is refused without opening DB.
    const scopeMismatchMem = createSwitchableOperationalMemento(legacy);
    expect(scopeMismatchMem.attachReadOnlySnapshotIfPresent(dbPath, scope)).toBe(true);
    let openCount = 0;
    scopeMismatchMem.configureDetachedTrustedSqliteWriter({
      databasePath: dbPath,
      scopeId: 'scope-detached-other',
      canWrite: () => true,
      openStore: (p) => {
        openCount += 1;
        return new SqliteApplicationStore({ databasePath: p, journalMode: 'wal', nowMs: () => NOW });
      }
    });
    await expect(scopeMismatchMem.update(KEYS.watchdog, { wrongScope: true })).rejects.toBeInstanceOf(
      PostCutoverMementoWriteForbiddenError
    );
    expect(openCount).toBe(0);

    // 2. Trust revocation: detached writer rechecks trust (`canWrite`) on every write and refuses when revoked.
    let trusted = true;
    const trustMem = createSwitchableOperationalMemento(legacy);
    expect(trustMem.attachReadOnlySnapshotIfPresent(dbPath, scope)).toBe(true);
    trustMem.configureDetachedTrustedSqliteWriter({
      databasePath: dbPath,
      scopeId: scope,
      canWrite: () => trusted,
      openStore: (p) => {
        openCount += 1;
        return new SqliteApplicationStore({ databasePath: p, journalMode: 'wal', nowMs: () => NOW });
      }
    });
    await trustMem.update(KEYS.watchdog, { beforeRevoke: true });
    expect(openCount).toBe(1);

    trusted = false;
    await expect(trustMem.update(KEYS.watchdog, { afterRevoke: true })).rejects.toBeInstanceOf(
      PostCutoverMementoWriteForbiddenError
    );
    expect(openCount).toBe(1);
  });

  it('sanitizes corrupt KV keys in diagnostics and rejects malformed StorageAuthorityDiagnostics in IPC validator', async () => {
    const dir = await makeTempDir('schegent-f02-sanitize-');
    const dbPath = path.join(dir, 'state.db');
    const scope = 'scope-san';
    const sqlite = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
    try {
      const memento = createSwitchableOperationalMemento(createMemoryMemento());
      memento.attachSqlite(sqlite, scope, () => NOW);
      sqlite.writerConnection.run(
        `INSERT INTO operational_kv_documents (
           doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms
         ) VALUES (?, ?, 1, 1, '{bad', 4, 0, ?), (?, ?, 1, 1, '{bad', 4, 0, ?)`,
        scope,
        '/Users/secret/path/token',
        NOW,
        scope,
        'schegent.bad\n\r\tkey',
        NOW
      );
      memento.reloadSqliteCache();
      const diag = memento.getStorageAuthorityDiagnostics();
      expect(diag.corruptKvKeys).toEqual(['<non-schegent-key>', 'schegent.bad???key']);
    } finally {
      sqlite.close();
    }

    const baseAuthority = {
      mode: 'sqlite-primary',
      scopeId: 'scope-1',
      cutoverAt: NOW,
      reason: null,
      corruptKvKeys: [] as string[],
      overDepthTerminalIntentCount: 0,
      integrity: {
        status: 'passed',
        shutdownStateAtOpen: 'clean',
        checkedAt: NOW,
        offloaded: true,
        reason: null
      }
    };
    const makeEnvelope = (authority: unknown) => ({
      ok: false,
      refusal: { code: 'not-primary-window', message: 'not open' },
      authority
    });
    expect(isValidReadStorageDetailsResponse(makeEnvelope(baseAuthority))).toBe(true);
    // Reject unexpected extra property
    expect(isValidReadStorageDetailsResponse(makeEnvelope({ ...baseAuthority, extra: 1 }))).toBe(false);
    // Reject sparse corruptKvKeys array
    const sparse = new Array<string>(2);
    sparse[0] = 'schegent.watchdog';
    expect(isValidReadStorageDetailsResponse(makeEnvelope({ ...baseAuthority, corruptKvKeys: sparse }))).toBe(false);
    // Reject oversized corruptKvKeys list (> 64)
    const tooMany = Array.from({ length: 65 }, (_, i) => `schegent.k${i}`);
    expect(isValidReadStorageDetailsResponse(makeEnvelope({ ...baseAuthority, corruptKvKeys: tooMany }))).toBe(false);
    // Reject oversized reason (> 256)
    expect(isValidReadStorageDetailsResponse(makeEnvelope({ ...baseAuthority, reason: 'x'.repeat(257) }))).toBe(false);
    // Reject non-plain prototype
    const nonPlain = Object.assign(Object.create({ inherited: true }) as Record<string, unknown>, baseAuthority);
    expect(isValidReadStorageDetailsResponse(makeEnvelope(nonPlain))).toBe(false);
  });
});
