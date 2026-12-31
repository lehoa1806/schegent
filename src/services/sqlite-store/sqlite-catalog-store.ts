/**
 * FR-R6-F04 (F04-C, FR-021, FR-022, SC-011) & FR-R6-F05 (FR-013) — SQLite-backed
 * `CatalogFsPort` implementation and one-time legacy `.schegent/catalog/` import.
 *
 * - Persists canonical catalog manifest and write-once version records in SQLite
 *   (`operational_kv_documents` namespace `catalog-fs:<scopeId>`) while atomically
 *   maintaining relational `definitions`, `definition_versions`, `catalog_heads`,
 *   and `catalog_revisions` rows inside the same `BEGIN IMMEDIATE` transaction.
 *   Note (Round 10 L192): `definition_versions` intentionally retains every version
 *   payload append-only (referenced by `catalog_heads` and `frozen_closures` FKs
 *   without `ON DELETE CASCADE`) while pruned records are deleted from
 *   `operational_kv_documents`.
 * - Imports pre-cutover `.schegent/catalog/` records once on first trusted-primary
 *   cutover without modifying or deleting the legacy directory (preserving it for F05).
 *   Any read, listing, or JSON-parse failure during import aborts without writing so
 *   activation falls back and retries (Round 10 M112).
 * - Fences post-cutover legacy `.schegent/catalog/` filesystem writes (`not-writable`
 *   in non-primary windows once SQLite authority is active).
 *
 * Zero `vscode` imports (docs/hard-rules.md rule 13).
 * Zero raw `node:fs` write primitives (docs/hard-rules.md rule 69).
 */

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CatalogFsPort,
  FsReadOutcome,
  FsRemoveOutcome,
  FsWriteIfAbsentOutcome,
  FsWriteOutcome,
  StoreSegments,
  StoreWritability
} from '../../catalog/ports';
import type { CatalogManifest } from '../../contracts/catalog-store';
import {
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_SCHEMA_CURRENT_VERSION
} from '../../contracts/sqlite-store/schema-types';
import type { CatalogLayer } from '../../contracts/sqlite-store/state-census';
import { parseStrictSchemaMetaVersion } from '../../lib/operational-value-helpers';
import {
  openZeroMutationReadOnlySqliteSync,
  toImmutableSqliteUri,
  verifyRegularDbAndSidecarsSync,
  withZeroMutationReadOnlySqlite
} from '../../lib/sqlite-readonly-inspect';
import { NodeSqliteConnection } from './sqlite-driver';

/** Minimal SQLite store host surface consumed by `SqliteCatalogFsAdapter` (avoids cycle with `./index`). */
export interface SqliteCatalogStoreHost {
  readonly writerConnection: NodeSqliteConnection;
}
type SqliteApplicationStore = SqliteCatalogStoreHost;

function namespaceOf(scopeId: string): string {
  return `catalog-fs:${scopeId}`;
}

function keyOf(segments: StoreSegments): string | null {
  if (segments.length === 0) return '';
  for (const seg of segments) {
    if (
      typeof seg !== 'string' ||
      seg.length === 0 ||
      seg === '.' ||
      seg === '..' ||
      seg.includes('/') ||
      seg.includes('\\')
    ) {
      return null;
    }
  }
  return segments.join('/');
}

function parseLayerSegment(dirSegment: string): CatalogLayer | null {
  if (dirSegment === 'phases') return 'phase';
  if (dirSegment === 'pipelines') return 'pipeline';
  if (dirSegment === 'workflows') return 'workflow';
  return null;
}

function parseVersionNumber(fileName: string): number | null {
  const m = /^v(\d+)\.json$/.exec(fileName);
  if (!m) return null;
  const num = Number(m[1]);
  return Number.isSafeInteger(num) && num >= 1 ? num : null;
}

function syncRelationalCatalogRowInTx(
  conn: NodeSqliteConnection,
  scopeId: string,
  relKey: string,
  contents: string,
  nowMs: number
): void {
  const parts = relKey.split('/');
  if (parts.length === 3) {
    const layer = parseLayerSegment(parts[0]!);
    const slug = parts[1]!;
    const versionNo = parseVersionNumber(parts[2]!);
    if (layer !== null && slug.length > 0 && versionNo !== null) {
      const definitionId = `${scopeId}:${layer}:${slug}`;
      const versionId = `${definitionId}:v${versionNo}`;
      const digestSha256 = createHash('sha256').update(contents, 'utf8').digest('hex');
      let displayName = slug;
      try {
        const parsed = JSON.parse(contents) as { body?: { name?: unknown; id?: unknown } };
        if (typeof parsed.body?.name === 'string' && parsed.body.name.trim().length > 0) {
          displayName = parsed.body.name.trim();
        }
      } catch {
        // Keep slug fallback if body is opaque.
      }
      conn.run(
        `INSERT INTO definitions (definition_id, scope, layer, slug, display_name, created_at_ms)
         VALUES (?, 'workspace', ?, ?, ?, ?)
         ON CONFLICT(scope, layer, slug) DO UPDATE SET display_name = excluded.display_name`,
        definitionId,
        layer,
        slug,
        displayName,
        nowMs
      );
      const actualDef = conn.get<{ definition_id: string }>(
        `SELECT definition_id FROM definitions WHERE scope = 'workspace' AND layer = ? AND slug = ?`,
        layer,
        slug
      );
      const effectiveDefId = actualDef?.definition_id ?? definitionId;
      conn.run(
        `INSERT INTO definition_versions (
          definition_version_id, definition_id, version_number, status, canonical_yaml, digest_sha256, schema_version, created_at_ms
        ) VALUES (?, ?, ?, 'draft', ?, ?, 1, ?)
        ON CONFLICT(definition_id, version_number) DO NOTHING`,
        versionId,
        effectiveDefId,
        versionNo,
        contents,
        digestSha256,
        nowMs
      );
    }
    return;
  }

  if (relKey === 'manifest.json') {
    let manifest: Partial<CatalogManifest>;
    try {
      manifest = JSON.parse(contents) as Partial<CatalogManifest>;
    } catch {
      return;
    }
    if (!Array.isArray(manifest.entries)) return;

    interface SyncManifestEntry {
      readonly kind?: unknown;
      readonly id?: unknown;
      readonly activeVersionId?: unknown;
      readonly draftVersionId?: unknown;
      readonly activeVersion?: unknown;
      readonly draftVersion?: unknown;
    }

    for (const rawEntry of manifest.entries as readonly unknown[]) {
      if (!rawEntry || typeof rawEntry !== 'object') continue;
      const entry = rawEntry as SyncManifestEntry;
      const layer: CatalogLayer | null =
        entry.kind === 'phase' || entry.kind === 'pipeline' || entry.kind === 'workflow'
          ? entry.kind
          : null;
      if (!layer || typeof entry.id !== 'string' || entry.id.length === 0) continue;

      const actualDef = conn.get<{ definition_id: string }>(
        `SELECT definition_id FROM definitions WHERE scope = 'workspace' AND layer = ? AND slug = ?`,
        layer,
        entry.id
      );
      if (!actualDef) continue;

      const findVersionRowId = (verStr: unknown): string | null => {
        if (typeof verStr !== 'string') return null;
        const m = /^v(\d+)$/.exec(verStr);
        if (!m) return null;
        const vNum = Number(m[1]);
        const row = conn.get<{ definition_version_id: string }>(
          `SELECT definition_version_id FROM definition_versions WHERE definition_id = ? AND version_number = ?`,
          actualDef.definition_id,
          vNum
        );
        return row?.definition_version_id ?? null;
      };

      const pubRowId = findVersionRowId(entry.activeVersionId ?? entry.activeVersion);
      const draftRowId = findVersionRowId(entry.draftVersionId ?? entry.draftVersion);
      if (pubRowId !== null) {
        conn.run(
          `UPDATE definition_versions SET status = 'published' WHERE definition_version_id = ?`,
          pubRowId
        );
      }

      conn.run(
        `INSERT INTO catalog_heads (
          definition_id, published_version_id, draft_version_id, revision, updated_at_ms
        ) VALUES (?, ?, ?, 1, ?)
        ON CONFLICT(definition_id) DO UPDATE SET
          published_version_id = excluded.published_version_id,
          draft_version_id = excluded.draft_version_id,
          revision = catalog_heads.revision + 1,
          updated_at_ms = excluded.updated_at_ms`,
        actualDef.definition_id,
        pubRowId,
        draftRowId,
        nowMs
      );
    }

    conn.run(
      `INSERT INTO catalog_revisions (scope, revision, updated_at_ms)
       VALUES ('workspace', 1, ?)
       ON CONFLICT(scope) DO UPDATE SET
         revision = catalog_revisions.revision + 1,
         updated_at_ms = excluded.updated_at_ms`,
      nowMs
    );
    conn.run(
      `INSERT INTO catalog_revisions (scope, revision, updated_at_ms)
       VALUES ('combined', 1, ?)
       ON CONFLICT(scope) DO UPDATE SET
         revision = catalog_revisions.revision + 1,
         updated_at_ms = excluded.updated_at_ms`,
      nowMs
    );
  }
}

export class LegacyCatalogImportError extends Error {
  public readonly code = 'legacy-catalog-import-failed' as const;

  public constructor(
    public readonly reason:
      | 'manifest-read-failed'
      | 'manifest-invalid-json'
      | 'directory-list-failed'
      | 'version-read-failed'
      | 'version-invalid-json',
    public readonly errno: string,
    detail: string
  ) {
    super(`Legacy catalog import refused (${reason}, ${errno}): ${detail}`);
    this.name = 'LegacyCatalogImportError';
  }
}

function sqliteWriteErrno(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  const code =
    typeof error === 'object' && error !== null && 'errcode' in error
      ? Number((error as { errcode?: unknown }).errcode)
      : NaN;
  if (
    code === 5 ||
    code === 6 ||
    /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(msg)
  ) {
    return 'EBUSY';
  }
  return 'EIO';
}

function kindDirForCatalogKind(kind: unknown): 'phases' | 'pipelines' | 'workflows' | null {
  if (kind === 'phase') return 'phases';
  if (kind === 'pipeline') return 'pipelines';
  if (kind === 'workflow') return 'workflows';
  return null;
}

async function listLegacyDirStrict(
  legacyFs: CatalogFsPort,
  segments: StoreSegments
): Promise<readonly string[]> {
  if (typeof legacyFs.listDirectoryResult === 'function') {
    const res = await legacyFs.listDirectoryResult(segments);
    if (res.outcome === 'absent') return [];
    if (res.outcome === 'failed') {
      throw new LegacyCatalogImportError(
        'directory-list-failed',
        res.errno,
        `failed to list ${segments.join('/')}`
      );
    }
    return res.entries;
  }
  return await legacyFs.listDirectory(segments);
}

export async function importLegacyCatalogIntoSqlite(
  store: SqliteApplicationStore,
  scopeId: string,
  legacyFs: CatalogFsPort,
  nowMs: () => number = () => Date.now(),
  shouldCommit?: () => boolean
): Promise<{ readonly importedFiles: number; readonly alreadyInitialized: boolean }> {
  if (shouldCommit?.() === false || store.writerConnection.isClosed()) {
    return { importedFiles: 0, alreadyInitialized: false };
  }
  const ns = namespaceOf(scopeId);
  const conn = store.writerConnection;
  const existingCount = Number(
    conn.scalar(
      `SELECT COUNT(*) FROM operational_kv_documents WHERE doc_namespace = ?`,
      ns
    ) ?? 0
  );
  if (existingCount > 0) {
    return { importedFiles: 0, alreadyInitialized: true };
  }

  const collected: Array<{ readonly relKey: string; readonly contents: string }> = [];
  const collectedKeys = new Set<string>();
  const manifestRead = await legacyFs.readFile(['manifest.json']);
  if (shouldCommit?.() === false || conn.isClosed()) {
    return { importedFiles: 0, alreadyInitialized: false };
  }
  if (manifestRead.outcome === 'failed') {
    throw new LegacyCatalogImportError(
      'manifest-read-failed',
      manifestRead.errno,
      'unable to read legacy manifest.json'
    );
  }
  if (manifestRead.outcome === 'read') {
    let parsedManifest: unknown;
    try {
      parsedManifest = JSON.parse(manifestRead.contents);
    } catch {
      throw new LegacyCatalogImportError(
        'manifest-invalid-json',
        'EINVAL',
        'legacy manifest.json is not valid JSON'
      );
    }
    if (
      parsedManifest === null ||
      typeof parsedManifest !== 'object' ||
      Array.isArray(parsedManifest)
    ) {
      throw new LegacyCatalogImportError(
        'manifest-invalid-json',
        'EINVAL',
        'legacy manifest.json must be a JSON object'
      );
    }

    const collectVersionFile = async (
      kindDir: 'phases' | 'pipelines' | 'workflows',
      id: string,
      file: string
    ): Promise<void> => {
      const relKey = `${kindDir}/${id}/${file}`;
      if (collectedKeys.has(relKey)) return;
      const verRead = await legacyFs.readFile([kindDir, id, file]);
      if (verRead.outcome === 'failed') {
        throw new LegacyCatalogImportError(
          'version-read-failed',
          verRead.errno,
          `unable to read ${relKey}`
        );
      }
      if (verRead.outcome === 'absent') {
        return;
      }
      if (file.endsWith('.json')) {
        try {
          JSON.parse(verRead.contents);
        } catch {
          throw new LegacyCatalogImportError(
            'version-invalid-json',
            'EINVAL',
            `legacy version file ${relKey} is not valid JSON`
          );
        }
      }
      collectedKeys.add(relKey);
      collected.push({ relKey, contents: verRead.contents });
    };

    for (const kindDir of ['phases', 'pipelines', 'workflows'] as const) {
      const ids = await listLegacyDirStrict(legacyFs, [kindDir]);
      for (const id of ids) {
        const files = await listLegacyDirStrict(legacyFs, [kindDir, id]);
        for (const file of files) {
          await collectVersionFile(kindDir, id, file);
        }
      }
    }

    // Also verify every manifest-declared version record directly so a legacy
    // `listDirectory` implementation that collapses errors to `[]` cannot hide
    // an unreadable version file. Genuinely missing (`absent`) files remain allowed.
    const entries = (parsedManifest as { readonly entries?: unknown }).entries;
    if (Array.isArray(entries)) {
      for (const rawEntry of entries as readonly unknown[]) {
        if (rawEntry === null || typeof rawEntry !== 'object') continue;
        const entry = rawEntry as {
          readonly kind?: unknown;
          readonly id?: unknown;
          readonly versions?: unknown;
        };
        const kindDir = kindDirForCatalogKind(entry.kind);
        if (kindDir === null || typeof entry.id !== 'string' || entry.id.length === 0) continue;
        if (!Array.isArray(entry.versions)) continue;
        for (const rawVer of entry.versions as readonly unknown[]) {
          if (rawVer === null || typeof rawVer !== 'object') continue;
          const versionId = (rawVer as { readonly versionId?: unknown }).versionId;
          if (typeof versionId !== 'string' || versionId.length === 0) continue;
          await collectVersionFile(kindDir, entry.id, `${versionId}.json`);
        }
      }
    }

    // Import version files first so manifest sync finds matching `definition_versions`.
    collected.push({ relKey: 'manifest.json', contents: manifestRead.contents });
  }

  if (collected.length === 0 || shouldCommit?.() === false || conn.isClosed()) {
    return { importedFiles: 0, alreadyInitialized: false };
  }

  const now = nowMs();
  conn.exec('BEGIN IMMEDIATE');
  try {
    if (shouldCommit?.() === false) {
      conn.exec('ROLLBACK');
      return { importedFiles: 0, alreadyInitialized: false };
    }
    const existingInTx = Number(
      conn.scalar(
        `SELECT COUNT(*) FROM operational_kv_documents WHERE doc_namespace = ?`,
        ns
      ) ?? 0
    );
    if (existingInTx > 0) {
      conn.exec('ROLLBACK');
      return { importedFiles: 0, alreadyInitialized: true };
    }
    for (const item of collected) {
      const bytes = Buffer.byteLength(item.contents, 'utf8');
      conn.run(
        `INSERT INTO operational_kv_documents (
          doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms
        ) VALUES (?, ?, 1, 1, ?, ?, 0, ?)
        ON CONFLICT(doc_namespace, doc_key) DO NOTHING`,
        ns,
        item.relKey,
        item.contents,
        bytes,
        now
      );
      syncRelationalCatalogRowInTx(conn, scopeId, item.relKey, item.contents, now);
    }
    conn.exec('COMMIT');
  } catch (error) {
    try {
      conn.exec('ROLLBACK');
    } catch {
      // Ignore
    }
    throw error;
  }

  return { importedFiles: collected.length, alreadyInitialized: false };
}

export class SqliteCatalogFsAdapter implements CatalogFsPort {
  private readonly ns: string;

  public constructor(
    private readonly store: SqliteApplicationStore,
    private readonly scopeId: string,
    private readonly hasWorkspace: () => boolean = () => true,
    private readonly nowMs: () => number = () => Date.now()
  ) {
    this.ns = namespaceOf(scopeId);
  }

  public async readFile(at: StoreSegments): Promise<FsReadOutcome> {
    if (!this.hasWorkspace()) return { outcome: 'absent' };
    const relKey = keyOf(at);
    if (relKey === null || relKey.length === 0) {
      return { outcome: 'failed', errno: 'EINVAL' };
    }
    try {
      const row = this.store.writerConnection.get<{ payload_json: string }>(
        `SELECT payload_json FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = ?`,
        this.ns,
        relKey
      );
      if (!row) return { outcome: 'absent' };
      return { outcome: 'read', contents: row.payload_json };
    } catch {
      return { outcome: 'failed', errno: 'EIO' };
    }
  }

  public async writeFileAtomic(at: StoreSegments, contents: string): Promise<FsWriteOutcome> {
    if (!this.hasWorkspace()) return { outcome: 'failed', errno: 'ENOENT' };
    const relKey = keyOf(at);
    if (relKey === null || relKey.length === 0) {
      return { outcome: 'failed', errno: 'EINVAL' };
    }
    const conn = this.store.writerConnection;
    const now = this.nowMs();
    const bytes = Buffer.byteLength(contents, 'utf8');
    let txOpened = false;
    try {
      conn.exec('BEGIN IMMEDIATE');
      txOpened = true;
      conn.run(
        `INSERT INTO operational_kv_documents (
          doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms
        ) VALUES (?, ?, 1, 1, ?, ?, 0, ?)
        ON CONFLICT(doc_namespace, doc_key) DO UPDATE SET
          revision = operational_kv_documents.revision + 1,
          payload_json = excluded.payload_json,
          payload_bytes = excluded.payload_bytes,
          updated_at_ms = excluded.updated_at_ms`,
        this.ns,
        relKey,
        contents,
        bytes,
        now
      );
      syncRelationalCatalogRowInTx(conn, this.scopeId, relKey, contents, now);
      conn.exec('COMMIT');
      txOpened = false;
      return { outcome: 'written' };
    } catch (error) {
      if (txOpened) {
        try {
          conn.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure.
        }
      }
      return { outcome: 'failed', errno: sqliteWriteErrno(error) };
    }
  }

  public async writeFileIfAbsent(
    at: StoreSegments,
    contents: string
  ): Promise<FsWriteIfAbsentOutcome> {
    if (!this.hasWorkspace()) return { outcome: 'failed', errno: 'ENOENT' };
    const relKey = keyOf(at);
    if (relKey === null || relKey.length === 0) {
      return { outcome: 'failed', errno: 'EINVAL' };
    }
    const conn = this.store.writerConnection;
    const now = this.nowMs();
    const bytes = Buffer.byteLength(contents, 'utf8');
    let txOpened = false;
    try {
      conn.exec('BEGIN IMMEDIATE');
      txOpened = true;
      const existing = conn.get<{ doc_key: string }>(
        `SELECT doc_key FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = ?`,
        this.ns,
        relKey
      );
      if (existing) {
        conn.exec('COMMIT');
        txOpened = false;
        return { outcome: 'exists' };
      }
      conn.run(
        `INSERT INTO operational_kv_documents (
          doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms
        ) VALUES (?, ?, 1, 1, ?, ?, 0, ?)`,
        this.ns,
        relKey,
        contents,
        bytes,
        now
      );
      syncRelationalCatalogRowInTx(conn, this.scopeId, relKey, contents, now);
      conn.exec('COMMIT');
      txOpened = false;
      return { outcome: 'written' };
    } catch (error) {
      if (txOpened) {
        try {
          conn.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure.
        }
      }
      return { outcome: 'failed', errno: sqliteWriteErrno(error) };
    }
  }

  public async listDirectory(at: StoreSegments): Promise<readonly string[]> {
    if (!this.hasWorkspace()) return [];
    const prefixKey = keyOf(at);
    if (prefixKey === null) return [];
    const prefix = prefixKey.length === 0 ? '' : `${prefixKey}/`;
    try {
      // Round 10 L085: exact primary-key range scan instead of `LIKE ?` so SQLite uses
      // `(doc_namespace, doc_key)` covering index and `%`/`_` in keys are never wildcards.
      // Because non-empty `prefix` ends with `'/'` (0x2F), `prefixKey + '0'` (0x30) is the
      // exact exclusive upper bound in BINARY collation.
      const rows =
        prefix.length === 0
          ? this.store.writerConnection.all<{ doc_key: string }>(
              `SELECT doc_key FROM operational_kv_documents WHERE doc_namespace = ?`,
              this.ns
            )
          : this.store.writerConnection.all<{ doc_key: string }>(
              `SELECT doc_key FROM operational_kv_documents
               WHERE doc_namespace = ? AND doc_key >= ? AND doc_key < ?`,
              this.ns,
              prefix,
              `${prefixKey}0`
            );
      const children = new Set<string>();
      for (const row of rows) {
        if (!row.doc_key.startsWith(prefix)) continue;
        const remainder = row.doc_key.slice(prefix.length);
        if (remainder.length === 0) continue;
        const slashIdx = remainder.indexOf('/');
        children.add(slashIdx === -1 ? remainder : remainder.slice(0, slashIdx));
      }
      return [...children].sort();
    } catch {
      return [];
    }
  }

  public async removeFile(at: StoreSegments): Promise<FsRemoveOutcome> {
    if (!this.hasWorkspace()) return { outcome: 'absent' };
    const relKey = keyOf(at);
    if (relKey === null || relKey.length === 0) {
      return { outcome: 'failed', errno: 'EINVAL' };
    }
    const conn = this.store.writerConnection;
    let txOpened = false;
    try {
      conn.exec('BEGIN IMMEDIATE');
      txOpened = true;
      const res = conn.run(
        `DELETE FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = ?`,
        this.ns,
        relKey
      );
      const verMatch = /^(phases|pipelines|workflows)\/([^/]+)\/v(\d+)\.json$/.exec(relKey);
      if (verMatch !== null) {
        const layer: CatalogLayer =
          verMatch[1] === 'phases'
            ? 'phase'
            : verMatch[1] === 'pipelines'
              ? 'pipeline'
              : 'workflow';
        const slug = verMatch[2]!;
        const versionNo = Number(verMatch[3]);
        if (Number.isSafeInteger(versionNo) && versionNo >= 1) {
          // Prune only when unreferenced by all 4 non-cascading FK columns (catalog_heads & frozen_closures).
          conn.run(
            `DELETE FROM definition_versions
             WHERE definition_id IN (
               SELECT definition_id FROM definitions
               WHERE scope = 'workspace' AND layer = ? AND slug = ?
             )
               AND version_number = ?
               AND NOT EXISTS (
                 SELECT 1 FROM catalog_heads ch
                 WHERE ch.published_version_id = definition_versions.definition_version_id
                    OR ch.draft_version_id = definition_versions.definition_version_id
               )
               AND NOT EXISTS (
                 SELECT 1 FROM frozen_closures fc
                 WHERE fc.root_definition_version_id = definition_versions.definition_version_id
               )
               AND NOT EXISTS (
                 SELECT 1 FROM frozen_closure_members fcm
                 WHERE fcm.definition_version_id = definition_versions.definition_version_id
               )`,
            layer,
            slug,
            versionNo
          );
        }
      }
      conn.exec('COMMIT');
      txOpened = false;
      return { outcome: res.changes > 0 ? 'removed' : 'absent' };
    } catch (error) {
      if (txOpened) {
        try {
          conn.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure.
        }
      }
      return { outcome: 'failed', errno: sqliteWriteErrno(error) };
    }
  }

  public async checkWritability(): Promise<StoreWritability> {
    if (!this.hasWorkspace()) return 'no-workspace';
    return 'writable';
  }
}

export interface StrictCatalogReadOnlyContainment {
  readonly rootDir: string;
  readonly relativeDirSegments: readonly string[];
  readonly dbFileName: string;
}

export interface SwitchableCatalogFsAdapter extends CatalogFsPort {
  attachSqlite(
    store: SqliteApplicationStore,
    scopeId: string,
    nowMs?: () => number,
    shouldCommit?: () => boolean
  ): Promise<SqliteCatalogFsAdapter>;
  attachReadOnlySnapshotIfPresent(
    databasePath: string,
    scopeId: string,
    containment?: StrictCatalogReadOnlyContainment
  ): boolean;
  attachReadOnlySnapshotIfPresentAsync(
    rootDir: string,
    relativeDirSegments: readonly string[],
    dbFileName: string,
    scopeId: string,
    shouldCommit?: () => boolean
  ): Promise<boolean>;
  detachSqlite(expectedStore?: SqliteApplicationStore): void;
  setPurgeFenced?(fenced: boolean): void;
  isSqliteAttached(): boolean;
}

function readCatalogSnapshotFromDb(db: DatabaseSync, scopeId: string): Map<string, string> | null {
  try {
    const minReaderRow = db
      .prepare(`SELECT meta_value FROM schema_meta WHERE meta_key = 'min_reader_version'`)
      .get() as { meta_value: string } | undefined;
    if (minReaderRow !== undefined) {
      const floor = parseStrictSchemaMetaVersion(minReaderRow.meta_value);
      if (floor === null || floor > SQLITE_SCHEMA_CURRENT_VERSION) return null;
    }
  } catch {
    // Older/minimal fixture without `schema_meta`; continue to sentinel check.
  }
  const sentinel = db
    .prepare(`SELECT authority FROM cutover_sentinel WHERE scope_id = ?`)
    .get(scopeId) as { authority: string } | undefined;
  if (!sentinel || (sentinel.authority !== 'sqlite' && sentinel.authority !== 'retired_legacy')) {
    return null;
  }
  const rows = db
    .prepare(`SELECT doc_key, payload_json FROM operational_kv_documents WHERE doc_namespace = ?`)
    .all(namespaceOf(scopeId)) as Array<{ doc_key: string; payload_json: string }>;
  const files = new Map<string, string>();
  for (const row of rows) {
    files.set(row.doc_key, row.payload_json);
  }
  return files;
}

export function createSwitchableCatalogFsAdapter(
  legacyFs: CatalogFsPort,
  hasWorkspace: () => boolean = () => true
): SwitchableCatalogFsAdapter {
  let sqliteAdapter: SqliteCatalogFsAdapter | null = null;
  let sqliteStoreRef: SqliteApplicationStore | null = null;
  let readOnlyFiles: Map<string, string> | null = null;
  let postCutoverActive = false;
  let purgeFenced = false;
  const isPurgeFenced = (): boolean => purgeFenced;
  let stateEpoch = 0;
  let attachEpochCounter = 0;
  const inFlightAttaches = new Set<{
    readonly store: SqliteApplicationStore;
    aborted: boolean;
    readonly canCommit: () => boolean;
  }>();
  const isAttachingSqlite = (): boolean => {
    for (const token of inFlightAttaches) {
      if (token.canCommit()) return true;
    }
    return false;
  };

  return {
    async readFile(at: StoreSegments): Promise<FsReadOutcome> {
      if (sqliteAdapter !== null) return sqliteAdapter.readFile(at);
      if (readOnlyFiles !== null) {
        const relKey = keyOf(at);
        if (relKey === null || relKey.length === 0) return { outcome: 'failed', errno: 'EINVAL' };
        const contents = readOnlyFiles.get(relKey);
        return contents === undefined ? { outcome: 'absent' } : { outcome: 'read', contents };
      }
      if (purgeFenced) return { outcome: 'absent' };
      return legacyFs.readFile(at);
    },

    async writeFileAtomic(at: StoreSegments, contents: string): Promise<FsWriteOutcome> {
      if (sqliteAdapter !== null) return sqliteAdapter.writeFileAtomic(at, contents);
      if (purgeFenced || postCutoverActive) return { outcome: 'failed', errno: 'EROFS' };
      return legacyFs.writeFileAtomic(at, contents);
    },

    async writeFileIfAbsent(at: StoreSegments, contents: string): Promise<FsWriteIfAbsentOutcome> {
      if (sqliteAdapter !== null) return sqliteAdapter.writeFileIfAbsent(at, contents);
      if (purgeFenced || postCutoverActive) return { outcome: 'failed', errno: 'EROFS' };
      return legacyFs.writeFileIfAbsent(at, contents);
    },

    async listDirectory(at: StoreSegments): Promise<readonly string[]> {
      if (sqliteAdapter !== null) return sqliteAdapter.listDirectory(at);
      if (readOnlyFiles !== null) {
        const prefixKey = keyOf(at);
        if (prefixKey === null) return [];
        const prefix = prefixKey.length === 0 ? '' : `${prefixKey}/`;
        const children = new Set<string>();
        for (const k of readOnlyFiles.keys()) {
          if (!k.startsWith(prefix)) continue;
          const rem = k.slice(prefix.length);
          if (rem.length === 0) continue;
          const idx = rem.indexOf('/');
          children.add(idx === -1 ? rem : rem.slice(0, idx));
        }
        return [...children].sort();
      }
      if (purgeFenced) return [];
      return legacyFs.listDirectory(at);
    },

    async removeFile(at: StoreSegments): Promise<FsRemoveOutcome> {
      if (sqliteAdapter !== null) return sqliteAdapter.removeFile(at);
      if (purgeFenced || postCutoverActive) return { outcome: 'failed', errno: 'EROFS' };
      return legacyFs.removeFile(at);
    },

    async checkWritability(): Promise<StoreWritability> {
      if (!hasWorkspace()) return 'no-workspace';
      if (sqliteAdapter !== null) return sqliteAdapter.checkWritability();
      if (purgeFenced || postCutoverActive) return 'not-writable';
      return legacyFs.checkWritability();
    },

    async attachSqlite(
      store: SqliteApplicationStore,
      scopeId: string,
      nowMs: () => number = () => Date.now(),
      shouldCommit?: () => boolean
    ): Promise<SqliteCatalogFsAdapter> {
      const safeShouldCommit = (): boolean => {
        try {
          return shouldCommit?.() !== false;
        } catch {
          return false;
        }
      };
      if (purgeFenced || !safeShouldCommit() || store.writerConnection.isClosed()) {
        throw new Error('SQLite catalog attachment aborted by concurrent detach');
      }
      for (const prior of inFlightAttaches) {
        prior.aborted = true;
      }
      stateEpoch += 1;
      attachEpochCounter += 1;
      const myAttachEpoch = attachEpochCounter;
      const token = {
        store,
        aborted: false,
        canCommit(): boolean {
          if (token.aborted) return false;
          if (
            attachEpochCounter !== myAttachEpoch ||
            store.writerConnection.isClosed() ||
            !safeShouldCommit()
          ) {
            token.aborted = true;
            return false;
          }
          return true;
        }
      };
      inFlightAttaches.add(token);
      try {
        await importLegacyCatalogIntoSqlite(store, scopeId, legacyFs, nowMs, token.canCommit);
        if (!token.canCommit()) {
          throw new Error('SQLite catalog attachment aborted by concurrent detach');
        }
        const adapter = new SqliteCatalogFsAdapter(store, scopeId, hasWorkspace, nowMs);
        stateEpoch += 1;
        readOnlyFiles = null;
        sqliteAdapter = adapter;
        sqliteStoreRef = store;
        postCutoverActive = true;
        return adapter;
      } finally {
        inFlightAttaches.delete(token);
      }
    },

    attachReadOnlySnapshotIfPresent(
      databasePath: string,
      scopeId: string,
      containment?: StrictCatalogReadOnlyContainment
    ): boolean {
      if (purgeFenced || sqliteAdapter !== null || isAttachingSqlite()) return false;
      if (containment !== undefined) {
        let openedDb: DatabaseSync | null = null;
        try {
          const opened = openZeroMutationReadOnlySqliteSync(
            containment.rootDir,
            containment.relativeDirSegments,
            containment.dbFileName
          );
          if (opened.kind !== 'opened') return false;
          openedDb = opened.db;
          openedDb.exec('PRAGMA foreign_keys = ON');
          openedDb.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
          openedDb.exec('PRAGMA trusted_schema = OFF');
          openedDb.exec('PRAGMA temp_store = MEMORY');
          openedDb.exec('PRAGMA query_only = ON');
          const readPragmaNum = (pragma: string): number => {
            const row = openedDb!.prepare(`PRAGMA ${pragma}`).get() as Record<string, unknown> | undefined;
            const firstVal = row === undefined ? undefined : Object.values(row).at(0);
            return Number(firstVal ?? -1);
          };
          if (
            readPragmaNum('foreign_keys') !== 1 ||
            readPragmaNum('busy_timeout') !== SQLITE_BUSY_TIMEOUT_MS ||
            readPragmaNum('trusted_schema') !== 0 ||
            readPragmaNum('temp_store') !== 2 ||
            readPragmaNum('query_only') !== 1
          ) {
            return false;
          }
          const files = readCatalogSnapshotFromDb(openedDb, scopeId);
          if (files === null) return false;
          stateEpoch += 1;
          attachEpochCounter += 1;
          readOnlyFiles = files;
          postCutoverActive = true;
          return true;
        } catch {
          return false;
        } finally {
          openedDb?.close();
        }
      }
      let roConn: NodeSqliteConnection | null = null;
      try {
        const targetPath =
          databasePath === ':memory:'
            ? databasePath
            : verifyRegularDbAndSidecarsSync(databasePath).walPresent
              ? databasePath
              : toImmutableSqliteUri(databasePath);
        roConn = new NodeSqliteConnection({ databasePath: targetPath, readOnly: true });
        const files = readCatalogSnapshotFromDb(roConn.db, scopeId);
        if (files === null) return false;
        stateEpoch += 1;
        attachEpochCounter += 1;
        readOnlyFiles = files;
        postCutoverActive = true;
        return true;
      } catch {
        return false;
      } finally {
        roConn?.close();
      }
    },

    async attachReadOnlySnapshotIfPresentAsync(
      rootDir: string,
      relativeDirSegments: readonly string[],
      dbFileName: string,
      scopeId: string,
      shouldCommit?: () => boolean
    ): Promise<boolean> {
      if (purgeFenced || sqliteAdapter !== null || isAttachingSqlite()) return false;
      const startEpoch = stateEpoch;
      const res = await withZeroMutationReadOnlySqlite(
        rootDir,
        relativeDirSegments,
        dbFileName,
        (db) => {
          try {
            return readCatalogSnapshotFromDb(db, scopeId);
          } catch {
            return null;
          }
        },
        { queryOnly: true }
      );
      if (res.outcome !== 'ok' || res.value === null) return false;
      if (
        isPurgeFenced() ||
        this.isSqliteAttached() ||
        isAttachingSqlite() ||
        stateEpoch !== startEpoch ||
        shouldCommit?.() === false
      ) {
        return false;
      }
      stateEpoch += 1;
      attachEpochCounter += 1;
      readOnlyFiles = res.value;
      postCutoverActive = true;
      return true;
    },

    detachSqlite(expectedStore?: SqliteApplicationStore): void {
      for (const token of inFlightAttaches) {
        if (expectedStore === undefined || token.store === expectedStore) {
          token.aborted = true;
        }
      }
      if (expectedStore !== undefined && sqliteStoreRef !== expectedStore) return;
      stateEpoch += 1;
      sqliteAdapter = null;
      sqliteStoreRef = null;
      readOnlyFiles = null;
    },

    setPurgeFenced(fenced: boolean): void {
      purgeFenced = fenced;
      if (fenced) {
        for (const token of inFlightAttaches) token.aborted = true;
        stateEpoch += 1;
        sqliteAdapter = null;
        sqliteStoreRef = null;
        readOnlyFiles = null;
      }
    },

    isSqliteAttached(): boolean {
      return sqliteAdapter !== null;
    }
  };
}

