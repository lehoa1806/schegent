/**
 * Round 10 M036, M112, L085 — SQLite catalog adapter hardening tests:
 *  - M036: locked DB returns failure outcomes (never throws) and does not roll back outer tx
 *  - M112: legacy catalog import fails closed on unreadable manifest/version/listing/bad JSON
 *          without writing partial state, while still importing manifests pointing to absent files
 *  - L085: listDirectory uses primary-key index range scan and treats `%` and `_` literally
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import type { CatalogFsPort } from '../../../src/catalog/ports';
import { SqliteApplicationStore } from '../../../src/services/sqlite-store';
import { NodeSqliteConnection } from '../../../src/services/sqlite-store/sqlite-driver';
import {
  LegacyCatalogImportError,
  SqliteCatalogFsAdapter,
  importLegacyCatalogIntoSqlite
} from '../../../src/services/sqlite-store/sqlite-catalog-store';

function makeMemoryLegacyFs(
  files: Record<string, string | undefined>,
  overrides: Partial<CatalogFsPort> = {}
): CatalogFsPort {
  return {
    async readFile(at) {
      const key = at.join('/');
      const contents = files[key];
      return contents === undefined ? { outcome: 'absent' } : { outcome: 'read', contents };
    },
    async writeFileAtomic() {
      return { outcome: 'written' };
    },
    async writeFileIfAbsent() {
      return { outcome: 'written' };
    },
    async listDirectory(at) {
      const prefix = at.length === 0 ? '' : `${at.join('/')}/`;
      const children = new Set<string>();
      for (const k of Object.keys(files)) {
        if (!k.startsWith(prefix)) continue;
        const rem = k.slice(prefix.length);
        if (rem.length === 0) continue;
        const idx = rem.indexOf('/');
        children.add(idx === -1 ? rem : rem.slice(0, idx));
      }
      return [...children].sort();
    },
    async removeFile() {
      return { outcome: 'absent' };
    },
    async checkWritability() {
      return 'writable';
    },
    ...overrides
  };
}

describe('Round 10 M036 — SqliteCatalogFsAdapter locked-database write failures', () => {
  it('returns failed outcomes instead of throwing from all three write methods when another connection holds a write lock', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-m036-lock-'));
    try {
      const dbPath = join(tempDir, 'catalog.db');
      const store = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      const locker = new NodeSqliteConnection({ databasePath: dbPath, journalMode: 'wal', busyTimeoutMs: 50 });
      try {
        // Seed one file before taking the lock so removeFile also targets an existing row.
        const adapter = new SqliteCatalogFsAdapter(store, 'scope-m036');
        expect(await adapter.writeFileAtomic(['phases', 'seed', 'v1.json'], '{"body":{"name":"Seed"}}')).toEqual({
          outcome: 'written'
        });

        // Hold an active write lock from a second connection.
        locker.exec('BEGIN IMMEDIATE');
        try {
          const atomicRes = await adapter.writeFileAtomic(['phases', 'a', 'v1.json'], '{"body":{}}');
          const ifAbsentRes = await adapter.writeFileIfAbsent(['phases', 'b', 'v1.json'], '{"body":{}}');
          const removeRes = await adapter.removeFile(['phases', 'seed', 'v1.json']);

          expect(atomicRes).toEqual({ outcome: 'failed', errno: 'EBUSY' });
          expect(ifAbsentRes).toEqual({ outcome: 'failed', errno: 'EBUSY' });
          expect(removeRes).toEqual({ outcome: 'failed', errno: 'EBUSY' });
        } finally {
          locker.exec('ROLLBACK');
        }

        // After the lock releases, writes succeed cleanly again.
        expect(await adapter.writeFileIfAbsent(['phases', 'b', 'v1.json'], '{"body":{}}')).toEqual({
          outcome: 'written'
        });
      } finally {
        locker.close();
        store.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not roll back an outer transaction when BEGIN IMMEDIATE fails on nested entry', async () => {
    const store = SqliteApplicationStore.openInMemory();
    try {
      const adapter = new SqliteCatalogFsAdapter(store, 'scope-m036-outer');
      store.writerConnection.exec('BEGIN IMMEDIATE');
      store.writerConnection.run(
        `INSERT INTO operational_kv_documents (
          doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms
        ) VALUES ('outer-ns', 'outer-key', 1, 1, '{"keep":true}', 13, 0, 1000)`
      );

      // Nested BEGIN IMMEDIATE fails with cannot-start-a-transaction-within-a-transaction;
      // adapter MUST return failed without issuing ROLLBACK on the outer transaction.
      const res = await adapter.writeFileAtomic(['phases', 'nested', 'v1.json'], '{"body":{}}');
      expect(res.outcome).toBe('failed');

      store.writerConnection.exec('COMMIT');
      const outerRow = store.writerConnection.get<{ payload_json: string }>(
        `SELECT payload_json FROM operational_kv_documents WHERE doc_namespace = 'outer-ns' AND doc_key = 'outer-key'`
      );
      expect(outerRow?.payload_json).toBe('{"keep":true}');
    } finally {
      store.close();
    }
  });
});

describe('Round 10 M112 — fail-closed legacy catalog import', () => {
  const validManifest = JSON.stringify({
    storeFormatVersion: 1,
    entries: [
      {
        kind: 'phase',
        id: 'alpha',
        activeVersionId: 'v1',
        draftVersionId: null,
        createdAt: 1000,
        updatedAt: 1000,
        versions: [{ versionId: 'v1', contentHash: 'sha256:aaa', createdAt: 1000, publishedAt: 1000, note: null }]
      }
    ]
  });
  const validVersion = JSON.stringify({ versionId: 'v1', kind: 'phase', id: 'alpha', body: { id: 'alpha' } });

  function catalogRowCount(store: SqliteApplicationStore, scopeId: string): number {
    return Number(
      store.writerConnection.scalar(
        `SELECT COUNT(*) FROM operational_kv_documents WHERE doc_namespace = ?`,
        `catalog-fs:${scopeId}`
      ) ?? 0
    );
  }

  it('aborts without writing when reading a version file returns failed, and succeeds on retry', async () => {
    const store = SqliteApplicationStore.openInMemory();
    try {
      let failVersion = true;
      const legacyFs = makeMemoryLegacyFs(
        { 'manifest.json': validManifest, 'phases/alpha/v1.json': validVersion },
        {
          async readFile(at) {
            if (failVersion && at.join('/') === 'phases/alpha/v1.json') {
              return { outcome: 'failed', errno: 'EACCES' };
            }
            const k = at.join('/');
            const contents = k === 'manifest.json' ? validManifest : k === 'phases/alpha/v1.json' ? validVersion : undefined;
            return contents === undefined ? { outcome: 'absent' } : { outcome: 'read', contents };
          }
        }
      );

      await expect(importLegacyCatalogIntoSqlite(store, 'ws-m112-v', legacyFs)).rejects.toThrow(
        LegacyCatalogImportError
      );
      expect(catalogRowCount(store, 'ws-m112-v')).toBe(0);

      failVersion = false;
      const retry = await importLegacyCatalogIntoSqlite(store, 'ws-m112-v', legacyFs);
      expect(retry).toEqual({ importedFiles: 2, alreadyInitialized: false });
      expect(catalogRowCount(store, 'ws-m112-v')).toBe(2);
    } finally {
      store.close();
    }
  });

  it('aborts without writing when reading manifest.json returns failed or invalid JSON', async () => {
    const store = SqliteApplicationStore.openInMemory();
    try {
      const failingManifestFs = makeMemoryLegacyFs(
        {},
        {
          async readFile(at) {
            if (at.join('/') === 'manifest.json') return { outcome: 'failed', errno: 'EIO' };
            return { outcome: 'absent' };
          }
        }
      );
      await expect(importLegacyCatalogIntoSqlite(store, 'ws-m112-m', failingManifestFs)).rejects.toThrow(
        LegacyCatalogImportError
      );
      expect(catalogRowCount(store, 'ws-m112-m')).toBe(0);

      const corruptManifestFs = makeMemoryLegacyFs({ 'manifest.json': '{not-valid-json' });
      await expect(importLegacyCatalogIntoSqlite(store, 'ws-m112-m', corruptManifestFs)).rejects.toThrow(
        LegacyCatalogImportError
      );
      expect(catalogRowCount(store, 'ws-m112-m')).toBe(0);
    } finally {
      store.close();
    }
  });

  it('aborts without writing when directory listing fails or returns invalid version JSON', async () => {
    const store = SqliteApplicationStore.openInMemory();
    try {
      const failingListFs = makeMemoryLegacyFs(
        { 'manifest.json': validManifest },
        {
          async listDirectoryResult(at) {
            if (at[0] === 'phases') return { outcome: 'failed', errno: 'EACCES' };
            return { outcome: 'absent' };
          }
        }
      );
      await expect(importLegacyCatalogIntoSqlite(store, 'ws-m112-l', failingListFs)).rejects.toThrow(
        LegacyCatalogImportError
      );
      expect(catalogRowCount(store, 'ws-m112-l')).toBe(0);

      const badVersionJsonFs = makeMemoryLegacyFs({
        'manifest.json': validManifest,
        'phases/alpha/v1.json': '{truncated'
      });
      await expect(importLegacyCatalogIntoSqlite(store, 'ws-m112-l', badVersionJsonFs)).rejects.toThrow(
        LegacyCatalogImportError
      );
      expect(catalogRowCount(store, 'ws-m112-l')).toBe(0);
    } finally {
      store.close();
    }
  });

  it('still imports cleanly when a manifest references an already-absent version file', async () => {
    const store = SqliteApplicationStore.openInMemory();
    try {
      const legacyFs = makeMemoryLegacyFs({ 'manifest.json': validManifest });
      const res = await importLegacyCatalogIntoSqlite(store, 'ws-m112-absent', legacyFs);
      expect(res).toEqual({ importedFiles: 1, alreadyInitialized: false });
      expect(catalogRowCount(store, 'ws-m112-absent')).toBe(1);
    } finally {
      store.close();
    }
  });
});

describe('Round 10 L085 — indexed range scan in SqliteCatalogFsAdapter.listDirectory', () => {
  it('uses primary-key covering index range search and treats % and _ as literal characters', async () => {
    const store = SqliteApplicationStore.openInMemory();
    try {
      const adapter = new SqliteCatalogFsAdapter(store, 'scope-l085');
      await adapter.writeFileAtomic(['phases', 'a_b', 'v1.json'], '{"body":{}}');
      await adapter.writeFileAtomic(['phases', 'axb', 'v1.json'], '{"body":{}}');
      await adapter.writeFileAtomic(['phases', 'a%b', 'v1.json'], '{"body":{}}');
      await adapter.writeFileAtomic(['phases', 'a123b', 'v1.json'], '{"body":{}}');

      expect(await adapter.listDirectory(['phases', 'a_b'])).toEqual(['v1.json']);
      expect(await adapter.listDirectory(['phases', 'a%b'])).toEqual(['v1.json']);
      expect(await adapter.listDirectory(['phases'])).toEqual(['a%b', 'a123b', 'a_b', 'axb']);

      // Verify SQLite query plan uses an indexed range SEARCH rather than a full table scan.
      const plan = store.writerConnection.all<{ detail: string }>(
        `EXPLAIN QUERY PLAN SELECT doc_key FROM operational_kv_documents
         WHERE doc_namespace = ? AND doc_key >= ? AND doc_key < ?`,
        'catalog-fs:scope-l085',
        'phases/a_b/',
        'phases/a_b0'
      );
      const joined = plan.map((row) => row.detail).join('\n');
      expect(joined).toMatch(/SEARCH operational_kv_documents USING COVERING INDEX/i);
      expect(joined).toContain('doc_key>?');
      expect(joined).toContain('doc_key<?');
    } finally {
      store.close();
    }
  });
});
