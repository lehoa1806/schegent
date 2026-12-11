import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createSqliteHandoffStore,
  HandoffStoreCorruptionError
} from '../../../src/services/phase-context/sqlite-handoff-store';
import {
  sweepHandoffContentRetention,
  tryTruncateHandoffWal,
  type HandoffContentTombstone
} from '../../../src/services/phase-context/handoff-content-retention';
import { NodeSqliteConnection, SqliteApplicationStore } from '../../../src/services/sqlite-store';

const DAY_MS = 86_400_000;

function makeEnvelopeJson(params: {
  readonly handoffId: string;
  readonly runId: string;
  readonly payloadSize: number;
  readonly revision?: number;
  readonly secretToken?: string;
}): string {
  const filler = (params.secretToken ?? 'SENSITIVE_HANDOFF_PAYLOAD_').padEnd(params.payloadSize, 'x');
  const rev = params.revision ?? 1;
  return JSON.stringify({
    schemaVersion: 1,
    record: {
      handoffId: params.handoffId,
      connectionId: `conn-${params.handoffId}`,
      sourcePhaseId: 'plan',
      targetPhaseId: 'implement',
      currentRevision: rev,
      status: 'delivered',
      revisions: [
        {
          revision: rev,
          manifestDigest: `sha256-${params.handoffId}`,
          serializedManifest: filler,
          acceptedAtMs: 1_000
        }
      ],
      approvals: [],
      dispatches: []
    },
    representations: {
      [String(rev)]: {
        renderedContext: filler,
        blocks: [{ kind: 'text', text: filler }]
      }
    },
    observations: {
      [String(rev)]: {
        deliveredAtMs: 2_000,
        note: filler
      }
    },
    laneId: null
  });
}

function insertHandoffRow(
  store: SqliteApplicationStore,
  params: {
    readonly handoffId: string;
    readonly runId: string;
    readonly recordJson: string;
    readonly createdAtMs: number;
    readonly updatedAtMs: number;
    readonly status?: string;
  }
): void {
  const bytes = Buffer.byteLength(params.recordJson, 'utf8');
  store.writerConnection.run(
    `INSERT INTO phase_handoff_records (
      handoff_id, run_id, source_attempt_id, target_phase_id, revision, status,
      record_json, record_bytes, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
    params.handoffId,
    params.runId,
    `att-${params.handoffId}`,
    'implement',
    params.status ?? 'delivered',
    params.recordJson,
    bytes,
    params.createdAtMs,
    params.updatedAtMs
  );
}

describe('FR-R9-04 — sweepHandoffContentRetention', () => {
  const openStores: SqliteApplicationStore[] = [];

  function openMemoryStore(): SqliteApplicationStore {
    const store = new SqliteApplicationStore({ databasePath: ':memory:' });
    openStores.push(store);
    return store;
  }

  afterEach(() => {
    for (const s of openStores.splice(0, openStores.length)) {
      if (!s.writerConnection.isClosed()) {
        s.close();
      }
    }
  });

  it('replaces expired non-live rows with metadata-only tombstones and keeps active/paused Runs intact', () => {
    const store = openMemoryStore();
    const now = 100 * DAY_MS;

    insertHandoffRow(store, {
      handoffId: 'h-expired',
      runId: 'run-done-old',
      recordJson: makeEnvelopeJson({
        handoffId: 'h-expired',
        runId: 'run-done-old',
        payloadSize: 4096,
        secretToken: 'EXPIRED_SECRET_'
      }),
      createdAtMs: now - 45 * DAY_MS,
      updatedAtMs: now - 40 * DAY_MS
    });
    insertHandoffRow(store, {
      handoffId: 'h-active-old',
      runId: 'run-active',
      recordJson: makeEnvelopeJson({
        handoffId: 'h-active-old',
        runId: 'run-active',
        payloadSize: 4096,
        secretToken: 'ACTIVE_SECRET_'
      }),
      createdAtMs: now - 60 * DAY_MS,
      updatedAtMs: now - 60 * DAY_MS
    });
    insertHandoffRow(store, {
      handoffId: 'h-paused-old',
      runId: 'run-paused',
      recordJson: makeEnvelopeJson({
        handoffId: 'h-paused-old',
        runId: 'run-paused',
        payloadSize: 4096,
        secretToken: 'PAUSED_SECRET_'
      }),
      createdAtMs: now - 55 * DAY_MS,
      updatedAtMs: now - 55 * DAY_MS
    });
    insertHandoffRow(store, {
      handoffId: 'h-fresh',
      runId: 'run-done-fresh',
      recordJson: makeEnvelopeJson({
        handoffId: 'h-fresh',
        runId: 'run-done-fresh',
        payloadSize: 4096,
        secretToken: 'FRESH_SECRET_'
      }),
      createdAtMs: now - 5 * DAY_MS,
      updatedAtMs: now - 5 * DAY_MS
    });

    const result = sweepHandoffContentRetention(store.writerConnection, {
      policy: { maxAgeDays: 30, maxBytes: 10 * 1024 * 1024 },
      activeOrPausedRunIds: new Set(['run-active', 'run-paused']),
      nowMs: () => now
    });

    expect(result.scannedCount).toBe(4);
    expect(result.expiredByAgeCount).toBe(1);
    expect(result.evictedBySizeCount).toBe(0);
    expect(result.preservedLiveCount).toBe(2);
    expect(result.preservedTombstoneCount).toBe(0);
    expect(result.reclaimedBytes).toBeGreaterThan(10_000);

    const expiredRow = store.writerConnection.get<{ record_json: string; record_bytes: number }>(
      `SELECT record_json, record_bytes FROM phase_handoff_records WHERE handoff_id = 'h-expired'`
    );
    expect(expiredRow).toBeDefined();
    expect(expiredRow!.record_json).not.toContain('EXPIRED_SECRET_');
    expect(expiredRow!.record_bytes).toBe(Buffer.byteLength(expiredRow!.record_json, 'utf8'));

    const parsedExpired = JSON.parse(expiredRow!.record_json) as {
      record: { revisions: Array<{ serializedManifest: string; manifestDigest: string }> };
      representations: Record<string, unknown>;
      observations: Record<string, unknown>;
      contentTombstone?: HandoffContentTombstone;
    };
    expect(parsedExpired.record.revisions[0]?.serializedManifest).toBe('');
    expect(parsedExpired.record.revisions[0]?.manifestDigest).toBe('sha256-h-expired');
    expect(parsedExpired.representations).toEqual({});
    expect(parsedExpired.observations).toEqual({});
    expect(parsedExpired.contentTombstone).toMatchObject({
      purgedAtMs: now,
      reason: 'age'
    });
    expect(parsedExpired.contentTombstone!.originalRecordBytes).toBeGreaterThan(
      expiredRow!.record_bytes
    );

    // Tombstoned row remains readable through `createSqliteHandoffStore` with zero corruption errors.
    const handoffStore = createSqliteHandoffStore(store.writerConnection);
    expect(() => handoffStore.load('h-expired')).not.toThrow(HandoffStoreCorruptionError);
    expect(handoffStore.load('h-expired')?.handoffId).toBe('h-expired');

    // Active, paused, and fresh rows kept verbatim.
    for (const [id, token] of [
      ['h-active-old', 'ACTIVE_SECRET_'],
      ['h-paused-old', 'PAUSED_SECRET_'],
      ['h-fresh', 'FRESH_SECRET_']
    ] as const) {
      const row = store.writerConnection.get<{ record_json: string }>(
        `SELECT record_json FROM phase_handoff_records WHERE handoff_id = ?`,
        id
      );
      expect(row?.record_json).toContain(token);
    }

    // Re-running sweep skips the already-tombstoned row without mutating it.
    const second = sweepHandoffContentRetention(store.writerConnection, {
      policy: { maxAgeDays: 30, maxBytes: 10 * 1024 * 1024 },
      activeOrPausedRunIds: new Set(['run-active', 'run-paused']),
      nowMs: () => now + DAY_MS
    });
    expect(second.expiredByAgeCount).toBe(0);
    expect(second.evictedBySizeCount).toBe(0);
    expect(second.preservedTombstoneCount).toBe(1);
    expect(second.preservedLiveCount).toBe(2);
    expect(second.reclaimedBytes).toBe(0);
  });

  it('evicts oldest non-live rows first when total retained bytes exceed maxBytes', () => {
    const store = openMemoryStore();
    const now = 50 * DAY_MS;

    const json1 = makeEnvelopeJson({ handoffId: 'h-1', runId: 'r-1', payloadSize: 2048, secretToken: 'OLDEST_' });
    const json2 = makeEnvelopeJson({ handoffId: 'h-2', runId: 'r-2', payloadSize: 2048, secretToken: 'MIDDLE_' });
    const json3 = makeEnvelopeJson({ handoffId: 'h-3', runId: 'r-3', payloadSize: 2048, secretToken: 'NEWEST_' });
    const liveJson = makeEnvelopeJson({ handoffId: 'h-live', runId: 'r-live', payloadSize: 2048, secretToken: 'LIVE_' });
    const singleBytes = Buffer.byteLength(json3, 'utf8');

    insertHandoffRow(store, { handoffId: 'h-1', runId: 'r-1', recordJson: json1, createdAtMs: now - 3000, updatedAtMs: now - 3000 });
    insertHandoffRow(store, { handoffId: 'h-2', runId: 'r-2', recordJson: json2, createdAtMs: now - 2000, updatedAtMs: now - 2000 });
    insertHandoffRow(store, { handoffId: 'h-3', runId: 'r-3', recordJson: json3, createdAtMs: now - 1000, updatedAtMs: now - 1000 });
    insertHandoffRow(store, { handoffId: 'h-live', runId: 'r-live', recordJson: liveJson, createdAtMs: now - 4000, updatedAtMs: now - 4000 });

    // Budget includes live row bytes while exempting live rows: fits h-live + h-3 (evicts h-1, h-2).
    const liveBytes = Buffer.byteLength(liveJson, 'utf8');
    const result = sweepHandoffContentRetention(store.writerConnection, {
      policy: { maxAgeDays: 30, maxBytes: liveBytes + singleBytes + 100 },
      activeOrPausedRunIds: new Set(['r-live']),
      nowMs: () => now
    });

    expect(result.expiredByAgeCount).toBe(0);
    expect(result.evictedBySizeCount).toBe(2);
    expect(result.preservedLiveCount).toBe(1);

    const readJson = (id: string): string =>
      store.writerConnection.get<{ record_json: string }>(
        `SELECT record_json FROM phase_handoff_records WHERE handoff_id = ?`,
        id
      )!.record_json;

    expect(readJson('h-1')).not.toContain('OLDEST_');
    expect(JSON.parse(readJson('h-1')).contentTombstone?.reason).toBe('size');
    expect(readJson('h-2')).not.toContain('MIDDLE_');
    expect(JSON.parse(readJson('h-2')).contentTombstone?.reason).toBe('size');
    expect(readJson('h-3')).toContain('NEWEST_');
    expect(readJson('h-live')).toContain('LIVE_');
  });

  it('returns zeroed result cleanly when the SQLite connection is already closed', () => {
    const store = openMemoryStore();
    store.close();
    const res = sweepHandoffContentRetention(store.writerConnection, {
      policy: { maxAgeDays: 30, maxBytes: 1024 * 1024 },
      activeOrPausedRunIds: new Set()
    });
    expect(res.scannedCount).toBe(0);
    expect(res.expiredByAgeCount).toBe(0);
    expect(res.evictedBySizeCount).toBe(0);
  });

  it('protects active/paused ConnectedWorkflowRuns, non-terminal relational runs, and unsettled handoff statuses even when omitted from activeOrPausedRunIds', () => {
    const store = openMemoryStore();
    const now = 200 * DAY_MS;

    // 1. Live ConnectedWorkflowRun paused with pendingHandoff in operational_connected_runs.
    store.writerConnection.run(
      `INSERT INTO operational_connected_runs (scope_id, connected_run_id, row_revision, updated_at_ms, payload_json)
       VALUES ('scope-1', 'conn-live-paused', 1, ?, ?)`,
      now - 60 * DAY_MS,
      JSON.stringify({
        connectedRunId: 'conn-live-paused',
        pendingHandoff: { handoffId: 'h-conn-live', revision: 1 },
        invocations: {
          root: { status: 'waiting-for-handoff', attemptsByNodeId: {} }
        }
      })
    );
    // 2. Terminal ConnectedWorkflowRun — eligible for expiry.
    store.writerConnection.run(
      `INSERT INTO operational_connected_runs (scope_id, connected_run_id, row_revision, updated_at_ms, payload_json)
       VALUES ('scope-1', 'conn-terminal-done', 1, ?, ?)`,
      now - 60 * DAY_MS,
      JSON.stringify({
        connectedRunId: 'conn-terminal-done',
        invocations: {
          root: { status: 'completed', attemptsByNodeId: {} }
        }
      })
    );
    // 3. Non-terminal relational run in `runs`.
    store.writerConnection.run(
      `INSERT INTO runs (run_id, workspace_id, workflow_id, status, revision, created_at_ms, updated_at_ms)
       VALUES ('rel-paused-run', 'scope-1', 'wf-1', 'paused', 1, ?, ?)`,
      now - 60 * DAY_MS,
      now - 60 * DAY_MS
    );
    // 4. Terminal relational run with an old waiting-approval handoff — terminal run allows cleanup.
    store.writerConnection.run(
      `INSERT INTO runs (run_id, workspace_id, workflow_id, status, revision, created_at_ms, updated_at_ms)
       VALUES ('rel-cancelled-run', 'scope-1', 'wf-1', 'cancelled', 1, ?, ?)`,
      now - 60 * DAY_MS,
      now - 60 * DAY_MS
    );

    insertHandoffRow(store, {
      handoffId: 'h-conn-live',
      runId: 'conn-live-paused',
      recordJson: makeEnvelopeJson({ handoffId: 'h-conn-live', runId: 'conn-live-paused', payloadSize: 2048, secretToken: 'CONN_LIVE_' }),
      createdAtMs: now - 60 * DAY_MS,
      updatedAtMs: now - 60 * DAY_MS,
      status: 'delivered'
    });
    insertHandoffRow(store, {
      handoffId: 'h-conn-terminal',
      runId: 'conn-terminal-done',
      recordJson: makeEnvelopeJson({ handoffId: 'h-conn-terminal', runId: 'conn-terminal-done', payloadSize: 2048, secretToken: 'CONN_TERM_' }),
      createdAtMs: now - 60 * DAY_MS,
      updatedAtMs: now - 60 * DAY_MS,
      status: 'delivered'
    });
    insertHandoffRow(store, {
      handoffId: 'h-rel-paused',
      runId: 'rel-paused-run',
      recordJson: makeEnvelopeJson({ handoffId: 'h-rel-paused', runId: 'rel-paused-run', payloadSize: 2048, secretToken: 'REL_PAUSED_' }),
      createdAtMs: now - 60 * DAY_MS,
      updatedAtMs: now - 60 * DAY_MS,
      status: 'delivered'
    });
    insertHandoffRow(store, {
      handoffId: 'h-unsettled-orphan',
      runId: 'run-unsettled-no-row',
      recordJson: makeEnvelopeJson({ handoffId: 'h-unsettled-orphan', runId: 'run-unsettled-no-row', payloadSize: 2048, secretToken: 'UNSETTLED_' }),
      createdAtMs: now - 60 * DAY_MS,
      updatedAtMs: now - 60 * DAY_MS,
      status: 'waiting-approval'
    });
    insertHandoffRow(store, {
      handoffId: 'h-cancelled-waiting',
      runId: 'rel-cancelled-run',
      recordJson: makeEnvelopeJson({ handoffId: 'h-cancelled-waiting', runId: 'rel-cancelled-run', payloadSize: 2048, secretToken: 'CANCELLED_WAIT_' }),
      createdAtMs: now - 60 * DAY_MS,
      updatedAtMs: now - 60 * DAY_MS,
      status: 'waiting-approval'
    });

    const result = sweepHandoffContentRetention(store.writerConnection, {
      policy: { maxAgeDays: 30, maxBytes: 1024 },
      activeOrPausedRunIds: new Set(),
      nowMs: () => now
    });

    expect(result.preservedLiveCount).toBe(3);
    expect(result.expiredByAgeCount).toBe(2);

    const readJson = (id: string): string =>
      store.writerConnection.get<{ record_json: string }>(
        `SELECT record_json FROM phase_handoff_records WHERE handoff_id = ?`,
        id
      )!.record_json;

    expect(readJson('h-conn-live')).toContain('CONN_LIVE_');
    expect(readJson('h-rel-paused')).toContain('REL_PAUSED_');
    expect(readJson('h-unsettled-orphan')).toContain('UNSETTLED_');
    expect(readJson('h-conn-terminal')).not.toContain('CONN_TERM_');
    expect(readJson('h-cancelled-waiting')).not.toContain('CANCELLED_WAIT_');
  });

  it('fails closed on missing/empty/malformed connected-run invocations and pending node attempts', () => {
    const store = openMemoryStore();
    const now = 200 * DAY_MS;

    store.writerConnection.run(
      `INSERT INTO operational_connected_runs (scope_id, connected_run_id, row_revision, updated_at_ms, payload_json)
       VALUES ('scope-1', 'conn-empty-inv', 1, ?, ?)`,
      now - 60 * DAY_MS,
      JSON.stringify({ connectedRunId: 'conn-empty-inv', invocations: {} })
    );
    store.writerConnection.run(
      `INSERT INTO operational_connected_runs (scope_id, connected_run_id, row_revision, updated_at_ms, payload_json)
       VALUES ('scope-1', 'conn-missing-inv', 1, ?, ?)`,
      now - 60 * DAY_MS,
      JSON.stringify({ connectedRunId: 'conn-missing-inv' })
    );
    store.writerConnection.run(
      `INSERT INTO operational_connected_runs (scope_id, connected_run_id, row_revision, updated_at_ms, payload_json)
       VALUES ('scope-1', 'conn-pending-attempt', 1, ?, ?)`,
      now - 60 * DAY_MS,
      JSON.stringify({
        connectedRunId: 'conn-pending-attempt',
        invocations: {
          root: { status: 'completed', attemptsByNodeId: { n1: [{ status: 'pending' }] } }
        }
      })
    );

    for (const [hid, rid, tok] of [
      ['h-empty-inv', 'conn-empty-inv', 'EMPTY_INV_'],
      ['h-missing-inv', 'conn-missing-inv', 'MISSING_INV_'],
      ['h-pending-att', 'conn-pending-attempt', 'PENDING_ATT_']
    ] as const) {
      insertHandoffRow(store, {
        handoffId: hid,
        runId: rid,
        recordJson: makeEnvelopeJson({ handoffId: hid, runId: rid, payloadSize: 2048, secretToken: tok }),
        createdAtMs: now - 60 * DAY_MS,
        updatedAtMs: now - 60 * DAY_MS,
        status: 'waiting-approval'
      });
    }

    const res = sweepHandoffContentRetention(store.writerConnection, {
      policy: { maxAgeDays: 30, maxBytes: 1024 },
      activeOrPausedRunIds: new Set(),
      nowMs: () => now
    });
    expect(res.preservedLiveCount).toBe(3);
    expect(res.expiredByAgeCount).toBe(0);
  });

  it('zeroes expired unredacted handoff payloads from on-disk SQLite freelist pages and WAL', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'schegent-handoff-sec-del-'));
    try {
      const dbPath = path.join(tmpDir, 'schegent-state.db');
      const store = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      openStores.push(store);
      const now = 100 * DAY_MS;
      const sentinel = 'OVERFLOW_SECRET_SENTINEL_948271_';

      // Exceed a single 4 KiB page to guarantee SQLite overflow pages are allocated and freed.
      insertHandoffRow(store, {
        handoffId: 'h-overflow-secret',
        runId: 'run-done-disk',
        recordJson: makeEnvelopeJson({
          handoffId: 'h-overflow-secret',
          runId: 'run-done-disk',
          payloadSize: 16_384,
          secretToken: sentinel
        }),
        createdAtMs: now - 45 * DAY_MS,
        updatedAtMs: now - 45 * DAY_MS
      });

      const res = sweepHandoffContentRetention(store.writerConnection, {
        policy: { maxAgeDays: 30, maxBytes: 10 * 1024 * 1024 },
        activeOrPausedRunIds: new Set(),
        nowMs: () => now
      });
      expect(res.expiredByAgeCount).toBe(1);
      expect(res.walCheckpointPending).toBe(false);

      const dbBytes = await fsp.readFile(dbPath);
      expect(dbBytes.includes(Buffer.from(sentinel, 'utf8'))).toBe(false);
      const walPath = `${dbPath}-wal`;
      try {
        const walBytes = await fsp.readFile(walPath);
        expect(walBytes.includes(Buffer.from(sentinel, 'utf8'))).toBe(false);
      } catch (err) {
        expect((err as { code?: string }).code).toBe('ENOENT');
      }
      // secure_delete PRAGMA is restored to its pre-sweep value.
      expect(Number(store.writerConnection.scalar('PRAGMA secure_delete'))).toBe(0);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('reports walCheckpointPending when a concurrent reader blocks WAL truncation and clears sentinel once tryTruncateHandoffWal retries after reader releases', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'schegent-handoff-wal-busy-'));
    let readerConn: NodeSqliteConnection | null = null;
    try {
      const dbPath = path.join(tmpDir, 'schegent-state.db');
      const store = new SqliteApplicationStore({ databasePath: dbPath, journalMode: 'wal' });
      openStores.push(store);
      const now = 100 * DAY_MS;
      const sentinel = 'CONCURRENT_READER_SENTINEL_771234_';

      insertHandoffRow(store, {
        handoffId: 'h-busy-wal',
        runId: 'run-busy-done',
        recordJson: makeEnvelopeJson({
          handoffId: 'h-busy-wal',
          runId: 'run-busy-done',
          payloadSize: 16_384,
          secretToken: sentinel
        }),
        createdAtMs: now - 45 * DAY_MS,
        updatedAtMs: now - 45 * DAY_MS
      });

      // Hold an open read transaction on a second connection to block WAL TRUNCATE.
      readerConn = new NodeSqliteConnection({ databasePath: dbPath, readOnly: true });
      readerConn.exec('BEGIN');
      readerConn.scalar('SELECT COUNT(*) FROM phase_handoff_records');

      const started = Date.now();
      const res = sweepHandoffContentRetention(store.writerConnection, {
        policy: { maxAgeDays: 30, maxBytes: 10 * 1024 * 1024 },
        activeOrPausedRunIds: new Set(),
        nowMs: () => now
      });
      const elapsedMs = Date.now() - started;

      expect(res.expiredByAgeCount).toBe(1);
      expect(res.walCheckpointPending).toBe(true);
      // Must NOT stall on the 5,000 ms busy_timeout.
      expect(elapsedMs).toBeLessThan(2_000);
      // busy_timeout PRAGMA restored after non-blocking checkpoint attempt.
      expect(Number(store.writerConnection.scalar('PRAGMA busy_timeout'))).toBe(
        store.writerConnection.verifiedPragmas.busyTimeoutMs
      );

      // Once the reader finishes, retrying tryTruncateHandoffWal completes cleanly and removes the sentinel from disk.
      readerConn.exec('COMMIT');
      readerConn.close();
      readerConn = null;

      expect(tryTruncateHandoffWal(store.writerConnection)).toBe(true);
      const dbBytes = await fsp.readFile(dbPath);
      expect(dbBytes.includes(Buffer.from(sentinel, 'utf8'))).toBe(false);
    } finally {
      if (readerConn !== null && !readerConn.isClosed()) readerConn.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('protects legacy pipeline-node ConnectedWorkflowRuns with in-flight or pending operational_tasks while allowing completed ones to expire', () => {
    const store = openMemoryStore();
    const now = 200 * DAY_MS;

    const makeLegacyConnected = (connectedRunId: string, queueItemId: string) =>
      JSON.stringify({
        connectedRunId,
        workflowId: 'wf-legacy',
        startedAt: now - 60 * DAY_MS,
        graph: { nodes: [] },
        pipelines: {},
        decisions: [],
        nodes: { n1: { attempts: [{ queueItemId, attemptNumber: 1 }] } }
      });

    store.writerConnection.run(
      `INSERT INTO operational_tasks (scope_id, queue_id, task_id, revision, position, status, run_id, enqueued_at_ms, updated_at_ms, payload_json)
       VALUES ('scope-1', 'default', 'feat-inflight', 1, 0, 'in-flight', NULL, ?, ?, '{}')`,
      now - 60 * DAY_MS,
      now - 60 * DAY_MS
    );
    store.writerConnection.run(
      `INSERT INTO operational_tasks (scope_id, queue_id, task_id, revision, position, status, run_id, enqueued_at_ms, updated_at_ms, payload_json)
       VALUES ('scope-1', 'default', 'feat-done', 1, 1, 'completed', NULL, ?, ?, '{}')`,
      now - 60 * DAY_MS,
      now - 60 * DAY_MS
    );
    store.writerConnection.run(
      `INSERT INTO operational_connected_runs (scope_id, connected_run_id, row_revision, updated_at_ms, payload_json)
       VALUES ('scope-1', 'conn-legacy-live', 1, ?, ?)`,
      now - 60 * DAY_MS,
      makeLegacyConnected('conn-legacy-live', 'feat-inflight')
    );
    store.writerConnection.run(
      `INSERT INTO operational_connected_runs (scope_id, connected_run_id, row_revision, updated_at_ms, payload_json)
       VALUES ('scope-1', 'conn-legacy-done', 1, ?, ?)`,
      now - 60 * DAY_MS,
      makeLegacyConnected('conn-legacy-done', 'feat-done')
    );

    insertHandoffRow(store, {
      handoffId: 'h-legacy-live',
      runId: 'conn-legacy-live',
      status: 'waiting-approval',
      recordJson: makeEnvelopeJson({ handoffId: 'h-legacy-live', runId: 'conn-legacy-live', payloadSize: 1024, secretToken: 'LEGACY_LIVE_' }),
      createdAtMs: now - 60 * DAY_MS,
      updatedAtMs: now - 60 * DAY_MS
    });
    insertHandoffRow(store, {
      handoffId: 'h-legacy-done',
      runId: 'conn-legacy-done',
      status: 'delivered',
      recordJson: makeEnvelopeJson({ handoffId: 'h-legacy-done', runId: 'conn-legacy-done', payloadSize: 1024, secretToken: 'LEGACY_DONE_' }),
      createdAtMs: now - 60 * DAY_MS,
      updatedAtMs: now - 60 * DAY_MS
    });

    const res = sweepHandoffContentRetention(store.writerConnection, {
      policy: { maxAgeDays: 30, maxBytes: 10 * 1024 * 1024 },
      activeOrPausedRunIds: new Set(),
      nowMs: () => now
    });
    expect(res.preservedLiveCount).toBe(1);
    expect(res.expiredByAgeCount).toBe(1);

    const liveJson = store.writerConnection.get<{ record_json: string }>(
      `SELECT record_json FROM phase_handoff_records WHERE handoff_id = 'h-legacy-live'`
    )!.record_json;
    const doneJson = store.writerConnection.get<{ record_json: string }>(
      `SELECT record_json FROM phase_handoff_records WHERE handoff_id = 'h-legacy-done'`
    )!.record_json;
    expect(liveJson).toContain('LEGACY_LIVE_');
    expect(doneJson).not.toContain('LEGACY_DONE_');
  });
});
