import { describe, expect, it } from 'vitest';
import { NodeSqliteConnection } from '../../../src/services/sqlite-store/sqlite-driver';
import { runInImmediateOrSavepointTransaction } from '../../../src/services/sqlite-store/immediate-transaction';

describe('R2-20 — runInImmediateOrSavepointTransaction', () => {
  it('rolls back a throwing nested savepoint without aborting the enclosing transaction', () => {
    const conn = new NodeSqliteConnection({ databasePath: ':memory:' });
    try {
      conn.exec('CREATE TABLE items (id TEXT PRIMARY KEY)');

      runInImmediateOrSavepointTransaction(conn, () => {
        conn.run('INSERT INTO items (id) VALUES (?)', 'outer-before');
        expect(() =>
          runInImmediateOrSavepointTransaction(conn, () => {
            conn.run('INSERT INTO items (id) VALUES (?)', 'inner-aborted');
            throw new Error('inner boom');
          })
        ).toThrow('inner boom');
        conn.run('INSERT INTO items (id) VALUES (?)', 'outer-after');
      });

      const ids = conn.all<{ id: string }>('SELECT id FROM items ORDER BY id').map((r) => r.id);
      expect(ids).toEqual(['outer-after', 'outer-before']);
    } finally {
      conn.close();
    }
  });

  it('rolls back a nested savepoint when shouldRollback returns true while committing the outer transaction', () => {
    const conn = new NodeSqliteConnection({ databasePath: ':memory:' });
    try {
      conn.exec('CREATE TABLE items (id TEXT PRIMARY KEY)');

      runInImmediateOrSavepointTransaction(conn, () => {
        conn.run('INSERT INTO items (id) VALUES (?)', 'outer-kept');
        const innerOutcome = runInImmediateOrSavepointTransaction(
          conn,
          () => {
            conn.run('INSERT INTO items (id) VALUES (?)', 'inner-refused');
            return { ok: false as const };
          },
          { shouldRollback: (res) => !res.ok }
        );
        expect(innerOutcome.ok).toBe(false);
      });

      const ids = conn.all<{ id: string }>('SELECT id FROM items ORDER BY id').map((r) => r.id);
      expect(ids).toEqual(['outer-kept']);
    } finally {
      conn.close();
    }
  });
});
