import { flushSync } from 'svelte';
import { describe, expect, it } from 'vitest';
import { snapshotStore } from '../snapshot-store.svelte';

// Round 10 M063 — marking/clearing a pending correlation id inside a Svelte
// $effect must not subscribe the effect to the pending set and re-trigger it.
describe('snapshotStore pending tracking inside $effect (M063)', () => {
  it('does not re-trigger an $effect when markPending or clearPending is called', () => {
    let runs = 0;
    const stop = $effect.root(() => {
      $effect(() => {
        runs += 1;
        snapshotStore.markPending(`corr-effect-${runs}`);
      });
    });
    try {
      flushSync();
      expect(runs).toBe(1);
      expect(snapshotStore.isPending('corr-effect-1')).toBe(true);

      snapshotStore.clearPending('corr-effect-1');
      flushSync();
      expect(runs).toBe(1);
      expect(snapshotStore.isPending('corr-effect-1')).toBe(false);
    } finally {
      snapshotStore.clearPending('corr-effect-1');
      stop();
    }
  });
});
