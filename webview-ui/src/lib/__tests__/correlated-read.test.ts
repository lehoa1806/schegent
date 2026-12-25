// Round 10 M124 — unit tests for the shared hardened `correlatedRead` helper.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CorrelatedReadAck } from '../correlated-read';

const ackListeners = new Map<string, (ack: CorrelatedReadAck) => void>();
const pending = new Set<string>();
const cleared: string[] = [];

vi.mock('../snapshot-store.svelte', () => ({
  snapshotStore: {
    markPending(id: string): void {
      pending.add(id);
    },
    clearPending(id: string): void {
      pending.delete(id);
      cleared.push(id);
    },
    onceAck(id: string, listener: (ack: CorrelatedReadAck) => void): () => void {
      ackListeners.set(id, listener);
      return () => {
        if (ackListeners.get(id) === listener) {
          ackListeners.delete(id);
        }
      };
    }
  }
}));

import { correlatedRead } from '../correlated-read';

beforeEach(() => {
  ackListeners.clear();
  pending.clear();
  cleared.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('correlatedRead (M124)', () => {
  it('resolves with the projected ack, unsubscribes, and clears pending state', async () => {
    const promise = correlatedRead(
      () => 'corr-1',
      (ack) => (ack.status === 'accepted' ? String(ack.result) : 'rejected'),
      'fallback'
    );

    expect(pending.has('corr-1')).toBe(true);
    expect(ackListeners.has('corr-1')).toBe(true);

    ackListeners.get('corr-1')?.({ status: 'accepted', result: 'ok-value' });
    await expect(promise).resolves.toBe('ok-value');
    expect(pending.has('corr-1')).toBe(false);
    expect(cleared).toEqual(['corr-1']);
    expect(ackListeners.has('corr-1')).toBe(false);
  });

  it('resolves with onTimeout after timeoutMs and clears pending and listener', async () => {
    vi.useFakeTimers();
    const promise = correlatedRead(
      () => 'corr-timeout',
      () => 'never',
      'timed-out',
      { timeoutMs: 2500 }
    );

    await vi.advanceTimersByTimeAsync(2499);
    expect(pending.has('corr-timeout')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);

    await expect(promise).resolves.toBe('timed-out');
    expect(pending.has('corr-timeout')).toBe(false);
    expect(cleared).toEqual(['corr-timeout']);
    expect(ackListeners.size).toBe(0);
  });

  it('returns onTimeout immediately without posting when signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const post = vi.fn(() => 'corr-never');

    const result = await correlatedRead(post, () => 'never', 'aborted', {
      signal: controller.signal
    });

    expect(result).toBe('aborted');
    expect(post).not.toHaveBeenCalled();
    expect(pending.size).toBe(0);
    expect(ackListeners.size).toBe(0);
  });

  it('settles with onTimeout and cleans up when aborted in flight', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const promise = correlatedRead(
      () => 'corr-abort',
      () => 'never',
      'aborted-in-flight',
      { signal: controller.signal, timeoutMs: 10_000 }
    );

    expect(pending.has('corr-abort')).toBe(true);
    controller.abort();

    await expect(promise).resolves.toBe('aborted-in-flight');
    expect(pending.has('corr-abort')).toBe(false);
    expect(cleared).toEqual(['corr-abort']);
    expect(ackListeners.size).toBe(0);
  });

  it('recovers cleanly with onTimeout when post throws', async () => {
    const promise = correlatedRead(
      () => {
        throw new Error('postCommand failed');
      },
      () => 'never',
      'post-failed'
    );

    await expect(promise).resolves.toBe('post-failed');
    expect(pending.size).toBe(0);
    expect(ackListeners.size).toBe(0);
  });

  it('ignores a duplicate settlement after ack already resolved', async () => {
    vi.useFakeTimers();
    const promise = correlatedRead(
      () => 'corr-once',
      (ack) => String(ack.result),
      'timed-out',
      { timeoutMs: 1000 }
    );

    ackListeners.get('corr-once')?.({ status: 'accepted', result: 'first' });
    await vi.advanceTimersByTimeAsync(2000);

    await expect(promise).resolves.toBe('first');
    expect(cleared).toEqual(['corr-once']);
  });
});
