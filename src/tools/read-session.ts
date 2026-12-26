import { UserError } from '../core/errors.ts';
import { optional, plainName, required, type Call, type ReadableSession, type ThreadMessage, type Tool } from './tool.ts';

/** The optional server with which an agent reads other threads. */
export const READER = 'discord-reader';

const MAX_CHARS = 24_000;

function readable({ by, host }: Call, archived = false): ReadableSession[] {
  // Any process of the agent can write a call, also for a server that was not enabled.
  if (!by.record.mcps.includes(READER)) throw new UserError(`${READER} is not enabled for you.`);
  return host.readable(by, { archived });
}

function describe(s: ReadableSession): string {
  return [`${s.name} [id: ${s.id}]`, s.backend, s.model, s.status, s.channel].filter(Boolean).join(' · ')
    + `\n  cwd: ${s.cwd}${s.session ? ` | session_id: ${s.session}` : ''}`;
}

function matchesQuery(s: ReadableSession, query: string): boolean {
  const hay = [s.name, s.id, s.backend, s.model, s.cwd, s.channel, s.session].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(query);
}

export const listReadableSessions: Tool = {
  name: 'list_readable_sessions',
  description:
    'List the public agent threads of this server that you can read: name, id, CLI, model, status, channel, directory and native session id. ' +
    'Set include_archived=true to also search closed/archived public sessions.',
  properties: {
    include_archived: { type: 'boolean', description: 'Also include closed/archived public sessions (default false)' },
    query: { type: 'string', description: 'Filter by substring in name, id, cwd, channel, model, or session_id (optional)' },
    limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum sessions to return (default 50)' },
  },
  async run(call, args) {
    const includeArchived = args.include_archived === true;
    const query = optional(args, 'query')?.toLowerCase();
    const limit = typeof args.limit === 'number' ? Math.min(Math.max(1, Math.trunc(args.limit)), 200) : 50;
    const all = readable(call, includeArchived);
    const filtered = query ? all.filter((s) => matchesQuery(s, query)) : all;
    if (!filtered.length) return query ? `No matching public agent threads for "${query}".` : 'There are no public agent threads in this server.';
    const shown = filtered.slice(0, limit);
    const lines = shown.map(describe);
    if (filtered.length > shown.length) lines.push(`(${filtered.length - shown.length} more not shown; pass query or a larger limit.)`);
    return lines.join('\n');
  },
};

export const readSession: Tool = {
  name: 'read_session',
  description: 'Read the messages in the thread of a public agent of this server (active or archived).',
  properties: {
    target: { type: 'string', description: 'Name or id of the agent, as list_readable_sessions shows it' },
    limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many recent messages (default 20)' },
    before: { type: 'string', description: 'Only messages before this message id, to page backwards (optional)' },
  },
  required: ['target'],
  async run(call, args) {
    const target = plainName(required(args, 'target')).toLowerCase();
    const before = optional(args, 'before');
    if (before && !/^\d{15,25}$/.test(before)) throw new UserError('before must be the id of a message.');
    const limit = typeof args.limit === 'number' ? Math.min(Math.max(1, Math.trunc(args.limit)), 50) : 20;
    // Prefer active sessions; fall back to archived sessions (exact id first, then newest matching name).
    const all = readable(call, true);
    const active = all.filter((s) => !s.archived);
    const archived = all.filter((s) => s.archived);
    const found =
      active.find((s) => s.id === target || s.name.toLowerCase() === target) ??
      archived.find((s) => s.id === target) ??
      archived.find((s) => s.name.toLowerCase() === target);
    if (!found) throw new UserError(`There is no public agent thread "${target}" in this server.`);
    const { lines, oldest } = transcript(await call.host.messages(call.by, found.id, limit, before));
    return [
      describe(found),
      oldest ? `Earlier messages: before="${oldest}"` : 'There are no messages.',
      '---',
      ...lines,
    ].join('\n');
  },
};

/** Oldest first; the oldest are left out if there is too much. */
export function transcript(messages: readonly ThreadMessage[], maxChars = MAX_CHARS): { lines: string[]; oldest?: string } {
  const lines: string[] = [];
  let [oldest, room]: [string | undefined, number] = [undefined, maxChars];
  for (const m of [...messages].sort((a, b) => b.at - a.at)) {
    // Folded tool calls say nothing without their steps.
    if ((!m.text.trim() || /^-# 🔧/.test(m.text)) && !m.files.length) continue;
    const time = new Date(m.at).toISOString().slice(0, 16).replace('T', ' ');
    const line = `[${m.id}] [${time}Z] ${m.author}: ${m.text.trim()}${m.files.length ? ` [attachments: ${m.files.join(', ')}]` : ''}`;
    if (line.length > room && lines.length) break;
    lines.unshift(line.slice(0, maxChars));
    room -= line.length;
    oldest = m.id;
  }
  return { lines, oldest };
}
