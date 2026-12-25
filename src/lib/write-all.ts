// Round 10 M035 — shared complete-write loop for FileHandle writes.
//
// `FileHandle.write()` may write fewer bytes than requested on a full or
// constrained filesystem. Looping until all bytes land (and failing if `write`
// makes zero progress) closes silent short-write truncation across every
// handle-backed writer without requiring test doubles to implement `writeFile`.

export interface WritableFileHandle {
  write(
    buffer: Uint8Array,
    offset?: number | null,
    length?: number | null,
    position?: number | null
  ): Promise<{ readonly bytesWritten: number }>;
}

/**
 * Write every byte of `data` to `handle`, looping past short writes.
 * Throws if `handle.write` reports `<= 0` bytes written before completion.
 */
export async function writeAllToHandle(
  handle: WritableFileHandle,
  data: Uint8Array | string,
  encoding: BufferEncoding = 'utf8'
): Promise<number> {
  const bytes = typeof data === 'string' ? Buffer.from(data, encoding) : data;
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
    if (bytesWritten <= 0) {
      throw new Error('short write returned 0 bytes');
    }
    offset += bytesWritten;
  }
  return offset;
}
