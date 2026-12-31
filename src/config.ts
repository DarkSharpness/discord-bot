import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROFILES, type Profile } from './core/backend.ts';

export interface AgentLaunchConfig {
  /** Executable name or absolute path. */
  command: string;
  /** Extra arguments appended to every launch. */
  args: string[];
  /** Permission profile of new agents. */
  mode?: Profile;
  /** Webhook avatar URL for agents of this kind (https://). */
  avatarURL?: string;
}

/** What agents of one CLI are started with, unless a person or their /prefs say otherwise. */
export interface AgentDefaults {
  model?: string;
  /** Effort of the models that `efforts` does not name. */
  effort?: string;
  /** By model. */
  efforts?: Record<string, string>;
}

export interface OptionalMcpConfig {
  /** Built-in relay MCP server (currently 'discord-reader'). */
  builtin?: 'discord-reader';
  /** External stdio MCP executable (used when `builtin` is omitted). */
  command?: string;
  /** Arguments for external stdio MCP executable. */
  args?: string[];
  /** Static environment variables for external stdio MCP server. */
  env?: Record<string, string>;
  /** Short description shown in /new mcps autocomplete. */
  description?: string;
  /** Pre-approve tools for this MCP server (built-ins default to true; external default to false). */
  autoApprove?: boolean;
}

export interface Config {
  dataDir: string;
  token: string;
  /** Discord user ids allowed to talk to agents and press buttons. */
  allowedUsers: string[];
  /** Every (human) member of these guilds is allowed as well. */
  allowedGuilds: string[];
  /** The relay owner(s): /peers, agents in any directory, /keys, /stop and /close of any agent (default: allowedUsers). */
  owners: string[];
  /** Guild ids to serve; empty means every guild the bot has joined. */
  guilds: string[];
  /** Only react to messages that @mention the bot (or reply to a relay message). */
  requireMention: boolean;
  /** Roots offered by `dir` autocomplete. */
  workspaceRoots: string[];
  defaultAgent: string;
  agents: Record<string, AgentLaunchConfig>;
  /** Model and effort of new agents, by CLI. */
  defaults: Record<string, AgentDefaults>;
  /** Optional MCP servers selectable per session via /new mcps (inherited on /fork). */
  mcps: Record<string, OptionalMcpConfig>;
  /** Tool calls: 'compact' (one folded line per run, steps behind a button), 'full' (a line per call), 'off'. */
  showTools: 'compact' | 'full' | 'off';
  /** Post agent replies through a webhook so each agent has its own name. */
  agentIdentities: boolean;
  /**
   * Agent messages a thread accepts per `agentMessageWindowMinutes`; more wait
   * in its inbox until the window has room again. A human speaking there
   * resets the count.
   */
  maxAgentTurns: number;
  /** Sliding window for maxAgentTurns, in minutes. 0: hold until a human speaks. */
  agentMessageWindowMinutes: number;
  /** Running agents per server above which spawn_agent is refused. */
  maxAgentsPerServer: number;
  /** spawn_subagent: subagents working at the same time per parent agent. 0 turns the tool off. */
  maxSubagents: number;
  /** Time limit of one run of such a subagent, in minutes (0 = no limit). */
  subagentMinutes: number;
  /** Replies longer than this many Discord messages are sent as a file. */
  maxReplyParts: number;
  maxUploadBytes: number;
  /** Maximum total characters for custom system_prompt + system_prompt_files (0 = unlimited). */
  maxSystemPromptChars: number;
  /** Minutes after a clean stop before a thread auto-closes (0 = at once, null = never; unattended <= human). */
  autoCloseStoppedMinutes: AutoCloseStoppedMinutes;
  terminal: { width: number; height: number };
}

export interface AutoCloseStoppedMinutes {
  /** Thread with no human participation (e.g. spawned worker). */
  unattended: number | null;
  /** Thread a human created or participated in. */
  human: number | null;
}

/** Shipped defaults for every setting; each installation overrides them in its own config.json. */
const DEFAULTS_FILE = fileURLToPath(new URL('../config.default.json', import.meta.url));

/** `owners` has no fixed default: it falls back to `allowedUsers`. */
export type Defaults = Omit<Config, 'dataDir' | 'token' | 'owners'>;

export async function loadDefaults(): Promise<Defaults> {
  return JSON.parse(await readFile(DEFAULTS_FILE, 'utf8')) as Defaults;
}

export function defaultDataDir(): string {
  return resolve(process.env.RELAY_HOME ?? join(homedir(), '.local/share/discord-agent-relay'));
}

/** Settings re-read from config.json while the relay runs (see discord/relay.ts). */
export const HOT_SETTINGS = [
  'allowedUsers',
  'allowedGuilds',
  'owners',
  'requireMention',
  'workspaceRoots',
  'defaults',
  'showTools',
  'maxAgentTurns',
  'agentMessageWindowMinutes',
  'maxAgentsPerServer',
  'maxSubagents',
  'subagentMinutes',
  'maxReplyParts',
  'maxUploadBytes',
  'maxSystemPromptChars',
  'autoCloseStoppedMinutes',
  'mcps',
] as const satisfies readonly (keyof Config)[];

function parseAutoCloseDelay(value: unknown, name: string, file: string): number | null {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  throw new Error(`${file}: autoCloseStoppedMinutes.${name} must be a non-negative number or null`);
}

function resolveAutoClose(defaults: AutoCloseStoppedMinutes, raw: Partial<AutoCloseStoppedMinutes> | undefined, file: string): AutoCloseStoppedMinutes {
  const merged = { ...defaults, ...raw };
  const unattended = parseAutoCloseDelay(merged.unattended, 'unattended', file);
  const human = parseAutoCloseDelay(merged.human, 'human', file);
  if ((unattended ?? Infinity) > (human ?? Infinity)) {
    throw new Error(`${file}: autoCloseStoppedMinutes.unattended (${unattended ?? 'null'}) must be <= autoCloseStoppedMinutes.human (${human ?? 'null'})`);
  }
  return { unattended, human };
}

export async function loadConfig(dataDir = defaultDataDir()): Promise<Config> {
  const defaults = await loadDefaults();
  const file = join(dataDir, 'config.json');
  const raw = JSON.parse(await readFile(file, 'utf8')) as Partial<Config>;
  const token = (process.env.DISCORD_TOKEN ?? (await readFile(join(dataDir, 'token'), 'utf8'))).trim();
  if (!token) throw new Error(`No Discord token: set DISCORD_TOKEN or write ${join(dataDir, 'token')}`);
  if (!raw.allowedUsers?.length && !raw.allowedGuilds?.length) {
    throw new Error(`${file}: set "allowedUsers" (Discord user ids) and/or "allowedGuilds" (server ids)`);
  }
  const agents = { ...defaults.agents };
  for (const [name, agent] of Object.entries(raw.agents ?? {})) {
    agents[name] = { ...agents[name], ...agent } as AgentLaunchConfig;
    const { mode } = agents[name];
    if (mode && !PROFILES.includes(mode)) throw new Error(`${file}: the mode of "${name}" is "${mode}"; use ${PROFILES.join(' or ')}`);
    if ('model' in agents[name] || 'effort' in agents[name]) throw new Error(`${file}: "model" and "effort" of "${name}" belong into "defaults", not "agents"`);
  }
  const mcps: Record<string, OptionalMcpConfig> = { ...defaults.mcps };
  for (const [name, entry] of Object.entries(raw.mcps ?? {})) {
    if (!entry) delete mcps[name];
    else mcps[name] = { ...mcps[name], ...entry };
  }
  const maxSystemPromptChars = raw.maxSystemPromptChars ?? defaults.maxSystemPromptChars;
  if (typeof maxSystemPromptChars !== 'number' || !Number.isInteger(maxSystemPromptChars) || maxSystemPromptChars < 0) {
    throw new Error(`${file}: maxSystemPromptChars must be a non-negative integer (0 = unlimited)`);
  }
  return {
    ...defaults,
    ...raw,
    maxSystemPromptChars,
    agents,
    mcps,
    autoCloseStoppedMinutes: resolveAutoClose(defaults.autoCloseStoppedMinutes, raw.autoCloseStoppedMinutes, file),
    terminal: { ...defaults.terminal, ...raw.terminal },
    dataDir,
    token,
    allowedUsers: (raw.allowedUsers ?? []).map(String),
    allowedGuilds: (raw.allowedGuilds ?? []).map(String),
    owners: (raw.owners ?? raw.allowedUsers ?? []).map(String),
  };
}
