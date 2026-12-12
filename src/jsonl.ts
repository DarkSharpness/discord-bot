import { open, stat } from 'node:fs/promises';

export interface JsonlBatch {
  records: unknown[];
  /** Byte offset just past the last complete line consumed. */
  offset: number;
}

/**
 * Read complete JSON lines appended since `offset`. A trailing partial line is
 * left for the next call; malformed lines are skipped.
 */
export async function readJsonl(file: string, offset: number, maxBytes = 4 * 1024 * 1024): Promise<JsonlBatch> {
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { records: [], offset };
    throw error;
  }
  // A shrunken file was rewritten; start over rather than read garbage.
  if (size < offset) offset = 0;
  if (size === offset) return { records: [], offset };

  const length = Math.min(size - offset, maxBytes);
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    const end = buffer.lastIndexOf(0x0a, bytesRead - 1);
    if (end < 0) {
      // One line longer than maxBytes: skip it rather than stall forever.
      return bytesRead === maxBytes ? { records: [], offset: offset + bytesRead } : { records: [], offset };
    }
    const records: unknown[] = [];
    for (const line of buffer.subarray(0, end).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        // Ignore a corrupt line.
      }
    }
    return { records, offset: offset + end + 1 };
  } finally {
    await handle.close();
  }
}

export async function fileSize(file: string): Promise<number> {
  return (await stat(file).catch(() => ({ size: 0 }))).size;
}
