/**
 * Round 10 M130 — table-driven unit tests for `planPendingTaskInsert`.
 */

import { describe, expect, it } from 'vitest';
import {
  planPendingTaskInsert,
  type PendingInsertRow
} from '../../../src/state/pending-insert-placement';

function row(id: string, position: number, status: PendingInsertRow['status'] = 'pending', updatedAt = 100): PendingInsertRow {
  return { id, position, status, updatedAt };
}

describe('planPendingTaskInsert (Round 10 M130)', () => {
  const cases = [
    {
      label: 'empty queue tail append',
      existing: [] as PendingInsertRow[],
      position: undefined,
      placement: undefined,
      expectedInsertAt: 0,
      expectedOrder: ['new']
    },
    {
      label: 'front insertion at position 0',
      existing: [row('a', 0), row('b', 1)],
      position: 0,
      placement: undefined,
      expectedInsertAt: 0,
      expectedOrder: ['new', 'a', 'b']
    },
    {
      label: 'middle insertion at position 1',
      existing: [row('a', 0, 'in-flight'), row('b', 1, 'pending'), row('c', 2, 'pending')],
      position: 1,
      placement: undefined,
      expectedInsertAt: 1,
      expectedOrder: ['a', 'new', 'b', 'c']
    },
    {
      label: 'end insertion (default FIFO tail)',
      existing: [row('a', 0, 'in-flight'), row('b', 1, 'pending')],
      position: undefined,
      placement: undefined,
      expectedInsertAt: 2,
      expectedOrder: ['a', 'b', 'new']
    },
    {
      label: 'pending-head placement ahead of first pending row',
      existing: [row('a', 0, 'completed'), row('b', 1, 'in-flight'), row('c', 2, 'pending'), row('d', 3, 'pending')],
      position: undefined,
      placement: 'pending-head' as const,
      expectedInsertAt: 2,
      expectedOrder: ['a', 'b', 'new', 'c', 'd']
    },
    {
      label: 'sparse existing positions are compacted densely around insertion',
      existing: [row('a', 2, 'pending'), row('b', 7, 'pending')],
      position: 1,
      placement: undefined,
      expectedInsertAt: 1,
      expectedOrder: ['a', 'new', 'b']
    }
  ] as const;

  it.each(cases)('$label produces dense 0..N-1 positions', ({ existing, position, placement, expectedInsertAt, expectedOrder }) => {
    const res = planPendingTaskInsert({
      queueId: 'default',
      existing,
      now: 500,
      position,
      placement,
      buildRequest: (insertAt) => row('new', insertAt, 'pending', 500)
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.insertAt).toBe(expectedInsertAt);
    const sorted = res.requests.slice().sort((a, b) => a.position - b.position);
    expect(sorted.map((r) => r.id)).toEqual(expectedOrder);
    expect(sorted.map((r) => r.position)).toEqual(sorted.map((_, i) => i));
  });

  it.each([-1, 3, 1.5, Number.NaN])('refuses out-of-range position %s', (badPos) => {
    const res = planPendingTaskInsert({
      queueId: 'default',
      existing: [row('a', 0), row('b', 1)],
      now: 500,
      position: badPos,
      buildRequest: (insertAt) => row('new', insertAt, 'pending', 500)
    });
    expect(res).toMatchObject({ ok: false, reason: 'position-out-of-range' });
  });

  it('refuses insertion when pending task cap is reached while ignoring non-pending rows', () => {
    const existing = [
      row('done', 0, 'completed'),
      row('p1', 1, 'pending'),
      row('p2', 2, 'pending')
    ];
    const refused = planPendingTaskInsert({
      queueId: 'q-cap',
      existing,
      now: 500,
      maxPendingTasks: 2,
      buildRequest: (insertAt) => row('new', insertAt, 'pending', 500)
    });
    expect(refused).toMatchObject({ ok: false, reason: 'task-cap-reached' });

    const allowed = planPendingTaskInsert({
      queueId: 'q-cap',
      existing,
      now: 500,
      maxPendingTasks: 3,
      buildRequest: (insertAt) => row('new', insertAt, 'pending', 500)
    });
    expect(allowed.ok).toBe(true);
  });
});
