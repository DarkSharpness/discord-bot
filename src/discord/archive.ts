// Lightweight index of closed agent threads: just enough metadata to find
// archived Discord threads and their native CLI session ids without keeping run files.
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SessionId } from '../core/backend.ts';
import type { AgentId } from '../core/input.ts';
import { append, read } from '../host/journal.ts';

export interface ArchivedSession {
  id: AgentId;
  name: string;
  guild: string;
  /** Discord thread channel id. */
  threadId: string;
  /** Parent text channel id, for live public-permission checks when the archived thread is not cached. */
  channelId?: string;
  /** True when the thread itself was a PrivateThread. */
  privately?: boolean;
  backend: string;
  model?: string;
  effort?: string;
  cwd: string;
  session?: SessionId;
  parent?: AgentId;
  closedAt: number;
}

const FILE = 'archive.jsonl';

function valid(record: Record<string, unknown>): record is Record<string, unknown> & ArchivedSession {
  return typeof record.id === 'string' && typeof record.name === 'string' && typeof record.guild === 'string'
    && typeof record.threadId === 'string' && typeof record.backend === 'string' && typeof record.cwd === 'string'
    && typeof record.closedAt === 'number';
}

export class Archive {
  private readonly file: string;
  private readonly byId = new Map<AgentId, ArchivedSession>();

  constructor(dataDir: string) {
    this.file = join(dataDir, FILE);
  }

  async load(): Promise<void> {
    this.byId.clear();
    for (let offset = 0; ; ) {
      const { entries, end } = await read(this.file, offset);
      if (end <= offset) break;
      for (const { record } of entries) if (valid(record)) this.byId.set(record.id, record);
      offset = end;
    }
  }

  async add(entry: ArchivedSession): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    append(this.file, entry);
    this.byId.set(entry.id, entry);
  }

  get(id: AgentId): ArchivedSession | undefined {
    return this.byId.get(id);
  }

  /** All archived sessions, newest closed first. */
  all(): ArchivedSession[] {
    return [...this.byId.values()].sort((a, b) => b.closedAt - a.closedAt);
  }

  /** Newest closed first. */
  inGuild(guild: string): ArchivedSession[] {
    return [...this.byId.values()].filter((e) => e.guild === guild).sort((a, b) => b.closedAt - a.closedAt);
  }
}
