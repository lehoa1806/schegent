/**
 * Round 10 H22 — Bounded optimistic retry helper for global `ControlLedger.revision`
 * CAS conflicts (`'stale-ledger-revision'`) caused by concurrent writes to sibling
 * workflow roots.
 *
 * Kept outside `connected-run-coordinator.ts` to protect its LOC ceiling while
 * letting both plain Phases (re-running `prepareAttempt` + `commitAttempt`) and
 * candidate blocks (re-running full candidate selection + readiness + admission)
 * share one bounded retry policy.
 *
 * Zero `vscode` imports (docs/hard-rules.md rule 13).
 */

export const MAX_STALE_LEDGER_REVISION_ATTEMPTS = 3;

export async function retryOnStaleLedgerRevision<T>(
  runAttempt: (attemptNumber: number) => Promise<T>,
  isStaleRevision: (result: T) => boolean,
  maxAttempts: number = MAX_STALE_LEDGER_REVISION_ATTEMPTS
): Promise<T> {
  let result = await runAttempt(1);
  for (let attempt = 2; attempt <= maxAttempts && isStaleRevision(result); attempt += 1) {
    result = await runAttempt(attempt);
  }
  return result;
}
