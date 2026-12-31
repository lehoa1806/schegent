import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteApplicationStore } from '../../../src/services/sqlite-store';
import {
  readOperationalControlLedgerFromDb,
  writeOperationalControlLedgerDiffInTx
} from '../../../src/state/sqlite-operational-entity-rows-v10';
import { removeTempRoot } from '../../temp-root-cleanup';

const NOW = 1_765_100_000_000;
const SCOPE = 'scope-waiter-diff';

function makeWaiter(id: string, waitSequence: number, rootRunId: string): Record<string, unknown> {
  return { waiterId: id, waitSequence, rootRunId, requestedAt: NOW + waitSequence };
}

function makeLedger(waiters: readonly unknown[], revision: number): Record<string, unknown> {
  return {
    version: 1,
    revision,
    nextWaitSequence: 100,
    roots: {},
    quotaObservations: {},
    checks: {},
    waiters,
    permits: {}
  };
}

describe('R-20 — keyed control-ledger waiter diffing', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await removeTempRoot(dir);
    }
  });

  async function openTempStore(): Promise<SqliteApplicationStore> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'schegent-r20-waiters-'));
    tempDirs.push(dir);
    return new SqliteApplicationStore({
      databasePath: path.join(dir, 'schegent-state.db'),
      journalMode: 'wal',
      nowMs: () => NOW
    });
  }

  it('removes the head waiter with 1 DELETE and 0 sibling UPSERTs while preserving FIFO order', async () => {
    const store = await openTempStore();
    try {
      const conn = store.writerConnection;
      const initialWaiters = [
        makeWaiter('w-1', 1, 'root-1'),
        makeWaiter('w-2', 2, 'root-2'),
        makeWaiter('w-3', 3, 'root-3'),
        makeWaiter('w-4', 4, 'root-4'),
        makeWaiter('w-5', 5, 'root-5')
      ];
      const ledger1 = makeLedger(initialWaiters, 1);
      const first = writeOperationalControlLedgerDiffInTx(conn, SCOPE, null, ledger1, NOW);
      expect(first.recordsUpserted).toBe(5);
      expect(first.recordsDeleted).toBe(0);

      // Remove head waiter (FIFO grant): remaining 4 must not be rewritten.
      const remaining = initialWaiters.slice(1);
      const ledger2 = makeLedger(remaining, 2);
      const second = writeOperationalControlLedgerDiffInTx(conn, SCOPE, ledger1, ledger2, NOW + 10);
      expect(second.recordsDeleted).toBe(1);
      expect(second.recordsUpserted).toBe(0);

      const loaded = readOperationalControlLedgerFromDb(conn, SCOPE);
      expect(loaded.present).toBe(true);
      expect((loaded.value as Record<string, unknown>).waiters).toEqual(remaining);
    } finally {
      store.close();
    }
  });

  it('migrates legacy positional waiter rows cleanly on first write after reopen', async () => {
    const store = await openTempStore();
    try {
      const conn = store.writerConnection;
      const w1 = makeWaiter('w-1', 10, 'root-1');
      const w2 = makeWaiter('w-2', 20, 'root-2');
      const w3 = makeWaiter('w-3', 30, 'root-3');

      // Seed legacy positional record_key rows ('0', '1', '2') directly in SQLite.
      conn.run(
        `INSERT INTO operational_control_ledger_meta (
          scope_id, version, revision, next_wait_sequence, row_revision, remainder_json, updated_at_ms
        ) VALUES (?, 1, 1, 31, 1, '{}', ?)`,
        SCOPE,
        NOW
      );
      for (const [idx, item] of [w1, w2, w3].entries()) {
        conn.run(
          `INSERT INTO operational_control_ledger_records (
            scope_id, collection, record_key, position, row_revision, updated_at_ms, payload_json
          ) VALUES (?, 'waiters', ?, ?, 1, ?, ?)`,
          SCOPE,
          String(idx),
          idx,
          NOW,
          JSON.stringify(item)
        );
      }

      const loadedBefore = readOperationalControlLedgerFromDb(conn, SCOPE);
      expect(loadedBefore.present).toBe(true);
      const prevLedger = loadedBefore.value as Record<string, unknown>;

      // Remove head waiter; legacy positional rows must be replaced with keyed rows cleanly.
      const nextLedger = makeLedger([w2, w3], 2);
      const migrated = writeOperationalControlLedgerDiffInTx(
        conn,
        SCOPE,
        prevLedger,
        nextLedger,
        NOW + 20
      );
      expect(migrated.recordsDeleted).toBe(3);
      expect(migrated.recordsUpserted).toBe(2);

      const loadedAfter = readOperationalControlLedgerFromDb(conn, SCOPE);
      expect((loadedAfter.value as Record<string, unknown>).waiters).toEqual([w2, w3]);

      // Subsequent head removal is now O(1): 1 delete, 0 upserts.
      const steady = writeOperationalControlLedgerDiffInTx(
        conn,
        SCOPE,
        nextLedger,
        makeLedger([w3], 3),
        NOW + 30
      );
      expect(steady.recordsDeleted).toBe(1);
      expect(steady.recordsUpserted).toBe(0);

      const finalLoaded = readOperationalControlLedgerFromDb(conn, SCOPE);
      expect((finalLoaded.value as Record<string, unknown>).waiters).toEqual([w3]);
    } finally {
      store.close();
    }
  });
});
