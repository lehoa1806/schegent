// Round 10 L175 — shared cancellable frame loop for waiting on a lazily
// rendered dashboard element (used by both scroll-to-heading and focus-heading
// navigation in `App.svelte`).

import { tick } from 'svelte';

export interface ElementWaiter {
  wait<T extends Element>(find: () => T | null, maxFrames?: number): Promise<T | null>;
  cancel(): void;
}

const DEFAULT_MAX_FRAMES = 120;

export function createElementWaiter(): ElementWaiter {
  let requestId = 0;
  let pendingRaf: number | null = null;
  let resolvePending: (() => void) | null = null;

  function clearPendingRaf(): void {
    if (pendingRaf !== null) {
      cancelAnimationFrame(pendingRaf);
      pendingRaf = null;
    }
    if (resolvePending !== null) {
      const done = resolvePending;
      resolvePending = null;
      done();
    }
  }

  function cancel(): void {
    requestId += 1;
    clearPendingRaf();
  }

  async function wait<T extends Element>(
    find: () => T | null,
    maxFrames = DEFAULT_MAX_FRAMES
  ): Promise<T | null> {
    requestId += 1;
    clearPendingRaf();
    const token = requestId;
    await tick();
    for (let frame = 0; frame < maxFrames; frame += 1) {
      if (token !== requestId) return null;
      const found = find();
      if (found !== null) return found;
      await new Promise<void>((resolve) => {
        resolvePending = resolve;
        pendingRaf = requestAnimationFrame(() => {
          pendingRaf = null;
          resolvePending = null;
          resolve();
        });
      });
    }
    return null;
  }

  return { wait, cancel };
}
