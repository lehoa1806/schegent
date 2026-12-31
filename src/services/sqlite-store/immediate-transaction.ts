/**
 * R2-20 — Shared `BEGIN IMMEDIATE` / nested `SAVEPOINT` transaction helper.
 *
 * Uses `BEGIN IMMEDIATE` for top-level write transactions and uniquely named
 * `SAVEPOINT`s when `conn.db.isTransaction` is already true so nested callers
 * roll back cleanly without disturbing an enclosing transaction.
 *
 * Zero `vscode` imports (host-agnostic SQLite utility).
 */
import type { NodeSqliteConnection } from './sqlite-driver';

let savepointSequence = 0;

export interface ImmediateTransactionOptions<T> {
  /** Optional predicate: when returning `true`, roll back before returning the value. */
  readonly shouldRollback?: (result: T) => boolean;
}

function inTransaction(conn: NodeSqliteConnection): boolean {
  return conn.db.isTransaction;
}

export function runInImmediateOrSavepointTransaction<T>(
  conn: NodeSqliteConnection,
  body: () => T,
  options?: ImmediateTransactionOptions<T>
): T {
  const useSavepoint = inTransaction(conn);
  const savepointName = useSavepoint ? `schegent_sp_${++savepointSequence}` : null;
  conn.exec(savepointName !== null ? `SAVEPOINT ${savepointName}` : 'BEGIN IMMEDIATE');
  try {
    const result = body();
    if (options?.shouldRollback?.(result) === true) {
      if (savepointName !== null) {
        conn.exec(`ROLLBACK TO SAVEPOINT ${savepointName}; RELEASE SAVEPOINT ${savepointName}`);
      } else if (inTransaction(conn)) {
        conn.exec('ROLLBACK');
      }
      return result;
    }
    conn.exec(savepointName !== null ? `RELEASE SAVEPOINT ${savepointName}` : 'COMMIT');
    return result;
  } catch (error) {
    try {
      if (savepointName !== null) {
        conn.exec(`ROLLBACK TO SAVEPOINT ${savepointName}; RELEASE SAVEPOINT ${savepointName}`);
      } else if (inTransaction(conn)) {
        conn.exec('ROLLBACK');
      }
    } catch {
      // Preserve the original failure.
    }
    throw error;
  }
}
