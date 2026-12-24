// Append-only JSONL files that connect the relay to processes which outlive it.
// Each file has readers that remember their byte offset, so nothing is lost
// while a reader is away.
import { appendFileSync, watch } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname } from 'node:path';

const CHUNK = 1 << 20;
/** File notifications can be missed (e.g. network file systems), so look now and then anyway. */
const TICK_MS = 1000;

export interface Entry {
  record: Record<string, unknown>;
  /** Offset just after this record. */
  end: number;
}

/** Append one record. The leading newline repairs a line that a crashed writer left unfinished. */
export function append(file: string, record: object): void {
  appendFileSync(file, `\n${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/** Complete records after `offset`. Lines that are not JSON objects are skipped. */
export async function read(file: string, offset = 0): Promise<{ entries: Entry[]; end: number }> {
  const handle = await open(file, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!handle) return { entries: [], end: offset };
  try {
    let buffer = Buffer.alloc(0);
    let newline = -1;
    // Read on until there is at least one complete line.
    while (newline < 0) {
      const chunk = Buffer.allocUnsafe(CHUNK);
      const { bytesRead } = await handle.read(chunk, 0, CHUNK, offset + buffer.length);
      if (!bytesRead) return { entries: [], end: offset };
      buffer = Buffer.concat([buffer, chunk.subarray(0, bytesRead)]);
      newline = buffer.lastIndexOf(0x0a);
    }
    const entries: Entry[] = [];
    for (let start = 0; start <= newline; ) {
      const stop = buffer.indexOf(0x0a, start);
      const record = parse(buffer.toString('utf8', start, stop));
      if (record) entries.push({ record, end: offset + stop + 1 });
      start = stop + 1;
    }
    return { entries, end: offset + newline + 1 };
  } finally {
    await handle.close();
  }
}

function parse(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Records after `offset`, then new ones as they arrive. Ends when `signal`
 * fires, or once `finished` is true and everything was read.
 */
export async function* follow(file: string, offset: number, signal: AbortSignal, finished: () => boolean | Promise<boolean> = () => false): AsyncGenerator<Entry> {
  let wake = () => {};
  const watcher = watch(dirname(file), () => wake());
  watcher.on('error', () => {}); // the tick still finds new records
  const abort = () => wake();
  signal.addEventListener('abort', abort);
  try {
    while (!signal.aborted) {
      const changed = new Promise<void>((resolve) => (wake = resolve));
      const last = await finished();
      const { entries, end } = await read(file, offset);
      for (const entry of entries) {
        if (signal.aborted) return;
        yield entry;
      }
      const progress = end > offset;
      offset = end;
      if (progress) continue;
      if (last) return;
      const tick = setTimeout(wake, TICK_MS);
      if (!signal.aborted) await changed;
      clearTimeout(tick);
    }
  } finally {
    signal.removeEventListener('abort', abort);
    watcher.close();
  }
}
