// Runs for the hooks of every Agy process on this machine that the relay started
// (see registerHooks). It reports the subagents, which ACP does not show, keeps
// Agy's native messages among the agents of one server, and hands over messages
// that were sent during a turn.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { append, read } from '../../host/journal.ts';
import { eventsFile } from '../../host/keeper.ts';
import type { Json } from '../journal-session.ts';
import { decideAgy } from './guard.ts';
import { markPaused, take } from './offer.ts';

const dir = process.env.RELAY_RUN_DIR!;
const events = eventsFile(dir);

async function guard(event: Json): Promise<string | null> {
  try {
    const { directory } = JSON.parse(readFileSync(join(dir, 'host.json'), 'utf8')) as Json;
    const own = (await read(events)).entries.flatMap(({ record }) => (record.type === 'subagent' ? [String(record.id)] : []));
    return decideAgy(event, JSON.parse(readFileSync(directory, 'utf8')), new Set(own));
  } catch (error) {
    return `The relay could not check this message (${(error as Error).message}); it was not sent.`;
  }
}

const event = JSON.parse(await text(process.stdin)) as Json;
const { hookEventName: name, conversationId: id, rootConversationId: root } = event;
if (name === 'PreToolUse') {
  const reason = await guard(event);
  if (reason) process.stdout.write(JSON.stringify({ decision: 'deny', reason }));
} else if (name === 'PreInvocation') {
  const messages = take(dir, id);
  // First: if Agy dies now, nobody knows whether it still got them.
  for (const { input } of messages) append(events, { type: 'taken', id: input, at: Date.now() });
  if (messages.length) process.stdout.write(JSON.stringify({ injectSteps: messages.map(({ text }) => ({ userMessage: text })) }));
} else if (root && id !== root) {
  if (name === 'SessionStart') append(events, { type: 'subagent', id, label: 'subagent', state: 'started' });
  if (name === 'Stop' && event.fullyIdle !== false) append(events, { type: 'subagent', id, label: 'subagent', state: 'ended' });
} else if (name === 'Stop' && event.fullyIdle === false && event.terminationReason !== 'USER_CANCELED' && typeof id === 'string' && id) {
  markPaused(dir, id);
}
