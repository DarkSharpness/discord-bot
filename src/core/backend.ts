// The interface between the relay and one agent CLI. Everything vendor-specific
// stays behind it: outside backends/, no code asks which CLI it talks to.
import { UserError } from './errors.ts';
import type { Input, InputId } from './input.ts';

export type SessionId = string;
export type TurnId = string;
export type RequestId = string;
/** A place in a session's history that can be forked. */
export type Point = string;
/** Position in a session's event stream. Only the backend that made it can read it. */
export type Cursor = string;

/** What the CLI can do. Differences between CLIs are declared here, never tested by name. */
export interface Caps {
  /** Permission prompts can be answered from outside the terminal. */
  remoteApproval: boolean;
  /** 'shared': a person can use the TUI at any time. 'borrowed': the agent must be stopped first. */
  terminal: 'shared' | 'borrowed';
}

/** What an agent may do. Each backend maps it to its CLI's own modes. */
export const PROFILES = ['plan', 'trusted'] as const;
export type Profile = (typeof PROFILES)[number];

/** An MCP server the CLI starts over stdio. */
export interface McpServer {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Its tools never need a permission prompt. */
  autoApprove: boolean;
}

/** One process of an agent. Its directory holds everything needed to find it again. */
export interface RunRef {
  id: string;
  /** Private to this run: journals, generated settings, sockets. */
  dir: string;
  /** Held by the process that has the session open, for as long as it lives. */
  lock: string;
  /** Name of its tmux session. */
  tmux: string;
}

export type Start =
  | { type: 'new' }
  /** `copyOf`: it began as a copy of that one, and may not be saved yet. */
  | { type: 'resume'; session: SessionId; copyOf?: SessionId }
  /** Continue a copy; the original is not touched. `at`: only up to that point. */
  | { type: 'fork'; session: SessionId; at?: Point };

export interface LaunchSpec {
  run: RunRef;
  start: Start;
  name: string;
  cwd: string;
  model?: string;
  effort?: string;
  profile: Profile;
  /** Appended to the CLI's own system prompt. */
  instructions: string;
  /**
   * For a fork that has not read anything yet: told once, by the CLI and not as a message of anybody, after the
   * copied conversation. A CLI that keeps the instructions of the original until it compacts needs it.
   */
  note?: string;
  mcp: McpServer[];
  /** JSON file listing the sessions native cross-agent messages may reach. */
  directory: string;
}

/** A session as other sessions of the same CLI see it. */
export interface LocalSession {
  session: SessionId;
  name: string;
  cwd?: string;
}

/** A saved session outside any run. */
export interface SessionRef {
  session: SessionId;
  cwd: string;
  model?: string;
  effort?: string;
}

/** A side question goes to a temporary copy of the session, which has the permissions of the original. */
export interface AskSpec extends SessionRef {
  profile: Profile;
  /** What the original was launched with, for a CLI whose copies do not keep it. */
  instructions: string;
  /** Tells the copy what it is; see `LaunchSpec.note`. */
  note: string;
  /** Nobody wants the answer any more: end the copy, with what it runs, and fail. */
  signal?: AbortSignal;
}

/** 'steer': during the running turn, without interrupting anything. */
export type When = 'new-turn' | 'steer';

/** What became of an input, according to the CLI's records. */
export type Lookup =
  | { type: 'read'; turn: TurnId }
  /** Proven not delivered: it may be sent again. */
  | { type: 'absent' }
  /** Handed over but not read yet: an event will tell. */
  | { type: 'pending' }
  | { type: 'unknown' };

export interface Choice {
  id: string;
  label: string;
  description?: string;
}

export interface Question {
  id: string;
  text: string;
  options: Choice[];
  multiple: boolean;
  freeText: boolean;
}

/** The agent waits for a person. */
export type Request = { id: RequestId } & (
  | { type: 'question'; questions: Question[] }
  | { type: 'approval'; title: string; detail?: string; choices: Choice[] }
  | { type: 'plan'; plan: string; choices: Choice[] }
);

export type Answer =
  /** Per question: the chosen option ids and, if allowed, free text. */
  | { type: 'answers'; answers: Record<string, { options: string[]; text?: string }> }
  | { type: 'choice'; choice: string }
  /** Nobody will answer. */
  | { type: 'dismiss' };

/** A tool call: `summary` is "Name · main argument". */
export interface Step {
  summary: string;
  /** The main argument in full. */
  detail?: string;
  /** What the agent says the step does. */
  description?: string;
}

export type Outcome = 'answered' | 'interrupted' | 'error';

/**
 * What happens in a session, in order. A backend reports only what the CLI
 * reports; a missing fact is left out, never guessed.
 */
export type Event =
  | { type: 'ready'; session: SessionId }
  /** It has left the place where it could be taken back. */
  | { type: 'input-taken'; input: InputId }
  | { type: 'input-read'; input: InputId; turn: TurnId }
  | { type: 'input-recalled'; input: InputId }
  /** Proven not delivered: it goes back to the queue. */
  | { type: 'input-returned'; input: InputId }
  | { type: 'input-rejected'; input: InputId; reason: string }
  /** Text the relay did not send: typed in the terminal, or from another session (`from`). */
  | { type: 'terminal-input'; text: string; from?: string }
  | { type: 'turn-start'; turn: TurnId }
  /** `background`: commands and wake-ups still pending. `point`: where this turn can be forked. */
  | { type: 'turn-end'; turn: TurnId; outcome: Outcome; background?: number; error?: string; point?: Point }
  | { type: 'text'; text: string }
  | { type: 'tool'; step: Step; id?: string }
  /** This tool call has ended; without an id: all of them have. */
  | { type: 'tool-ended'; id?: string }
  /** A command that an interrupted turn has left behind. */
  | { type: 'still-running'; command: string }
  | { type: 'request'; request: Request }
  | { type: 'request-closed'; id: RequestId; by: 'terminal' | 'relay' | 'gone' }
  /** One of the CLI's own subagents. 'launched': its end will not be reported. */
  | { type: 'subagent'; id: string; label: string; state: 'started' | 'ended' | 'launched'; steps?: Step[] }
  /** The CLI waits at a menu that is not a request, e.g. a login. Null: no longer. */
  | { type: 'menu'; what: string | null }
  | { type: 'compacting' }
  /** `auto`: the CLI said that it started this by itself. */
  | { type: 'compacted'; auto?: boolean; tokens?: number }
  | { type: 'warning'; text: string }
  /** The process lives, but the relay lost its link into it. */
  | { type: 'detached'; reason: string }
  | { type: 'exited'; code: number | null };

export interface Session {
  /** A nonessential part of startup failed, but this session can still take input. */
  readonly startupWarning?: string;
  /** Rejects only if the input was certainly not handed over. Everything later arrives as an event. */
  submit(input: Input, when: When): Promise<void>;
  /**
   * Take back an input that was submitted during a turn. False if the agent has got it.
   * Absent if this CLI reads such inputs at once.
   */
  recall?(input: InputId): Promise<boolean>;
  /**
   * End this turn and the command it waits for, but nothing that the agent left running on purpose. A turn that
   * has ended meanwhile is no reason to end the next one. `first`: go on with this input, which the CLI's side
   * holds; if it does so no longer, nothing happens.
   */
  interrupt(turn: TurnId, first?: InputId): Promise<void>;
  /** False if the request is already closed. */
  answer(request: RequestId, answer: Answer): Promise<boolean>;
  /** Works after the process is gone, too. */
  lookup(input: InputId): Promise<Lookup>;
  /** Use another model or effort from the next turn on. False if this process, started earlier, does not know how. */
  setModel(model: string): Promise<boolean>;
  setEffort(effort: string): Promise<boolean>;
  context(): Promise<ContextReport>;
  /** Resolves once the process is gone. */
  stop(): Promise<void>;
  /** Everything after `after`, then live. Ends after 'exited', or when `signal` fires. */
  events(after: Cursor | undefined, signal: AbortSignal): AsyncIterable<{ cursor: Cursor; event: Event }>;
}

export interface Model {
  value: string;
  label: string;
  /** Reasoning efforts it can be started with. */
  efforts?: string[];
}

/** Find a model entry matching `wanted`, including legacy `model:effort` or `model-<effort>` names. */
export function findModel(models: readonly Model[], wanted: string | undefined): Model | undefined {
  const clean = wanted?.replace(/\s+[—–-]\s.*$/, '').trim();
  if (!clean) return undefined;
  const exact = models.find((m) => m.value === clean || m.label === wanted);
  if (exact) return exact;
  const bare = clean.replace(/:[^:]+$/, '').trim();
  if (bare !== clean) {
    const colon = models.find((m) => m.value === bare);
    if (colon) return colon;
  }
  return models.find((m) => m.efforts?.some((e) => `${m.value}-${e}` === clean));
}

/** Refuse an effort that the CLI does not know for this model. */
export async function checkEffort(backend: Backend, model: string | undefined, effort: string): Promise<void> {
  refuseEffort(await backend.models().catch(() => []), model, effort);
}

export function refuseEffort(models: readonly Model[], model: string | undefined, effort: string): void {
  const match = findModel(models, model);
  const supported = match?.efforts?.length ? match.efforts : [...new Set(models.flatMap((m) => m.efforts ?? []))];
  if (supported.length && !supported.includes(effort)) {
    throw new UserError(`Reasoning effort "${effort}" is not supported${match ? ` by ${match.value}` : ''}. Supported: ${supported.join(', ')}.`);
  }
}

export interface ContextReport {
  model?: string;
  used: number;
  total?: number;
  categories: { name: string; tokens: number }[];
  /** Account limits, one line each. */
  limits: string[];
}

export interface Backend {
  readonly name: string;
  readonly caps: Caps;
  /** Throw LaunchUncertain if the process may exist but cannot be followed yet. */
  launch(spec: LaunchSpec): Promise<Session>;
  /** The session of a run started earlier, also if its process has ended since. */
  reattach(run: RunRef): Promise<Session>;
  /** Answer from a copy; the session is not touched. Returns the copy, too. */
  ask(spec: AskSpec, question: string): Promise<{ text: string; session: SessionId }>;
  models(): Promise<Model[]>;
  /** Account-level usage or rate limits, when readable without a running session. */
  accountLimits?(): Promise<string[]>;
  /** The installed CLI's version, if this backend was not tested with it. */
  untestedVersion(): Promise<string | undefined>;
  /** Sessions on this machine that native messages of this CLI can reach, those of the relay included. */
  localSessions?(): LocalSession[];
  /** Command that opens the session in the CLI's own TUI, for a 'borrowed' terminal. */
  terminalCommand?(spec: Omit<LaunchSpec, 'start'>, session: SessionId): Promise<string>;
}
