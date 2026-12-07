/**
 * FR-R9-03 — Pure workspace reset transaction phase & refusal types extracted from
 * `src/state/reset-transaction.ts` to lower `CONTRACTS_REVERSE_TYPE_EDGE_CEILINGS.state`.
 */

export const RESET_PHASES = [
  'quiesce',
  'stop-producers',
  'mark',
  'clear',
  'commit',
  'reload'
] as const;

export type ResetPhase = (typeof RESET_PHASES)[number];

export type ResetRefusalReason = 'runner-still-active' | 'quiesce-failed' | 'clear-failed';
