import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface AgentLaunchConfig {
  /** Executable name or absolute path. */
  command: string;
  /** Extra arguments appended to every launch. */
  args: string[];
  /** Default model, if any. */
  model?: string;
  /** Default permission/approval mode, if any. */
  mode?: string;
  /** Webhook avatar URL for agents of this kind (https://). */
  avatarURL?: string;
}

export interface Config {
  dataDir: string;
  token: string;
  /** Discord user ids allowed to talk to agents and press buttons. */
  allowedUsers: string[];
  /** Every (human) member of these guilds is allowed as well. */
  allowedGuilds: string[];
  /** The relay owner(s): /peers, agents in any directory, /keys, /kill and /close of any agent (default: allowedUsers). */
  owners: string[];
  /** Guild ids to serve; empty means every guild the bot has joined. */
  guilds: string[];
  /** Only react to messages that @mention the bot (or reply to a relay message). */
  requireMention: boolean;
  /** Roots offered by `dir` autocomplete. */
  workspaceRoots: string[];
  defaultAgent: string;
  agents: Record<string, AgentLaunchConfig>;
  /** Show tool calls as a compact, edited "activity" message. */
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
  /** Replies longer than this many Discord messages are sent as a file. */
  maxReplyParts: number;
  maxUploadBytes: number;
  terminal: { width: number; height: number };
}

const DEFAULTS: Omit<Config, 'dataDir' | 'token'> = {
  allowedUsers: [],
  allowedGuilds: [],
  owners: [],
  guilds: [],
  requireMention: true,
  workspaceRoots: [homedir()],
  defaultAgent: 'claude',
  agents: {
    claude: { command: 'claude', args: [], avatarURL: 'https://unpkg.com/@lobehub/icons-static-png@latest/dark/claude-color.png' },
    codex: { command: 'codex', args: [], mode: 'bypass', avatarURL: 'https://unpkg.com/@lobehub/icons-static-png@latest/dark/openai.png' },
    // agy's permission prompts are not relayed: by default it runs with --dangerously-skip-permissions.
    agy: { command: 'agy', args: [], mode: 'bypass', avatarURL: 'https://unpkg.com/@lobehub/icons-static-png@latest/dark/antigravity-color.png' },
  },
  showTools: 'compact',
  agentIdentities: true,
  maxAgentTurns: 6,
  agentMessageWindowMinutes: 30,
  maxAgentsPerServer: 12,
  maxReplyParts: 4,
  maxUploadBytes: 10 * 1024 * 1024,
  terminal: { width: 120, height: 40 },
};

export function defaultDataDir(): string {
  return resolve(process.env.RELAY_HOME ?? join(homedir(), '.local/share/discord-agent-relay'));
}

/** Settings re-read from config.json while the relay runs (see Relay.watchConfig). */
export const HOT_SETTINGS = [
  'allowedUsers',
  'allowedGuilds',
  'owners',
  'requireMention',
  'workspaceRoots',
  'showTools',
  'maxAgentTurns',
  'agentMessageWindowMinutes',
  'maxAgentsPerServer',
  'maxReplyParts',
  'maxUploadBytes',
] as const satisfies readonly (keyof Config)[];

export async function loadConfig(dataDir = defaultDataDir()): Promise<Config> {
  const file = join(dataDir, 'config.json');
  const raw = JSON.parse(await readFile(file, 'utf8')) as Partial<Config>;
  const token = (process.env.DISCORD_TOKEN ?? (await readFile(join(dataDir, 'token'), 'utf8'))).trim();
  if (!token) throw new Error(`No Discord token: set DISCORD_TOKEN or write ${join(dataDir, 'token')}`);
  if (!raw.allowedUsers?.length && !raw.allowedGuilds?.length) {
    throw new Error(`${file}: set "allowedUsers" (Discord user ids) and/or "allowedGuilds" (server ids)`);
  }
  const agents = { ...DEFAULTS.agents };
  for (const [name, agent] of Object.entries(raw.agents ?? {})) {
    agents[name] = { ...agents[name], ...agent } as AgentLaunchConfig;
  }
  return {
    ...DEFAULTS,
    ...raw,
    agents,
    terminal: { ...DEFAULTS.terminal, ...raw.terminal },
    dataDir,
    token,
    allowedUsers: (raw.allowedUsers ?? []).map(String),
    allowedGuilds: (raw.allowedGuilds ?? []).map(String),
    owners: (raw.owners ?? raw.allowedUsers ?? []).map(String),
    // Older configs: true / false.
    showTools: (raw.showTools as unknown) === false ? 'off' : raw.showTools === 'full' || raw.showTools === 'off' ? raw.showTools : 'compact',
  };
}
