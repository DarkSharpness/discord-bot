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
 * Agent slash commands refused from Discord: /resume would swap the thread's
 * conversation for an unrelated one (use /new resume: instead). /clear is
 * allowed; the thread marks where the context was cleared.
 */
export function blockedCommand(text: string): string | null {
  const m = text.match(/^\/(resume)\b/i);
  return m ? m[1]!.toLowerCase() : null;
}

/** Pick a name not used in the server yet: `claude`, `claude-2`, ... */
export function uniqueName(base: string, taken: readonly string[]): string {
  const clean = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'agent';
  const used = new Set(taken.map((t) => t.toLowerCase()));
  if (!used.has(clean)) return clean;
  for (let i = 2; ; i++) if (!used.has(`${clean}-${i}`)) return `${clean}-${i}`;
}
