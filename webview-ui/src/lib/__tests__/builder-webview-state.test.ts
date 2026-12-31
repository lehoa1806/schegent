import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILDER_PERSIST_THROTTLE_MS,
  flushPersistedBuilderState,
  readPersistedBuilderState,
  resetBuilderPersistThrottleForTests,
  updatePersistedBuilderState,
  writePersistedPhaseSlice,
  type PersistedPhaseBuilderSlice
} from '../builder-webview-state';
import { resetHostTransport, setHostTransport } from '../host-transport';
import { createMemoryHostTransport } from './test-host-transport';

function makePhaseSlice(revision: string, selectedIndex: number): PersistedPhaseBuilderSlice {
  return {
    adoptedRevision: revision,
    phases: [],
    selectedIndex,
    mutation: { kind: 'edit', phaseId: 'phase-1' },
    mutationSourceKey: 'phase-1::0',
    history: [[]],
    historyIndex: 0,
    editStateById: {}
  };
}

describe('R-22 — throttled builder-webview-state persistence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetBuilderPersistThrottleForTests();
  });

  afterEach(() => {
    resetBuilderPersistThrottleForTests();
    resetHostTransport();
    vi.useRealTimers();
  });

  it('coalesces rapid writes into 1 leading + 1 trailing setWebviewState while serving latest state synchronously', () => {
    const transport = createMemoryHostTransport();
    const setStateSpy = vi.spyOn(transport, 'setState');
    setHostTransport(transport);

    for (let i = 0; i < 10; i += 1) {
      writePersistedPhaseSlice(makePhaseSlice(`rev-${i}`, i));
    }

    // Leading write happened immediately; remaining 9 coalesced into one trailing timer.
    expect(setStateSpy).toHaveBeenCalledTimes(1);

    // Synchronous read-through sees the latest un-flushed value immediately.
    const liveRead = readPersistedBuilderState();
    expect(liveRead?.phaseSlice?.adoptedRevision).toBe('rev-9');
    expect(liveRead?.phaseSlice?.selectedIndex).toBe(9);

    // Advancing past the throttle window flushes the final coalesced value once.
    vi.advanceTimersByTime(BUILDER_PERSIST_THROTTLE_MS);
    expect(setStateSpy).toHaveBeenCalledTimes(2);
    expect(readPersistedBuilderState()?.phaseSlice?.adoptedRevision).toBe('rev-9');
  });

  it('flushes pending writes synchronously when flushPersistedBuilderState is called', () => {
    const transport = createMemoryHostTransport();
    const setStateSpy = vi.spyOn(transport, 'setState');
    setHostTransport(transport);

    updatePersistedBuilderState({ activeTab: 'phases' });
    updatePersistedBuilderState({ activeTab: 'workflows' });
    expect(setStateSpy).toHaveBeenCalledTimes(1);

    flushPersistedBuilderState();
    expect(setStateSpy).toHaveBeenCalledTimes(2);
    expect(readPersistedBuilderState()?.activeTab).toBe('workflows');

    // No duplicate write when the timer window later passes.
    vi.advanceTimersByTime(BUILDER_PERSIST_THROTTLE_MS * 2);
    expect(setStateSpy).toHaveBeenCalledTimes(2);
  });
});
