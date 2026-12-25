import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BoundedReadConnectionPool,
  EngineQualificationService,
  NodeSqliteConnection,
  SchemaBootstrapService,
  SqlitePragmaVerificationError,
  SqliteUnsupportedEngineError,
  compareSemverFloor,
  isNetworkFilesystem,
  probeHostSqliteEngineSupport,
  resolveTrustedSqliteLocation
} from '../../../src/services/sqlite-store';
import {
  F04_INITIAL_STRICT_TABLE_COUNT,
  SQLITE_MIN_RISK_ACCEPTED_HOST_ENGINE_VERSION,
  SQLITE_MIN_SUPPORTED_ENGINE_VERSION,
  SQLITE_MIN_UPSTREAM_VSCODE_HOST_VERSION,
  SQLITE_SCHEMA_CURRENT_VERSION
} from '../../../src/contracts/sqlite-store/schema-types';
import {
  STRUCTURED_STATE_CENSUS,
  validateStructuredStateCensus
} from '../../../src/contracts/sqlite-store/state-census';
import { F05_LIFECYCLE_TABLE_NAMES } from '../../../src/services/artifact-lifecycle/lifecycle-schema';
import { F06_ACCOUNTING_TABLE_NAMES } from '../../../src/services/usage-accounting/accounting-schema';
import { F07_LIVE_LOG_TABLE_NAMES } from '../../../src/services/phase-log/live-log-index-schema';
import { F08_HANDOFF_TABLE_NAMES } from '../../../src/services/recovery-handoff/handoff-schema';
import { F10_LANES_TABLE_NAMES } from '../../../src/services/execution-lanes/lane-schema';
import { F11_REPORTING_TABLE_NAMES } from '../../../src/services/reporting/reporting-schema';
import { R6_INTEGRATION_TABLE_NAMES } from '../../../src/services/sqlite-store/round6-integration-schema';
import { FR_R7_02_OPERATIONAL_ENTITY_TABLE_NAMES } from '../../../src/services/sqlite-store/operational-entity-schema';
import { FR_R9_02_MIGRATION_10_TABLE_NAMES } from '../../../src/services/sqlite-store/operational-entity-schema-v10';

const EXPECTED_STRICT_TABLE_COUNT =
  F04_INITIAL_STRICT_TABLE_COUNT +
  F05_LIFECYCLE_TABLE_NAMES.length +
  F06_ACCOUNTING_TABLE_NAMES.length +
  F07_LIVE_LOG_TABLE_NAMES.length +
  F08_HANDOFF_TABLE_NAMES.length +
  F10_LANES_TABLE_NAMES.length +
  F11_REPORTING_TABLE_NAMES.length +
  R6_INTEGRATION_TABLE_NAMES.length +
  FR_R7_02_OPERATIONAL_ENTITY_TABLE_NAMES.length +
  FR_R9_02_MIGRATION_10_TABLE_NAMES.length;

describe('FR-R6-F04 (US1): SQLite Engine Qualification, Pragmas & Trusted Storage Location', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('verifies runtime SQLite version >= 3.51.3, source_id, compile options, and pragma read-backs', () => {
    const conn = new NodeSqliteConnection({ databasePath: ':memory:' });
    try {
      const meta = conn.inspectRuntimeMetadata();
      expect(compareSemverFloor(meta.sqliteVersion, '3.51.3')).toBe(true);
      expect(meta.sqliteSourceId.length).toBeGreaterThan(20);
      expect(meta.compileOptions.length).toBeGreaterThan(5);

      expect(conn.verifiedPragmas.foreignKeys).toBe(1);
      expect(conn.verifiedPragmas.synchronous).toBe(2);
      expect(conn.verifiedPragmas.trustedSchema).toBe(0);
      expect(conn.verifiedPragmas.tempStore).toBe(2);
      expect(conn.verifiedPragmas.busyTimeoutMs).toBe(250);
    } finally {
      conn.close();
    }
  });

  it('aborts store open if any mandatory pragma read-back fails verification (NFR-001)', () => {
    expect(
      () =>
        new NodeSqliteConnection({
          databasePath: ':memory:',
          pragmaReadbackOverride: { foreignKeys: 0 as unknown as 1 }
        })
    ).toThrow(SqlitePragmaVerificationError);

    expect(
      () =>
        new NodeSqliteConnection({
          databasePath: ':memory:',
          pragmaReadbackOverride: { synchronous: 1 }
        })
    ).toThrow(SqlitePragmaVerificationError);
  });

  it('enforces two-tier SQLite host floor: fails closed below 3.50.4 or without isTransaction, admits risk-accepted 3.50.4 with warning flag, and accepts >= 3.51.3 cleanly (FR-026, SC-013, SC-014)', async () => {
    expect(SQLITE_MIN_RISK_ACCEPTED_HOST_ENGINE_VERSION).toBe('3.50.4');
    expect(SQLITE_MIN_SUPPORTED_ENGINE_VERSION).toBe('3.51.3');
    expect(SQLITE_MIN_UPSTREAM_VSCODE_HOST_VERSION).toBe('1.125.0');

    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-f04-engine-floor-'));
    tempDirs.push(rootDir);

    // 1. Under-floor SQLite version (< 3.50.4, e.g., 3.50.3) fails closed with zero WAL sidecars.
    expect(() => probeHostSqliteEngineSupport({ sqliteVersionOverride: '3.50.3' })).toThrow(
      SqliteUnsupportedEngineError
    );
    const underFloorPath = path.join(rootDir, 'under-floor.db');
    let caughtUnderFloor: unknown;
    try {
      new NodeSqliteConnection({
        databasePath: underFloorPath,
        sqliteVersionOverride: '3.50.3'
      });
    } catch (error) {
      caughtUnderFloor = error;
    }
    expect(caughtUnderFloor).toBeInstanceOf(SqliteUnsupportedEngineError);
    if (caughtUnderFloor instanceof SqliteUnsupportedEngineError) {
      expect(caughtUnderFloor.code).toBe('SQLITE_ENGINE_VERSION_UNSUPPORTED');
      expect(caughtUnderFloor.actualVersion).toBe('3.50.3');
      expect(caughtUnderFloor.minimumVersion).toBe(SQLITE_MIN_RISK_ACCEPTED_HOST_ENGINE_VERSION);
      expect(caughtUnderFloor.missingTransactionApi).toBe(false);
      expect(caughtUnderFloor.message).toContain('3.50.4');
      expect(caughtUnderFloor.message).toContain('3.51.3+');
      expect(caughtUnderFloor.message).not.toMatch(/requires SQLite 3\.51\.3\+.*as bundled in Antigravity IDE 1\.107\.0/);
    }
    const entriesAfterUnderFloor = await fs.readdir(rootDir);
    expect(entriesAfterUnderFloor.some((name) => name.endsWith('-wal') || name.endsWith('-shm'))).toBe(false);

    // 2. Missing DatabaseSync.prototype.isTransaction also fails closed before WAL mutation.
    expect(() => probeHostSqliteEngineSupport({ isTransactionSupportedOverride: false })).toThrow(
      SqliteUnsupportedEngineError
    );
    const noTxApiPath = path.join(rootDir, 'no-tx-api.db');
    let caughtNoTx: unknown;
    try {
      new NodeSqliteConnection({
        databasePath: noTxApiPath,
        isTransactionSupportedOverride: false
      });
    } catch (error) {
      caughtNoTx = error;
    }
    expect(caughtNoTx).toBeInstanceOf(SqliteUnsupportedEngineError);
    if (caughtNoTx instanceof SqliteUnsupportedEngineError) {
      expect(caughtNoTx.code).toBe('SQLITE_ENGINE_VERSION_UNSUPPORTED');
      expect(caughtNoTx.missingTransactionApi).toBe(true);
    }
    const entriesAfterNoTx = await fs.readdir(rootDir);
    expect(entriesAfterNoTx.some((name) => name.endsWith('-wal') || name.endsWith('-shm'))).toBe(false);

    // 3. Risk-accepted host floor (3.50.4, as bundled in Antigravity IDE 1.107.0 / VS Code 1.107.0)
    //    opens cleanly with WAL enabled and signals `belowRecommendedEngineFloor = true`.
    const riskProbe = probeHostSqliteEngineSupport({ sqliteVersionOverride: '3.50.4' });
    expect(riskProbe).toEqual({
      actualVersion: '3.50.4',
      meetsRecommendedFloor: false,
      riskAccepted: true,
      minimumVersion: '3.50.4',
      recommendedVersion: '3.51.3'
    });
    const riskAcceptedPath = path.join(rootDir, 'risk-accepted.db');
    const riskConn = new NodeSqliteConnection({
      databasePath: riskAcceptedPath,
      sqliteVersionOverride: SQLITE_MIN_RISK_ACCEPTED_HOST_ENGINE_VERSION
    });
    try {
      expect(riskConn.verifiedPragmas.journalMode).toBe('wal');
      expect(riskConn.verifiedPragmas.synchronous).toBe(2);
      expect(riskConn.sqliteVersion).toBe('3.50.4');
      expect(riskConn.belowRecommendedEngineFloor).toBe(true);
    } finally {
      riskConn.close();
    }

    // 4. Recommended WAL-reset-fixed floor (3.51.3) opens cleanly with `belowRecommendedEngineFloor = false`.
    const recProbe = probeHostSqliteEngineSupport({ sqliteVersionOverride: SQLITE_MIN_SUPPORTED_ENGINE_VERSION });
    expect(recProbe.meetsRecommendedFloor).toBe(true);
    expect(recProbe.riskAccepted).toBe(false);
    const atFloorPath = path.join(rootDir, 'at-floor.db');
    const okConn = new NodeSqliteConnection({
      databasePath: atFloorPath,
      sqliteVersionOverride: SQLITE_MIN_SUPPORTED_ENGINE_VERSION
    });
    try {
      expect(okConn.verifiedPragmas.journalMode).toBe('wal');
      expect(okConn.verifiedPragmas.synchronous).toBe(2);
      expect(okConn.sqliteVersion).toBe('3.51.3');
      expect(okConn.belowRecommendedEngineFloor).toBe(false);
    } finally {
      okConn.close();
    }
  });

  it('bootstraps every STRICT table and rejects future unsupported schema versions (FR-002, FR-008, NFR-003)', () => {
    const conn = new NodeSqliteConnection({ databasePath: ':memory:' });
    try {
      const result = SchemaBootstrapService.bootstrapAndMigrate(conn, () => 1_700_000_000_000);
      expect(result.schemaVersion).toBe(SQLITE_SCHEMA_CURRENT_VERSION);
      expect(result.strictTableCount).toBe(EXPECTED_STRICT_TABLE_COUNT);
      expect(result.appliedMigrations).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(conn.runForeignKeyCheck()).toEqual([]);

      // Re-running bootstrap is idempotent
      const second = SchemaBootstrapService.bootstrapAndMigrate(conn, () => 1_700_000_001_000);
      expect(second.appliedMigrations).toEqual([]);

      // Simulate future schema version and confirm refusal
      conn.run(`UPDATE schema_meta SET meta_value = '99' WHERE meta_key = 'schema_version'`);
      expect(() => SchemaBootstrapService.bootstrapAndMigrate(conn)).toThrow(
        /UNSUPPORTED_FUTURE_SCHEMA_VERSION/
      );
    } finally {
      conn.close();
    }
  });

  it('rejects untrusted sources, path traversal segments, and network filesystems for WAL mode (FR-004, SC-007)', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-f04-loc-'));
    tempDirs.push(rootDir);

    const webviewRefusal = await resolveTrustedSqliteLocation({
      trustedRootDir: rootDir,
      relativeSegments: ['state'],
      sourceKind: 'webview_untrusted'
    });
    expect(webviewRefusal.status).toBe('refused');
    if (webviewRefusal.status === 'refused') {
      expect(webviewRefusal.reason).toBe('untrusted_source');
    }

    const traversalRefusal = await resolveTrustedSqliteLocation({
      trustedRootDir: rootDir,
      relativeSegments: ['state', '..', 'escape'],
      sourceKind: 'host_storage_uri'
    });
    expect(traversalRefusal.status).toBe('refused');
    if (traversalRefusal.status === 'refused') {
      expect(traversalRefusal.reason).toBe('escapes_trusted_root');
    }

    const removedCliRefusal = await resolveTrustedSqliteLocation({
      trustedRootDir: rootDir,
      relativeSegments: ['state'],
      sourceKind: 'cli_state_dir' as never
    });
    expect(removedCliRefusal.status).toBe('refused');
    if (removedCliRefusal.status === 'refused') {
      expect(removedCliRefusal.reason).toBe('untrusted_source');
    }

    for (const fsKind of ['nfs', 'smb', 'cifs', 'afp', 'webdav', 'fuse.sshfs']) {
      expect(isNetworkFilesystem(fsKind)).toBe(true);
      const netRefusal = await resolveTrustedSqliteLocation({
        trustedRootDir: rootDir,
        relativeSegments: ['state'],
        sourceKind: 'host_global_storage_uri',
        filesystemType: fsKind,
        requestedJournalMode: 'wal'
      });
      expect(netRefusal.status).toBe('refused');
      if (netRefusal.status === 'refused') {
        expect(netRefusal.reason).toBe('network_share_wal_unsupported');
      }
    }
  });

  it('resolves a trusted local directory with 0700 dir and 0600 file permissions and opens in WAL mode (FR-004)', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-f04-wal-'));
    tempDirs.push(rootDir);

    const resolved = await resolveTrustedSqliteLocation({
      trustedRootDir: rootDir,
      relativeSegments: ['sqlite-store'],
      databaseFileName: 'application.db',
      sourceKind: 'host_storage_uri',
      filesystemType: 'apfs',
      requestedJournalMode: 'wal'
    });

    expect(resolved.status).toBe('resolved');
    if (resolved.status !== 'resolved') return;

    const dirStat = await fs.stat(resolved.anchorDirectory);
    const fileStat = await fs.stat(resolved.databasePath);
    if (process.platform !== 'win32') {
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    const conn = new NodeSqliteConnection({
      databasePath: resolved.databasePath,
      journalMode: 'wal'
    });
    const pool = new BoundedReadConnectionPool(resolved.databasePath, 2);
    try {
      expect(conn.verifiedPragmas.journalMode).toBe('wal');
      expect(conn.verifiedPragmas.synchronous).toBe(2);
      SchemaBootstrapService.bootstrapAndMigrate(conn);

      // Verify read-only connection pool enforces query_only = 1 and max 2 leases
      pool.withReadConnection(conn, (readConn) => {
        expect(readConn.verifiedPragmas.queryOnly).toBe(1);
        expect(() =>
          readConn.run(
            `INSERT INTO schema_meta (meta_key, meta_value, updated_at_ms) VALUES ('illegal', '1', 1)`
          )
        ).toThrow();
      });
    } finally {
      pool.closeAll();
      conn.close();
    }
  });

  it('runs the EngineQualificationService and verifies all qualification gates', () => {
    const report = EngineQualificationService.runQualificationSuite({
      warmupSamples: 20,
      measuredSamples: 200
    });
    expect(report.qualificationPassed).toBe(true);
    expect(report.meetsMinimumVersionFloor).toBe(true);
    expect(report.strictSchemaTableCount).toBe(EXPECTED_STRICT_TABLE_COUNT);
    expect(report.foreignKeyCheckViolations).toBe(0);
  });

  it('FR-R7-18 N12: leaves PRAGMA fullfsync unset (0) alongside journal_mode=wal and synchronous=FULL (2)', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-n12-fullfsync-'));
    tempDirs.push(rootDir);

    const resolved = await resolveTrustedSqliteLocation({
      trustedRootDir: rootDir,
      relativeSegments: ['sqlite-store'],
      databaseFileName: 'schegent-state.db',
      sourceKind: 'host_global_storage_uri',
      filesystemType: 'apfs',
      requestedJournalMode: 'wal'
    });
    expect(resolved.status).toBe('resolved');
    if (resolved.status !== 'resolved') return;

    const conn = new NodeSqliteConnection({
      databasePath: resolved.databasePath,
      journalMode: 'wal'
    });
    try {
      expect(conn.verifiedPragmas.journalMode).toBe('wal');
      expect(conn.verifiedPragmas.synchronous).toBe(2);
      expect(Number(conn.scalar('PRAGMA fullfsync'))).toBe(0);
    } finally {
      conn.close();
    }
  });

  it('FR-R7-18 N12: state census truthfully classifies window-primacy-and-locks on .schegent/ownership/ and passthrough Memento keys', () => {
    const validation = validateStructuredStateCensus(STRUCTURED_STATE_CENSUS);
    expect(validation.valid).toBe(true);
    expect(validation.unclassifiedExecutionAffectingSurfaces).toEqual([]);

    const primacy = STRUCTURED_STATE_CENSUS.find((entry) => entry.surfaceId === 'window-primacy-and-locks');
    expect(primacy).toBeDefined();
    expect(primacy?.classification).toBe('filesystem-ownership-fence');
    expect(primacy?.migrationStage).toBe('external-retained');
    expect(primacy?.targetTables).toEqual([]);
    expect(primacy?.rationale).toContain('.schegent/ownership/');
    expect(primacy?.rationale).toContain('PASSTHROUGH_OWNERSHIP_KEYS');
    expect(primacy?.rationale).toContain('AtomicTransactionUnitsService');
  });

  it('Round 10 M111: caches compiled statements up to bound, skips PRAGMA/DDL, and clears on schema change and close', () => {
    const conn = new NodeSqliteConnection({ databasePath: ':memory:', journalMode: 'memory' });
    try {
      conn.exec(`CREATE TABLE m111_items (id INTEGER PRIMARY KEY, val TEXT NOT NULL)`);
      expect(conn.statementCacheSize).toBe(0);

      const prepareSpy = vi.spyOn(conn.db, 'prepare');
      conn.run(`INSERT INTO m111_items (id, val) VALUES (?, ?)`, 1, 'a');
      conn.run(`INSERT INTO m111_items (id, val) VALUES (?, ?)`, 2, 'b');
      conn.get(`SELECT val FROM m111_items WHERE id = ?`, 1);
      conn.get(`SELECT val FROM m111_items WHERE id = ?`, 2);
      conn.scalar(`SELECT COUNT(*) FROM m111_items`);
      conn.scalar(`SELECT COUNT(*) FROM m111_items`);

      // 3 distinct SQL statements prepared once each despite 6 executions.
      expect(prepareSpy).toHaveBeenCalledTimes(3);
      expect(conn.statementCacheSize).toBe(3);

      // PRAGMA statements are never cached.
      conn.scalar(`PRAGMA user_version`);
      expect(conn.statementCacheSize).toBe(3);

      // Schema-changing DDL clears the cache; BEGIN/COMMIT does not.
      conn.exec('BEGIN IMMEDIATE');
      conn.exec('COMMIT');
      expect(conn.statementCacheSize).toBe(3);
      conn.exec(`ALTER TABLE m111_items ADD COLUMN note TEXT`);
      expect(conn.statementCacheSize).toBe(0);

      // Bounded LRU cap stays <= 128 across 200 distinct statements.
      for (let i = 0; i < 200; i += 1) {
        conn.scalar(`SELECT ${i} AS n`);
      }
      expect(conn.statementCacheSize).toBeLessThanOrEqual(128);

      conn.close();
      expect(conn.statementCacheSize).toBe(0);
    } finally {
      conn.close();
    }
  });
});
