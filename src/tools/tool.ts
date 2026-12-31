// What a relay tool is, and what it may use.
import type { Agent } from '../core/agent.ts';
import type { SessionId, Start } from '../core/backend.ts';
import { UserError } from '../core/errors.ts';
import type { Fleet } from '../core/fleet.ts';
import type { AgentId } from '../core/input.ts';
import type { Input } from '../core/input.ts';
import type { Fork, SystemPrompt, SystemPromptFile } from '../core/record.ts';

export interface Limits {
  /** Agent messages an agent accepts within the window. A person writing to it starts a new one. */
  messages: number;
  /** Length of that window; 0: until a person writes. */
  windowMs: number;
  /** Subagents working at the same time per parent agent. 0 turns them off. */
  subagents: number;
  /** How long a subagent may work on one message. */
  subagentMs: number;
  /** Maximum total characters for custom system_prompt + system_prompt_files (0 = unlimited). */
  systemPromptChars?: number;
}

export interface NewAgent {
  /** Names the request: repeated, it returns the same agent. */
  id: string;
  name: string;
  backend: string;
  dir: string;
  model?: string;
  effort?: string;
  mcps?: string[];
  systemPrompt?: SystemPrompt;
  start?: Start;
  fork?: Fork;
}

/** What the tools need from the rest of the relay. */
export interface ToolHost {
  fleet: Fleet;
  limits(): Limits;
  /** Agents that `from` may see and write to, with the names it knows them by. */
  reachable(from: Agent): Promise<{ agent: Agent; name: string }[]>;
  /** What another agent calls `agent`, also if it cannot write to it. */
  nameFor(agent: Agent, reader: Agent): string;
  /** Create a peer with a thread of its own, on behalf of the person `by` works for. It is not started. */
  createPeer(by: Agent, request: NewAgent): Promise<Agent>;
  /** Public agent sessions (active, and optionally closed/archived) in `by`'s server. */
  readable(by: Agent, options?: { archived?: boolean }): ReadableSession[];
  /** Messages in the thread of a readable session (active or archived), the newest up to `before`. */
  messages(by: Agent, sessionId: AgentId, limit: number, before?: string): Promise<ThreadMessage[]>;
  /** Where people find a message in the thread of `agent`. */
  link(agent: Agent, message: string): string | undefined;
  /** Model and effort of an agent that `by` starts: its own on the same CLI and model, else the defaults of the person it works for. */
  modelFor(by: Agent, backend: string, wanted: { model?: string; effort?: string }): Promise<{ model?: string; effort?: string }>;
  /** The directory `path` means for `by`, if it may start something there. */
  directory(by: Agent, path: string): Promise<string>;
  /** Read text files to snapshot into a new agent or subagent's system prompt. */
  readPromptFiles(by: Agent, paths: readonly string[], base: string): Promise<SystemPromptFile[]>;
}

export interface ReadableSession {
  id: AgentId;
  name: string;
  backend: string;
  model?: string;
  cwd: string;
  session?: SessionId;
  channel: string;
  status: string;
  archived?: boolean;
  closedAt?: number;
}

export interface ThreadMessage {
  id: string;
  at: number;
  author: string;
  text: string;
  files: string[];
}

export interface Call {
  /** Unique, also across relay restarts: effects use it to happen once. */
  id: string;
  by: Agent;
  host: ToolHost;
}

export type Arguments = Record<string, unknown>;

export interface Tool {
  name: string;
  description: string;
  /** JSON schemas of its arguments. */
  properties: Record<string, object>;
  required?: string[];
  /** An error means that nothing happened. */
  run(call: Call, args: Arguments): Promise<string>;
}

export function optional(args: Arguments, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function stringList(args: Arguments, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new UserError(`${key} must be an array of strings.`);
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new UserError(`${key} must contain only strings.`);
    const trimmed = item.trim();
    if (trimmed) items.push(trimmed);
  }
  return items.length ? items : undefined;
}

export function required(args: Arguments, key: string): string {
  const value = optional(args, key);
  if (!value) throw new UserError(`${key} is required.`);
  return value;
}

export function minutes(args: Arguments, key: string, otherwise: number): number {
  const value = args[key] ?? otherwise;
  if (typeof value !== 'number' || !(value >= 1 && value <= 1440)) throw new UserError(`${key} must be a number from 1 to 1440.`);
  return value * 60_000;
}

export function flag(args: Arguments, key: string): boolean {
  const value = args[key];
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new UserError(`${key} must be true or false.`);
  return value;
}

/** Validate an opt-in list of optional MCP servers: each must already be enabled on `by`. */
export function selectMcps(by: Agent, args: Arguments): string[] {
  const requested = stringList(args, 'mcps');
  if (!requested?.length) return [];
  const allowed = new Map(by.record.mcps.map((name) => [name.toLowerCase(), name]));
  const chosen: string[] = [];
  const seen = new Set<string>();
  for (const raw of requested) {
    const canonical = allowed.get(raw.toLowerCase());
    if (!canonical) {
      const hint = by.record.mcps.length
        ? `Enabled on your session: ${by.record.mcps.join(', ')}.`
        : 'You have no optional MCP servers enabled on your session.';
      throw new UserError(`You cannot pass optional MCP "${raw}": it is not enabled on your own session. ${hint}`);
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    chosen.push(canonical);
  }
  return chosen;
}

/** The `fork` argument of the tools that start agents. */
export const FORK = {
  type: 'boolean',
  description:
    'Start it from a copy of your conversation up to this call, instead of an empty one (default false). Only when the user asks for a fork or agreed to one. ' +
    'For an independent view, such as a review, start a fresh one. It keeps your CLI, model, effort, system prompt and MCP servers: ' +
    'leave those out and put its role into task. Forks that change files at the same time each need a dir of their own, such as a git worktree.',
};

/** What a fork of `by` takes over; undefined if the call asks for none. */
export function forkOf(by: Agent, args: Arguments, cwd: string): Required<Pick<NewAgent, 'backend' | 'start' | 'fork' | 'mcps'>> & Pick<NewAgent, 'model' | 'effort' | 'systemPrompt'> | undefined {
  if (!flag(args, 'fork')) return undefined;
  const { name, backend, model, effort, mcps, systemPrompt, session } = by.record;
  const same: Record<string, unknown> = { agent: backend, model, effort };
  const other = [
    ...['agent', 'model', 'effort', 'system_prompt'].filter((key) => optional(args, key) !== undefined && optional(args, key) !== same[key]),
    ...['system_prompt_files', 'mcps'].filter((key) => stringList(args, key)),
  ];
  if (other.length) throw new UserError(`A fork keeps your CLI, model, effort, system prompt and MCP servers. Leave out ${other.join(', ')}, or start a fresh agent instead.`);
  if (!session) throw new UserError('You have no conversation to fork yet.');
  return structuredClone({
    backend, model, effort, mcps, systemPrompt,
    start: { type: 'fork', session },
    fork: { of: name, forTask: true, ...(cwd !== by.record.cwd && { cwd }) },
  });
}

const COPY_MS = 60_000;

/** Resolves once a fork has its copy: what its original says from then on is not in it. */
export async function copied({ record }: Agent): Promise<void> {
  const until = Date.now() + COPY_MS;
  while (record.run && !record.session && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
}

/** Prefix that keeps private subagent names disjoint from peer agent names (which forbid `:`). */
export const SUBAGENT_PREFIX = 'sub:';
/** Explicit subagent bare names: letters, digits, - and _; up to 32 characters. */
export const SUBAGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** One of the subagents of `by`, by its name or id. */
export function subagent({ by, host }: Call, target: string): Agent | undefined {
  return host.fleet.subagentsOf(by.record.id).find(({ record }) => same(record.name, target) || same(record.id, target));
}

/** When `target` omits `sub:`, return a matching subagent in the caller's scope (if any) for an error hint. */
export function subagentHint({ by, host }: Call, target: string): Agent | undefined {
  if (!target || target.toLowerCase().startsWith(SUBAGENT_PREFIX)) return undefined;
  const owner = by.record.owner ?? by.record.id;
  return host.fleet.subagentsOf(owner).find((s) => s !== by && same(s.record.name, `${SUBAGENT_PREFIX}${target}`));
}

/** An agent that `by` may write to, by its name or id. */
export async function peer({ by, host }: Call, target: string): Promise<{ agent: Agent; name: string } | undefined> {
  return (await host.reachable(by)).find(({ agent, name }) => same(name, target) || same(agent.record.id, target));
}

/** An agent that `by` started. */
export async function child(call: Call, target: string): Promise<{ agent: Agent; name: string }> {
  const found = await peer(call, target);
  if (found?.agent.record.parent !== call.by.record.id) throw new UserError(`${target} is not an agent you started.`);
  return found;
}

/** What a person wrote last that the agent is working on now. */
export const asked = ({ record: { inputs, run } }: Agent): Input | undefined =>
  inputs.findLast((i) => i.origin.type === 'person' && i.state.type === 'read' && i.state.turn === run?.turn);

/** Names may be written like a mention. */
export const plainName = (name: string): string => name.replace(/^@/, '').trim();

/** Subagents that have a process now, optionally scoped to one parent agent. */
export const workingSubagents = (fleet: Fleet, owner?: AgentId): Agent[] =>
  fleet.all.filter(({ record }) => (owner ? record.owner === owner : !!record.owner) && record.run);

export function checkSubagentLimit({ by, host }: Call, owner = by.record.owner ?? by.record.id): void {
  const { subagents } = host.limits();
  if (!subagents) throw new UserError('Subagents are turned off on this relay.');
  if (workingSubagents(host.fleet, owner).length >= subagents) {
    throw new UserError(
      by.record.owner
        ? `${subagents} sibling subagents are working already, which is the limit. Try again when one has finished.`
        : `${subagents} of your subagents are working already, which is the limit. Try again when one has answered.`,
    );
  }
}
