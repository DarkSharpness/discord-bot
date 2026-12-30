// What the relay stores about one agent.
import type { Cursor, Event, Outcome, Profile, Request, SessionId, Start, TurnId } from './backend.ts';
import { UserError } from './errors.ts';
import type { AgentId, Input, InputId, InputState, Origin } from './input.ts';
import type { Todo, TodoStatus } from './todo.ts';

export const MAX_SYSTEM_PROMPT = 100_000;

export interface SystemPromptFile {
  /** Canonical absolute path of the loaded file. */
  path: string;
  /** Snapshot of the file content read at creation time. */
  text: string;
}

export interface SystemPrompt {
  /** Inline instructions, if any. */
  text?: string;
  /** Snapshot of files loaded at creation time, in caller order. */
  files?: SystemPromptFile[];
  /** Set when another agent supplied it (spawn_agent / spawn_subagent), not a person. */
  from?: string;
}

/** Validate and normalize an optional persistent system prompt (inline text and/or file snapshots). `maxChars = 0` disables the limit. */
export function buildSystemPrompt(o: { text?: string; files?: SystemPromptFile[]; from?: string; maxChars?: number }): SystemPrompt | undefined {
  const text = o.text?.trim() || undefined;
  const files = o.files?.length ? o.files : undefined;
  if (!text && !files) return undefined;
  const max = o.maxChars ?? MAX_SYSTEM_PROMPT;
  const total = (text?.length ?? 0) + (files?.reduce((sum, f) => sum + f.text.length, 0) ?? 0);
  if (max > 0 && total > max) {
    throw new UserError(`system_prompt (including system_prompt_files) must be at most ${max} characters (got ${total}).`);
  }
  return { ...(text && { text }), ...(files && { files }), ...(o.from && { from: o.from }) };
}

/** Validate and normalize an inline persistent system prompt. */
export function parseSystemPrompt(raw: string | undefined, from?: string): SystemPrompt | undefined {
  return buildSystemPrompt({ text: raw, from });
}

/** The agent's current process. Absent while it is stopped. */
export interface Run {
  id: string;
  /** The exact tmux name chosen at launch. Older runs include the agent name. */
  tmux: string;
  startedAt: number;
  phase: 'starting' | 'ready' | 'detached';
  /** The last event handled. Saved together with its effects. */
  cursor?: Cursor;
  turn?: TurnId;
  /** Commands and wake-ups that outlive the last turn, if the CLI tells. */
  background?: number;
  /** A menu of the CLI's own that waits for a person. */
  menu?: string;
  /** When a turn last started or ended. */
  activeAt: number;
  /** The thread was told that this start is slow. */
  slowNoticed?: boolean;
  /** The input whose delivery the thread was told is slow. */
  stalledInput?: InputId;
  /** Whether a subagent called send_message during the current turn. */
  sentMessage?: boolean;
}

/** Something to show, in order. It leaves the outbox only after it was shown. */
export type Display =
  | Extract<Event, { type: 'text' | 'tool' | 'tool-ended' | 'subagent' | 'compacting' | 'compacted' | 'warning' | 'still-running' | 'terminal-input' | 'detached' | 'exited' | 'turn-start' | 'turn-end' | 'request' | 'request-closed' }>
  | { type: 'input'; id: InputId; origin: Origin; state: InputState }
  /** It sent a message to another agent. */
  | { type: 'sent'; to: string; text: string; summary?: string; receiver?: AgentId; input?: InputId }
  | { type: 'session-changed' }
  /** Nothing has happened for a while and a person may have to look. */
  | { type: 'stalled'; what: 'start' | 'input' }
  | { type: 'menu'; what: string }
  | { type: 'untested-version'; version: string }
  /** `by`: a person; otherwise the agent did it. */
  | { type: 'todo'; id: number; what: 'added' | 'changed' | TodoStatus; text: string; by?: string }
  /** What a subagent has to say to its owner. `id` names the message it answers; `replyTo` marks a forwarded sibling turn. */
  | { type: 'answer'; id: InputId; text: string; outcome: Outcome; error?: string; replyTo?: string };

/** The agent wants to hear once when another one needs a look. */
export interface Watch {
  id: string;
  agent: AgentId;
  since: number;
  idleMs: number;
  until: number;
}

export interface Fork {
  /** Name of the original at that time. */
  of: string;
  /** It goes on from the answer to a side question (/ask). */
  aside?: true;
  /** The original made it in the middle of a turn, to do one task. */
  forTask?: true;
  /** Its own directory, if that is not the one the conversation is about. */
  cwd?: string;
}

export interface AgentRecord {
  id: AgentId;
  name: string;
  /** Name of its backend. */
  backend: string;
  cwd: string;
  model?: string;
  effort?: string;
  profile: Profile;
  /** Optional MCP servers, by their name in the configuration. */
  mcps: string[];
  /** How the first process starts. Afterwards `session` is resumed. */
  start: Start;
  /** Set for a fork that is told so. */
  fork?: Fork;
  /** Persistent instructions appended to the system prompt at creation time. */
  systemPrompt?: SystemPrompt;
  session?: SessionId;
  run?: Run;
  /** The untested CLI version its thread was told about. */
  noticedVersion?: string;
  inputs: Input[];
  requests: Request[];
  outbox: Display[];
  /** 'turn-end': after the running turn. 'idle': once it also has nothing left to do. */
  stopAt?: 'turn-end' | 'idle';
  /** The last thing it said. */
  said?: string;
  watches: Watch[];
  /** What was put off, oldest first. */
  todos?: Todo[];
  /** The agent that started it. */
  parent?: AgentId;
  /** Set for a private subagent: it has no thread, works only for this agent, and runs only while it has something to do. */
  owner?: AgentId;
  /** Messages of its owner that a subagent has read but not answered yet. */
  unanswered?: InputId[];
}

export type Status = 'stopped' | 'starting' | 'idle' | 'working' | 'waiting' | 'detached';

export function statusOf({ run, requests }: AgentRecord): Status {
  if (!run) return 'stopped';
  if (requests.length || run.menu) return 'waiting';
  if (run.phase !== 'ready') return run.phase;
  return run.turn ? 'working' : 'idle';
}

export const queuedInputs = (record: AgentRecord): Input[] => record.inputs.filter((i) => i.state.type === 'queued');

export function newRecord(o: Pick<AgentRecord, 'id' | 'name' | 'backend' | 'cwd' | 'profile'> & Partial<AgentRecord>): AgentRecord {
  return { mcps: [], start: { type: 'new' }, inputs: [], requests: [], outbox: [], watches: [], ...o };
}
