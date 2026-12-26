/**
 * Feature 352 (`S04`) — Pure backend probe/ping state vocabulary relocated from
 * `src/services/backend-capability-service.ts` and `src/services/backend-ping-service.ts`
 * so `src/contracts/generated/snapshot-types.ts` has zero reverse imports into `src/services/`.
 */

import type { BackendRunnerKind } from './backend-kinds';

export type BackendProbeFailureCause =
  | 'not-found'
  | 'not-executable'
  | 'non-zero-exit'
  | 'timed-out'
  | 'unknown';

export type BackendPingFailureCause =
  | BackendProbeFailureCause
  | 'already-in-progress';

export type BackendPingState =
  | { readonly status: 'idle' }
  | {
      readonly status: 'running';
      readonly runner: BackendRunnerKind;
      readonly startedAt: number;
      readonly timeoutSeconds: number;
    }
  | {
      readonly status: 'success';
      readonly runner: BackendRunnerKind;
      readonly startedAt: number;
      readonly completedAt: number;
      readonly latencyMs: number;
      readonly timeoutSeconds: number;
    }
  | {
      readonly status: 'failure';
      readonly runner: BackendRunnerKind;
      readonly startedAt: number;
      readonly completedAt: number;
      readonly latencyMs: number;
      readonly timeoutSeconds: number;
      readonly cause: BackendPingFailureCause;
      readonly exitCode?: number;
    };
