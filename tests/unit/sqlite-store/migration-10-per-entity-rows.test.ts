/**
 * FR-R9-02 (SC-001, SC-002, FR-001..FR-004, FR-009) — Migration 10 per-entity SQLite
 * tables for `connectedRuns`, `controlLedger`, `history`, and `terminalTransitionIntent`,
 * lossless backfill + SHA-256 verification, legacy/empty-shape preservation, double reopen,
 * secondary sync & WAL read-only snapshots, v10 and legacy v9->v10 backup/restore, older
 * schema-9 reader refusal with unchanged SHA-256, incremental `row_revision`, `shutdown_state`
 * marker, and off-thread read-only integrity worker.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SQLITE_MIN_READER_VERSION,
  SQLITE_SCHEMA_CURRENT_VERSION
} from '../../../src/contracts/sqlite-store/schema-types';
import {
  BUILTIN_SCHEMA_MIGRATIONS,
  BackupRestoreService,
  FR_R9_02_MIGRATION_10_NAME,
  FR_R9_02_MIGRATION_10_TABLE_NAMES,
  FR_R9_02_MIGRATION_10_VERSION,
  NodeSqliteConnection,
  SchemaBootstrapService,
  SqliteApplicationStore,
  computeCanonicalSha256,
  readShutdownStateMeta,
  startSqliteIntegrityWorker
} from '../../../src/services/sqlite-store';
import { createSwitchableOperationalMemento } from '../../../src/state/sqlite-operational-backing';
import { KEYS, type Memento } from '../../../src/state/workspace-state';
import { removeTempRoot } from '../../temp-root-cleanup';

const NOW = 1_765_000_000_000;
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

function seedKvDoc(conn: NodeSqliteConnection, scope: string, key: string, payloadJson: string): void {
  conn.run(
    `INSERT INTO operational_kv_documents (
      doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms
    ) VALUES (?, ?, 1, 1, ?, ?, 0, ?)`,
    scope,
    key,
    payloadJson,
    Buffer.byteLength(payloadJson, 'utf8'),
    NOW
  );
}

function seedSentinel(conn: NodeSqliteConnection, scope: string): void {
  conn.run(
    `INSERT INTO cutover_sentinel (
      scope_id, authority, stage, cutover_epoch, legacy_digest_sha256, sqlite_digest_sha256, updated_at_ms
    ) VALUES (?, 'sqlite', 'retain-source', 1, ?, ?, ?)`,
    scope,
    '0'.repeat(64),
    '0'.repeat(64),
    NOW
  );
}

function sampleConnectedRuns(): Record<string, unknown> {
  return {
    'cr-1': {
      connectedRunId: 'cr-1',
      workflowId: 'wf-alpha',
      queueId: 'default',
      revision: 3,
      startedAt: NOW - 5_000,
      graph: { nodes: [] },
      nodes: {}
    },
    'cr-2': {
      connectedRunId: 'cr-2',
      workflowId: 'wf-beta',
      queueId: 'q2',
      revision: 1,
      startedAt: NOW - 2_000,
      graph: { nodes: [] },
      nodes: {}
    }
  };
}

function sampleControlLedger(): Record<string, unknown> {
  return {
    version: 1,
    revision: 7,
    nextWaitSequence: 4,
    roots: {
      'root-a': { rootRunId: 'root-a', status: 'running', updatedAt: NOW },
      'root-b': { rootRunId: 'root-b', status: 'completed', updatedAt: NOW - 100 }
    },
    quotaObservations: {
      claude: { observedAt: NOW, remaining: 10 }
    },
    checks: {
      'chk-1': { passed: true }
    },
    waiters: [
      { seq: 1, rootRunId: 'root-a' },
      { seq: 2, rootRunId: 'root-b' }
    ],
    permits: {
      'prm-1': { holder: 'root-a' }
    },
    customExtensionField: { keep: 'lossless' }
  };
}

function sampleHistory(): Record<string, unknown[]> {
  return {
    default: [
      {
        runId: 'run-h1',
        featureId: 'feat-1',
        terminalStatus: 'completed',
        startedAt: new Date(NOW - 3_000).toISOString(),
        completedAt: new Date(NOW - 2_000).toISOString(),
        descriptionPreview: 'First completed run'
      },
      {
        runId: 'run-h2',
        featureId: 'feat-2',
        terminalStatus: 'failed',
        startedAt: new Date(NOW - 1_500).toISOString(),
        completedAt: new Date(NOW - 1_000).toISOString(),
        descriptionPreview: 'Second failed run'
      }
    ],
    emptyQueue: []
  };
}

function sampleTerminalIntents(): Record<string, unknown> {
  return {
    'run-int-1': {
      schemaVersion: 1,
      createdAt: NOW - 500,
      description: 'Pending terminal intent 1',
      taskRevision: 2,
      writtenAtFence: 5,
      run: { id: 'run-int-1', featureId: 'feat-int-1', status: 'completed' }
    },
    'run-int-2': {
      schemaVersion: 1,
      createdAt: NOW - 250,
      description: 'Pending terminal intent 2',
      run: { id: 'run-int-2', featureId: 'feat-int-2', status: 'canceled' }
    }
  };
}

describe('FR-R9-02 — Migration 10 per-entity SQLite operational rows', () => {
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

  it('pins schema and min-reader versions to 10 and keeps Migration 9 floor pinned at 9', () => {
    expect(SQLITE_SCHEMA_CURRENT_VERSION).toBe(10);
    expect(SQLITE_MIN_READER_VERSION).toBe(10);
    expect(FR_R9_02_MIGRATION_10_VERSION).toBe(10);
    expect(FR_R9_02_MIGRATION_10_NAME).toBe(
      '010_fr_r9_02_per_entity_connected_ledger_history_intents'
    );
    expect(FR_R9_02_MIGRATION_10_TABLE_NAMES).toHaveLength(7);
    const m9 = BUILTIN_SCHEMA_MIGRATIONS.find((m) => m.version === 9);
    expect(m9?.minReaderVersion).toBe(9);
  });

  it('migrates populated schema-9 DB to schema 10 losslessly across two reopens and secondary sync/WAL snapshots (SC-001)', async () => {
    const dir = await makeTempDir('schegent-m10-mig-');
    const dbPath = path.join(dir, 'schegent-state.db');
    const scope = 'scope-m10';
    const connected = sampleConnectedRuns();
    const ledger = sampleControlLedger();
    const history = sampleHistory();
    const intents = sampleTerminalIntents();
    const watchdog = { lastHeartbeatAt: NOW, ticks: 9 };

    // Seed schema-9 database
    {
      const conn = new NodeSqliteConnection({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const boot9 = SchemaBootstrapService.bootstrapAndMigrate(conn, () => NOW, MIGRATIONS_UP_TO_9);
        expect(boot9.schemaVersion).toBe(9);
        seedSentinel(conn, scope);
        seedKvDoc(conn, scope, KEYS.connectedRuns, JSON.stringify(connected));
        seedKvDoc(conn, scope, KEYS.controlLedger, JSON.stringify(ledger));
        seedKvDoc(conn, scope, KEYS.history, JSON.stringify(history));
        seedKvDoc(conn, scope, KEYS.terminalTransitionIntent, JSON.stringify(intents));
        seedKvDoc(conn, scope, KEYS.watchdog, JSON.stringify(watchdog));
        // Secondary scope with explicit empty {} maps and legacy shapes that MUST stay in KV
        seedSentinel(conn, 'scope-legacy');
        seedKvDoc(conn, 'scope-legacy', KEYS.connectedRuns, '{}');
        seedKvDoc(conn, 'scope-legacy', KEYS.history, JSON.stringify([{ runId: 'legacy-arr' }]));
        seedKvDoc(
          conn,
          'scope-legacy',
          KEYS.terminalTransitionIntent,
          JSON.stringify({ schemaVersion: 1, createdAt: NOW, run: { id: 'legacy-single', status: 'failed' } })
        );
        seedKvDoc(conn, 'scope-legacy', KEYS.controlLedger, JSON.stringify({ version: 2, future: true }));
      } finally {
        conn.close();
      }
    }

    // Reopen #1: triggers Migration 10
    {
      const store = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW + 100 });
      try {
        expect(store.schemaVersion).toBe(10);
        expect(store.appliedMigrationsAtOpen).toEqual([10]);
        expect(store.foreignKeyCheckSkippedAtOpen).toBe(false);
        for (const table of FR_R9_02_MIGRATION_10_TABLE_NAMES) {
          const ddl = store.writerConnection.get<{ sql: string }>(
            `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
            table
          );
          expect(ddl?.sql).toMatch(/\)\s*STRICT$/);
        }
        // Migrated non-empty KV rows were deleted (single-write, zero dual-write)
        const remainingKeys = store.writerConnection
          .all<{ doc_key: string }>(
            `SELECT doc_key FROM operational_kv_documents WHERE doc_namespace = ? ORDER BY doc_key ASC`,
            scope
          )
          .map((r) => r.doc_key);
        expect(remainingKeys).toEqual([KEYS.watchdog]);

        // Legacy/empty shapes in scope-legacy stay untouched in KV
        const legacyKeys = store.writerConnection
          .all<{ doc_key: string }>(
            `SELECT doc_key FROM operational_kv_documents WHERE doc_namespace = 'scope-legacy' ORDER BY doc_key ASC`
          )
          .map((r) => r.doc_key);
        expect(legacyKeys).toEqual(
          [KEYS.connectedRuns, KEYS.controlLedger, KEYS.history, KEYS.terminalTransitionIntent].sort()
        );

        const memento = createSwitchableOperationalMemento(createMemoryMemento());
        memento.attachSqlite(store, scope, () => NOW + 100);
        expect(computeCanonicalSha256(memento.get(KEYS.connectedRuns))).toBe(computeCanonicalSha256(connected));
        expect(computeCanonicalSha256(memento.get(KEYS.controlLedger))).toBe(computeCanonicalSha256(ledger));
        expect(computeCanonicalSha256(memento.get(KEYS.history))).toBe(computeCanonicalSha256(history));
        expect(memento.get<Record<string, unknown[]>>(KEYS.history)?.emptyQueue).toEqual([]);
        expect(computeCanonicalSha256(memento.get(KEYS.terminalTransitionIntent))).toBe(
          computeCanonicalSha256(intents)
        );
        expect(memento.get(KEYS.watchdog)).toEqual(watchdog);

        // Live WAL async secondary read-only snapshot while writer holds open DB
        const roAsync = createSwitchableOperationalMemento(createMemoryMemento());
        const attachedAsync = await roAsync.attachReadOnlySnapshotIfPresentAsync(
          dir,
          [],
          'schegent-state.db',
          scope
        );
        expect(attachedAsync).toBe(true);
        expect(computeCanonicalSha256(roAsync.get(KEYS.connectedRuns))).toBe(computeCanonicalSha256(connected));
        expect(computeCanonicalSha256(roAsync.get(KEYS.controlLedger))).toBe(computeCanonicalSha256(ledger));
        expect(computeCanonicalSha256(roAsync.get(KEYS.history))).toBe(computeCanonicalSha256(history));
        expect(computeCanonicalSha256(roAsync.get(KEYS.terminalTransitionIntent))).toBe(
          computeCanonicalSha256(intents)
        );
      } finally {
        store.close();
      }
    }

    // Sync secondary read-only snapshot after clean close (no active -wal)
    {
      const roSync = createSwitchableOperationalMemento(createMemoryMemento());
      expect(roSync.attachReadOnlySnapshotIfPresent(dbPath, scope)).toBe(true);
      expect(computeCanonicalSha256(roSync.get(KEYS.connectedRuns))).toBe(computeCanonicalSha256(connected));
      expect(computeCanonicalSha256(roSync.get(KEYS.controlLedger))).toBe(computeCanonicalSha256(ledger));
      expect(computeCanonicalSha256(roSync.get(KEYS.history))).toBe(computeCanonicalSha256(history));
      expect(computeCanonicalSha256(roSync.get(KEYS.terminalTransitionIntent))).toBe(
        computeCanonicalSha256(intents)
      );
    }

    // Reopen #2: clean shutdown marker skips synchronous foreign_key_check
    {
      const store2 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW + 200 });
      try {
        expect(store2.shutdownStateAtOpen).toBe('clean');
        expect(store2.appliedMigrationsAtOpen).toEqual([]);
        expect(store2.foreignKeyCheckSkippedAtOpen).toBe(true);
        expect(readShutdownStateMeta(store2.writerConnection)).toBe('dirty');

        const memento2 = createSwitchableOperationalMemento(createMemoryMemento());
        memento2.attachSqlite(store2, scope, () => NOW + 200);
        expect(computeCanonicalSha256(memento2.get(KEYS.connectedRuns))).toBe(computeCanonicalSha256(connected));
        expect(computeCanonicalSha256(memento2.get(KEYS.controlLedger))).toBe(computeCanonicalSha256(ledger));
        expect(computeCanonicalSha256(memento2.get(KEYS.history))).toBe(computeCanonicalSha256(history));
        expect(computeCanonicalSha256(memento2.get(KEYS.terminalTransitionIntent))).toBe(
          computeCanonicalSha256(intents)
        );
        expect(memento2.get(KEYS.watchdog)).toEqual(watchdog);
        expect(memento2.get<Record<string, unknown[]>>(KEYS.history)?.emptyQueue).toEqual([]);
      } finally {
        store2.close();
      }
    }
  });

  it('refuses older schema-9 reader on schema-10 DB with unchanged file SHA-256 (SC-002)', async () => {
    const dir = await makeTempDir('schegent-m10-oldreader-');
    const dbPath = path.join(dir, 'state.db');
    const store = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'delete', nowMs: () => NOW });
    store.close();

    const beforeSha = createHash('sha256').update(await fs.readFile(dbPath)).digest('hex');
    const oldConn = new NodeSqliteConnection({ databasePath: dbPath, journalMode: 'delete' });
    try {
      expect(() =>
        SchemaBootstrapService.bootstrapAndMigrate(oldConn, () => NOW + 1, MIGRATIONS_UP_TO_9)
      ).toThrow(
        'UNSUPPORTED_MIN_READER_VERSION: database requires a reader of schema 10 or later; this build reads up to 9'
      );
    } finally {
      oldConn.close();
    }
    const afterSha = createHash('sha256').update(await fs.readFile(dbPath)).digest('hex');
    expect(afterSha).toBe(beforeSha);
  });

  it('rolls back Migration 10 atomically on corrupt JSON source payload without bumping schema version', () => {
    const conn = new NodeSqliteConnection({ databasePath: ':memory:', journalMode: 'memory' });
    try {
      SchemaBootstrapService.bootstrapAndMigrate(conn, () => NOW, MIGRATIONS_UP_TO_9);
      seedKvDoc(conn, 'scope-bad', KEYS.history, '{corrupt-json');
      expect(() => SchemaBootstrapService.bootstrapAndMigrate(conn, () => NOW + 1)).toThrow(
        'MIGRATION_10_INVALID_SOURCE_JSON'
      );
      const ver = conn.get<{ meta_value: string }>(
        `SELECT meta_value FROM schema_meta WHERE meta_key = 'schema_version'`
      );
      expect(ver?.meta_value).toBe('9');
    } finally {
      conn.close();
    }
  });

  it('increments row_revision incrementally only for mutated v10 entity rows', async () => {
    const store = SqliteApplicationStore.openInMemory({ nowMs: () => NOW });
    try {
      const scope = 'scope-inc';
      const memento = createSwitchableOperationalMemento(createMemoryMemento());
      memento.attachSqlite(store, scope, () => NOW);

      const hist = sampleHistory();
      await memento.update(KEYS.history, hist);
      const before = store.writerConnection.all<{ queue_id: string; position: number; row_revision: number }>(
        `SELECT queue_id, position, row_revision FROM operational_history_entries WHERE scope_id = ? ORDER BY queue_id, position`,
        scope
      );
      expect(before.map((r) => r.row_revision)).toEqual([1, 1]);

      // Append a 3rd entry on default without modifying positions 0 and 1
      const histPartial: Partial<Record<string, unknown[]>> = hist;
      await memento.update(KEYS.history, {
        ...hist,
        default: [...(histPartial.default ?? []), { runId: 'run-h3', featureId: 'feat-3', terminalStatus: 'completed' }]
      });
      const after = store.writerConnection.all<{ position: number; row_revision: number }>(
        `SELECT position, row_revision FROM operational_history_entries WHERE scope_id = ? AND queue_id = 'default' ORDER BY position`,
        scope
      );
      expect(after).toEqual([
        { position: 0, row_revision: 1 },
        { position: 1, row_revision: 1 },
        { position: 2, row_revision: 1 }
      ]);

      // Mutate only root-a in controlLedger; root-b keeps row_revision = 1
      const ledger = sampleControlLedger();
      await memento.update(KEYS.controlLedger, ledger);
      await memento.update(KEYS.controlLedger, {
        ...ledger,
        revision: 8,
        roots: {
          ...(ledger.roots as Record<string, unknown>),
          'root-a': { rootRunId: 'root-a', status: 'paused', updatedAt: NOW + 50 }
        }
      });
      const rootRevs = store.writerConnection.all<{ root_id: string; row_revision: number }>(
        `SELECT root_id, row_revision FROM operational_control_ledger_roots WHERE scope_id = ? ORDER BY root_id`,
        scope
      );
      expect(rootRevs).toEqual([
        { root_id: 'root-a', row_revision: 2 },
        { root_id: 'root-b', row_revision: 1 }
      ]);
    } finally {
      store.close();
    }
  });

  it('restores a legacy schema-9 backup onto a schema-10 target and auto-backfills v10 tables (SC-001)', async () => {
    const dir = await makeTempDir('schegent-m10-restore-');
    const srcPath = path.join(dir, 'src-v9.db');
    const dstPath = path.join(dir, 'dst-v10.db');
    const scope = 'scope-bkp';
    const connected = sampleConnectedRuns();
    const ledger = sampleControlLedger();
    const history = sampleHistory();
    const intents = sampleTerminalIntents();

    // Create schema-9 store and produce a verified online backup
    let backupDatabasePath = '';
    let manifestPath = '';
    {
      const conn = new NodeSqliteConnection({ databasePath: srcPath, journalMode: 'wal' });
      try {
        SchemaBootstrapService.bootstrapAndMigrate(conn, () => NOW, MIGRATIONS_UP_TO_9);
        seedSentinel(conn, scope);
        seedKvDoc(conn, scope, KEYS.connectedRuns, JSON.stringify(connected));
        seedKvDoc(conn, scope, KEYS.controlLedger, JSON.stringify(ledger));
        seedKvDoc(conn, scope, KEYS.history, JSON.stringify(history));
        seedKvDoc(conn, scope, KEYS.terminalTransitionIntent, JSON.stringify(intents));
        const svc = new BackupRestoreService(conn, () => NOW);
        const bkp = await svc.createOnlineBackup({
          backupId: 'bkp-v9',
          scopeId: scope,
          trustedRootDir: dir,
          relativeBackupDirSegments: ['backups']
        });
        expect(bkp.manifest.schemaVersion).toBe(9);
        backupDatabasePath = bkp.backupDatabasePath;
        manifestPath = bkp.manifestPath;
      } finally {
        conn.close();
      }
    }

    // Restore v9 backup onto schema-10 target
    const dstStore = new SqliteApplicationStore({ databasePath: dstPath, journalMode: 'wal', nowMs: () => NOW + 1_000 });
    try {
      const manifestRaw = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      const restored = await dstStore.backupRestore.validateAndRestoreBackupAsync({
        backupDatabasePath,
        manifest: manifestRaw,
        trustedRootDir: dir
      });
      expect(restored.status).toBe('restored');
      expect(
        dstStore.writerConnection.scalar(
          `SELECT COUNT(*) FROM operational_connected_runs WHERE scope_id = ?`,
          scope
        )
      ).toBe(2);
      expect(
        dstStore.writerConnection.scalar(
          `SELECT COUNT(*) FROM operational_history_entries WHERE scope_id = ?`,
          scope
        )
      ).toBe(2);
      expect(
        dstStore.writerConnection.scalar(
          `SELECT COUNT(*) FROM operational_terminal_intents WHERE scope_id = ?`,
          scope
        )
      ).toBe(2);
      expect(
        dstStore.writerConnection.scalar(
          `SELECT COUNT(*) FROM operational_kv_documents WHERE doc_namespace = ?`,
          scope
        )
      ).toBe(0);

      // Verify full canonical content parity after v9 -> v10 restore (not only row counts).
      const restoredMem = createSwitchableOperationalMemento(createMemoryMemento());
      restoredMem.attachSqlite(dstStore, scope, () => NOW + 1_000);
      expect(computeCanonicalSha256(restoredMem.get(KEYS.connectedRuns))).toBe(computeCanonicalSha256(connected));
      expect(computeCanonicalSha256(restoredMem.get(KEYS.controlLedger))).toBe(computeCanonicalSha256(ledger));
      expect(computeCanonicalSha256(restoredMem.get(KEYS.history))).toBe(computeCanonicalSha256(history));
      expect(computeCanonicalSha256(restoredMem.get(KEYS.terminalTransitionIntent))).toBe(
        computeCanonicalSha256(intents)
      );
    } finally {
      dstStore.close();
    }
  });

  it('preserves connectedRuns (including opaque entries), controlLedger, history, terminalTransitionIntent, and opaque KV across v10 -> v10 online backup/restore (AC-1)', async () => {
    const dir = await makeTempDir('schegent-m10-v10restore-');
    const srcPath = path.join(dir, 'src-v10.db');
    const dstPath = path.join(dir, 'dst-v10.db');
    const scope = 'scope-v10-bkp';
    const connected = {
      ...sampleConnectedRuns(),
      'cr-opaque-future': { schemaVersion: 999, opaquePayload: { preserved: true } }
    };
    const ledger = sampleControlLedger();
    const history = sampleHistory();
    const intents = sampleTerminalIntents();
    const watchdog = { lastCheckedAt: NOW, opaqueFlag: 'keep-me' };

    let backupDatabasePath = '';
    let manifestPath = '';
    {
      const srcStore = new SqliteApplicationStore({ databasePath: srcPath, journalMode: 'wal', nowMs: () => NOW });
      try {
        const mem = createSwitchableOperationalMemento(createMemoryMemento());
        mem.attachSqlite(srcStore, scope, () => NOW);
        await mem.updateBatch([
          { key: KEYS.connectedRuns, value: connected },
          { key: KEYS.controlLedger, value: ledger },
          { key: KEYS.history, value: history },
          { key: KEYS.terminalTransitionIntent, value: intents },
          { key: KEYS.watchdog, value: watchdog }
        ]);
        const bkp = await srcStore.backupRestore.createOnlineBackup({
          backupId: 'bkp-v10-full',
          scopeId: scope,
          trustedRootDir: dir,
          relativeBackupDirSegments: ['backups']
        });
        expect(bkp.manifest.schemaVersion).toBe(10);
        backupDatabasePath = bkp.backupDatabasePath;
        manifestPath = bkp.manifestPath;
      } finally {
        srcStore.close();
      }
    }

    const dstStore = new SqliteApplicationStore({ databasePath: dstPath, journalMode: 'wal', nowMs: () => NOW + 2_000 });
    try {
      const manifestRaw = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      const restored = await dstStore.backupRestore.validateAndRestoreBackupAsync({
        backupDatabasePath,
        manifest: manifestRaw,
        trustedRootDir: dir
      });
      expect(restored.status).toBe('restored');
      const restoredMem = createSwitchableOperationalMemento(createMemoryMemento());
      restoredMem.attachSqlite(dstStore, scope, () => NOW + 2_000);
      expect(computeCanonicalSha256(restoredMem.get(KEYS.connectedRuns))).toBe(computeCanonicalSha256(connected));
      expect(computeCanonicalSha256(restoredMem.get(KEYS.controlLedger))).toBe(computeCanonicalSha256(ledger));
      expect(computeCanonicalSha256(restoredMem.get(KEYS.history))).toBe(computeCanonicalSha256(history));
      expect(computeCanonicalSha256(restoredMem.get(KEYS.terminalTransitionIntent))).toBe(
        computeCanonicalSha256(intents)
      );
      expect(restoredMem.get(KEYS.watchdog)).toEqual(watchdog);
    } finally {
      dstStore.close();
    }
  });

  it('runs the off-thread read-only integrity worker cleanly and reports corrupt files without throwing (FR-009)', async () => {
    const dir = await makeTempDir('schegent-m10-worker-');
    const goodPath = path.join(dir, 'good.db');
    const store = new SqliteApplicationStore({ databasePath: goodPath, journalMode: 'wal', nowMs: () => NOW });
    try {
      const handle = startSqliteIntegrityWorker({
        databasePath: goodPath,
        shutdownStateAtOpen: 'clean',
        runForeignKeyCheck: true
      });
      const summary = await handle.promise;
      expect(summary.status).toBe('passed');
      expect(summary.offloaded).toBe(true);
      expect(summary.shutdownStateAtOpen).toBe('clean');
      expect(summary.reason).toBeNull();
    } finally {
      store.close();
    }

    const badPath = path.join(dir, 'bad.db');
    await fs.writeFile(badPath, Buffer.from('not-a-valid-sqlite-database-payload'));
    const badHandle = startSqliteIntegrityWorker({
      databasePath: badPath,
      shutdownStateAtOpen: 'dirty',
      runForeignKeyCheck: true
    });
    const badSummary = await badHandle.promise;
    expect(badSummary.status).toBe('failed');
    expect(badSummary.offloaded).toBe(true);
    expect(badSummary.reason).not.toBeNull();

    // Offline closed DB without -wal opens immutable when opted in (zero -shm created), and clamps huge timeouts
    const closedPath = path.join(dir, 'closed.db');
    const closedStore = new SqliteApplicationStore({ databasePath: closedPath, journalMode: 'wal', nowMs: () => NOW });
    // Live WAL store refuses opt-in immutable=1 fail-closed while -wal/-shm are present
    const liveImmutable = await startSqliteIntegrityWorker({
      databasePath: closedPath,
      trustedRootDir: dir,
      shutdownStateAtOpen: 'clean',
      immutable: true
    }).promise;
    expect(liveImmutable.status).toBe('failed');
    expect(liveImmutable.reason).toBe('immutable-requested-with-wal-present');
    closedStore.close();

    const closedHandle = startSqliteIntegrityWorker({
      databasePath: closedPath,
      trustedRootDir: dir,
      shutdownStateAtOpen: 'clean',
      immutable: true,
      busyTimeoutMs: Number.MAX_SAFE_INTEGER,
      timeoutMs: Number.MAX_SAFE_INTEGER
    });
    const closedSummary = await closedHandle.promise;
    expect(closedSummary.status).toBe('passed');
    await expect(fs.lstat(`${closedPath}-shm`)).rejects.toThrow();

    // Live delete-journal store uses full SQLite locking by default (immutable defaults to false)
    const deleteJournalPath = path.join(dir, 'delete-mode.db');
    const deleteStore = new SqliteApplicationStore({ databasePath: deleteJournalPath, journalMode: 'delete', nowMs: () => NOW });
    try {
      const djSummary = await startSqliteIntegrityWorker({
        databasePath: deleteJournalPath,
        trustedRootDir: dir,
        shutdownStateAtOpen: 'clean',
        runForeignKeyCheck: true
      }).promise;
      expect(djSummary.status).toBe('passed');
    } finally {
      deleteStore.close();
    }

    // Symlink target & path outside trustedRootDir are refused fail-closed
    const linkPath = path.join(dir, 'link.db');
    await fs.symlink(closedPath, linkPath);
    const linkSummary = await startSqliteIntegrityWorker({
      databasePath: linkPath,
      trustedRootDir: dir,
      shutdownStateAtOpen: 'clean'
    }).promise;
    expect(linkSummary.status).toBe('failed');
    expect(linkSummary.reason).toBe('database-symlink-or-non-regular');

    const subRoot = path.join(dir, 'subroot');
    await fs.mkdir(subRoot);
    const outsideSummary = await startSqliteIntegrityWorker({
      databasePath: closedPath,
      trustedRootDir: subRoot,
      shutdownStateAtOpen: 'clean'
    }).promise;
    expect(outsideSummary.status).toBe('failed');
    expect(outsideSummary.reason).toBe('database-path-outside-root');
  });

  it('leaves shutdown_state dirty when skipped FK check was not verified or clean shutdown was suppressed', async () => {
    const dir = await makeTempDir('schegent-m10-dirty-gate-');
    const dbPath = path.join(dir, 'gated.db');

    const open1 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
    expect(open1.foreignKeyCheckSkippedAtOpen).toBe(false);
    open1.close();

    // Open #2 skips sync FK check; closing WITHOUT recordIntegrityVerificationResult(true) keeps dirty!
    const open2 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
    expect(open2.shutdownStateAtOpen).toBe('clean');
    expect(open2.foreignKeyCheckSkippedAtOpen).toBe(true);
    open2.close();

    // Open #3 observes dirty and runs sync FK check; passing suppressCleanShutdown() keeps dirty again!
    const open3 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
    expect(open3.shutdownStateAtOpen).toBe('dirty');
    expect(open3.foreignKeyCheckSkippedAtOpen).toBe(false);
    open3.suppressCleanShutdown();
    open3.close();

    // Open #4 observes dirty, closes cleanly -> Open #5 observes clean, records verification passed -> Open #6 clean!
    const open4 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
    expect(open4.shutdownStateAtOpen).toBe('dirty');
    open4.close();

    const open5 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
    expect(open5.shutdownStateAtOpen).toBe('clean');
    open5.recordIntegrityVerificationResult(true);
    open5.close();

    const open6 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
    expect(open6.shutdownStateAtOpen).toBe('clean');
    expect(readShutdownStateMeta(open6.writerConnection)).toBe('dirty');
    open6.close();
  });

  it('preserves legacy schemaVersion:2 single-intent envelope in operational_kv_documents across Migration 10', async () => {
    const dir = await makeTempDir('schegent-m10-legacy-intent-');
    const dbPath = path.join(dir, 'legacy-intent.db');
    const scope = 'scope-legacy-v2';
    const rawV2Single = JSON.stringify({
      schemaVersion: 2,
      run: { id: 'run-legacy-v2', featureId: 'feat-1', status: 'completed' },
      description: 'Legacy v2 single envelope',
      createdAt: NOW
    });

    const v9 = new NodeSqliteConnection({ databasePath: dbPath, journalMode: 'wal' });
    SchemaBootstrapService.bootstrapAndMigrate(v9, () => NOW, MIGRATIONS_UP_TO_9);
    v9.run(
      `INSERT INTO operational_kv_documents (
         doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms
       ) VALUES (?, ?, 1, 1, ?, ?, 0, ?)`,
      scope,
      KEYS.terminalTransitionIntent,
      rawV2Single,
      Buffer.byteLength(rawV2Single, 'utf8'),
      NOW
    );
    v9.close();

    const v10 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal', nowMs: () => NOW });
    try {
      const kvRow = v10.writerConnection.get<{ payload_json: string }>(
        `SELECT payload_json FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = ?`,
        scope,
        KEYS.terminalTransitionIntent
      );
      expect(kvRow?.payload_json).toBe(rawV2Single);
      expect(
        v10.writerConnection.scalar(
          `SELECT COUNT(*) FROM operational_terminal_intents WHERE scope_id = ?`,
          scope
        )
      ).toBe(0);
    } finally {
      v10.close();
    }
  });
});
