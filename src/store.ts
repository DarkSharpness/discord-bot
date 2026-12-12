import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Persistent record of one agent process living in a tmux session. */
export interface AgentRecord {
  id: string;
  /** Name used to address the agent inside its room, e.g. `claude`, `codex-2`. */
  handle: string;
  kind: string;
  cwd: string;
  tmux: string;
  model?: string;
  mode?: string;
  launchedAt: number;
  status: 'running' | 'exited';
  /** Native session id, once known. */
  sessionId?: string;
  transcript?: string;
  transcriptOffset: number;
  eventsOffset: number;
  /** Launched with --resume: skip the history already in the transcript. */
  resumed?: boolean;
  /** Relay instructions delivered (agents without a system-prompt flag get them with the first message). */
  introduced?: boolean;
}

/** A Discord thread (or channel) hosting one or more agents. */
export interface RoomRecord {
  channelId: string;
  guildId: string;
  title: string;
  agents: AgentRecord[];
  defaultHandle: string;
  /** Consecutive agent→agent hand-offs since a human last spoke. */
  agentTurns: number;
  /** Discord message id → handle of the agent that produced it (for reply routing). */
  authorship: Record<string, string>;
}

export interface State {
  rooms: Record<string, RoomRecord>;
}

/** JSON file with atomic, serialized writes. Callers mutate `data` then call `save()`. */
export class Store {
  data: State = { rooms: {} };
  private pending: Promise<void> = Promise.resolve();
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  async load(): Promise<void> {
    try {
      this.data = JSON.parse(await readFile(this.file, 'utf8')) as State;
      this.data.rooms ??= {};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  save(): Promise<void> {
    const body = JSON.stringify(this.data, null, 1);
    const write = async () => {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      await writeFile(`${this.file}.tmp`, body, { mode: 0o600 });
      await rename(`${this.file}.tmp`, this.file);
    };
    this.pending = this.pending.catch(() => {}).then(write);
    return this.pending;
  }
}
