import { UserError } from '../core/errors.ts';
import { workOf } from './describe.ts';
import { optional, plainName, required, type Call, type ThreadMessage, type Tool } from './tool.ts';

/** The optional server with which an agent reads other threads. */
export const READER = 'discord-reader';

const MAX_CHARS = 24_000;

function readable({ by, host }: Call) {
  // Any process of the agent can write a call, also for a server that was not enabled.
  if (!by.record.mcps.includes(READER)) throw new UserError(`${READER} is not enabled for you.`);
  return host.readable(by);
}

function describe({ agent: { record }, channel }: ReturnType<typeof readable>[number], work: string): string {
  return [`${record.name} [id: ${record.id}]`, record.backend, record.model, work, channel].filter(Boolean).join(' · ')
    + `\n  cwd: ${record.cwd}${record.session ? ` | session_id: ${record.session}` : ''}`;
}

export const listReadableSessions: Tool = {
  name: 'list_readable_sessions',
  description: 'List the public agent threads of this server that you can read: name, id, CLI, model, what it is doing, channel, directory and native session id.',
  properties: {},
  async run(call) {
    const found = readable(call);
    return found.length ? found.map((f) => describe(f, workOf(f.agent).text)).join('\n') : 'There are no public agent threads in this server.';
  },
};

export const readSession: Tool = {
  name: 'read_session',
  description: 'Read the messages in the thread of a public agent of this server.',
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
    const found = readable(call).find(({ agent: { record } }) => record.name.toLowerCase() === target || record.id === target);
    if (!found) throw new UserError(`There is no public agent thread "${target}" in this server.`);
    const { lines, oldest } = transcript(await call.host.messages(found.agent, limit, before));
    return [
      describe(found, workOf(found.agent).text),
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
