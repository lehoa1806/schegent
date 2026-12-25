/**
 * Round 10 H33 — Reusing a definition id after its only draft (or deactivated draft)
 * was discarded must continue after the highest schema-valid stored record on both
 * filesystem and SQLite catalog adapters, across both single-definition and layer saves.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import { createCatalogStore, type CatalogStore } from '../../src/catalog';
import type { CatalogFsPort } from '../../src/catalog/ports';
import { NO_DRAFT } from '../../src/contracts/catalog-lifecycle';
import { SqliteApplicationStore } from '../../src/services/sqlite-store';
import { SqliteCatalogFsAdapter } from '../../src/services/sqlite-store/sqlite-catalog-store';
import {
  createWorkspace,
  openStore,
  removeWorkspace,
  storeRootOf
} from '../fixtures/catalog-real-fs';

const sha256Digest = (canonical: string): string =>
  `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`;

const noRefs = { isReferenced: async () => false as const };

interface AdapterHarness {
  readonly name: string;
  readonly setup: () => Promise<{
    readonly store: CatalogStore;
    readonly fs: CatalogFsPort;
    readonly plantRawFile: (segments: readonly string[], contents: string) => Promise<void>;
    readonly teardown: () => Promise<void>;
  }>;
}

const harnesses: readonly AdapterHarness[] = [
  {
    name: 'filesystem adapter (createCatalogFsAdapter)',
    async setup() {
      const workspaceRoot = await createWorkspace('h33-discard-reuse');
      const storeRoot = storeRootOf(workspaceRoot);
      const store = openStore(workspaceRoot);
      return {
        store,
        fs: null as unknown as CatalogFsPort,
        async plantRawFile(segments, contents) {
          const target = join(storeRoot, ...segments);
          await mkdir(join(storeRoot, ...segments.slice(0, -1)), { recursive: true });
          await writeFile(target, contents, 'utf8');
        },
        async teardown() {
          await removeWorkspace(workspaceRoot);
        }
      };
    }
  },
  {
    name: 'SQLite adapter (SqliteCatalogFsAdapter)',
    async setup() {
      const sqliteStore = SqliteApplicationStore.openInMemory();
      let tick = 1_750_000_000_000;
      const fs = new SqliteCatalogFsAdapter(sqliteStore, 'scope-h33', () => true, () => (tick += 1_000));
      const store = createCatalogStore({
        fs,
        clock: { nowMs: () => (tick += 1_000) },
        digest: { sha256: sha256Digest },
        provenance: noRefs
      });
      return {
        store,
        fs,
        async plantRawFile(segments, contents) {
          await fs.writeFileAtomic(segments, contents);
        },
        async teardown() {
          sqliteStore.close();
        }
      };
    }
  }
];

describe.each(harnesses)('Round 10 H33 — discard and recreate definition id ($name)', (harness) => {
  let teardown: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (teardown !== null) {
      await teardown();
      teardown = null;
    }
  });

  it('save-discard-save via applyLifecycleWrite continues numbering after stored v1', async () => {
    const ctx = await harness.setup();
    teardown = ctx.teardown;

    const first = await ctx.store.applyLifecycleWrite({
      op: 'save-draft',
      kind: 'phase',
      id: 'reusable',
      body: { id: 'reusable', step: 1 },
      expectedDraftVersion: NO_DRAFT
    });
    expect(first).toMatchObject({ outcome: 'written', draftVersionId: 'v1', writtenVersionId: 'v1' });

    const discarded = await ctx.store.applyLifecycleWrite({
      op: 'discard-draft',
      kind: 'phase',
      id: 'reusable',
      expectedDraftVersion: 'v1'
    });
    expect(discarded).toMatchObject({ outcome: 'written', entryRemoved: true, draftVersionId: null });

    const recreated = await ctx.store.applyLifecycleWrite({
      op: 'save-draft',
      kind: 'phase',
      id: 'reusable',
      body: { id: 'reusable', step: 2 },
      expectedDraftVersion: NO_DRAFT
    });
    expect(recreated).toMatchObject({
      outcome: 'written',
      draftVersionId: 'v2',
      writtenVersionId: 'v2',
      activeVersionId: null
    });

    const readBack = await ctx.store.readVersion('phase', 'reusable', 'v2');
    expect(readBack).toMatchObject({
      outcome: 'read',
      record: { versionId: 'v2', kind: 'phase', id: 'reusable', body: { id: 'reusable', step: 2 } }
    });
  });

  it('deactivate-discard-save continues numbering after highest stored version', async () => {
    const ctx = await harness.setup();
    teardown = ctx.teardown;

    const d1 = await ctx.store.applyLifecycleWrite({
      op: 'save-draft',
      kind: 'phase',
      id: 'cycled',
      body: { id: 'cycled', rev: 1 },
      expectedDraftVersion: NO_DRAFT
    });
    expect(d1).toMatchObject({ outcome: 'written', draftVersionId: 'v1' });

    const pub = await ctx.store.applyLifecycleWrite({
      op: 'publish',
      kind: 'phase',
      id: 'cycled',
      expectedDraftVersion: 'v1'
    });
    expect(pub).toMatchObject({ outcome: 'written', activeVersionId: 'v1', draftVersionId: null });

    const d2 = await ctx.store.applyLifecycleWrite({
      op: 'save-draft',
      kind: 'phase',
      id: 'cycled',
      body: { id: 'cycled', rev: 2 },
      expectedDraftVersion: NO_DRAFT
    });
    expect(d2).toMatchObject({ outcome: 'written', draftVersionId: 'v2' });

    const deact = await ctx.store.applyLifecycleWrite({
      op: 'deactivate',
      kind: 'phase',
      id: 'cycled',
      expectedDraftVersion: 'v2'
    });
    expect(deact).toMatchObject({ outcome: 'written', activeVersionId: null, draftVersionId: 'v2' });

    const disc = await ctx.store.applyLifecycleWrite({
      op: 'discard-draft',
      kind: 'phase',
      id: 'cycled',
      expectedDraftVersion: 'v2'
    });
    expect(disc).toMatchObject({ outcome: 'written', entryRemoved: true });

    const recreated = await ctx.store.applyLifecycleWrite({
      op: 'save-draft',
      kind: 'phase',
      id: 'cycled',
      body: { id: 'cycled', rev: 3 },
      expectedDraftVersion: NO_DRAFT
    });
    expect(recreated).toMatchObject({
      outcome: 'written',
      draftVersionId: 'v3',
      writtenVersionId: 'v3'
    });
  });

  it('save-discard-save via saveDraftLayer continues numbering after stored v1', async () => {
    const ctx = await harness.setup();
    teardown = ctx.teardown;

    const first = await ctx.store.applyLifecycleWrite({
      op: 'save-draft',
      kind: 'phase',
      id: 'layer-reuse',
      body: { id: 'layer-reuse', v: 1 },
      expectedDraftVersion: NO_DRAFT
    });
    expect(first).toMatchObject({ outcome: 'written', draftVersionId: 'v1' });

    const discarded = await ctx.store.applyLifecycleWrite({
      op: 'discard-draft',
      kind: 'phase',
      id: 'layer-reuse',
      expectedDraftVersion: 'v1'
    });
    expect(discarded).toMatchObject({ outcome: 'written', entryRemoved: true });

    const snapshot = await ctx.store.read();
    expect(snapshot.outcome).toBe('read');
    if (snapshot.outcome !== 'read') return;

    const layered = await ctx.store.saveDraftLayer({
      kind: 'phase',
      definitions: [{ id: 'layer-reuse', body: { id: 'layer-reuse', v: 2 } }],
      expectedRevision: snapshot.snapshot.revisions.phase
    });
    expect(layered).toMatchObject({
      outcome: 'saved',
      versions: [{ id: 'layer-reuse', versionId: 'v2' }]
    });
  });

  it('still refuses with version-exists when an unreadable foreign v1.json occupies the slot', async () => {
    const ctx = await harness.setup();
    teardown = ctx.teardown;

    await ctx.plantRawFile(['phases', 'foreign-slot', 'v1.json'], '{"not":"a-catalog-record"}');

    const outcome = await ctx.store.applyLifecycleWrite({
      op: 'save-draft',
      kind: 'phase',
      id: 'foreign-slot',
      body: { id: 'foreign-slot', n: 1 },
      expectedDraftVersion: NO_DRAFT
    });
    expect(outcome).toEqual({ outcome: 'refused', reason: 'version-exists' });
  });
});
