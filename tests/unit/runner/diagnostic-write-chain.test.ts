import { describe, expect, it } from 'vitest';
import {
  DIAGNOSTIC_WRITE_CHAIN_CONCURRENCY,
  DIAGNOSTIC_WRITE_CHAIN_MAX_PENDING_BYTES,
  createDiagnosticWriteChain
} from '../../../src/runner/diagnostic-write-chain';

describe('createDiagnosticWriteChain (L083)', () => {
  it('coalesces queued chunks for the same slot into fewer appends with byte-identical output', async () => {
    expect(DIAGNOSTIC_WRITE_CHAIN_CONCURRENCY).toBe(1);
    expect(DIAGNOSTIC_WRITE_CHAIN_MAX_PENDING_BYTES).toBe(4 * 1024 * 1024);

    const chain = createDiagnosticWriteChain();
    const writes: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const writeBatch = async (merged: string): Promise<void> => {
      writes.push(merged);
      if (writes.length === 1) {
        await firstGate;
      }
    };

    const expected: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const piece = `chunk-${i}\n`;
      expected.push(piece);
      chain.enqueueChunk('stream', piece, writeBatch);
    }

    // Let microtask start first write, then release gate and drain.
    await Promise.resolve();
    releaseFirst();
    await chain.drain();

    expect(writes.length).toBeLessThan(expected.length);
    expect(writes.join('')).toBe(expected.join(''));
  });

  it('keeps interleaved slots separate without mixing file contents', async () => {
    const chain = createDiagnosticWriteChain();
    const streamWrites: string[] = [];
    const verboseWrites: string[] = [];

    chain.enqueueChunk('stream', 's1\n', async (m) => { streamWrites.push(m); });
    chain.enqueueChunk('stream', 's2\n', async (m) => { streamWrites.push(m); });
    chain.enqueueChunk('verbose', 'v1\n', async (m) => { verboseWrites.push(m); });
    chain.enqueueChunk('verbose', 'v2\n', async (m) => { verboseWrites.push(m); });
    chain.enqueueChunk('stream', 's3\n', async (m) => { streamWrites.push(m); });
    await chain.drain();

    expect(streamWrites.join('')).toBe('s1\ns2\ns3\n');
    expect(verboseWrites.join('')).toBe('v1\nv2\n');
    expect(streamWrites.length).toBeLessThanOrEqual(2);
    expect(verboseWrites.length).toBe(1);
  });

  it('bounds pending queued bytes at maxPendingBytes', async () => {
    const chain = createDiagnosticWriteChain(16);
    const writes: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    chain.enqueueChunk('stream', '12345678', async (m) => {
      writes.push(m);
      await firstGate;
    });
    // First 8 bytes are still pending until dequeued by flushQueue; adding 8 fits (16), next 8 overflows and drops.
    chain.enqueueChunk('stream', 'abcdefgh', async (m) => {
      writes.push(m);
    });
    chain.enqueueChunk('stream', 'DROPPED!', async (m) => {
      writes.push(m);
    });

    await Promise.resolve();
    releaseFirst();
    await chain.drain();

    expect(writes.join('')).toBe('12345678abcdefgh');
  });
});
