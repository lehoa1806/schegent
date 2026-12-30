import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteApplicationStore, createSwitchableCatalogFsAdapter } from '../../../src/services/sqlite-store';
import {
  CONNECTED_RUNS_CACHE_MAX,
  CONNECTED_RUNS_REFUSED_MAX_BYTES,
  CONNECTED_RUNS_REFUSED_MAX_COUNT,
  CONNECTED_RUNS_TERMINAL_RETENTION_MS,
  MixedOperationalBatchError,
  PostCutoverMementoWriteForbiddenError,
  SqliteCutoverMigrationIncompleteError,
  createSwitchableOperationalMemento,
  pruneConnectedRunsMap,
  readCutoverAuthorityTombstone
} from '../../../src/state/sqlite-operational-backing';
import { buildOwnerResolver } from '../../../src/activation/sqlite-cutover-helpers';
import { createExecutionVisibilityApi } from '../../../src/headless/execution-visibility-api';
import { createPhaseContextApi } from '../../../src/headless/phase-context-api';
import { createReportEngine } from '../../../src/services/reporting/report-engine';
import { CONNECTED_RUNS_TOMBSTONE_MAX_COUNT } from '../../../src/state/connected-run-migrator';
import {
  KEYS,
  QueueMutationRejected,
  WorkspaceStateStore,
  type Memento
} from '../../../src/state/workspace-state';
import {
  appendAttempt,
  createConnectedRun,
  createInvocationFrame,
  pauseInvocationControlMarkers,
  recordNodeAttempt,
  resolveBoundQueueId,
  setPendingHandoff,
  upsertInvocationFrame,
  type ConnectedWorkflowRun,
  type WorkflowInvocationFrame
} from '../../../src/state/connected-workflow-run';
import { DEFAULT_QUEUE_ID } from '../../../src/contracts/queue-identity';
import type { WorkflowDefinition } from '../../../src/contracts/workflow-definitions';
import type { CatalogFsPort } from '../../../src/catalog/ports';

const TEST_WORKFLOW_GRAPH: WorkflowDefinition = {
  workflowId: 'wf-main',
  name: 'Main Workflow',
  version: 1,
  nodes: [
    { nodeId: 'n1', pipelineId: 'p-main' },
    { nodeId: 'n2', pipelineId: 'p-main' }
  ],
  connections: [
    {
      from: { nodeId: 'n1', portId: 'out' },
      to: { nodeId: 'n2', portId: 'in' },
      isDefault: true
    }
  ],
  startNodeIds: ['n1']
};

const TEST_PIPELINES = {
  'p-main': { id: 'p-main', name: 'Main Pipeline', phases: [{ id: 'done', name: 'Done' }] }
};

function makeValidActiveConnectedRun(id: string, startedAt: number, pausedAt: number): ConnectedWorkflowRun {
  const base = createConnectedRun({
    connectedRunId: id,
    workflowId: 'wf-main',
    graph: TEST_WORKFLOW_GRAPH,
    pipelines: TEST_PIPELINES,
    startedAt
  });
  return setPendingHandoff(base, {
    invocationId: `${id}:root`,
    fromNodeId: 'n1',
    fromAttemptId: `${id}:att-1`,
    connectionIndex: 0,
    target: { kind: 'node', nodeId: 'n2' },
    prefilledInputsByPort: {},
    pausedAt
  });
}

function makeValidTerminalConnectedRun(
  id: string,
  startedAt: number,
  completedAt: number
): ConnectedWorkflowRun {
  const rootFrame = {
    ...createInvocationFrame({
      invocationId: 'root',
      rootRunId: id,
      parentInvocationId: null,
      parentCallNodeId: null,
      parentAttemptId: null,
      workflowId: 'wf-main',
      depth: 0,
      nodePath: '/n1',
      entryNodeId: 'n1',
      boundInputs: {},
      startedAt
    }),
    activeNodeId: null,
    status: 'completed' as const,
    completedAt
  };
  return createConnectedRun({
    connectedRunId: id,
    workflowId: 'wf-main',
    graph: TEST_WORKFLOW_GRAPH,
    pipelines: TEST_PIPELINES,
    startedAt,
    invocations: { root: rootFrame }
  });
}

function createMemoryMemento(initial: Record<string, unknown> = {}): Memento & { writes: number } {
  const map = new Map<string, unknown>(Object.entries(initial));
  return {
    writes: 0,
    get<T>(key: string): T | undefined {
      return map.get(key) as T | undefined;
    },
    async update(key: string, value: unknown): Promise<void> {
      this.writes += 1;
      if (value === undefined) map.delete(key);
      else map.set(key, value);
    }
  };
}

function createMemoryCatalogFs(files: Record<string, string>): CatalogFsPort & { writes: number } {
  const map = new Map<string, string>(Object.entries(files));
  return {
    writes: 0,
    async readFile(at) {
      const k = at.join('/');
      const v = map.get(k);
      return v === undefined ? { outcome: 'absent' } : { outcome: 'read', contents: v };
    },
    async writeFileAtomic(at, contents) {
      this.writes += 1;
      map.set(at.join('/'), contents);
      return { outcome: 'written' };
    },
    async writeFileIfAbsent(at, contents) {
      const k = at.join('/');
      if (map.has(k)) return { outcome: 'exists' };
      this.writes += 1;
      map.set(k, contents);
      return { outcome: 'written' };
    },
    async listDirectory(at) {
      const prefix = at.length === 0 ? '' : `${at.join('/')}/`;
      const out = new Set<string>();
      for (const k of map.keys()) {
        if (!k.startsWith(prefix)) continue;
        const rem = k.slice(prefix.length);
        if (!rem) continue;
        const slash = rem.indexOf('/');
        out.add(slash === -1 ? rem : rem.slice(0, slash));
      }
      return [...out].sort();
    },
    async removeFile(at) {
      const existed = map.delete(at.join('/'));
      return { outcome: existed ? 'removed' : 'absent' };
    },
    async checkWritability() {
      return 'writable';
    }
  };
}

describe('SQLite operational & catalog cutover backing (FR-R6-F04 & FR-R6-F03)', () => {
  it('migrates legacy Memento once through retain-source, commits atomically to SQLite, and fences post-cutover Memento writes', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-sqlite-backing-'));
    try {
      const dbPath = join(tempDir, 'schegent-state.db');
      const legacy = createMemoryMemento({
        [KEYS.schemaVersion]: 14,
        [KEYS.run]: {
          default: {
            id: 'run-legacy-1',
            featureId: 'feat-1',
            featureDir: 'specs/001-feat',
            status: 'paused',
            currentPhase: 'implement',
            currentIteration: 2,
            startedAt: 1_700_000_000_000,
            lastTransitionAt: 1_700_000_050_000,
            phasesCompleted: [],
            lastError: null
          }
        }
      });

      const switchable = createSwitchableOperationalMemento(legacy);
      const sqliteStore = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });

      const backing = switchable.attachSqlite(sqliteStore, 'scope-alpha', () => 1_700_000_100_000);
      await switchable.flushCutoverAuthority();
      expect(backing.migrationOutcome?.completed).toBe(true);
      expect(sqliteStore.cutoverGuard.getSentinel('scope-alpha')?.authority).toBe('sqlite');
      // Only the one-time cutover authority tombstone is persisted on legacy Memento (0 operational key writes).
      expect(legacy.writes).toBe(1);
      expect(readCutoverAuthorityTombstone(legacy)).toEqual({
        scopeId: 'scope-alpha',
        cutoverAt: 1_700_000_100_000
      });

      // Imported state is readable from SQLite
      const importedRuns = switchable.get<Record<string, { id: string } | undefined>>(KEYS.run);
      expect(importedRuns?.default?.id).toBe('run-legacy-1');

      // Relational projection in `runs` table exists
      const sqlRun = sqliteStore.writerConnection.get<{ run_id: string; status: string }>(
        `SELECT run_id, status FROM runs WHERE run_id = ?`,
        'run-legacy-1'
      );
      expect(sqlRun).toEqual({ run_id: 'run-legacy-1', status: 'paused' });

      // Post-cutover write commits to SQLite without touching legacy Memento
      await switchable.update(KEYS.queueDefaultId, 'alpha');
      expect(legacy.writes).toBe(1);
      expect(legacy.get(KEYS.queueDefaultId)).toBeUndefined();

      // If detached after cutover (e.g., lost primacy), legacy Memento writes are strictly refused
      switchable.detachSqlite();
      await expect(switchable.update(KEYS.queueDefaultId, 'beta')).rejects.toBeInstanceOf(
        PostCutoverMementoWriteForbiddenError
      );

      // Read-only snapshot inspection in an untrusted / non-primary window succeeds without mutating
      const follower = createSwitchableOperationalMemento(createMemoryMemento());
      expect(follower.attachReadOnlySnapshotIfPresent(dbPath, 'scope-alpha')).toBe(true);
      expect(follower.get<string>(KEYS.queueDefaultId)).toBe('alpha');
      await expect(follower.update(KEYS.queueDefaultId, 'beta')).rejects.toBeInstanceOf(
        PostCutoverMementoWriteForbiddenError
      );

      sqliteStore.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps legacy authority when the non-run copy fails, and a later attach imports every key (F04-FR-13/14/15)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-sqlite-backing-'));
    try {
      const dbPath = join(tempDir, 'schegent-state.db');
      const base = createMemoryMemento({
        [KEYS.run]: {
          default: {
            id: 'run-legacy-2',
            featureId: 'feat-2',
            featureDir: 'specs/002-feat',
            status: 'paused',
            currentPhase: 'plan',
            currentIteration: 1,
            startedAt: 1_700_000_000_000,
            lastTransitionAt: 1_700_000_050_000,
            phasesCompleted: [],
            lastError: null
          }
        },
        [KEYS.queueDefaultId]: 'alpha',
        [KEYS.history]: [{ id: 'h-1' }]
      });
      let failHistoryRead = true;
      const legacy: Memento & { writes: number } = {
        get writes() {
          return base.writes;
        },
        get<T>(key: string): T | undefined {
          if (failHistoryRead && key === KEYS.history) throw new Error('simulated host crash mid-copy');
          return base.get<T>(key);
        },
        update: (key, value) => base.update(key, value)
      };
      const sqliteStore = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });

      const first = createSwitchableOperationalMemento(legacy);
      expect(() => first.attachSqlite(sqliteStore, 'scope-gamma', () => 1_700_000_100_000)).toThrow(
        SqliteCutoverMigrationIncompleteError
      );
      expect(sqliteStore.cutoverGuard.getSentinel('scope-gamma')?.authority).not.toBe('sqlite');
      expect(first.isSqliteAttached()).toBe(false);
      expect(first.get<string>(KEYS.queueDefaultId)).toBe('alpha');
      await first.update(KEYS.queueDefaultId, 'beta');
      expect(base.get<string>(KEYS.queueDefaultId)).toBe('beta');

      failHistoryRead = false;
      const second = createSwitchableOperationalMemento(legacy);
      const backing = second.attachSqlite(sqliteStore, 'scope-gamma', () => 1_700_000_200_000);
      expect(backing.migrationOutcome?.completed).toBe(true);
      expect(sqliteStore.cutoverGuard.getSentinel('scope-gamma')?.authority).toBe('sqlite');
      expect(second.get<string>(KEYS.queueDefaultId)).toBe('beta');
      expect(second.get<readonly { id: string }[]>(KEYS.history)).toEqual([{ id: 'h-1' }]);
      expect(second.get<Record<string, { id: string } | undefined>>(KEYS.run)?.default?.id).toBe('run-legacy-2');

      sqliteStore.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('prunes terminal connectedRuns at CONNECTED_RUNS_CACHE_MAX (512) while preserving every non-terminal run (F03)', async () => {
    const sqliteStore = SqliteApplicationStore.openInMemory();
    try {
      const switchable = createSwitchableOperationalMemento(createMemoryMemento());
      const now = 1_800_000_000_000;
      switchable.attachSqlite(sqliteStore, 'scope-bounds', () => now);

      const connectedMap: Record<string, ConnectedWorkflowRun> = {};
      // 3 non-terminal valid runs (pendingHandoff set)
      for (let i = 0; i < 3; i += 1) {
        const id = `active-wf-${i}`;
        connectedMap[id] = makeValidActiveConnectedRun(id, now - 10_000, now - 5_000);
      }
      // 600 terminal valid runs
      for (let i = 0; i < 600; i += 1) {
        const id = `term-wf-${String(i).padStart(4, '0')}`;
        connectedMap[id] = makeValidTerminalConnectedRun(
          id,
          now - (600 - i) * 1_000,
          now - (600 - i) * 500
        );
      }

      await switchable.update(KEYS.connectedRuns, connectedMap);
      const stored = switchable.get<Record<string, ConnectedWorkflowRun>>(KEYS.connectedRuns)!;
      const keys = Object.keys(stored);
      expect(keys.length).toBe(CONNECTED_RUNS_CACHE_MAX);
      expect(stored['active-wf-0']).toBeDefined();
      expect(stored['active-wf-1']).toBeDefined();
      expect(stored['active-wf-2']).toBeDefined();
      // Newest terminal run kept, oldest evicted
      expect(stored['term-wf-0599']).toBeDefined();
      expect(stored['term-wf-0000']).toBeUndefined();
    } finally {
      sqliteStore.close();
    }
  });

  it('imports legacy .schegent/catalog into SQLite once and syncs relational definitions/versions/heads', async () => {
    const sqliteStore = SqliteApplicationStore.openInMemory();
    try {
      const v1Json = JSON.stringify({
        schemaVersion: 1,
        kind: 'phase',
        id: 'specify',
        version: 'v1',
        createdAt: 1_700_000_000_000,
        digest: 'sha256:' + 'a'.repeat(64),
        body: { id: 'specify', name: 'Specify Phase' }
      });
      const manifestJson = JSON.stringify({
        schemaVersion: 1,
        entries: [{ kind: 'phase', id: 'specify', activeVersion: 'v1', draftVersion: null }]
      });
      const legacyCatalog = createMemoryCatalogFs({
        'phases/specify/v1.json': v1Json,
        'manifest.json': manifestJson
      });

      const switchableCatalog = createSwitchableCatalogFsAdapter(legacyCatalog);
      await switchableCatalog.attachSqlite(sqliteStore, 'scope-cat');

      expect(legacyCatalog.writes).toBe(0);
      const readBack = await switchableCatalog.readFile(['phases', 'specify', 'v1.json']);
      expect(readBack).toEqual({ outcome: 'read', contents: v1Json });

      const defRow = sqliteStore.writerConnection.get<{ slug: string; display_name: string }>(
        `SELECT slug, display_name FROM definitions WHERE layer = 'phase' AND slug = 'specify'`
      );
      expect(defRow).toEqual({ slug: 'specify', display_name: 'Specify Phase' });

      const headRow = sqliteStore.writerConnection.get<{ revision: number }>(
        `SELECT ch.revision FROM catalog_heads ch JOIN definitions d ON d.definition_id = ch.definition_id WHERE d.slug = 'specify'`
      );
      expect(headRow?.revision).toBe(1);
    } finally {
      sqliteStore.close();
    }
  });

  it('commits multiple keys atomically via updateBatch in one SQLite transaction and rolls back all keys on error (FR-R7-01)', async () => {
    const sqliteStore = SqliteApplicationStore.openInMemory();
    try {
      const switchable = createSwitchableOperationalMemento(createMemoryMemento());
      const now = 1_800_000_000_000;
      const backing = switchable.attachSqlite(sqliteStore, 'scope-batch', () => now);

      const runPayload = {
        default: {
          id: 'run-batch-1',
          featureId: 'feat-1',
          status: 'running',
          currentPhase: 'speckit-plan',
          startedAt: now,
          lastTransitionAt: now,
          pipeline: { id: 'default-pipeline', name: 'Default', phases: [] }
        }
      };
      const queuePayload = { default: { requests: [{ id: 'feat-1', status: 'in-flight' }], inFlightId: 'feat-1' } };

      await switchable.updateBatch([
        { key: KEYS.run, value: runPayload },
        { key: KEYS.queue, value: queuePayload }
      ]);

      expect(switchable.get<typeof runPayload>(KEYS.run)?.default.id).toBe('run-batch-1');
      expect(switchable.get<typeof queuePayload>(KEYS.queue)?.default.inFlightId).toBe('feat-1');
      const runRow = sqliteStore.writerConnection.get<{ run_id: string; status: string }>(
        `SELECT run_id, status FROM runs WHERE run_id = 'run-batch-1'`
      );
      expect(runRow).toEqual({ run_id: 'run-batch-1', status: 'running' });

      // Fault injection: throw on the queue-entity write after KEYS.run has already written
      // inside updateBatch; the whole transaction MUST roll back so neither key nor cache advances.
      const conn = sqliteStore.writerConnection;
      const originalRun = conn.run.bind(conn);
      conn.run = ((...args: Parameters<typeof conn.run>) => {
        const [sql] = args;
        if (sql.includes('INSERT INTO operational_queue_meta')) {
          throw new Error('injected-mid-batch-failure');
        }
        return originalRun(...args);
      }) as typeof conn.run;

      try {
        expect(() =>
          backing.updateBatch([
            {
              key: KEYS.run,
              value: {
                default: { ...runPayload.default, id: 'run-batch-2' }
              }
            },
            {
              key: KEYS.queue,
              value: { default: { requests: [{ id: 'feat-2', status: 'in-flight' }], inFlightId: 'feat-2' } }
            }
          ])
        ).toThrow('injected-mid-batch-failure');
      } finally {
        conn.run = originalRun;
      }

      // Both cache and SQLite must still reflect run-batch-1 / feat-1.
      expect(switchable.get<typeof runPayload>(KEYS.run)?.default.id).toBe('run-batch-1');
      expect(switchable.get<typeof queuePayload>(KEYS.queue)?.default.inFlightId).toBe('feat-1');
      const rolledBackRow = sqliteStore.writerConnection.get<{ run_id: string }>(
        `SELECT run_id FROM runs WHERE run_id = 'run-batch-2'`
      );
      expect(rolledBackRow).toBeUndefined();

      // Post-cutover detached updateBatch must still throw PostCutoverMementoWriteForbiddenError.
      switchable.detachSqlite();
      await expect(
        switchable.updateBatch([
          { key: KEYS.run, value: { default: { ...runPayload.default, id: 'run-batch-3' } } },
          { key: KEYS.queue, value: { default: { requests: [], inFlightId: null } } }
        ])
      ).rejects.toBeInstanceOf(PostCutoverMementoWriteForbiddenError);
    } finally {
      sqliteStore.close();
    }
  });

  it('rolls back already-written legacy Memento entries when pre-cutover SwitchableOperationalMemento.updateBatch fails mid-batch (FR-009)', async () => {
    const legacy = createMemoryMemento();
    const origUpdate = legacy.update.bind(legacy);
    legacy.update = (key: string, value: unknown): Thenable<void> => {
      if (key === KEYS.queue) {
        return Promise.reject(new Error('legacy-queue-write-failed'));
      }
      return origUpdate(key, value);
    };
    const switchable = createSwitchableOperationalMemento(legacy);

    await expect(
      switchable.updateBatch([
        { key: KEYS.run, value: { default: { id: 'run-pre-cutover', status: 'running' } } },
        { key: KEYS.queue, value: { default: { requests: [], inFlightId: 'feat-1' } } }
      ])
    ).rejects.toThrow('legacy-queue-write-failed');

    // Compensating rollback restored KEYS.run back to undefined.
    expect(legacy.get(KEYS.run)).toBeUndefined();
    expect(switchable.get(KEYS.run)).toBeUndefined();
  });

  it('refuses updateBatch with QueueMutationRejected(durable-store-unavailable) and 0 legacy writes when requireDurableBatch is active without SQLite (FR-R7-11)', async () => {
    const legacy = createMemoryMemento();
    const switchable = createSwitchableOperationalMemento(legacy, undefined, {
      requireDurableBatch: true
    });
    switchable.setDurableBatchUnavailableReason('sqlite-init-failed');

    let caught: unknown;
    try {
      await switchable.updateBatch([
        { key: KEYS.run, value: { default: { id: 'run-refused', status: 'running' } } },
        { key: KEYS.queue, value: { default: { requests: [], inFlightId: 'feat-1' } } }
      ]);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(QueueMutationRejected);
    expect((caught as QueueMutationRejected).reason).toBe('durable-store-unavailable');
    expect((caught as QueueMutationRejected).message).toContain('sqlite-init-failed');
    expect(legacy.writes).toBe(0);
    expect(legacy.get(KEYS.run)).toBeUndefined();
    expect(legacy.get(KEYS.queue)).toBeUndefined();

    // Switching on requireDurableBatch dynamically after construction also fails closed.
    const legacy2 = createMemoryMemento();
    const dynamicSwitchable = createSwitchableOperationalMemento(legacy2);
    dynamicSwitchable.requireDurableBatch('storage-relocation-failed');
    await expect(
      dynamicSwitchable.updateBatch([
        { key: KEYS.run, value: { default: { id: 'run-refused-2', status: 'running' } } },
        { key: KEYS.queue, value: { default: { requests: [], inFlightId: 'feat-2' } } }
      ])
    ).rejects.toMatchObject({ reason: 'durable-store-unavailable' });
    expect(legacy2.writes).toBe(0);

    // Attaching SQLite restores durable atomic updateBatch without touching legacy Memento.
    const sqliteStore = SqliteApplicationStore.openInMemory();
    try {
      switchable.attachSqlite(sqliteStore, 'scope-durable-ready', () => 1_800_000_000_000);
      await switchable.flushCutoverAuthority();
      const writesAfterAttach = legacy.writes;
      expect(writesAfterAttach).toBe(1);
      expect(readCutoverAuthorityTombstone(legacy)?.scopeId).toBe('scope-durable-ready');
      await switchable.updateBatch([
        {
          key: KEYS.run,
          value: {
            default: {
              id: 'run-ready-1',
              featureId: 'feat-1',
              status: 'running',
              currentPhase: 'speckit-plan',
              startedAt: 1_800_000_000_000,
              lastTransitionAt: 1_800_000_000_000,
              pipeline: { id: 'default-pipeline', name: 'Default', phases: [] }
            }
          }
        },
        { key: KEYS.queue, value: { default: { requests: [{ id: 'feat-1', status: 'in-flight' }], inFlightId: 'feat-1' } } }
      ]);
      expect(legacy.writes).toBe(writesAfterAttach);
      expect(switchable.get<Record<string, { id: string } | undefined>>(KEYS.run)?.default?.id).toBe('run-ready-1');
    } finally {
      sqliteStore.close();
    }
  });

  it('keeps default pre-cutover SwitchableOperationalMemento in-memory fallback functional when requireDurableBatch is false (FR-R7-11)', async () => {
    const legacy = createMemoryMemento();
    const switchable = createSwitchableOperationalMemento(legacy);
    await switchable.updateBatch([
      { key: KEYS.run, value: { default: { id: 'run-fallback', status: 'running' } } },
      { key: KEYS.queue, value: { default: { requests: [], inFlightId: 'feat-fallback' } } }
    ]);
    expect(legacy.writes).toBe(2);
    expect(switchable.get<Record<string, { id: string } | undefined>>(KEYS.run)?.default?.id).toBe('run-fallback');
  });

  it('isolates malformed, primitive/null, and future-version connected runs across cutover, healthy sibling writes, retention pruning, relational projection, and two real-SQLite reopens (FR-R8-01 / 01-08)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-sqlite-r8-0108-'));
    try {
      const dbPath = join(tempDir, 'schegent-state.db');
      const scopeId = 'scope-r8-isolation';
      const now = 1_850_000_000_000;

      // 1. Healthy active composable sibling with controlState v1
      const healthyActive = createConnectedRun({
        connectedRunId: 'cr-healthy-active',
        workflowId: 'wf-main',
        graph: TEST_WORKFLOW_GRAPH,
        pipelines: TEST_PIPELINES,
        startedAt: now - 20_000,
        queueId: DEFAULT_QUEUE_ID,
        controlState: { version: 1, ledgerRunId: 'ledger-healthy-1' },
        invocations: {
          root: createInvocationFrame({
            invocationId: 'root',
            rootRunId: 'cr-healthy-active',
            parentInvocationId: null,
            parentCallNodeId: null,
            parentAttemptId: null,
            workflowId: 'wf-main',
            depth: 0,
            nodePath: '/n1',
            entryNodeId: 'n1',
            boundInputs: {},
            startedAt: now - 20_000
          })
        }
      });

      // 2. Older-supported Feature 088 (v9) record: absent queueId, invocations, and controlState
      const olderV9 = appendAttempt(
        createConnectedRun({
          connectedRunId: 'cr-older-v9',
          workflowId: 'wf-main',
          graph: TEST_WORKFLOW_GRAPH,
          pipelines: TEST_PIPELINES,
          startedAt: now - 30_000
        }),
        'n1',
        { queueItemId: 'legacy-q-item-1', startedAt: now - 29_000 }
      );

      // 3. Recent terminal valid run (kept) and expired > 90-day terminal valid run (evicted by retention)
      const recentTerm = makeValidTerminalConnectedRun('cr-recent-term', now - 10_000, now - 5_000);
      const expiredTerm = makeValidTerminalConnectedRun(
        'cr-expired-term',
        now - CONNECTED_RUNS_TERMINAL_RETENTION_MS - 100_000,
        now - CONNECTED_RUNS_TERMINAL_RETENTION_MS - 50_000
      );

      // 4. Malformed nested, primitive/null/array, and future-version entries (must survive byte-for-byte!)
      const refusedEntries: Record<string, unknown> = {
        'cr-bad-graph': { ...JSON.parse(JSON.stringify(healthyActive)), connectedRunId: 'cr-bad-graph', graph: null },
        'cr-bad-invocations': {
          ...JSON.parse(JSON.stringify(healthyActive)),
          connectedRunId: 'cr-bad-invocations',
          invocations: null
        },
        'cr-bad-nodes': { ...JSON.parse(JSON.stringify(healthyActive)), connectedRunId: 'cr-bad-nodes', nodes: null },
        'cr-bad-decisions': {
          ...JSON.parse(JSON.stringify(healthyActive)),
          connectedRunId: 'cr-bad-decisions',
          decisions: null
        },
        'cr-bad-closure': {
          ...JSON.parse(JSON.stringify(healthyActive)),
          connectedRunId: 'cr-bad-closure',
          frozenClosure: null
        },
        'cr-bad-control': {
          ...JSON.parse(JSON.stringify(healthyActive)),
          connectedRunId: 'cr-bad-control',
          controlState: null
        },
        'cr-bad-operand': {
          ...JSON.parse(JSON.stringify(olderV9)),
          connectedRunId: 'cr-bad-operand',
          decisions: [
            {
              nodeId: 'n1',
              attemptIndex: 0,
              decidedAt: now - 28_000,
              operands: [{ source: 'node-output', nodeId: 'n1', resolved: true, compared: 12345 }],
              connections: [{ index: 0, matched: true, isDefault: true }],
              defaultApplied: true,
              eligible: [0]
            }
          ],
          secretMarker: 'SECRET_MALFORMED_OPERAND_PAYLOAD'
        },
        'cr-raw-null': null,
        'cr-raw-number': 12345,
        'cr-raw-string': 'SECRET_PRIMITIVE_STRING_PAYLOAD',
        'cr-raw-boolean': false,
        'cr-raw-array': ['SECRET_ARRAY_PAYLOAD', 1, null],
        'cr-future-control-v2': {
          ...JSON.parse(JSON.stringify(healthyActive)),
          connectedRunId: 'cr-future-control-v2',
          controlState: { version: 2, ledgerRunId: 'SECRET_FUTURE_LEDGER_V2' }
        },
        'cr-future-schema-v99': {
          schemaVersion: 99,
          connectedRunId: 'cr-future-schema-v99',
          opaqueFutureField: { nested: 'SECRET_FUTURE_SCHEMA_99' }
        }
      };

      const expectedRefusedBytes = new Map<string, string>(
        Object.entries(refusedEntries).map(([id, val]) => [id, JSON.stringify(val)])
      );

      // Seed legacy Memento before SQLite cutover (simulating real pre-cutover state)
      const legacy = createMemoryMemento({
        [KEYS.schemaVersion]: 15,
        [KEYS.connectedRuns]: {
          'cr-healthy-active': JSON.parse(JSON.stringify(healthyActive)),
          'cr-older-v9': JSON.parse(JSON.stringify(olderV9)),
          'cr-recent-term': JSON.parse(JSON.stringify(recentTerm)),
          'cr-expired-term': JSON.parse(JSON.stringify(expiredTerm)),
          ...JSON.parse(JSON.stringify(refusedEntries))
        }
      });

      const readRawConnectedRunsFromSqlite = (sqlite: SqliteApplicationStore): Record<string, unknown> => {
        const kvRow = sqlite.writerConnection.get<{ payload_json: string }>(
          `SELECT payload_json FROM operational_kv_documents WHERE doc_namespace = ? AND doc_key = ?`,
          scopeId,
          KEYS.connectedRuns
        );
        expect(kvRow).toBeUndefined();
        const entityRows = sqlite.writerConnection.all<{ connected_run_id: string; payload_json: string }>(
          `SELECT connected_run_id, payload_json FROM operational_connected_runs WHERE scope_id = ? ORDER BY connected_run_id ASC`,
          scopeId
        );
        expect(entityRows.length).toBeGreaterThan(0);
        const out: Record<string, unknown> = {};
        for (const r of entityRows) {
          out[r.connected_run_id] = JSON.parse(r.payload_json);
        }
        return out;
      };

      const assertRefusedPreservedAndUnprojected = (sqlite: SqliteApplicationStore): void => {
        const rawDoc = readRawConnectedRunsFromSqlite(sqlite);
        for (const [id, expectedJson] of expectedRefusedBytes) {
          expect(Object.hasOwn(rawDoc, id), `refused entry ${id} must survive`).toBe(true);
          expect(JSON.stringify(rawDoc[id]), `refused entry ${id} bytes must match verbatim`).toBe(expectedJson);
        }
        const projectedRunIds = sqlite.writerConnection
          .all<{ run_id: string }>(`SELECT run_id FROM runs`)
          .map((r) => r.run_id);
        for (const refusedId of expectedRefusedBytes.keys()) {
          expect(projectedRunIds, `refused entry ${refusedId} must never project into runs table`).not.toContain(
            refusedId
          );
        }
      };

      // --- Session 1: Cutover + healthy sibling writes ---
      const warn1 = vi.fn();
      const logger1 = {
        warn: warn1,
        info: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
        sanitize: (s: string) => s
      } as unknown as ConstructorParameters<typeof WorkspaceStateStore>[1];

      const sqlite1 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const switchable1 = createSwitchableOperationalMemento(legacy);
        const backing1 = switchable1.attachSqlite(sqlite1, scopeId, () => now);
        expect(backing1.migrationOutcome?.completed).toBe(true);

        const store1 = new WorkspaceStateStore(switchable1, logger1);
        const loaded1 = store1.getConnectedRuns();
        // Valid runs loaded; expired >90d valid run evicted; refused entries isolated
        expect(Object.keys(loaded1).sort()).toEqual([
          'cr-healthy-active',
          'cr-older-v9',
          'cr-recent-term'
        ]);
        expect(resolveBoundQueueId(loaded1['cr-older-v9']!)).toBe(DEFAULT_QUEUE_ID);

        // Exactly 1 bounded warning per unchanged refused set, zero leaked payload bytes
        expect(warn1).toHaveBeenCalledTimes(1);
        const warnLine = String(warn1.mock.calls[0]?.[0]);
        expect(warnLine).toContain('cr-bad-graph (invariant-violation)');
        expect(warnLine).toContain('cr-raw-null (invariant-violation)');
        expect(warnLine).toContain('cr-future-control-v2 (unsupported-run-schema-version)');
        expect(warnLine).toContain('cr-future-schema-v99 (unsupported-run-schema-version)');
        for (const secret of [
          'SECRET_MALFORMED_OPERAND_PAYLOAD',
          'SECRET_PRIMITIVE_STRING_PAYLOAD',
          'SECRET_ARRAY_PAYLOAD',
          'SECRET_FUTURE_LEDGER_V2',
          'SECRET_FUTURE_SCHEMA_99'
        ]) {
          expect(warnLine).not.toContain(secret);
        }

        // Advance healthy active sibling via compareAndSetConnectedRun
        const advanced1 = upsertInvocationFrame(loaded1['cr-healthy-active']!, {
          ...loaded1['cr-healthy-active']!.invocations!.root!,
          activeNodeId: 'n2'
        });
        const cas1 = await store1.compareAndSetConnectedRun(advanced1, loaded1['cr-healthy-active']!.revision);
        expect(cas1.outcome).toBe('written');

        // Advance supported older v9 sibling too
        const advancedOlder = appendAttempt(loaded1['cr-older-v9']!, 'n2', {
          queueItemId: 'legacy-q-item-2',
          startedAt: now - 1_000
        });
        const casOlder = await store1.compareAndSetConnectedRun(advancedOlder, loaded1['cr-older-v9']!.revision);
        expect(casOlder.outcome).toBe('written');

        assertRefusedPreservedAndUnprojected(sqlite1);
        const projected1 = sqlite1.writerConnection
          .all<{ run_id: string }>(`SELECT run_id FROM runs`)
          .map((r) => r.run_id);
        expect(projected1).toContain('cr-healthy-active');
        expect(projected1).toContain('cr-older-v9');
      } finally {
        sqlite1.close();
      }

      // --- Session 2: First reopen + second healthy sibling advance ---
      const sqlite2 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const switchable2 = createSwitchableOperationalMemento(createMemoryMemento());
        switchable2.attachSqlite(sqlite2, scopeId, () => now + 10_000);
        const store2 = new WorkspaceStateStore(switchable2);

        const loaded2 = store2.getConnectedRuns();
        expect(Object.keys(loaded2).sort()).toEqual([
          'cr-healthy-active',
          'cr-older-v9',
          'cr-recent-term'
        ]);
        expect(loaded2['cr-healthy-active']!.revision).toBe(2);
        expect(loaded2['cr-healthy-active']!.invocations!.root!.activeNodeId).toBe('n2');
        expect(loaded2['cr-older-v9']!.nodes.n2!.attempts).toHaveLength(1);

        // Complete the healthy sibling on reopen #1
        const completed = upsertInvocationFrame(loaded2['cr-healthy-active']!, {
          ...loaded2['cr-healthy-active']!.invocations!.root!,
          activeNodeId: null,
          status: 'completed',
          completedAt: now + 9_000
        });
        expect((await store2.compareAndSetConnectedRun(completed, 2)).outcome).toBe('written');
        assertRefusedPreservedAndUnprojected(sqlite2);
      } finally {
        sqlite2.close();
      }

      // --- Session 3: Second reopen verification ---
      const sqlite3 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const warn3 = vi.fn();
        const logger3 = {
          warn: warn3,
          info: vi.fn(),
          error: vi.fn(),
          debug: vi.fn(),
          sanitize: (s: string) => s
        } as unknown as ConstructorParameters<typeof WorkspaceStateStore>[1];
        const switchable3 = createSwitchableOperationalMemento(createMemoryMemento());
        switchable3.attachSqlite(sqlite3, scopeId, () => now + 20_000);
        const store3 = new WorkspaceStateStore(switchable3, logger3);

        const loaded3 = store3.getConnectedRuns();
        expect(Object.keys(loaded3).sort()).toEqual([
          'cr-healthy-active',
          'cr-older-v9',
          'cr-recent-term'
        ]);
        expect(loaded3['cr-healthy-active']!.revision).toBe(3);
        expect(loaded3['cr-healthy-active']!.invocations!.root!.status).toBe('completed');
        expect(warn3).toHaveBeenCalledTimes(1);
        assertRefusedPreservedAndUnprojected(sqlite3);
      } finally {
        sqlite3.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('enforces the 512-entry cap exclusively on valid runs while preserving refused, primitive, future, and __proto__ entries outside eviction (FR-R8-01 / 01-08)', async () => {
    const sqliteStore = SqliteApplicationStore.openInMemory();
    try {
      const switchable = createSwitchableOperationalMemento(createMemoryMemento());
      const now = 1_850_000_000_000;
      switchable.attachSqlite(sqliteStore, 'scope-cap-opaque', () => now);

      // Build map with prototype-safe __proto__ + refused entries + 3 active + 550 terminal valid runs
      const rawMap = JSON.parse(
        '{"__proto__":{"connectedRunId":"__proto__","schemaVersion":7}}'
      ) as Record<string, unknown>;
      rawMap['refused-null'] = null;
      rawMap['refused-str'] = 'opaque-string';
      rawMap['refused-bad-graph'] = { connectedRunId: 'refused-bad-graph', graph: null };
      rawMap['refused-future-v2'] = {
        ...JSON.parse(JSON.stringify(makeValidTerminalConnectedRun('refused-future-v2', now - 1_000, now - 500))),
        controlState: { version: 2, ledgerRunId: 'future-ledger' }
      };

      for (let i = 0; i < 3; i += 1) {
        const id = `active-${i}`;
        rawMap[id] = makeValidActiveConnectedRun(id, now - 10_000, now - 5_000);
      }
      for (let i = 0; i < 550; i += 1) {
        const id = `term-${String(i).padStart(4, '0')}`;
        rawMap[id] = makeValidTerminalConnectedRun(
          id,
          now - (550 - i) * 1_000,
          now - (550 - i) * 500
        );
      }

      // Direct pruneConnectedRunsMap check
      const prunedDirect = pruneConnectedRunsMap(rawMap, {}, now) as Record<string, unknown>;
      expect(Object.hasOwn(prunedDirect, '__proto__')).toBe(true);
      expect(prunedDirect['refused-null']).toBeNull();
      expect(prunedDirect['refused-str']).toBe('opaque-string');
      expect(prunedDirect['refused-bad-graph']).toEqual({ connectedRunId: 'refused-bad-graph', graph: null });
      expect(prunedDirect['refused-future-v2']).toEqual(rawMap['refused-future-v2']);
      // 512 valid runs + 5 refused entries = 517 total entries
      expect(Object.keys(prunedDirect)).toHaveLength(CONNECTED_RUNS_CACHE_MAX + 5);
      expect(prunedDirect['active-0']).toBeDefined();
      expect(prunedDirect['term-0549']).toBeDefined();
      expect(prunedDirect['term-0000']).toBeUndefined();

      // End-to-end through SQLite update + relational projection
      await switchable.update(KEYS.connectedRuns, rawMap);
      const stored = switchable.get<Record<string, unknown>>(KEYS.connectedRuns)!;
      expect(Object.keys(stored)).toHaveLength(CONNECTED_RUNS_CACHE_MAX + 5);
      expect(Object.hasOwn(stored, '__proto__')).toBe(true);
      expect(stored['refused-null']).toBeNull();
      expect(stored['refused-str']).toBe('opaque-string');
      expect(stored['refused-future-v2']).toEqual(rawMap['refused-future-v2']);

      const projectedIds = new Set(
        sqliteStore.writerConnection.all<{ run_id: string }>(`SELECT run_id FROM runs`).map((r) => r.run_id)
      );
      expect(projectedIds.has('__proto__')).toBe(false);
      expect(projectedIds.has('refused-null')).toBe(false);
      expect(projectedIds.has('refused-str')).toBe(false);
      expect(projectedIds.has('refused-bad-graph')).toBe(false);
      expect(projectedIds.has('refused-future-v2')).toBe(false);
      expect(projectedIds.has('active-0')).toBe(true);
      expect(projectedIds.has('term-0549')).toBe(true);
    } finally {
      sqliteStore.close();
    }
  });

  it('isolates an over-depth (>128) corrupted connectedRuns entry on SQLite reload and read-only reopen without wiping healthy siblings (FR-R8-01)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-sqlite-over-depth-'));
    try {
      const dbPath = join(tempDir, 'schegent-state.db');
      const scopeId = 'scope-over-depth';
      const now = 1_860_000_000_000;
      const healthy = makeValidActiveConnectedRun('cr-healthy-sibling', now - 5_000, now - 1_000);

      // Build a 140-level nested JSON payload exceeding MAX_OPERATIONAL_JSON_DEPTH (128).
      let deepPayload: Record<string, unknown> = { secret: 'SECRET_OVER_DEPTH_PAYLOAD' };
      for (let i = 0; i < 140; i += 1) {
        deepPayload = { nested: deepPayload };
      }
      const rawJson = JSON.stringify({
        'cr-healthy-sibling': healthy,
        'cr-over-depth': deepPayload
      });

      const sqlite1 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const warn = vi.fn();
        const logger = {
          warn,
          info: vi.fn(),
          error: vi.fn(),
          debug: vi.fn(),
          sanitize: (s: string) => s
        } as unknown as Parameters<typeof createSwitchableOperationalMemento>[1];
        const switchable1 = createSwitchableOperationalMemento(createMemoryMemento(), logger);
        switchable1.attachSqlite(sqlite1, scopeId, () => now);

        // Inject corrupted raw JSON directly into SQLite operational_kv_documents
        sqlite1.writerConnection.run(
          `INSERT INTO operational_kv_documents (
            doc_namespace, doc_key, revision, schema_version, payload_json, payload_bytes, is_terminal, updated_at_ms
          ) VALUES (?, ?, 1, 1, ?, ?, 0, ?)
          ON CONFLICT(doc_namespace, doc_key) DO UPDATE SET
            revision = operational_kv_documents.revision + 1,
            payload_json = excluded.payload_json,
            payload_bytes = excluded.payload_bytes,
            updated_at_ms = excluded.updated_at_ms`,
          scopeId,
          KEYS.connectedRuns,
          rawJson,
          Buffer.byteLength(rawJson, 'utf8'),
          now
        );

        switchable1.reloadSqliteCache();
        const reloaded = switchable1.get<Record<string, unknown>>(KEYS.connectedRuns);
        expect(reloaded).toBeDefined();
        expect(Object.keys(reloaded!).sort()).toEqual(['cr-healthy-sibling', 'cr-over-depth']);
        expect(Object.isFrozen(reloaded!['cr-healthy-sibling'])).toBe(true);
        // Over-depth entry is replaced with a frozen opaque tombstone (zero raw payload) so
        // `getConnectedRunPresence('cr-over-depth')` stays `'unreadable-refused'` instead of `'absent'`.
        expect(reloaded!['cr-over-depth']).toEqual({ __schegentQuarantined: 'unfreezable' });
        expect(Object.isFrozen(reloaded!['cr-over-depth'])).toBe(true);
        expect(JSON.stringify(reloaded)).not.toContain('SECRET_OVER_DEPTH_PAYLOAD');
        expect(warn).toHaveBeenCalledWith(
          'quarantined unfreezable connectedRuns entries on reload',
          expect.objectContaining({ count: 1, keys: ['cr-over-depth'] })
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET_OVER_DEPTH_PAYLOAD');

        // Read-only snapshot reopen also isolates the over-depth entry behind the opaque tombstone
        // and keeps the healthy sibling readable
        const follower = createSwitchableOperationalMemento(createMemoryMemento());
        expect(follower.attachReadOnlySnapshotIfPresent(dbPath, scopeId)).toBe(true);
        const followerRuns = follower.get<Record<string, unknown>>(KEYS.connectedRuns);
        expect(Object.keys(followerRuns ?? {}).sort()).toEqual(['cr-healthy-sibling', 'cr-over-depth']);
        expect(followerRuns?.['cr-over-depth']).toEqual({ __schegentQuarantined: 'unfreezable' });

        // Subsequent writes to healthy siblings succeed cleanly while preserving the quarantine tombstone
        const secondHealthy = makeValidActiveConnectedRun('cr-healthy-second', now, now);
        await switchable1.update(KEYS.connectedRuns, {
          ...reloaded!,
          'cr-healthy-second': secondHealthy
        });
        expect(Object.keys(switchable1.get<Record<string, unknown>>(KEYS.connectedRuns)!).sort()).toEqual([
          'cr-healthy-second',
          'cr-healthy-sibling',
          'cr-over-depth'
        ]);
      } finally {
        sqlite1.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('quarantines cyclic, unserializable, over-depth, oversized, and excess-count refused entries without wedging healthy sibling writes (FR-R8-01)', async () => {
    const sqliteStore = SqliteApplicationStore.openInMemory();
    try {
      const warn = vi.fn();
      const logger = {
        warn,
        info: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
        sanitize: (s: string) => s
      } as unknown as Parameters<typeof createSwitchableOperationalMemento>[1];
      const switchable = createSwitchableOperationalMemento(createMemoryMemento(), logger);
      const now = 1_860_000_000_000;
      switchable.attachSqlite(sqliteStore, 'scope-refused-bounds', () => now);

      const healthy = makeValidActiveConnectedRun('cr-healthy', now - 1_000, now - 500);
      const cyclic: Record<string, unknown> = { connectedRunId: 'cr-cyclic', secret: 'SECRET_CYCLIC' };
      cyclic.self = cyclic;

      let overDepth: Record<string, unknown> = { secret: 'SECRET_DEEP' };
      for (let i = 0; i < 140; i += 1) overDepth = { child: overDepth };

      const rawMap: Record<string, unknown> = {
        'cr-healthy': healthy,
        'cr-future-keep': { schemaVersion: 99, connectedRunId: 'cr-future-keep' },
        'cr-cyclic': cyclic,
        'cr-bigint': { connectedRunId: 'cr-bigint', amount: BigInt(42) },
        'cr-over-depth': overDepth,
        'cr-oversized': {
          schemaVersion: 99,
          blob: 'x'.repeat(CONNECTED_RUNS_REFUSED_MAX_BYTES + 1024)
        }
      };

      await switchable.update(KEYS.connectedRuns, rawMap);
      const stored = switchable.get<Record<string, unknown>>(KEYS.connectedRuns)!;
      expect(Object.keys(stored).sort()).toEqual(Object.keys(rawMap).sort());
      for (const id of ['cr-cyclic', 'cr-bigint', 'cr-over-depth', 'cr-oversized']) {
        expect(stored[id]).toBeNull();
      }
      expect(warn).toHaveBeenCalledWith(
        'quarantined refused connectedRuns entries during prune',
        expect.objectContaining({ unsafeCount: 3, budgetCount: 1 })
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET_CYCLIC');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET_DEEP');

      // Refused count cap enforcement: > CONNECTED_RUNS_REFUSED_MAX_COUNT refused entries stay bounded
      const manyRefused: Record<string, unknown> = { 'cr-healthy': healthy };
      for (let i = 0; i < CONNECTED_RUNS_REFUSED_MAX_COUNT + 40; i += 1) {
        manyRefused[`refused-${i}`] = { schemaVersion: 99, index: i };
      }
      const prunedMany = pruneConnectedRunsMap(manyRefused, {}, now) as Record<string, unknown>;
      expect(Object.keys(prunedMany)).toHaveLength(CONNECTED_RUNS_REFUSED_MAX_COUNT + 41);
      expect(prunedMany[`refused-${CONNECTED_RUNS_REFUSED_MAX_COUNT}`]).toBeNull();
      expect(prunedMany['cr-healthy']).toBeDefined();

      for (let i = 0; i <= CONNECTED_RUNS_TOMBSTONE_MAX_COUNT; i += 1) {
        manyRefused[`opaque-${i}`] = null;
      }
      await expect(switchable.update(KEYS.connectedRuns, manyRefused)).rejects.toThrow('CONNECTED_RUN_QUARANTINE_FULL');
      switchable.reloadSqliteCache();
      expect(switchable.get(KEYS.connectedRuns)).toEqual(stored);

      // Prototype-safe owner resolver never treats Object.prototype keys as live connected runs
      const store = new WorkspaceStateStore(switchable);
      const resolveOwner = buildOwnerResolver(store);
      expect(resolveOwner('run', 'constructor')).toBe('settled');
      expect(resolveOwner('run', 'toString')).toBe('settled');
      expect(resolveOwner('run', 'cr-healthy')).toBe('live');
    } finally {
      sqliteStore.close();
    }
  });

  it('persists durable cutover tombstone, backfills already-cut-over workspaces, and fails closed without legacy fallback when SQLite is absent (F-02)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-cutover-tombstone-'));
    try {
      const dbPath = join(tempDir, 'schegent-state.db');
      const scopeId = 'scope-tombstone';

      // Pre-cutover legacy memento has stale state.
      const legacy = createMemoryMemento({
        [KEYS.queueDefaultId]: 'stale-legacy-queue',
        [KEYS.lock]: { ownerId: 'owner-1', acquiredAt: 100, heartbeatAt: 200 }
      });

      // Simulate an already-cut-over DB that predates the tombstone (legacy has no tombstone yet).
      const sqlite1 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const preBackfill = createSwitchableOperationalMemento(createMemoryMemento());
        preBackfill.attachSqlite(sqlite1, scopeId, () => 1_700_000_000_000);
        await preBackfill.update(KEYS.queueDefaultId, 'sqlite-live-queue');
      } finally {
        sqlite1.close();
      }
      expect(readCutoverAuthorityTombstone(legacy)).toBeNull();

      // Re-attaching an already-cut-over DB backfills the tombstone idempotently onto legacyMemento.
      const sqlite2 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const switchable = createSwitchableOperationalMemento(legacy);
        switchable.attachSqlite(sqlite2, scopeId, () => 1_700_000_500_000);
        await switchable.flushCutoverAuthority();
        expect(readCutoverAuthorityTombstone(legacy)).toEqual({
          scopeId,
          cutoverAt: 1_700_000_500_000
        });
        expect(legacy.writes).toBe(1);

        // Re-attaching the same scope does not rewrite the tombstone.
        switchable.attachSqlite(sqlite2, scopeId, () => 1_700_000_900_000);
        await switchable.flushCutoverAuthority();
        expect(legacy.writes).toBe(1);
      } finally {
        sqlite2.close();
      }

      // Simulate restart where DB is lost/unavailable: fresh SwitchableOperationalMemento sees tombstone!
      const warn = vi.fn();
      const logger = {
        warn,
        info: vi.fn(),
        error: vi.fn(),
        debug: vi.fn()
      } as unknown as Parameters<typeof createSwitchableOperationalMemento>[1];
      const postLoss = createSwitchableOperationalMemento(legacy, logger, { requireDurableBatch: true });
      postLoss.setDurableBatchUnavailableReason('sqlite-database-missing-after-cutover');

      expect(postLoss.isPostCutoverAuthorityActive()).toBe(true);
      expect(postLoss.hasCutoverAuthorityForScope(scopeId)).toBe(true);
      expect(postLoss.getCutoverAuthorityStatus()).toEqual({
        mode: 'sqlite-unavailable-post-cutover',
        scopeId,
        cutoverAt: 1_700_000_500_000,
        reason: 'sqlite-database-missing-after-cutover'
      });

      // Operational reads do NOT resurrect stale legacy state; passthrough keys still work.
      expect(postLoss.get(KEYS.queueDefaultId)).toBeUndefined();
      expect(postLoss.get(KEYS.lock)).toEqual({ ownerId: 'owner-1', acquiredAt: 100, heartbeatAt: 200 });
      expect(postLoss.get(KEYS.sqliteCutoverAuthority)).toEqual({
        scopeId,
        cutoverAt: 1_700_000_500_000
      });

      const writesBeforeRefusal = legacy.writes;
      // Single-key operational write refused with durable-store-unavailable.
      await expect(postLoss.update(KEYS.queueDefaultId, 'new-val')).rejects.toMatchObject({
        name: 'QueueMutationRejected',
        reason: 'durable-store-unavailable'
      });
      // Batch operational write refused with durable-store-unavailable.
      await expect(
        postLoss.updateBatch([
          { key: KEYS.queueDefaultId, value: 'new-val' },
          { key: KEYS.queue, value: { default: { requests: [], inFlightId: null } } }
        ])
      ).rejects.toMatchObject({
        name: 'QueueMutationRejected',
        reason: 'durable-store-unavailable'
      });
      expect(legacy.writes).toBe(writesBeforeRefusal);
      expect(legacy.get(KEYS.queueDefaultId)).toBe('stale-legacy-queue');

      // Sanitized operator warning logged once for the unavailable post-cutover state.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('sqlite cutover authority active');

      // Passthrough ownership writes remain allowed.
      await postLoss.update(KEYS.lock, { ownerId: 'owner-2', acquiredAt: 300, heartbeatAt: 400 });
      expect(legacy.get(KEYS.lock)).toEqual({ ownerId: 'owner-2', acquiredAt: 300, heartbeatAt: 400 });

      // Attempting to attach a blank SQLite DB without a sentinel against a tombstoned legacy memento
      // refuses to re-import stale legacy state.
      const blankSqlite = SqliteApplicationStore.openInMemory();
      try {
        let attachErr: unknown;
        try {
          postLoss.attachSqlite(blankSqlite, scopeId, () => 1_700_001_000_000);
        } catch (err) {
          attachErr = err;
        }
        expect(attachErr).toBeInstanceOf(QueueMutationRejected);
        expect((attachErr as QueueMutationRejected).reason).toBe('durable-store-unavailable');
        expect(postLoss.isSqliteAttached()).toBe(false);
      } finally {
        blankSqlite.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not skip detached-writer updates that equal stale readOnlyCache when live SQLite diverged', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-detached-stale-cache-'));
    try {
      const dbPath = join(tempDir, 'schegent-state.db');
      const scopeId = 'scope-detached-stale';
      const legacy = createMemoryMemento();
      const switchable = createSwitchableOperationalMemento(legacy);

      const store1 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        switchable.attachSqlite(store1, scopeId, () => 1_800_000_000_000);
        await switchable.update(KEYS.queueDefaultId, 'alpha');
        switchable.configureDetachedTrustedSqliteWriter({
          databasePath: dbPath,
          scopeId,
          canWrite: () => true,
          openStore: (p) => new SqliteApplicationStore({ databasePath: p, journalMode: 'wal' })
        });
        // Detach snapshots `readOnlyCache` with `queueDefaultId = 'alpha'`.
        switchable.detachSqlite();
      } finally {
        store1.close();
      }

      // Live SQLite diverges externally to 'beta' while readOnlyCache still holds 'alpha'.
      const external = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const extMem = createSwitchableOperationalMemento(createMemoryMemento());
        extMem.attachSqlite(external, scopeId, () => 1_800_000_005_000);
        await extMem.update(KEYS.queueDefaultId, 'beta');
      } finally {
        external.close();
      }

      // Single-key detached write for 'alpha' (matching stale readOnlyCache!) MUST still write to live SQLite.
      await switchable.update(KEYS.queueDefaultId, 'alpha');
      const verify1 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const check1 = createSwitchableOperationalMemento(createMemoryMemento());
        check1.attachSqlite(verify1, scopeId, () => 1_800_000_010_000);
        expect(check1.get(KEYS.queueDefaultId)).toBe('alpha');
        // Mutate live DB to 'gamma' while detached readOnlyCache still holds 'alpha'.
        await check1.update(KEYS.queueDefaultId, 'gamma');
      } finally {
        verify1.close();
      }

      // Batch detached write for 'alpha' (matching stale readOnlyCache!) MUST also write to live SQLite.
      await switchable.updateBatch([{ key: KEYS.queueDefaultId, value: 'alpha' }]);
      const verify2 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const check2 = createSwitchableOperationalMemento(createMemoryMemento());
        check2.attachSqlite(verify2, scopeId, () => 1_800_000_020_000);
        expect(check2.get(KEYS.queueDefaultId)).toBe('alpha');
      } finally {
        verify2.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('refuses mixed passthrough and operational entries in updateBatch with MixedOperationalBatchError', async () => {
    const legacy = createMemoryMemento();
    const switchable = createSwitchableOperationalMemento(legacy);

    // Pre-cutover refusal with zero writes.
    await expect(
      switchable.updateBatch([
        { key: KEYS.lock, value: { ownerId: 'owner-1', acquiredAt: 1, heartbeatAt: 1 } },
        { key: KEYS.queueDefaultId, value: 'alpha' }
      ])
    ).rejects.toBeInstanceOf(MixedOperationalBatchError);
    expect(legacy.writes).toBe(0);

    // Post-cutover refusal with zero writes to either store.
    const sqliteStore = SqliteApplicationStore.openInMemory();
    try {
      switchable.attachSqlite(sqliteStore, 'scope-mixed-batch', () => 1_800_000_000_000);
      await switchable.flushCutoverAuthority();
      const writesAfterAttach = legacy.writes;
      await expect(
        switchable.updateBatch([
          { key: KEYS.executionLeases, value: { default: { ownerId: 'owner-1', acquiredAt: 1, heartbeatAt: 1 } } },
          { key: KEYS.queueDefaultId, value: 'beta' }
        ])
      ).rejects.toBeInstanceOf(MixedOperationalBatchError);
      expect(legacy.writes).toBe(writesAfterAttach);
      expect(switchable.get(KEYS.queueDefaultId)).toBeUndefined();
    } finally {
      sqliteStore.close();
    }
  });

  it('persists pending-head shifted task positions in SQLite operational_tasks and reloads in shifted order (261 BUG-002 T038)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-sqlite-pending-head-'));
    const makeTask = (id: string, position: number) => ({
      id,
      description: `task ${id}`,
      enqueuedAt: 1_800_000_000_000,
      createdAt: 1_800_000_000_000,
      startedAt: null,
      updatedAt: 1_800_000_000_000,
      completedAt: null,
      status: 'pending' as const,
      queueId: DEFAULT_QUEUE_ID,
      position,
      pauseCause: null,
      runId: null,
      retryCount: 0,
      lastError: null,
      pausedReason: null
    });
    try {
      const dbPath = join(tempDir, 'schegent-state.db');
      const scopeId = 'scope-pending-head';

      const sqlite1 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const mem1 = createSwitchableOperationalMemento(createMemoryMemento());
        mem1.attachSqlite(sqlite1, scopeId, () => 1_800_000_000_000);
        const state1 = new WorkspaceStateStore(mem1);
        await state1.initialize();

        await state1.insertPendingRequest(makeTask('a1', 0));
        await state1.insertPendingRequest(makeTask('b1', 1));
        await state1.insertPendingRequest(makeTask('c1', 2));

        const beforeFinish = state1.getQueue(DEFAULT_QUEUE_ID);
        await state1.setQueue({
          ...beforeFinish,
          requests: beforeFinish.requests.map((task) =>
            task.id === 'a1' ? { ...task, status: 'completed' as const } : task
          )
        });

        const beforeInsertRows = sqlite1.writerConnection.all<{
          task_id: string;
          revision: number;
        }>(
          'SELECT task_id, revision FROM operational_tasks WHERE scope_id = ? AND queue_id = ?',
          scopeId,
          DEFAULT_QUEUE_ID
        );
        const revBefore = new Map(beforeInsertRows.map((row) => [row.task_id, row.revision]));

        await state1.insertPendingRequest(makeTask('a2', 0), { placement: 'pending-head' });

        // `operational_tasks.position` preserves the `queue.requests` array index for
        // lossless Migration 9 round-trips, while each task's logical queue slot lives
        // in `payload_json.position`. Every shifted row must be incrementally upserted
        // (revision incremented) while unchanged rows (completed `a1`) stay untouched.
        const rows = sqlite1.writerConnection
          .all<{ task_id: string; revision: number; status: string; payload_json: string }>(
            'SELECT task_id, revision, status, payload_json FROM operational_tasks WHERE scope_id = ? AND queue_id = ?',
            scopeId,
            DEFAULT_QUEUE_ID
          );
        const parsedRows = rows
          .map((row) => {
            const payload = JSON.parse(row.payload_json) as { position: number };
            return {
              id: row.task_id,
              status: row.status,
              position: payload.position,
              revision: row.revision
            };
          })
          .sort((left, right) => left.position - right.position);

        expect(parsedRows.map((row) => [row.id, row.status, row.position])).toEqual([
          ['a1', 'completed', 0],
          ['a2', 'pending', 1],
          ['b1', 'pending', 2],
          ['c1', 'pending', 3]
        ]);
        const revAfter = new Map(parsedRows.map((row) => [row.id, row.revision]));
        expect(revAfter.get('a1')).toBe(revBefore.get('a1'));
        expect(revAfter.get('a2')).toBe(1);
        expect(revAfter.get('b1')).toBe((revBefore.get('b1') ?? 0) + 1);
        expect(revAfter.get('c1')).toBe((revBefore.get('c1') ?? 0) + 1);
      } finally {
        sqlite1.close();
      }

      const sqlite2 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const mem2 = createSwitchableOperationalMemento(createMemoryMemento());
        mem2.attachSqlite(sqlite2, scopeId, () => 1_800_000_010_000);
        const state2 = new WorkspaceStateStore(mem2);
        await state2.initialize();

        const reloaded = state2.getRequestsForQueue(DEFAULT_QUEUE_ID);
        expect(reloaded.map((task) => [task.id, task.status, task.position])).toEqual([
          ['a1', 'completed', 0],
          ['a2', 'pending', 1],
          ['b1', 'pending', 2],
          ['c1', 'pending', 3]
        ]);
        const firstPending = reloaded.find((task) => task.status === 'pending');
        expect(firstPending?.id).toBe('a2');
      } finally {
        sqlite2.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('303 BUG-003 (FR-002a, SC-015): deleting non-terminal connectedRuns cancels SQLite runs rows without cascade loss, preserves pruned terminal rows, and reconciles pre-existing orphaned rows on reopen', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-303-bug003-'));
    const dbPath = join(tempDir, 'state.db');
    const scopeId = 'scope-303-bug003';
    const t0 = 1_800_000_000_000;
    let now = t0;

    try {
      const sqlite1 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const mem1 = createSwitchableOperationalMemento(createMemoryMemento());
        mem1.attachSqlite(sqlite1, scopeId, () => now);
        const state1 = new WorkspaceStateStore(mem1);
        await state1.initialize();

        const makeRun = (
          id: string,
          frameStatus: 'in-flight' | 'paused' | 'completed' | 'failed' | 'canceled',
          startedAt: number,
          withActiveAttempt = false
        ): ConnectedWorkflowRun => {
          const base = createConnectedRun({
            connectedRunId: id,
            workflowId: TEST_WORKFLOW_GRAPH.workflowId,
            graph: TEST_WORKFLOW_GRAPH,
            pipelines: TEST_PIPELINES,
            startedAt,
            queueId: DEFAULT_QUEUE_ID
          });
          let frame: WorkflowInvocationFrame = {
            ...createInvocationFrame({
              invocationId: `${id}:root`,
              rootRunId: id,
              parentInvocationId: null,
              parentCallNodeId: null,
              parentAttemptId: null,
              workflowId: TEST_WORKFLOW_GRAPH.workflowId,
              depth: 0,
              nodePath: 'root',
              entryNodeId: 'n1',
              boundInputs: {},
              startedAt
            }),
            activeNodeId: frameStatus === 'in-flight' || frameStatus === 'paused' ? 'n1' : null,
            status: frameStatus,
            ...(frameStatus === 'paused'
              ? {
                  controlMarkers: pauseInvocationControlMarkers(
                    undefined,
                    startedAt + 50,
                    'operator-pause'
                  )
                }
              : {}),
            ...(frameStatus === 'completed' || frameStatus === 'failed' || frameStatus === 'canceled'
              ? { completedAt: startedAt + 100 }
              : {})
          };
          if (withActiveAttempt) {
            frame = recordNodeAttempt(frame, {
              attemptId: `${id}:n1:1`,
              attemptIndex: 1,
              rootRunId: id,
              invocationId: `${id}:root`,
              parentInvocationId: null,
              nodePath: 'n1',
              nodeId: 'n1',
              nodeKind: 'phase',
              targetDefinitionId: 'p-main',
              status: 'in-flight',
              startedAt,
              queueItemId: `qi-${id}`,
              inputEnvelope: {
                envelopeId: `env-${id}-n1`,
                invocationId: `${id}:root`,
                targetNodeId: 'n1',
                source: 'launch',
                inputsByPort: {},
                localInputs: [],
                outputTargetOverrides: [],
                acceptedAt: startedAt
              },
              declaredOutputs: {}
            });
          }
          return upsertInvocationFrame(base, frame);
        };

        // Seed queued (in-flight frame, no executing attempt), running (active attempt), and paused connected runs.
        await state1.compareAndSetConnectedRun(makeRun('cr-queued', 'in-flight', t0), 0);
        await state1.compareAndSetConnectedRun(makeRun('cr-running', 'in-flight', t0, true), 0);
        await state1.compareAndSetConnectedRun(makeRun('cr-paused', 'paused', t0), 0);
        // Seed an old terminal run that retention-pruning will evict on next write.
        const oldTs = t0 - CONNECTED_RUNS_TERMINAL_RETENTION_MS - 60_000;
        await state1.compareAndSetConnectedRun(makeRun('cr-done-old', 'completed', oldTs), 0);
        // Seed terminal failed & canceled runs directly kept then deleted/pruned.
        await state1.compareAndSetConnectedRun(makeRun('cr-failed', 'failed', t0), 0);

        // Attach a child row in run_inputs to verify UPDATE (no ON DELETE CASCADE loss).
        sqlite1.writerConnection.run(
          `INSERT INTO run_inputs (run_id, input_key, value_json, redacted_digest_sha256)
           VALUES ('cr-running', 'k1', '"v1"', '0000000000000000000000000000000000000000000000000000000000000000')`
        );
        // Seed a fresh completed row that will be expired by advancing the clock on deletion.
        await state1.compareAndSetConnectedRun(makeRun('cr-done-fresh', 'completed', t0), 0);
        expect(
          sqlite1.writerConnection.get<{ status: string }>(
            `SELECT status FROM runs WHERE run_id = 'cr-done-fresh'`
          )?.status
        ).toBe('succeeded');

        // Advance time only slightly and explicitly delete the 3 non-terminal runs + cr-failed.
        now = t0 + 5_000;
        await state1.deleteConnectedRuns(['cr-queued', 'cr-running', 'cr-paused', 'cr-failed']);

        for (const id of ['cr-queued', 'cr-running', 'cr-paused']) {
          const row = sqlite1.writerConnection.get<{
            status: string;
            completed_at_ms: number | null;
            terminal_reason: string | null;
          }>(`SELECT status, completed_at_ms, terminal_reason FROM runs WHERE run_id = ?`, id);
          expect(row).toEqual({
            status: 'cancelled',
            completed_at_ms: now,
            terminal_reason: 'connected-run-deleted'
          });
        }
        // Child run_inputs row survives and foreign_key_check is clean.
        expect(
          sqlite1.writerConnection.get<{ cnt: number }>(
            `SELECT COUNT(*) AS cnt FROM run_inputs WHERE run_id = 'cr-running'`
          )?.cnt
        ).toBe(1);
        expect(sqlite1.writerConnection.all(`PRAGMA foreign_key_check`)).toEqual([]);

        // Already-terminal row deleted/pruned keeps its terminal status unchanged.
        expect(
          sqlite1.writerConnection.get<{ status: string; terminal_reason: string | null }>(
            `SELECT status, terminal_reason FROM runs WHERE run_id = 'cr-failed'`
          )
        ).toEqual({ status: 'failed', terminal_reason: null });

        // Retention-pruning cr-done-fresh after 90+ days MUST leave its SQLite row 'succeeded'.
        now = t0 + CONNECTED_RUNS_TERMINAL_RETENTION_MS + 10_000;
        await state1.compareAndSetConnectedRun(makeRun('cr-keep', 'in-flight', now), 0);
        expect(state1.getConnectedRun('cr-done-fresh')).toBeNull();
        expect(
          sqlite1.writerConnection.get<{ status: string; terminal_reason: string | null }>(
            `SELECT status, terminal_reason FROM runs WHERE run_id = 'cr-done-fresh'`
          )
        ).toEqual({ status: 'succeeded', terminal_reason: null });

        // (c) Simulate a pre-existing orphaned stale 'running' row (specgent-dev d2979aa0 shape)
        // alongside a live leaf run present in operational_runs.
        sqlite1.writerConnection.run(
          `INSERT INTO runs (run_id, workspace_id, workflow_id, frozen_closure_id, status, revision,
            current_step_id, started_at_ms, completed_at_ms, terminal_reason, created_at_ms, updated_at_ms, queue_id)
           VALUES ('cr-stale-orphan', ?, 'wf-main', NULL, 'running', 1, NULL, ?, NULL, NULL, ?, ?, 'default')`,
          scopeId,
          t0,
          t0,
          t0
        );
        sqlite1.writerConnection.run(
          `INSERT INTO runs (run_id, workspace_id, workflow_id, frozen_closure_id, status, revision,
            current_step_id, started_at_ms, completed_at_ms, terminal_reason, created_at_ms, updated_at_ms, queue_id)
           VALUES ('leaf-live-1', ?, 'p-main', NULL, 'running', 1, NULL, ?, NULL, NULL, ?, ?, 'default')`,
          scopeId,
          t0,
          t0,
          t0
        );
        sqlite1.writerConnection.run(
          `INSERT INTO operational_runs (scope_id, queue_id, run_id, revision, feature_id, status, current_phase,
            started_at_ms, last_transition_at_ms, failure_cause, payload_json)
           VALUES (?, 'default', 'leaf-live-1', 1, 'feat-1', 'running', 'p-main', ?, ?, NULL, '{}')`,
          scopeId,
          t0,
          t0
        );
      } finally {
        sqlite1.close();
      }

      // Reopen backing: pre-existing orphan reconciles idempotently without touching cr-keep or leaf-live-1.
      const reopenTime = now + 5_000;
      const sqlite2 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const mem2 = createSwitchableOperationalMemento(createMemoryMemento());
        mem2.attachSqlite(sqlite2, scopeId, () => reopenTime);
        expect(
          sqlite2.writerConnection.get<{ status: string; terminal_reason: string | null }>(
            `SELECT status, terminal_reason FROM runs WHERE run_id = 'cr-stale-orphan'`
          )
        ).toEqual({ status: 'cancelled', terminal_reason: 'connected-run-deleted' });
        expect(
          sqlite2.writerConnection.get<{ status: string }>(
            `SELECT status FROM runs WHERE run_id = 'leaf-live-1'`
          )?.status
        ).toBe('running');
        expect(
          sqlite2.writerConnection.get<{ status: string }>(
            `SELECT status FROM runs WHERE run_id = 'cr-keep'`
          )?.status
        ).toBe('queued');
      } finally {
        sqlite2.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('attaches SQLite as authoritative when retain-source fails after publish-authority so later edits are never lost (M120)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-m120-retain-'));
    try {
      const dbPath = join(tempDir, 'schegent-state.db');
      const scopeId = 'scope-m120-retain';
      const legacy = createMemoryMemento({
        [KEYS.queueDefaultId]: 'initial-q',
        [KEYS.history]: [{ id: 'h-init' }]
      });
      const sqliteStore = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      const wrappedStore: typeof sqliteStore = Object.assign(
        Object.create(Object.getPrototypeOf(sqliteStore) as object),
        sqliteStore,
        {
          migration: {
            runMigrationThroughRetainSource: (
              input: Parameters<typeof sqliteStore.migration.runMigrationThroughRetainSource>[0]
            ) =>
              sqliteStore.migration.runMigrationThroughRetainSource({
                ...input,
                failAtStage: 'retain-source'
              })
          }
        }
      );

      try {
        const first = createSwitchableOperationalMemento(legacy);
        const backing = first.attachSqlite(wrappedStore, scopeId, () => 1_700_000_100_000);
        await first.flushCutoverAuthority();
        expect(backing.migrationOutcome?.completed).toBe(false);
        expect(backing.migrationOutcome?.currentStage).toBe('retain-source');
        expect(sqliteStore.cutoverGuard.getSentinel(scopeId)?.authority).toBe('sqlite');
        expect(first.isSqliteAttached()).toBe(true);
        expect(first.getCutoverAuthorityStatus().mode).toBe('sqlite-primary');
        expect(readCutoverAuthorityTombstone(legacy)?.scopeId).toBe(scopeId);

        const writesAfterTombstone = legacy.writes;
        await first.update(KEYS.queueDefaultId, 'edited-after-retain-fail');
        expect(legacy.writes).toBe(writesAfterTombstone);
        expect(legacy.get<string>(KEYS.queueDefaultId)).toBe('initial-q');
        expect(first.get<string>(KEYS.queueDefaultId)).toBe('edited-after-retain-fail');
      } finally {
        sqliteStore.close();
      }

      // Second attach sees the edit committed after retain-source failed — zero loss.
      const sqliteStore2 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const second = createSwitchableOperationalMemento(legacy);
        second.attachSqlite(sqliteStore2, scopeId, () => 1_700_000_200_000);
        expect(second.get<string>(KEYS.queueDefaultId)).toBe('edited-after-retain-fail');
      } finally {
        sqliteStore2.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('fences legacy writes and falls back to SQLite snapshot when attachSqlite throws after publish-authority (M120)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-m120-postpub-throw-'));
    try {
      const dbPath = join(tempDir, 'schegent-state.db');
      const scopeId = 'scope-m120-throw';
      const legacy = createMemoryMemento({
        [KEYS.queueDefaultId]: 'from-sqlite-snapshot',
        [KEYS.history]: [{ id: 'h-snap' }]
      });
      const sqliteStore = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      const origAll = sqliteStore.writerConnection.all.bind(sqliteStore.writerConnection);
      let injectedFailure = false;
      const faultyConn = Object.assign(
        Object.create(Object.getPrototypeOf(sqliteStore.writerConnection) as object),
        sqliteStore.writerConnection,
        {
          all: <T>(sql: string, ...params: Parameters<typeof origAll> extends [string, ...infer P] ? P : never): T[] => {
            if (
              !injectedFailure &&
              sqliteStore.cutoverGuard.getSentinel(scopeId)?.authority === 'sqlite' &&
              sql.includes('operational_kv_documents')
            ) {
              injectedFailure = true;
              throw new Error('simulated post-publish reload failure');
            }
            return origAll<T>(sql, ...params);
          }
        }
      );
      const wrappedStore: typeof sqliteStore = Object.assign(
        Object.create(Object.getPrototypeOf(sqliteStore) as object),
        sqliteStore,
        { writerConnection: faultyConn }
      );

      try {
        const first = createSwitchableOperationalMemento(legacy);
        expect(() => first.attachSqlite(wrappedStore, scopeId, () => 1_700_000_100_000)).toThrow(
          /simulated post-publish reload failure/
        );
        await first.flushCutoverAuthority();
        expect(sqliteStore.cutoverGuard.getSentinel(scopeId)?.authority).toBe('sqlite');
        expect(first.isSqliteAttached()).toBe(false);
        expect(first.isReadOnlySnapshotAttached()).toBe(true);
        expect(first.isPostCutoverAuthorityActive()).toBe(true);
        expect(readCutoverAuthorityTombstone(legacy)?.scopeId).toBe(scopeId);
        // Reads come from the SQLite snapshot and legacy writes are refused.
        expect(first.get<string>(KEYS.queueDefaultId)).toBe('from-sqlite-snapshot');
        await expect(first.update(KEYS.queueDefaultId, 'stale-legacy-edit')).rejects.toThrow(
          PostCutoverMementoWriteForbiddenError
        );
        expect(legacy.get<string>(KEYS.queueDefaultId)).toBe('from-sqlite-snapshot');
      } finally {
        sqliteStore.close();
      }

      // Second attach recovers cleanly and sees the authoritative SQLite state.
      const sqliteStore2 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const second = createSwitchableOperationalMemento(legacy);
        second.attachSqlite(sqliteStore2, scopeId, () => 1_700_000_200_000);
        expect(second.get<string>(KEYS.queueDefaultId)).toBe('from-sqlite-snapshot');
        await second.update(KEYS.queueDefaultId, 'recovered-edit');
        expect(second.get<string>(KEYS.queueDefaultId)).toBe('recovered-edit');
      } finally {
        sqliteStore2.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('derives SQLite runs.status from child Runs for frame-less legacy Pipeline-node Workflows and reconciles stale rows (M121)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-m121-legacy-'));
    try {
      const dbPath = join(tempDir, 'schegent-state.db');
      const scopeId = 'scope-m121';
      const t0 = 1_800_000_000_000;
      let now = t0;

      const sqlite1 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const mem1 = createSwitchableOperationalMemento(createMemoryMemento());
        mem1.attachSqlite(sqlite1, scopeId, () => now);

        const legacyRun = appendAttempt(
          createConnectedRun({
            connectedRunId: 'wf-legacy-m121',
            workflowId: 'wf-main',
            graph: TEST_WORKFLOW_GRAPH,
            pipelines: TEST_PIPELINES,
            startedAt: t0
          }),
          'n1',
          { queueItemId: 'task-child-1', startedAt: t0 }
        );

        // Child run is currently running when the frame-less connected run is persisted.
        await mem1.updateBatch([
          {
            key: KEYS.run,
            value: {
              default: {
                id: 'leaf-child-1',
                featureId: 'task-child-1',
                status: 'running',
                currentPhase: 'done',
                startedAt: t0,
                lastTransitionAt: t0,
                phasesCompleted: [],
                pipeline: TEST_PIPELINES['p-main']
              }
            }
          },
          {
            key: KEYS.connectedRuns,
            value: { 'wf-legacy-m121': legacyRun }
          }
        ]);

        const whileRunning = sqlite1.writerConnection.get<{
          status: string;
          completed_at_ms: number | null;
        }>(`SELECT status, completed_at_ms FROM runs WHERE run_id = 'wf-legacy-m121'`);
        expect(whileRunning).toEqual({ status: 'running', completed_at_ms: null });

        // Child transitions to failed -> legacy connected run row transitions to failed (never succeeded).
        now = t0 + 15_000;
        await mem1.update(KEYS.run, {
          default: {
            id: 'leaf-child-1',
            featureId: 'task-child-1',
            status: 'failed',
            currentPhase: 'done',
            startedAt: t0,
            lastTransitionAt: now,
            phasesCompleted: [],
            failureCause: 'fatal',
            pipeline: TEST_PIPELINES['p-main']
          }
        });

        const afterFailed = sqlite1.writerConnection.get<{
          status: string;
          completed_at_ms: number | null;
        }>(`SELECT status, completed_at_ms FROM runs WHERE run_id = 'wf-legacy-m121'`);
        expect(afterFailed).toEqual({ status: 'failed', completed_at_ms: now });

        // Simulate a pre-M121 wrongly stored 'succeeded' row on disk and reopen to verify reconciliation.
        sqlite1.writerConnection.run(
          `UPDATE runs SET status = 'succeeded', completed_at_ms = ? WHERE workspace_id = ? AND run_id = 'wf-legacy-m121'`,
          t0,
          scopeId
        );
        expect(
          sqlite1.writerConnection.get<{ status: string }>(
            `SELECT status FROM runs WHERE run_id = 'wf-legacy-m121'`
          )?.status
        ).toBe('succeeded');
      } finally {
        sqlite1.close();
      }

      const sqlite2 = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const mem2 = createSwitchableOperationalMemento(createMemoryMemento());
        mem2.attachSqlite(sqlite2, scopeId, () => now + 1_000);
        const reconciled = sqlite2.writerConnection.get<{
          status: string;
          completed_at_ms: number | null;
        }>(`SELECT status, completed_at_ms FROM runs WHERE run_id = 'wf-legacy-m121'`);
        expect(reconciled).toEqual({ status: 'failed', completed_at_ms: now });
      } finally {
        sqlite2.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('persists Workflow run started node-attempt count (L189) and marks unrecorded attempts honest across reports and Run details (H35)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'schegent-r10-h35-l189-'));
    const dbPath = join(tempDir, 'state.sqlite');
    const scopeId = 'ws-h35-l189';
    const t0 = 1_760_000_000_000;
    let now = t0;
    try {
      const sqlite = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      try {
        const mem = createSwitchableOperationalMemento(createMemoryMemento());
        mem.attachSqlite(sqlite, scopeId, () => now);

        const baseEnvelope = (invId: string, nodeId: string, ts: number) => ({
          envelopeId: `env-${invId}-${nodeId}`,
          invocationId: invId,
          targetNodeId: nodeId,
          source: 'launch' as const,
          inputsByPort: {},
          localInputs: [],
          outputTargetOverrides: [],
          acceptedAt: ts
        });
        const rootFrame = {
          ...createInvocationFrame({
            invocationId: 'inv-root',
            rootRunId: 'wf-run-l189',
            parentInvocationId: null,
            parentCallNodeId: null,
            parentAttemptId: null,
            workflowId: 'wf-main',
            depth: 0,
            nodePath: '/n1',
            entryNodeId: 'n1',
            boundInputs: {},
            startedAt: t0
          }),
          attemptsByNodeId: {
            n1: [
              {
                attemptId: 'na-1',
                attemptIndex: 1,
                rootRunId: 'wf-run-l189',
                invocationId: 'inv-root',
                parentInvocationId: null,
                nodePath: '/n1',
                nodeId: 'n1',
                nodeKind: 'phase' as const,
                targetDefinitionId: 'p-main',
                status: 'completed' as const,
                startedAt: t0 + 100,
                completedAt: t0 + 150,
                inputEnvelope: baseEnvelope('inv-root', 'n1', t0 + 100),
                declaredOutputs: {}
              },
              {
                attemptId: 'na-2',
                attemptIndex: 2,
                rootRunId: 'wf-run-l189',
                invocationId: 'inv-root',
                parentInvocationId: null,
                nodePath: '/n1',
                nodeId: 'n1',
                nodeKind: 'phase' as const,
                targetDefinitionId: 'p-main',
                status: 'pending-dispatch' as const,
                startedAt: t0 + 200,
                inputEnvelope: baseEnvelope('inv-root', 'n1', t0 + 200),
                declaredOutputs: {}
              }
            ]
          }
        };
        const childFrame = {
          ...createInvocationFrame({
            invocationId: 'inv-child',
            rootRunId: 'wf-run-l189',
            parentInvocationId: 'inv-root',
            parentCallNodeId: 'n1',
            parentAttemptId: 'na-1',
            workflowId: 'wf-main',
            depth: 1,
            nodePath: '/n1/n2',
            entryNodeId: 'n2',
            boundInputs: {},
            startedAt: t0 + 250
          }),
          attemptsByNodeId: {
            n2: [
              {
                attemptId: 'na-3',
                attemptIndex: 1,
                rootRunId: 'wf-run-l189',
                invocationId: 'inv-child',
                parentInvocationId: 'inv-root',
                nodePath: '/n1/n2',
                nodeId: 'n2',
                nodeKind: 'phase' as const,
                targetDefinitionId: 'p-main',
                status: 'in-flight' as const,
                startedAt: t0 + 300,
                inputEnvelope: baseEnvelope('inv-child', 'n2', t0 + 300),
                declaredOutputs: {}
              }
            ]
          }
        };
        const wfRun = createConnectedRun({
          connectedRunId: 'wf-run-l189',
          workflowId: 'wf-main',
          graph: TEST_WORKFLOW_GRAPH,
          pipelines: TEST_PIPELINES,
          startedAt: t0,
          invocations: { 'inv-root': rootFrame, 'inv-child': childFrame }
        });

        await mem.updateBatch([
          {
            key: KEYS.run,
            value: {
              default: {
                id: 'queue-run-first-fail',
                featureId: 'feat-fail',
                status: 'failed',
                currentPhase: 'specify',
                startedAt: t0,
                lastTransitionAt: t0 + 500,
                phasesCompleted: [],
                failureCause: 'fatal',
                pipeline: TEST_PIPELINES['p-main']
              }
            }
          },
          { key: KEYS.connectedRuns, value: { 'wf-run-l189': wfRun } }
        ]);

        // L189 INSERT: 2 started node attempts across inv-root + inv-child (pending-dispatch excluded).
        expect(
          sqlite.writerConnection.get<{ invocation_count: number }>(
            `SELECT invocation_count FROM runs WHERE run_id = 'wf-run-l189'`
          )?.invocation_count
        ).toBe(2);

        // L189 ON CONFLICT DO UPDATE: adding a third started attempt updates invocation_count to 3.
        now = t0 + 1_000;
        const wfRunUpdated = {
          ...wfRun,
          revision: 2,
          invocations: {
            ...wfRun.invocations,
            'inv-child': {
              ...childFrame,
              attemptsByNodeId: {
                n2: [
                  ...childFrame.attemptsByNodeId.n2,
                  {
                    attemptId: 'na-4',
                    attemptIndex: 2,
                    rootRunId: 'wf-run-l189',
                    invocationId: 'inv-child',
                    parentInvocationId: 'inv-root',
                    nodePath: '/n1/n2',
                    nodeId: 'n2',
                    nodeKind: 'phase' as const,
                    targetDefinitionId: 'p-main',
                    status: 'completed' as const,
                    startedAt: t0 + 900,
                    completedAt: t0 + 950,
                    inputEnvelope: baseEnvelope('inv-child', 'n2', t0 + 900),
                    declaredOutputs: {}
                  }
                ]
              }
            }
          }
        };
        await mem.update(KEYS.connectedRuns, { 'wf-run-l189': wfRunUpdated });
        expect(
          sqlite.writerConnection.get<{ invocation_count: number }>(
            `SELECT invocation_count FROM runs WHERE run_id = 'wf-run-l189'`
          )?.invocation_count
        ).toBe(3);

        // H35 + L189 Run details: Workflow run reports 3 steps and dataQuality='partial' (never authoritative with 0 attempt rows),
        // and first-phase failure (0 completed phases) also reports dataQuality='partial'.
        const visibility = createExecutionVisibilityApi({
          scopeId,
          getSqliteStore: () => sqlite,
          getPhaseContextApi: () => createPhaseContextApi(() => null),
          getTelemetryHost: () => null,
          isLanesEnabled: () => false,
          getLiveLaneCap: () => 1
        });
        const wfVis = visibility.readAttemptVisibility({ rootExecutionId: 'wf-run-l189' });
        expect(wfVis.hierarchy.invocationCount).toBe(3);
        expect(wfVis.hierarchy.attemptCount).toBe(0);
        expect(wfVis.hierarchy.dataQuality).toBe('partial');

        const firstFailVis = visibility.readAttemptVisibility({ rootExecutionId: 'queue-run-first-fail' });
        expect(firstFailVis.hierarchy.invocationCount).toBe(0);
        expect(firstFailVis.hierarchy.attemptCount).toBe(0);
        expect(firstFailVis.hierarchy.dataQuality).toBe('partial');

        // H35 Reporting: execution-summary, attempt-detail, and drill-down all carry the attempts not-recorded omission.
        const engine = createReportEngine({
          readSource: (read) => read(sqlite.writerConnection),
          workspaceId: scopeId,
          nowMs: () => t0 + 10_000,
          monotonicMs: () => 0,
          hostTimezone: 'UTC',
          accounting: null
        });
        const summary = await engine.runReport({
          view: 'execution-summary',
          range: { startMs: t0 - 1_000, endMs: t0 + 10_000 }
        });
        expect(summary.ok).toBe(true);
        if (!summary.ok) return;
        expect(summary.value.omissions).toContainEqual({ what: 'attempts', reason: 'not-recorded' });

        const attemptDetail = await engine.runReport({
          view: 'attempt-detail',
          range: { startMs: t0 - 1_000, endMs: t0 + 10_000 }
        });
        expect(attemptDetail.ok).toBe(true);
        if (attemptDetail.ok) {
          expect(attemptDetail.value.omissions).toContainEqual({ what: 'attempts', reason: 'not-recorded' });
        }

        const drill = engine.drillDown({ reportId: summary.value.reportId, rootId: 'wf-run-l189' });
        expect(drill.ok).toBe(true);
        if (drill.ok) {
          expect(drill.value.omissions).toContainEqual({ what: 'attempts', reason: 'not-recorded' });
        }
      } finally {
        sqlite.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
