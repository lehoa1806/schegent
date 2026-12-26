/**
 * Feature 352 (`S04`) — Pure ACP terminal-reconciliation contract shapes relocated
 * from `src/services/acp-runtime/terminal-reconciliation.ts` so `invocation-types.ts`
 * has zero reverse edges into `src/services/`.
 */

import type { AcpStopReason } from './acp-runtime';

export type TerminalReconciliationStatus =
  | 'clean'
  | 'cancelled'
  | 'refusal'
  | 'missing-terminal-record'
  | 'contradictory-exit'
  | 'contradictory-terminal-record'
  | 'backend-reported-error'
  | 'process-failed-without-terminal-record'
  | 'stream-overflow'
  | 'uncertain'
  | 'rejected'
  | 'refused'
  | 'not-dispatched';

export interface AcpTerminalReconciliation {
  readonly status: TerminalReconciliationStatus;
  readonly stopReason?: AcpStopReason;
  readonly processExitCode?: number | null;
  readonly processSignal?: string | null;
  readonly warningCode?: string;
}
