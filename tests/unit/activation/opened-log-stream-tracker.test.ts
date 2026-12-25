import { describe, expect, it, vi } from 'vitest';
import { createOpenedLogStreamTracker } from '../../../src/activation/opened-log-stream-tracker';

describe('createOpenedLogStreamTracker (M143 step 1)', () => {
  it('calls openStream once for repeated observations on the same streamKey and generation, and calls again on new generation or service replacement', () => {
    const tracker = createOpenedLogStreamTracker(4);
    const openStream = vi.fn();

    const record = (streamKey: string, generation: string): void => {
      if (tracker.shouldOpen(streamKey, generation)) {
        openStream({ streamKey, generation });
        tracker.markOpened(streamKey, generation);
      }
    };

    // Three observations with one streamKey and generation call openStream once.
    record('run-1:att-1', 'sess-gen-1');
    record('run-1:att-1', 'sess-gen-1');
    record('run-1:att-1', 'sess-gen-1');
    expect(openStream).toHaveBeenCalledTimes(1);

    // A new generation calls openStream again, then dedupes subsequent observations.
    record('run-1:att-1', 'sess-gen-2');
    record('run-1:att-1', 'sess-gen-2');
    expect(openStream).toHaveBeenCalledTimes(2);

    // Replacing/demoting active services clears the tracker so the next observation calls openStream again.
    tracker.clear();
    record('run-1:att-1', 'sess-gen-2');
    expect(openStream).toHaveBeenCalledTimes(3);
  });

  it('evicts the oldest stream entry once maxEntries is reached', () => {
    const tracker = createOpenedLogStreamTracker(2);
    tracker.markOpened('s1', 'g1');
    tracker.markOpened('s2', 'g2');
    expect(tracker.shouldOpen('s1', 'g1')).toBe(false);
    tracker.markOpened('s3', 'g3');
    expect(tracker.shouldOpen('s1', 'g1')).toBe(true);
    expect(tracker.shouldOpen('s2', 'g2')).toBe(false);
    expect(tracker.shouldOpen('s3', 'g3')).toBe(false);
  });
});
