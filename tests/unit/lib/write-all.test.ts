import { describe, expect, it, vi } from 'vitest';
import { writeAllToHandle, type WritableFileHandle } from '../../../src/lib/write-all';

describe('writeAllToHandle (M035)', () => {
  it('loops across partial short writes until every byte lands', async () => {
    const chunks: Buffer[] = [];
    const handle: WritableFileHandle = {
      write: vi.fn(async (buf: Uint8Array, offset?: number | null, length?: number | null) => {
        const start = offset ?? 0;
        const take = Math.min(3, length ?? buf.byteLength - start);
        chunks.push(Buffer.from(buf.subarray(start, start + take)));
        return { bytesWritten: take };
      })
    };

    const total = await writeAllToHandle(handle, 'abcdefghij', 'utf8');
    expect(total).toBe(10);
    expect(Buffer.concat(chunks).toString('utf8')).toBe('abcdefghij');
    expect(handle.write).toHaveBeenCalledTimes(4);
  });

  it('throws on a 0-byte stall instead of looping forever', async () => {
    const handle: WritableFileHandle = {
      write: vi.fn(async () => ({ bytesWritten: 0 }))
    };
    await expect(writeAllToHandle(handle, 'abc', 'utf8')).rejects.toThrow('0 bytes');
  });

  it('propagates midway handle write rejections', async () => {
    let calls = 0;
    const handle: WritableFileHandle = {
      write: vi.fn(async () => {
        calls += 1;
        if (calls === 1) return { bytesWritten: 2 };
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      })
    };
    await expect(writeAllToHandle(handle, Buffer.from('abcdef'))).rejects.toThrow('ENOSPC');
  });

  it('preserves raw Latin-1 bytes when encoding is latin1', async () => {
    const out: Buffer[] = [];
    const handle: WritableFileHandle = {
      write: vi.fn(async (buf: Uint8Array, offset?: number | null, length?: number | null) => {
        const start = offset ?? 0;
        const len = length ?? buf.byteLength - start;
        out.push(Buffer.from(buf.subarray(start, start + len)));
        return { bytesWritten: len };
      })
    };
    const raw = Buffer.from([0x63, 0x61, 0x66, 0xe9]).toString('latin1');
    await writeAllToHandle(handle, raw, 'latin1');
    expect(Buffer.concat(out)).toEqual(Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  });
});
