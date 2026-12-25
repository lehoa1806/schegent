// FR-R3-136 (T1525a) — TRUST CLASSIFICATION: NO PRODUCER ACT.
// Pure in-memory bounded cache mapping `(streamKey -> generation)` for SQLite live-log
// stream-open deduplication; performs zero I/O, spawns, or workspace reads.

/**
 * Round 10 M143 (step 1) — bounded `(streamKey -> generation)` cache that skips redundant
 * synchronous `liveLogIndex.openStream` transactions on every ACP observation while the stream
 * and session generation remain unchanged.
 *
 * Cleared whenever active SQLite services are demoted, purged, closed, or re-opened.
 */
export const OPENED_LOG_STREAMS_MAX_ENTRIES = 256;

export interface OpenedLogStreamTracker {
  shouldOpen(streamKey: string, generation: string): boolean;
  markOpened(streamKey: string, generation: string): void;
  clear(): void;
}

export function createOpenedLogStreamTracker(
  maxEntries: number = OPENED_LOG_STREAMS_MAX_ENTRIES
): OpenedLogStreamTracker {
  const generations = new Map<string, string>();
  return {
    shouldOpen(streamKey: string, generation: string): boolean {
      return generations.get(streamKey) !== generation;
    },
    markOpened(streamKey: string, generation: string): void {
      if (!generations.has(streamKey) && generations.size >= maxEntries) {
        const oldestKey = generations.keys().next().value;
        if (oldestKey !== undefined) generations.delete(oldestKey);
      }
      generations.set(streamKey, generation);
    },
    clear(): void {
      generations.clear();
    }
  };
}
