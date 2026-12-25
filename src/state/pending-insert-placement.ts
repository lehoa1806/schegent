// Spec 261 (FR-009, SC-007; BUG-001 / BUG-002) — computes the dense insertion
// index for a newly enqueued pending task.
//
// An explicit numeric `position` always wins (and is range-checked by the
// caller). Otherwise `placement: 'pending-head'` inserts directly ahead of the
// lowest-position `pending` row so a continuing Workflow node starts before
// unrelated queued work, falling back to the queue tail when no pending row
// exists. Omitting both keeps FIFO tail-append order.

import type { FeatureRequestStatus } from '../contracts/feature-request-types';
import { MAX_PENDING_TASKS_PER_QUEUE } from '../contracts/queue-feature-request-helpers';

export type PendingInsertPlacement = 'pending-head';

export interface PendingInsertPlacementTarget {
  readonly position: number;
  readonly status: FeatureRequestStatus;
}

export interface PendingInsertRow extends PendingInsertPlacementTarget {
  readonly id: string;
  readonly updatedAt: number;
}

export interface PendingInsertIndexOptions {
  readonly position?: number | null | undefined;
  readonly placement?: PendingInsertPlacement | undefined;
}

export type PendingTaskInsertPlan<T extends PendingInsertRow> =
  | {
      readonly ok: true;
      readonly insertAt: number;
      readonly inserted: T;
      readonly requests: T[];
    }
  | {
      readonly ok: false;
      readonly reason: 'task-cap-reached' | 'position-out-of-range';
      readonly message: string;
    };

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

/**
 * Round 10 M130 — shared pure helper for inserting a waiting pending task into a
 * queue's request array: enforces the pending-task cap, resolves and range-checks
 * the insertion index, builds the new row, and densely renumbers shifted siblings.
 */
export function planPendingTaskInsert<T extends PendingInsertRow>(params: {
  readonly queueId: string;
  readonly existing: readonly T[];
  readonly buildRequest: (insertAt: number) => T;
  readonly now: number;
  readonly position?: number | null | undefined;
  readonly placement?: PendingInsertPlacement | undefined;
  readonly maxPendingTasks?: number | undefined;
}): PendingTaskInsertPlan<T> {
  const cap = params.maxPendingTasks ?? MAX_PENDING_TASKS_PER_QUEUE;
  const pendingCount = params.existing.filter((item) => item.status === 'pending').length;
  if (pendingCount >= cap) {
    return {
      ok: false,
      reason: 'task-cap-reached',
      message: `Queue ${params.queueId} already has ${cap} pending tasks`
    };
  }
  const insertAt = resolvePendingInsertIndex(params.existing, {
    position: params.position,
    placement: params.placement
  });
  if (!Number.isInteger(insertAt) || insertAt < 0 || insertAt > params.existing.length) {
    return {
      ok: false,
      reason: 'position-out-of-range',
      message: `Position must be in [0, ${params.existing.length}] (got ${String(params.position)})`
    };
  }
  const inserted = params.buildRequest(insertAt);
  const denseIndex = new Map<string, number>();
  params.existing
    .slice()
    .sort((a, b) => a.position - b.position)
    .forEach((item, idx) => denseIndex.set(item.id, idx));
  const shifted = params.existing.map((item) => {
    const dense = denseIndex.get(item.id) ?? item.position;
    const repositioned = dense >= insertAt ? dense + 1 : dense;
    if (repositioned === item.position) return item;
    return { ...item, position: repositioned, updatedAt: params.now };
  });
  return {
    ok: true,
    insertAt,
    inserted,
    requests: [...shifted, inserted]
  };
}
