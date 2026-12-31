import { describe, expect, it } from 'vitest';
import {
  createFindingLedger,
  createSqliteHandoffStore
} from '../../../../src/services/phase-context';
import {
  NodeSqliteConnection,
  SchemaBootstrapService
} from '../../../../src/services/sqlite-store';

const NOW = 1_800_000_000_000;

describe('SqliteHandoffStoreImpl — savepoints and single-query review loops (R-15)', () => {
  it('commits and rolls back nested runInImmediateTransaction calls via SAVEPOINT inside an outer transaction', () => {
    const conn = new NodeSqliteConnection({ databasePath: ':memory:' });
    SchemaBootstrapService.bootstrapAndMigrate(conn, () => NOW);
    const store = createSqliteHandoffStore(conn, () => NOW);
    try {
      conn.exec('BEGIN IMMEDIATE');
      const nestedOptions = { loopId: 'loop-nested', maxPasses: 3, blockingSeverities: ['high'] as const };
      const ledger = createFindingLedger(nestedOptions);

      const committed = store.runInImmediateTransaction(() => {
        store.saveReviewLoop({
          loopId: 'loop-nested',
          runId: 'run-1',
          nodeId: 'review',
          ledger,
          options: nestedOptions
        });
        return { ok: true as const };
      });
      expect(committed.ok).toBe(true);
      expect(store.loadReviewLoop('loop-nested')?.runId).toBe('run-1');

      const rolledBackOptions = { loopId: 'loop-rolled-back', maxPasses: 3, blockingSeverities: ['high'] as const };
      const refused = store.runInImmediateTransaction(() => {
        store.saveReviewLoop({
          loopId: 'loop-rolled-back',
          runId: 'run-1',
          nodeId: 'review',
          ledger: createFindingLedger(rolledBackOptions),
          options: rolledBackOptions
        });
        return { ok: false as const, refusal: 'aborted' };
      });
      expect(refused.ok).toBe(false);
      expect(store.loadReviewLoop('loop-rolled-back')).toBeNull();
      expect(store.loadReviewLoop('loop-nested')?.runId).toBe('run-1');

      conn.exec('COMMIT');
      expect(store.loadReviewLoop('loop-nested')?.runId).toBe('run-1');
      expect(store.loadReviewLoop('loop-rolled-back')).toBeNull();
    } finally {
      if (conn.db.isTransaction) conn.exec('ROLLBACK');
      conn.close();
    }
  });

  it('lists all valid review loops for a run in order while skipping corrupt rows', () => {
    let clock = NOW;
    const conn = new NodeSqliteConnection({ databasePath: ':memory:' });
    SchemaBootstrapService.bootstrapAndMigrate(conn, () => clock);
    const store = createSqliteHandoffStore(conn, () => clock);
    try {
      const loop1Options = { loopId: 'loop-1', maxPasses: 2, blockingSeverities: ['high'] as const };
      const loop2Options = { loopId: 'loop-2', maxPasses: 2, blockingSeverities: ['high'] as const };
      store.saveReviewLoop({
        loopId: 'loop-1',
        runId: 'run-batch',
        nodeId: 'n1',
        ledger: createFindingLedger(loop1Options),
        options: loop1Options
      });
      clock += 100;
      store.saveReviewLoop({
        loopId: 'loop-2',
        runId: 'run-batch',
        nodeId: 'n2',
        ledger: createFindingLedger(loop2Options),
        options: loop2Options
      });
      conn.run(
        `INSERT INTO phase_review_loop_ledgers (loop_id, run_id, node_id, iteration, verdict, ledger_json, updated_at_ms)
         VALUES ('loop-corrupt', 'run-batch', 'n3', 0, 'pending', '{not-json', ?)`,
        clock + 50
      );

      const loops = store.listReviewLoopsForRun('run-batch');
      expect(loops.map((entry) => entry.loopId)).toEqual(['loop-1', 'loop-2']);
    } finally {
      conn.close();
    }
  });
});
