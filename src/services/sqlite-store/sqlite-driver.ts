/**
 * FR-R6-F04 (F04-A) — SQLite driver wrapper (`node:sqlite` `DatabaseSync`),
 * pragma profile enforcement with mandatory read-back verification, and bounded
 * read-only connection pool (`maxReadConnections = 2`, `query_only = ON`).
 *
 * Zero `vscode` imports (docs/hard-rules.md rule 13).
 * Zero raw `node:fs` write primitives (docs/hard-rules.md rule 69).
 */

import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import {
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_MAX_READ_CONNECTIONS,
  SQLITE_MIN_RISK_ACCEPTED_HOST_ENGINE_VERSION,
  SQLITE_MIN_SUPPORTED_ENGINE_VERSION,
  SQLITE_MIN_UPSTREAM_VSCODE_HOST_VERSION,
  SQLITE_WAL_PASSIVE_CHECKPOINT_PAGES,
  compareSemverFloor,
  type VerifiedPragmaState
} from '../../contracts/sqlite-store/schema-types';

export interface SqliteEngineProbeOptions {
  /** Optional test hook to simulate a host SQLite version (`FR-026` / `BUG-002`). */
  readonly sqliteVersionOverride?: string | undefined;
  /** Optional test hook to simulate a host `node:sqlite` build lacking `db.isTransaction` (`FR-026` / `BUG-002`). */
  readonly isTransactionSupportedOverride?: boolean | undefined;
}

export interface SqliteHostEngineSupportProbe {
  readonly actualVersion: string;
  readonly meetsRecommendedFloor: boolean;
  readonly riskAccepted: boolean;
  readonly minimumVersion: string;
  readonly recommendedVersion: string;
}

export interface SqliteOpenOptions extends SqliteEngineProbeOptions {
  readonly databasePath: string;
  readonly journalMode?: 'wal' | 'delete' | 'memory' | undefined;
  readonly busyTimeoutMs?: number | undefined;
  readonly readOnly?: boolean | undefined;
  /** Optional test hook to simulate pragma read-back mismatch. */
  readonly pragmaReadbackOverride?: Partial<VerifiedPragmaState> | undefined;
}

export interface SqliteRuntimeMetadata {
  readonly sqliteVersion: string;
  readonly sqliteSourceId: string;
  readonly compileOptions: readonly string[];
}

export class SqliteUnsupportedEngineError extends Error {
  public readonly code = 'SQLITE_ENGINE_VERSION_UNSUPPORTED' as const;
  public readonly actualVersion: string;
  public readonly minimumVersion: string;
  public readonly missingTransactionApi: boolean;

  public constructor(
    actualVersion: string,
    minimumVersion: string = SQLITE_MIN_RISK_ACCEPTED_HOST_ENGINE_VERSION,
    missingTransactionApi = false
  ) {
    const detail = missingTransactionApi
      ? `bundled node:sqlite is missing DatabaseSync.prototype.isTransaction (SQLite ${actualVersion}; requires Node >= 22.21.1 / 24.15.0 and SQLite >= ${minimumVersion})`
      : `bundled SQLite ${actualVersion} is below the minimum supported host floor ${minimumVersion} (${SQLITE_MIN_SUPPORTED_ENGINE_VERSION}+ recommended for the WAL-reset fix)`;
    super(
      `SQLite runtime floor check failed: ${detail}. Use a compatible host bundling SQLite >= ${minimumVersion} (such as Antigravity IDE 1.107.0 or VS Code 1.107.0+; VS Code ${SQLITE_MIN_UPSTREAM_VSCODE_HOST_VERSION}+ recommended for SQLite ${SQLITE_MIN_SUPPORTED_ENGINE_VERSION}+).`
    );
    this.name = 'SqliteUnsupportedEngineError';
    this.actualVersion = actualVersion;
    this.minimumVersion = minimumVersion;
    this.missingTransactionApi = missingTransactionApi;
  }
}

function evaluateSqliteEngineSupport(
  actualVersion: string,
  hasTransactionApi: boolean
): SqliteHostEngineSupportProbe {
  if (!compareSemverFloor(actualVersion, SQLITE_MIN_RISK_ACCEPTED_HOST_ENGINE_VERSION) || !hasTransactionApi) {
    throw new SqliteUnsupportedEngineError(
      actualVersion,
      SQLITE_MIN_RISK_ACCEPTED_HOST_ENGINE_VERSION,
      !hasTransactionApi
    );
  }
  const meetsRecommendedFloor = compareSemverFloor(actualVersion, SQLITE_MIN_SUPPORTED_ENGINE_VERSION);
  return {
    actualVersion,
    meetsRecommendedFloor,
    riskAccepted: !meetsRecommendedFloor,
    minimumVersion: SQLITE_MIN_RISK_ACCEPTED_HOST_ENGINE_VERSION,
    recommendedVersion: SQLITE_MIN_SUPPORTED_ENGINE_VERSION
  };
}

/**
 * FR-026 (BUG-002) — ephemeral `:memory:` probe verifying that the host's bundled `node:sqlite`
 * meets the minimum host floor (`SQLITE_MIN_RISK_ACCEPTED_HOST_ENGINE_VERSION`, `'3.50.4'`) and
 * exposes `DatabaseSync.prototype.isTransaction`, before any file-backed SQLite read or legacy
 * relocation runs.
 */
export function probeHostSqliteEngineSupport(
  options?: SqliteEngineProbeOptions
): SqliteHostEngineSupportProbe {
  const db = new DatabaseSync(':memory:', { open: true });
  try {
    const row = db.prepare('SELECT sqlite_version() AS version').get() as { readonly version?: unknown } | undefined;
    const actualVersion = options?.sqliteVersionOverride ?? String(row?.version ?? '');
    const hasTransactionApi =
      options?.isTransactionSupportedOverride ?? typeof db.isTransaction === 'boolean';
    return evaluateSqliteEngineSupport(actualVersion, hasTransactionApi);
  } finally {
    db.close();
  }
}

export class SqlitePragmaVerificationError extends Error {
  public readonly code = 'PRAGMA_VERIFICATION_FAILED' as const;
  public readonly pragmaName: string;
  public readonly expected: string | number;
  public readonly actual: string | number | undefined;

  public constructor(pragmaName: string, expected: string | number, actual: string | number | undefined) {
    super(
      `SQLite pragma verification failed for ${pragmaName}: expected ${String(expected)}, got ${String(actual)}`
    );
    this.name = 'SqlitePragmaVerificationError';
    this.pragmaName = pragmaName;
    this.expected = expected;
    this.actual = actual;
  }
}

export const SQLITE_STATEMENT_CACHE_MAX = 128;

const UNCACHEABLE_SQL_PREFIX = /^\s*(?:PRAGMA|ATTACH|DETACH|VACUUM|CREATE|DROP|ALTER|REINDEX|EXPLAIN)\b/i;
const NON_SCHEMA_PRAGMA_SQL = /^\s*PRAGMA\s+(?:busy_timeout|defer_foreign_keys)\b[^;]*;?\s*$/i;
const SCHEMA_MUTATING_SQL = /\b(?:CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM|PRAGMA|REINDEX)\b/i;

export class NodeSqliteConnection {
  public readonly db: DatabaseSync;
  public readonly databasePath: string;
  public readonly isReadOnly: boolean;
  public readonly sqliteVersion: string;
  public readonly belowRecommendedEngineFloor: boolean;
  private readonly stmtCache = new Map<string, StatementSync>();
  public readonly verifiedPragmas: VerifiedPragmaState;
  private closed = false;

  public constructor(options: SqliteOpenOptions) {
    this.databasePath = options.databasePath;
    this.isReadOnly = options.readOnly === true;
    const isMemory = options.databasePath === ':memory:';
    const requestedJournalMode = isMemory ? 'memory' : (options.journalMode ?? 'wal');
    const rawBusyTimeout = options.busyTimeoutMs ?? SQLITE_BUSY_TIMEOUT_MS;
    const busyTimeoutMs =
      Number.isFinite(rawBusyTimeout) ? Math.max(0, Math.floor(rawBusyTimeout)) : SQLITE_BUSY_TIMEOUT_MS;

    this.db = new DatabaseSync(options.databasePath, {
      open: true,
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
      readOnly: this.isReadOnly
    });

    try {
      const actualVersion =
        options.sqliteVersionOverride ?? String(this.scalar('SELECT sqlite_version()') ?? '');
      const hasTransactionApi =
        options.isTransactionSupportedOverride ?? typeof this.db.isTransaction === 'boolean';
      const support = evaluateSqliteEngineSupport(actualVersion, hasTransactionApi);
      this.sqliteVersion = support.actualVersion;
      this.belowRecommendedEngineFloor = support.riskAccepted;

      this.db.exec('PRAGMA foreign_keys = ON');
      this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      this.db.exec('PRAGMA trusted_schema = OFF');
      this.db.exec('PRAGMA temp_store = MEMORY');

      if (!this.isReadOnly) {
        this.db.exec(`PRAGMA journal_mode = ${requestedJournalMode.toUpperCase()}`);
        this.db.exec('PRAGMA synchronous = FULL');
        if (requestedJournalMode === 'wal') this.db.exec(`PRAGMA wal_autocheckpoint = ${SQLITE_WAL_PASSIVE_CHECKPOINT_PAGES}`);
      } else {
        this.db.exec('PRAGMA query_only = ON');
      }

      this.verifiedPragmas = this.verifyPragmas(
        requestedJournalMode,
        busyTimeoutMs,
        options.pragmaReadbackOverride
      );
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private verifyPragmas(
    expectedJournalMode: 'wal' | 'delete' | 'memory',
    expectedBusyTimeoutMs: number,
    override?: Partial<VerifiedPragmaState>
  ): VerifiedPragmaState {
    const rawJournal = String(this.scalar('PRAGMA journal_mode') ?? '').toLowerCase();
    const rawSync = Number(this.scalar('PRAGMA synchronous') ?? -1);
    const rawFk = Number(this.scalar('PRAGMA foreign_keys') ?? 0);
    const rawTimeout = Number(this.scalar('PRAGMA busy_timeout') ?? -1);
    const rawTrusted = Number(this.scalar('PRAGMA trusted_schema') ?? 1);
    const rawTempStore = Number(this.scalar('PRAGMA temp_store') ?? 0);
    const rawQueryOnly = Number(this.scalar('PRAGMA query_only') ?? 0);

    const journalMode = (override?.journalMode ?? rawJournal) as 'wal' | 'memory' | 'delete';
    const synchronous: number = override?.synchronous ?? rawSync;
    const foreignKeys: number = override?.foreignKeys ?? rawFk;
    const busyTimeoutMs: number = override?.busyTimeoutMs ?? rawTimeout;
    const trustedSchema: number = override?.trustedSchema ?? rawTrusted;
    const tempStore: number = override?.tempStore ?? rawTempStore;
    const queryOnly: number = override?.queryOnly ?? rawQueryOnly;

    if (!this.isReadOnly && journalMode !== expectedJournalMode) {
      throw new SqlitePragmaVerificationError('journal_mode', expectedJournalMode, journalMode);
    }
    if (!this.isReadOnly && synchronous !== 2) {
      throw new SqlitePragmaVerificationError('synchronous', 2, synchronous);
    }
    if (foreignKeys !== 1) {
      throw new SqlitePragmaVerificationError('foreign_keys', 1, foreignKeys);
    }
    if (busyTimeoutMs !== expectedBusyTimeoutMs) {
      throw new SqlitePragmaVerificationError('busy_timeout', expectedBusyTimeoutMs, busyTimeoutMs);
    }
    if (trustedSchema !== 0) {
      throw new SqlitePragmaVerificationError('trusted_schema', 0, trustedSchema);
    }
    if (tempStore !== 2) {
      throw new SqlitePragmaVerificationError('temp_store', 2, tempStore);
    }
    const expectedQueryOnly = this.isReadOnly ? 1 : 0;
    if (queryOnly !== expectedQueryOnly) {
      throw new SqlitePragmaVerificationError('query_only', expectedQueryOnly, queryOnly);
    }

    return {
      journalMode,
      synchronous,
      foreignKeys: 1,
      busyTimeoutMs,
      trustedSchema: 0,
      tempStore,
      queryOnly: expectedQueryOnly
    };
  }

  private prepareCached(sql: string): StatementSync {
    if (UNCACHEABLE_SQL_PREFIX.test(sql)) {
      return this.db.prepare(sql);
    }
    const existing = this.stmtCache.get(sql);
    if (existing !== undefined) {
      // Refresh LRU recency.
      this.stmtCache.delete(sql);
      this.stmtCache.set(sql, existing);
      return existing;
    }
    const stmt = this.db.prepare(sql);
    if (this.stmtCache.size >= SQLITE_STATEMENT_CACHE_MAX) {
      const oldestKey = this.stmtCache.keys().next().value;
      if (oldestKey !== undefined) this.stmtCache.delete(oldestKey);
    }
    this.stmtCache.set(sql, stmt);
    return stmt;
  }

  public get statementCacheSize(): number {
    return this.stmtCache.size;
  }

  public clearStatementCache(): void {
    this.stmtCache.clear();
  }

  public scalar<T = unknown>(sql: string, ...params: SQLInputValue[]): T | undefined {
    const row = this.prepareCached(sql).get(...params) as Record<string, T> | undefined;
    if (!row) return undefined;
    const keys = Object.keys(row);
    return keys.length > 0 ? row[keys[0]!] : undefined;
  }

  public get<T = Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.prepareCached(sql).get(...params) as T | undefined;
  }

  public all<T = Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.prepareCached(sql).all(...params) as T[];
  }

  public run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number | bigint } {
    const res = this.prepareCached(sql).run(...params);
    return {
      changes: Number(res.changes),
      lastInsertRowid: res.lastInsertRowid
    };
  }

  public exec(sql: string): void {
    if (SCHEMA_MUTATING_SQL.test(sql) && !NON_SCHEMA_PRAGMA_SQL.test(sql)) {
      this.stmtCache.clear();
    }
    this.db.exec(sql);
  }

  public inspectRuntimeMetadata(): SqliteRuntimeMetadata {
    const sqliteVersion = String(this.scalar('SELECT sqlite_version()') ?? '');
    const sqliteSourceId = String(this.scalar('SELECT sqlite_source_id()') ?? '');
    const compileRows = this.all<{ compile_option: string }>('PRAGMA compile_options');
    return {
      sqliteVersion,
      sqliteSourceId,
      compileOptions: compileRows.map((r) => r.compile_option)
    };
  }

  public runQuickCheck(): readonly string[] {
    const rows = this.all<{ quick_check: string }>('PRAGMA quick_check');
    return rows.map((r) => r.quick_check);
  }

  public runForeignKeyCheck(): ReadonlyArray<Record<string, unknown>> {
    return this.all<Record<string, unknown>>('PRAGMA foreign_key_check');
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stmtCache.clear();
    this.db.close();
  }

  public isClosed(): boolean {
    return this.closed;
  }

  public isInTransaction(): boolean {
    return !this.closed && this.db.isTransaction;
  }
}

export class BoundedReadConnectionPool {
  private readonly databasePath: string;
  private readonly maxConnections: number;
  private readonly connections: Array<NodeSqliteConnection | undefined> = [];
  private activeLeases = 0;

  public constructor(databasePath: string, maxConnections: number = SQLITE_MAX_READ_CONNECTIONS) {
    if (maxConnections < 1 || maxConnections > SQLITE_MAX_READ_CONNECTIONS) {
      throw new Error(`Read connection pool maxConnections must be between 1 and ${SQLITE_MAX_READ_CONNECTIONS}`);
    }
    this.databasePath = databasePath;
    this.maxConnections = maxConnections;
  }

  public getActiveLeaseCount(): number {
    return this.activeLeases;
  }

  public getConnectionCount(): number {
    return this.connections.length;
  }

  /**
   * Executes a synchronous bounded read callback without holding any cursor
   * across async I/O or IPC boundaries (FR-006).
   */
  public withReadConnection<T>(
    fallbackWriterConn: NodeSqliteConnection,
    fn: (conn: NodeSqliteConnection) => T
  ): T {
    if (this.activeLeases >= this.maxConnections) {
      throw new Error(`READ_POOL_EXHAUSTED: active read leases reached cap (${this.maxConnections})`);
    }
    this.activeLeases += 1;
    try {
      if (this.databasePath === ':memory:') {
        return fn(fallbackWriterConn);
      }
      let conn: NodeSqliteConnection | undefined = this.connections[this.activeLeases - 1];
      if (!conn || conn.isClosed()) {
        conn = new NodeSqliteConnection({
          databasePath: this.databasePath,
          readOnly: true
        });
        this.connections[this.activeLeases - 1] = conn;
      }
      return fn(conn);
    } finally {
      this.activeLeases -= 1;
    }
  }

  public closeAll(): void {
    for (const conn of this.connections) {
      conn?.close();
    }
    this.connections.length = 0;
  }
}
