// Pure message-routing rules, kept free of discord.js for testing.

/** Agent names: letters, digits, - and _; up to 32 characters. */
export const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

/** Remove mentions of the bot (`<@id>`, `<@!id>`, `<@&role>`) and report whether there were any. */
export function stripBotMention(content: string, botId: string, roleIds: readonly string[] = []): { mentioned: boolean; text: string } {
  const ids = [botId, ...roleIds].join('|');
  const pattern = new RegExp(`<@[!&]?(?:${ids})>`, 'g');
  const mentioned = pattern.test(content);
  return { mentioned, text: content.replace(pattern, ' ').replace(/^[ \t]+|[ \t]+$/g, '').replace(/ {2,}/g, ' ') };
}

/**
 * Whether a chat message in an agent thread goes to the agent. Addressed
 * messages (an @mention of the bot, or a reply to the relay) always do.
 * Otherwise only in a listening thread, or with requireMention off; even then
 * `//…` is talk among people, and a bare `/…` is never typed into the agent
 * (likely a mistyped Discord command: use `@bot /…` for the agent's own).
 */
export function forAgent(o: { addressed: boolean; listening: boolean; requireMention: boolean; text: string }): boolean {
  if (o.addressed) return true;
  if (o.requireMention && !o.listening) return false;
  return !o.text.trimStart().startsWith('/');
}

/**
 * Agent slash commands refused from Discord: /resume would swap the thread's
 * conversation for an unrelated one (no local session is reachable from Discord). /clear is
 * allowed; the thread marks where the context was cleared.
 */
export function blockedCommand(text: string): string | null {
  const m = text.trimStart().match(/^\/(resume)\b/i);
  return m ? m[1]!.toLowerCase() : null;
}

export function rewindDenial(text: string, kind: string): string | undefined {
  if (kind === 'claude' && /^\/rewind\b/i.test(text.trimStart())) {
    return 'Claude rewind is paused on Discord. Use 🔀 Fork from here or run /rewind in the terminal.';
  }
}

/** Applied to both chat messages and the first prompt of a new agent. */
export function promptDenial(text: string, canManage: boolean, kind: string): string | undefined {
  const denial = rewindDenial(text, kind);
  if (denial) return denial;
  if (blockedCommand(text)) return 'Use /fork to branch this conversation. Discord cannot resume an unrelated session.';
  if (!canManage && /^\/(?:rename|rewind|restart|clear|reset|new|exit|quit)\b/i.test(text.trimStart())) {
    return 'Only the session manager or relay owner can send session management commands.';
  }
}

/**
 * Sliding-window limit on agent messages delivered to one agent: at most
 * `limit` within `windowMs`. With windowMs 0 the window never slides (only a
 * human resets it). Returns the deliveries still in the window, and when the
 * next one may go if it is full.
 */
export function agentWindow(deliveries: readonly number[], now: number, limit: number, windowMs: number): { recent: number[]; nextAt: number | null } {
  const recent = windowMs > 0 ? deliveries.filter((t) => t > now - windowMs) : [...deliveries];
  if (recent.length < limit) return { recent, nextAt: null };
  return { recent, nextAt: windowMs > 0 ? recent[recent.length - limit]! + windowMs : Infinity };
}

/** Pick a name not used in the server yet: `claude`, `claude-2`, ... */
export function uniqueName(base: string, taken: readonly string[]): string {
  const clean = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'agent';
  const used = new Set(taken.map((t) => t.toLowerCase()));
  if (!used.has(clean)) return clean;
  for (let i = 2; ; i++) if (!used.has(`${clean}-${i}`)) return `${clean}-${i}`;
}

export interface ChannelScope {
  parentId: string | null;
  isPrivate: boolean;
  /** Private threads have independent membership even under the same parent. */
  privateThreadId?: string;
}

/**
 * One-way channel visibility within the same server:
 * - Public channel agents are visible to every agent in the server.
 * - Private channel agents are visible only to agents in the same private channel.
 */
export function canAgentSeeInGuild(from: ChannelScope, target: ChannelScope): boolean {
  if (!from.parentId || !target.parentId) return false;
  if (target.privateThreadId) return from.privateThreadId === target.privateThreadId;
  if (!target.isPrivate) return true;
  return from.isPrivate && from.parentId === target.parentId;
}

/** Guild access comes first. A room manager never gains relay-wide privileges. */
export function accessLevel(
  config: { allowedUsers: string[]; allowedGuilds: string[]; owners: string[] },
  guildId: string | null, userId: string, manager?: string,
): 'denied' | 'member' | 'manager' | 'owner' {
  if (!guildId || !(config.allowedUsers.includes(userId) || config.allowedGuilds.includes(guildId))) return 'denied';
  if (config.owners.includes(userId)) return 'owner';
  return manager === userId ? 'manager' : 'member';
}
