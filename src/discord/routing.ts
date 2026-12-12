// Pure message-routing rules, kept free of discord.js for testing.

export const HANDLE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

/** Remove mentions of the bot (`<@id>`, `<@!id>`, `<@&role>`) and report whether there were any. */
export function stripBotMention(content: string, botId: string, roleIds: readonly string[] = []): { mentioned: boolean; text: string } {
  const ids = [botId, ...roleIds].join('|');
  const pattern = new RegExp(`<@[!&]?(?:${ids})>`, 'g');
  const mentioned = pattern.test(content);
  return { mentioned, text: content.replace(pattern, ' ').replace(/^[ \t]+|[ \t]+$/g, '').replace(/ {2,}/g, ' ') };
}

/**
 * A leading agent address: `@codex ...`, `codex: ...`, `codex, ...`, or `all: ...`.
 * Only handles present in the room (and `all`) count.
 */
export function parseAddressee(text: string, handles: readonly string[]): { handle?: string; text: string } {
  const m = text.match(/^\s*@?([\w-]+)\s*([:,，：]|\s)\s*([\s\S]*)$/);
  if (m) {
    const name = m[1]!.toLowerCase();
    // "codex fix it" is ambiguous ("all good"), so a bare name needs @ or a colon/comma.
    const explicit = text.trimStart().startsWith('@') || m[2]!.trim() !== '';
    const known = name === 'all' || handles.some((h) => h.toLowerCase() === name);
    if (known && explicit) {
      const handle = name === 'all' ? 'all' : handles.find((h) => h.toLowerCase() === name)!;
      return { handle, text: m[3]!.trim() };
    }
  }
  return { text: text.trim() };
}

/**
 * An agent hands work to another agent by starting its reply with `@handle`.
 * Returns the target and the message body, or null.
 */
export function parseHandoff(text: string, handles: readonly string[], self: string): { target: string; body: string } | null {
  const m = text.match(/^\s*@([\w-]+)[\s:,，：]/);
  if (!m) return null;
  const target = handles.find((h) => h.toLowerCase() === m[1]!.toLowerCase());
  if (!target || target === self) return null;
  return { target, body: text.trim() };
}

/** Pick a handle not yet used in the room: `claude`, `claude-2`, ... */
export function uniqueHandle(base: string, taken: readonly string[]): string {
  const clean = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'agent';
  if (!taken.includes(clean)) return clean;
  for (let i = 2; ; i++) if (!taken.includes(`${clean}-${i}`)) return `${clean}-${i}`;
}
