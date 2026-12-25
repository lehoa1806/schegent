import { describe, expect, it, vi } from 'vitest';
import {
  ExecutionLeaseManager,
  type ExecutionLease,
  type ExecutionLeaseStore
} from '../../../src/state/execution-lease';

describe('Round 10 L034 — ExecutionLeaseManager.releaseAll isolates per-queue failures', () => {
  it('still releases sibling queue leases and stops heartbeat when the first queue mirror write rejects', async () => {
    const leases: Record<string, ExecutionLease> = {};
    let clearedIntervals = 0;
    const scheduler = {
      setInterval: vi.fn((_fn: () => void, _ms: number) => ({
        clear: () => {
          clearedIntervals += 1;
        }
      }))
    };

    const store: ExecutionLeaseStore = {
      getExecutionLeases: () => ({ ...leases }),
      setExecutionLease: vi.fn(async (queueId: string, lease: ExecutionLease | null) => {
        if (lease === null && queueId === 'queue-a') {
          throw new Error('simulated mirror write failure on queue-a');
        }
        if (lease === null) {
          delete leases[queueId];
        } else {
          leases[queueId] = lease;
        }
      })
    };

    const warn = vi.fn();
    const mgr = new ExecutionLeaseManager(
      store,
      'win-1',
      { now: () => 10_000 },
      scheduler,
      { warn }
    );

    expect((await mgr.tryAcquire('queue-a')).acquired).toBe(true);
    expect((await mgr.tryAcquire('queue-b')).acquired).toBe(true);
    expect(leases['queue-a']).toBeDefined();
    expect(leases['queue-b']).toBeDefined();

    // Must not throw, must release queue-b, and must stop the heartbeat timer.
    await expect(mgr.releaseAll()).resolves.toBeUndefined();
    expect(leases['queue-b']).toBeUndefined();
    expect(clearedIntervals).toBeGreaterThanOrEqual(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
