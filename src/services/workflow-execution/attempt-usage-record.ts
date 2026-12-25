/**
 * Round 10 M101 — Build a closed `ControlUsageRecord` from `SpendBoundWatcher`'s
 * observed spend tally and USD trust verdict at candidate-attempt settlement.
 *
 * Returns `quality: 'verified'` with `costMicrousd` only when a finite nonnegative
 * USD amount was observed and `trust === 'enforced'`; otherwise returns
 * `quality: 'unavailable'` with no `costMicrousd` (never coercing missing/untrusted
 * spend to `$0` verified).
 *
 * Zero `vscode` imports (docs/hard-rules.md rule 13).
 */

import type { BackendRunnerKind } from '../../contracts/backend-kinds';
import type { ControlUsageRecord } from '../../contracts/control-ledger';
import type { RunSpendTotal } from '../spend-bound';

export interface BuildAttemptUsageRecordInput {
  readonly attemptId: string;
  readonly backend: BackendRunnerKind;
  readonly observed: RunSpendTotal | undefined;
  readonly trust: 'enforced' | 'not-trustworthy';
}

export function buildAttemptUsageRecord(
  input: BuildAttemptUsageRecordInput
): ControlUsageRecord {
  const costUsd = input.observed?.costUsd;
  if (
    input.trust === 'enforced' &&
    typeof costUsd === 'number' &&
    Number.isFinite(costUsd) &&
    costUsd >= 0
  ) {
    return Object.freeze({
      attemptId: input.attemptId,
      backend: input.backend,
      denomination: 'usd' as const,
      quality: 'verified' as const,
      costMicrousd: Math.round(costUsd * 1_000_000)
    });
  }

  return Object.freeze({
    attemptId: input.attemptId,
    backend: input.backend,
    denomination: 'usd' as const,
    quality: 'unavailable' as const
  });
}
