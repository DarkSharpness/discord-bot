import { UserError } from '../core/errors.ts';
import type { Input } from '../core/input.ts';
import { workOf } from './describe.ts';
import { checkSubagentLimit, optional, peer, plainName, required, subagent, type Limits, type Tool } from './tool.ts';

/** When an agent accepts messages from agents again; undefined: now. Infinity: once a person writes to it. */
export function acceptsAgainAt(inputs: readonly Input[], now: number, { messages, windowMs }: Pick<Limits, 'messages' | 'windowMs'>): number | undefined {
  const lastPerson = inputs.findLastIndex((i) => i.origin.type === 'person');
  const recent = inputs.slice(lastPerson + 1).filter((i) => i.origin.type === 'agent' && (!windowMs || i.at > now - windowMs));
  if (recent.length < messages) return undefined;
  return windowMs ? recent.at(-messages)!.at + windowMs : Infinity;
}

export const sendMessage: Tool = {
  name: 'send_message',
  description:
    'Send a message to another agent. It is delivered on its own: a busy agent reads it at its next step, and a stopped one when it is started again. ' +
    'Success means that the message is stored for the agent, not that it was read. You are told if it turns out that it could not be delivered. ' +
    'A reply, if they send one, arrives later as a new message from them. Write a self-contained message: they do not see your conversation.',
  properties: {
    to: { type: 'string', description: 'Name or id of the agent, as list_agents shows it, or of a subagent from spawn_subagent' },
    message: { type: 'string', description: 'The message' },
    summary: { type: 'string', description: 'A few words describing it, which people see as the title of a long message (optional)' },
  },
  required: ['to', 'message'],
  async run(call, args) {
    const { by, host } = call;
    const to = plainName(required(args, 'to'));
    const text = required(args, 'message');
    const summary = optional(args, 'summary');
    const { id, name: sender } = by.record;

    const own = subagent(call, to);
    if (own) {
      if (!own.record.run) checkSubagentLimit(call);
      await own.post({ id: call.id, origin: { type: 'owner', id, name: sender }, text, files: [] });
      return `${own.record.name} has your message. Its answer arrives as a new message.`;
    }

    const found = await peer(call, to);
    if (!found) throw new UserError(`There is no agent "${to}" that you can message. See list_agents.`);
    const { agent, name } = found;
    const limits = host.limits();
    const again = agent.record.inputs.some((i) => i.id === call.id) ? undefined : acceptsAgainAt(agent.record.inputs, Date.now(), limits);
    if (again !== undefined) {
      const when = again === Infinity ? 'once a person has written to it' : `in ${Math.max(1, Math.ceil((again - Date.now()) / 60_000))} min`;
      throw new UserError(`${name} has received ${limits.messages} messages from agents and accepts no more for now. The message was not sent. Try again ${when}, or put what you have to say into one message.`);
    }
    // Before this message sets it to work.
    const now = workOf(agent).text;
    // The name under which the receiver can reply.
    const back = (await host.reachable(agent)).find((r) => r.agent === by)?.name;
    const from = back ?? host.nameFor(by, agent);
    const added = await agent.post({ id: call.id, origin: { type: 'agent', id, name: from, ...(!back && { oneWay: true as const }) }, text, summary, files: [] });
    if (added) await by.announce({ type: 'sent', to: name, text, summary, receiver: agent.record.id, input: call.id });
    // It has reported: there is nothing left to watch for.
    if (agent.record.watches.some((w) => w.agent === by.record.id)) {
      await agent.update((record) => { record.watches = record.watches.filter((w) => w.agent !== by.record.id); });
    }
    if (agent.status === 'stopped') return `Stored for ${name}, which is stopped: it reads the message once a person starts it again.`;
    return `Stored for ${name}, which was ${now}.${back ? '' : ' It cannot write back to you.'}`;
  },
};
