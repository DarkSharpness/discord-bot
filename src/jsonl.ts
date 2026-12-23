import { open, stat, type FileHandle } from 'node:fs/promises';

const BATCH = 4 << 20;
const MAX_LINE = 32 << 20;

export interface JsonlBatch {
  records: unknown[];
  /** Absolute byte position after each parsed record, including its newline. */
  ends: number[];
  /** Byte offset just past the last complete line consumed. */
  offset: number;
  /** One complete record exceeded the memory limit. No fragment was parsed. */
  oversized?: boolean;
  malformed?: boolean;
}

async function readRange(handle: FileHandle, start: number, length: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  for (let at = 0; at < length;) {
    const { bytesRead } = await handle.read(bytes, at, length - at, start + at);
    if (!bytesRead) throw new Error('Transcript changed while reading.');
    at += bytesRead;
  }
  return bytes;
}

/** A batch is a scheduling limit, not a line limit. Only extend a read when
 * the very first record crosses the boundary. Never consume a partial line. */
export async function readJsonl(file: string, offset: number, maxBytes = BATCH, endOffset = Infinity, ignoreOversize?: (prefix: string) => boolean): Promise<JsonlBatch> {
  const handle = await open(file, 'r').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const empty = (at: number): JsonlBatch => ({ records: [], ends: [], offset: at });
  if (!handle) return empty(offset);
  try {
    const size = (await handle.stat()).size;
    if (size < offset) offset = 0;
    const limit = Math.min(size, endOffset);
    if (limit <= offset) return empty(offset);
    const length = Math.min(limit - offset, maxBytes, MAX_LINE);
    let buffer = await readRange(handle, offset, length);
    let end = buffer.lastIndexOf(0x0a);
    if (end < 0) {
      for (let pos = offset + length; pos < limit;) {
        const chunk = await readRange(handle, pos, Math.min(limit - pos, 256 << 10));
        const nl = chunk.indexOf(0x0a);
        if (nl >= 0) {
          end = pos + nl - offset;
          if (end > MAX_LINE) {
            const next = empty(offset + end + 1);
            // Only the adapter can certify a non-actionable record. Never store its raw prefix.
            if (!ignoreOversize?.(buffer.toString('utf8', 0, 1024))) next.oversized = true;
            return next;
          }
          buffer = await readRange(handle, offset, end + 1);
          break;
        }
        pos += chunk.length;
      }
      if (end < 0) return empty(offset);
    }
    const batch = empty(offset + end + 1);
    for (let start = 0, next = 0; start <= end; start = next + 1) {
      next = buffer.indexOf(0x0a, start);
      const line = buffer.toString('utf8', start, next);
      if (!line.trim()) continue;
      try {
        batch.records.push(JSON.parse(line));
        batch.ends.push(offset + next + 1);
      } catch {
        batch.malformed = true;
      }
    }
    return batch;
  } finally {
    await handle.close();
  }
}

/** Walk backwards from a fixed EOF. Decode whole lines only: chunk boundaries
 * can fall inside a multi-byte character. Re-read only lines spanning chunks. */
export async function* reverseLines(file: string, onOversize: (prefix: string) => void, until = Infinity): AsyncGenerator<string> {
  const handle = await open(file, 'r');
  try {
    let end = Math.min(until, (await handle.stat()).size);
    for (let pos = end; pos > 0;) {
      const size = Math.min(pos, 256 << 10);
      pos -= size;
      const chunk = await readRange(handle, pos, size);
      for (let i = size - 1; i >= -1;) {
        const nl = i < 0 ? -1 : chunk.lastIndexOf(0x0a, i);
        if (nl < 0 && pos !== 0) break;
        const start = pos + nl + 1;
        if (end - start > MAX_LINE) onOversize((await readRange(handle, start, 1024)).toString('utf8'));
        else if (end > start) {
          yield end <= pos + size
            ? chunk.toString('utf8', nl + 1, end - pos)
            : (await readRange(handle, start, end - start)).toString('utf8');
        }
        end = start - 1;
        i = nl - 1;
      }
    }
  } finally {
    await handle.close();
  }
}

export async function fileSize(file: string): Promise<number> {
  return (await stat(file).catch(() => ({ size: 0 }))).size;
}
