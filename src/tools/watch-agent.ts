import { lastWords, workOf } from './describe.ts';
import { child, minutes, plainName, required, type Tool } from './tool.ts';

export const watchAgent: Tool = {
  name: 'watch_agent',
  description:
    'Be told when an agent you started needs a look. Returns what it is doing now and its last reply, at once; then end your turn or carry on, do not poll. ' +
    'You get ONE message, at whichever comes first: it stopped; it waits for a person to answer a prompt; it has been idle for `idle_minutes` with nothing ' +
    'known to be running; or `max_minutes` passed. It comes once you are idle and nothing else waits for you, if it is still true then. ' +
    'If the agent messages you first, or a person closes its thread, the watch just ends. ' +
    'Idle does not mean finished: read the notice and decide. Call again to keep watching (a new call replaces the old watch).',
  properties: {
    name: { type: 'string', description: 'An agent you started' },
    idle_minutes: { type: 'number', minimum: 1, maximum: 1440, description: 'How long it must be idle (default 5)' },
    max_minutes: { type: 'number', minimum: 1, maximum: 1440, description: 'Report anyway after this long, even if it is busy (default 60)' },
  },
  required: ['name'],
  async run(call, args) {
    const [idleMs, maxMs] = [minutes(args, 'idle_minutes', 5), minutes(args, 'max_minutes', 60)];
    const { agent, name } = await child(call, plainName(required(args, 'name')));
    const { what, text } = workOf(agent, call.host.fleet.subagentsOf(agent.record.id));
    const now = `${name} is ${text}.${lastWords(agent)}`;
    const unread = call.by.record.inputs.some(({ origin, state }) => origin.type === 'agent' && origin.id === agent.record.id && (state.type === 'queued' || state.type === 'sending'));
    if (unread) return `${now}\nNot watching it: it has sent you a message, which you will read ${call.by.record.owner ? 'when this turn ends' : 'at your next step'}.`;
    if (what === 'stopped') return `${now}\nNot watching it: a person can /restart it.`;
    const since = Date.now();
    await call.by.update((record) => {
      record.watches = [
        ...record.watches.filter((w) => w.agent !== agent.record.id),
        { id: call.id, agent: agent.record.id, since, idleMs, until: since + maxMs },
      ];
    });
    return `${now}\nWatching: you get one message about it. Do not poll.`;
  },
};
