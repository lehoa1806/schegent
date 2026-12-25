import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElementWaiter } from '../wait-for-element';

describe('createElementWaiter (L175)', () => {
  let rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
  let nextId = 1;

  beforeEach(() => {
    rafQueue = [];
    nextId = 1;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextId++;
      rafQueue.push({ id, cb });
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue = rafQueue.filter((item) => item.id !== id);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stepFrame(): void {
    const next = rafQueue.shift();
    next?.cb(16);
  }

  it('resolves with the element once it appears on a later frame', async () => {
    const waiter = createElementWaiter();
    let el: HTMLElement | null = null;
    const promise = waiter.wait(() => el, 5);

    await tick();
    expect(rafQueue).toHaveLength(1);
    el = document.createElement('h1');
    stepFrame();

    await expect(promise).resolves.toBe(el);
  });

  it('cancels a pending wait and leaves no scheduled animation frame behind', async () => {
    const waiter = createElementWaiter();
    const promise = waiter.wait(() => null, 10);

    await tick();
    expect(rafQueue).toHaveLength(1);
    waiter.cancel();
    expect(rafQueue).toHaveLength(0);
    await expect(promise).resolves.toBeNull();
  });

  it('cancels an earlier wait when a newer wait begins', async () => {
    const waiter = createElementWaiter();
    const target = document.createElement('h2');
    const first = waiter.wait(() => null, 10);
    await tick();

    const second = waiter.wait(() => target, 10);
    await expect(first).resolves.toBeNull();
    await expect(second).resolves.toBe(target);
  });

  it('returns null after maxFrames when the element never appears', async () => {
    const waiter = createElementWaiter();
    const promise = waiter.wait(() => null, 3);
    await tick();
    for (let i = 0; i < 3; i += 1) {
      stepFrame();
      await Promise.resolve();
    }
    await expect(promise).resolves.toBeNull();
  });
});
