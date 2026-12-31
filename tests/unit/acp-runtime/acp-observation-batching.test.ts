import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AcpObservation } from '../../../src/contracts/acp-runtime';
import {
  createCoalescedAcpObservationRecorder,
  createSqliteAcpDurableRuntimeStore,
  type AcpObservationRecordInput
} from '../../../src/services/acp-runtime/acp-durable-runtime-store';
import { SqliteApplicationStore } from '../../../src/services/sqlite-store';
import { removeTempRoot } from '../../temp-root-cleanup';

const NOW = 1_765_200_000_000;
const SCOPE = 'scope-acp-batch';

function makeDisplayObservation(seq: number, text: string): AcpObservation {
  return {
    kind: 'display',
    generation: 1,
    hostReceiveSeq: seq,
    observedAtUtc: '2026-12-31T00:00:00.000Z',
    origin: 'live',
    acpSessionId: 'sess-1',
    turnId: 'turn-1',
    attemptId: 'att-1',
    binding: null,
    event: {
      connectionGeneration: '1',
      attemptId: 'att-1',
      sourceEventId: `ev-${seq}`,
      origin: 'live',
      kind: 'message',
      text
    }
  };
}

function makeTurnCompletedObservation(seq: number): AcpObservation {
  return {
    kind: 'turn-completed',
    generation: 1,
    hostReceiveSeq: seq,
    observedAtUtc: '2026-12-31T00:00:01.000Z',
    origin: 'live',
    acpSessionId: 'sess-1',
    turnId: 'turn-1',
    attemptId: 'att-1',
    binding: null,
    requestId: 1,
    stopReason: 'end_turn'
  };
}

function wrapInput(observation: AcpObservation): AcpObservationRecordInput {
  return { profileId: 'claude-acp-bridge', attemptId: 'att-1', observation };
}

describe('R-21 — microtask-batched ACP display observation recording', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await removeTempRoot(dir);
    }
  });

  async function openTempStore(): Promise<SqliteApplicationStore> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-r21-acp-'));
    tempDirs.push(dir);
    return new SqliteApplicationStore({
      databasePath: path.join(dir, 'schegent-state.db'),
      journalMode: 'wal',
      nowMs: () => NOW
    });
  }

  it('coalesces streaming live display observations into one SQLite transaction per microtask', async () => {
    const store = await openTempStore();
    try {
      const runtimeStore = createSqliteAcpDurableRuntimeStore(store.writerConnection, SCOPE, () => NOW);
      const batchSpy = vi.spyOn(runtimeStore, 'recordObservationBatch');
      const singleSpy = vi.spyOn(runtimeStore, 'recordObservation');
      const errors: unknown[] = [];
      const recorder = createCoalescedAcpObservationRecorder(() => runtimeStore, (err) => errors.push(err));

      for (let seq = 1; seq <= 8; seq += 1) {
        recorder.record(wrapInput(makeDisplayObservation(seq, `chunk-${seq}`)), NOW + seq);
      }

      expect(recorder.pendingCount()).toBe(8);
      expect(batchSpy).not.toHaveBeenCalled();

      await Promise.resolve();

      expect(errors).toEqual([]);
      expect(recorder.pendingCount()).toBe(0);
      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(batchSpy.mock.calls[0]?.[0]).toHaveLength(8);
      expect(singleSpy).not.toHaveBeenCalled();

      const rows = store.writerConnection.all<{ host_receive_seq: number; kind: string }>(
        `SELECT host_receive_seq, kind FROM acp_observation_ledger ORDER BY host_receive_seq ASC`
      );
      expect(rows.map((r) => r.host_receive_seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    } finally {
      store.close();
    }
  });

  it('flushes queued live display rows synchronously before a non-display observation in exact seq order', async () => {
    const store = await openTempStore();
    try {
      const runtimeStore = createSqliteAcpDurableRuntimeStore(store.writerConnection, SCOPE, () => NOW);
      const errors: unknown[] = [];
      const recorder = createCoalescedAcpObservationRecorder(() => runtimeStore, (err) => errors.push(err));

      recorder.record(wrapInput(makeDisplayObservation(1, 'hello')), NOW + 1);
      recorder.record(wrapInput(makeDisplayObservation(2, 'world')), NOW + 2);
      expect(recorder.pendingCount()).toBe(2);

      // Non-display observation flushes queued display rows synchronously first.
      recorder.record(wrapInput(makeTurnCompletedObservation(3)), NOW + 3);
      expect(recorder.pendingCount()).toBe(0);
      expect(errors).toEqual([]);

      const rows = store.writerConnection.all<{ host_receive_seq: number; kind: string }>(
        `SELECT host_receive_seq, kind FROM acp_observation_ledger ORDER BY host_receive_seq ASC`
      );
      expect(rows).toEqual([
        { host_receive_seq: 1, kind: 'display:message' },
        { host_receive_seq: 2, kind: 'display:message' },
        { host_receive_seq: 3, kind: 'turn-completed' }
      ]);
    } finally {
      store.close();
    }
  });

  it('flushes synchronously on flush() and drops queued rows on discard()', async () => {
    const store = await openTempStore();
    try {
      const runtimeStore = createSqliteAcpDurableRuntimeStore(store.writerConnection, SCOPE, () => NOW);
      const errors: unknown[] = [];
      const recorder = createCoalescedAcpObservationRecorder(() => runtimeStore, (err) => errors.push(err));

      recorder.record(wrapInput(makeDisplayObservation(1, 'persisted')), NOW + 1);
      recorder.flush();
      expect(recorder.pendingCount()).toBe(0);

      recorder.record(wrapInput(makeDisplayObservation(2, 'dropped-on-restore')), NOW + 2);
      recorder.discard();
      expect(recorder.pendingCount()).toBe(0);
      await Promise.resolve();

      expect(errors).toEqual([]);
      const rows = store.writerConnection.all<{ host_receive_seq: number }>(
        `SELECT host_receive_seq FROM acp_observation_ledger ORDER BY host_receive_seq ASC`
      );
      expect(rows.map((r) => r.host_receive_seq)).toEqual([1]);
    } finally {
      store.close();
    }
  });
});
