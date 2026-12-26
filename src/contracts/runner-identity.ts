/**
 * Feature 352 (`S04`) — Closed adapter-identity and process-tree escalation
 * vocabulary relocated from `src/contracts/backend-runner.ts` into a zero-import
 * leaf so `backend-descriptors.ts` and `audit-events.ts` do not form a cycle
 * with `backend-runner.ts`.
 */

export type RunnerLabel = 'claude-cli' | 'codex-cli' | 'agy-cli';

export type TreeEscalation = 'sigterm-then-sigkill';
