/**
 * Round 10 M044 & L051 — Unit tests for `writeAllToHandle`: verifies short-write loops
 * complete every byte and zero-progress writes fail cleanly rather than succeeding truncated.
 */
import { describe, expect, it } from 'vitest';
import type { FileHandle } from 'node:fs/promises';
import { writeAllToHandle } from '../../../src/lib/write-all';

describe('writeAllToHandle (M044, L051)', () => {
  it('loops across multiple short writes until every byte is written', async () => {
    const chunks: Buffer[] = [];
    const fakeHandle = {
      async write(buf: Buffer, offset: number, length: number) {
        const take = Math.min(length, 4);
        chunks.push(Buffer.from(buf.subarray(offset, offset + take)));
        return { bytesWritten: take, buffer: buf };
      }
    } as unknown as FileHandle;

    const payload = 'hello-short-write-world-0123456789';
    await writeAllToHandle(fakeHandle, payload);
    expect(Buffer.concat(chunks).toString('utf8')).toBe(payload);
    expect(chunks.length).toBeGreaterThan(1);
  });

  it('throws when a handle stalls with 0 bytes written after a partial write', async () => {
    let calls = 0;
    const fakeHandle = {
      async write(_buf: Uint8Array, _offset?: number | null, length?: number | null) {
        calls += 1;
        return { bytesWritten: calls === 1 ? Math.min(length ?? 0, 4) : 0 };
      }
    } as unknown as FileHandle;

    await expect(writeAllToHandle(fakeHandle, '0123456789')).rejects.toThrow(
      /short write returned 0 bytes/
    );
    expect(calls).toBe(2);
  });
});
