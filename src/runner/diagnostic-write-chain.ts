/**
 * FR-R6-F03 / F07 / F13 (`finding-runner-diagnostic-write-promises`) & Round 10 L083 —
 * bounded serialized chain for verbose diagnostic tee writes that merges waiting chunks for the
 * same slot into a single append while capping queued bytes so sustained streams neither reopen
 * the file per chunk nor accumulate an unbounded backlog.
 *
 * Zero `vscode` imports.
 */
export const DIAGNOSTIC_WRITE_CHAIN_CONCURRENCY = 1;
export const DIAGNOSTIC_WRITE_CHAIN_MAX_PENDING_BYTES = 4 * 1024 * 1024;

interface QueuedChunk {
  readonly slot: string;
  readonly text: string;
  readonly bytes: number;
  readonly writeBatch: (mergedChunk: string) => Promise<void>;
}

export interface DiagnosticWriteChain {
  enqueue(task: () => Promise<void>): void;
  enqueueChunk(
    slot: string,
    chunk: string,
    writeBatch: (mergedChunk: string) => Promise<void>
  ): void;
  drain(): Promise<void>;
}

export function createDiagnosticWriteChain(
  maxPendingBytes: number = DIAGNOSTIC_WRITE_CHAIN_MAX_PENDING_BYTES
): DiagnosticWriteChain {
  let tail: Promise<void> = Promise.resolve();
  const pendingChunks: QueuedChunk[] = [];
  let pendingBytes = 0;
  let flushScheduled = false;
  const swallow = (): void => undefined;

  const scheduleFlush = (): void => {
    if (flushScheduled) return;
    flushScheduled = true;
    tail = tail.then(flushQueue, flushQueue).then(swallow, swallow);
  };

  const flushQueue = async (): Promise<void> => {
    try {
      while (pendingChunks.length > 0) {
        const batch = pendingChunks.splice(0, pendingChunks.length);
        let idx = 0;
        while (idx < batch.length) {
          const first = batch.at(idx)!;
          let end = idx + 1;
          let batchBytes = first.bytes;
          const parts: string[] = [first.text];
          while (end < batch.length && batch.at(end)!.slot === first.slot) {
            const next = batch.at(end)!;
            parts.push(next.text);
            batchBytes += next.bytes;
            end += 1;
          }
          idx = end;
          pendingBytes = Math.max(0, pendingBytes - batchBytes);
          try {
            await first.writeBatch(parts.length === 1 ? first.text : parts.join(''));
          } catch {
            // Best-effort diagnostic tee writes must not break the chain.
          }
        }
      }
    } finally {
      flushScheduled = false;
      if (pendingChunks.length > 0) {
        scheduleFlush();
      }
    }
  };

  return {
    enqueue(task: () => Promise<void>): void {
      tail = tail.then(task, task).then(swallow, swallow);
    },
    enqueueChunk(
      slot: string,
      chunk: string,
      writeBatch: (mergedChunk: string) => Promise<void>
    ): void {
      if (chunk.length === 0) return;
      const bytes = Buffer.byteLength(chunk, 'utf8');
      if (pendingBytes + bytes > maxPendingBytes) {
        return;
      }
      pendingBytes += bytes;
      pendingChunks.push({ slot, text: chunk, bytes, writeBatch });
      scheduleFlush();
    },
    drain(): Promise<void> {
      return tail;
    }
  };
}
