// Spec 261 (FR-009, SC-007; BUG-001 / BUG-002) — computes the dense insertion
// index for a newly enqueued pending task.
//
// An explicit numeric `position` always wins (and is range-checked by the
// caller). Otherwise `placement: 'pending-head'` inserts directly ahead of the
// lowest-position `pending` row so a continuing Workflow node starts before
// unrelated queued work, falling back to the queue tail when no pending row
// exists. Omitting both keeps FIFO tail-append order.

import type { FeatureRequestStatus } from '../contracts/feature-request-types';

export type PendingInsertPlacement = 'pending-head';

export interface PendingInsertPlacementTarget {
  readonly position: number;
  readonly status: FeatureRequestStatus;
}

export interface PendingInsertIndexOptions {
  readonly position?: number | null | undefined;
  readonly placement?: PendingInsertPlacement | undefined;
}

export function resolvePendingInsertIndex(
  requests: readonly PendingInsertPlacementTarget[],
  options: PendingInsertIndexOptions = {}
): number {
  if (options.position !== null && options.position !== undefined) {
    return options.position;
  }
  if (options.placement === 'pending-head') {
    const sorted = requests.slice().sort((left, right) => left.position - right.position);
    const firstPendingIndex = sorted.findIndex((item) => item.status === 'pending');
    if (firstPendingIndex !== -1) {
      return firstPendingIndex;
    }
  }
  return requests.length;
}
