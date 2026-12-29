import { UserError } from '../core/errors.ts';
import type { Input } from '../core/input.ts';
import { workOf } from './describe.ts';
import { checkSubagentLimit, optional, peer, plainName, required, same, subagent, subagentHint, type Limits, type Tool } from './tool.ts';

/** When an agent accepts messages from agents again; undefined: now. Infinity: once a person (or owner) writes to it. */
export function acceptsAgainAt(inputs: readonly Input[], now: number, { messages, windowMs }: Pick<Limits, 'messages' | 'windowMs'>): number | undefined {
  const lastReset = inputs.findLastIndex((i) => i.origin.type === 'person' || i.origin.type === 'owner');
  const recent = inputs.slice(lastReset + 1).filter((i) => i.origin.type === 'agent' && (!windowMs || i.at > now - windowMs));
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
    const { id, name: sender, owner } = by.record;

    if (owner) {
      if (same(sender, to) || same(id, to)) throw new UserError('You cannot send a message to yourself.');
      const parent = host.fleet.get(owner);
      if (parent && (same(parent.record.name, to) || same(parent.record.id, to) || same('parent', to))) {
        const now = workOf(parent).text;
        const added = await parent.post({ id: call.id, origin: { type: 'subagent', id, name: sender }, text, summary, files: [] });
        if (by.record.run) by.record.run.sentMessage = true;
        if (added) await by.announce({ type: 'sent', to: parent.record.name, text, summary, receiver: parent.record.id, input: call.id });
        else if (by.record.run) await by.update(() => {});
        if (parent.status === 'stopped') return `Stored for your parent ${parent.record.name}, which is stopped.`;
        return `Sent to your parent ${parent.record.name}, which was ${now}.`;
      }
      const sibling = host.fleet.subagentsOf(owner).find((s) => s !== by && (same(s.record.name, to) || same(s.record.id, to)));
      if (!sibling) {
        const hint = subagentHint(call, to);
        throw new UserError(
          `There is no sibling subagent "${to}" that you can message. See list_agents.${hint ? ` Did you mean "${hint.record.name}"?` : ''}`,
        );
      }
      const limits = host.limits();
      const again = sibling.record.inputs.some((i) => i.id === call.id) ? undefined : acceptsAgainAt(sibling.record.inputs, Date.now(), limits);
      if (again !== undefined) {
        const when = again === Infinity ? 'once your parent has written to it' : `in ${Math.max(1, Math.ceil((again - Date.now()) / 60_000))} min`;
        throw new UserError(
          `${sibling.record.name} has received ${limits.messages} messages from agents and accepts no more for now. The message was not sent. Try again ${when}, or put what you have to say into one message.`,
        );
      }
      if (!sibling.record.run) checkSubagentLimit(call, owner);
      const working = !!sibling.record.run;
      const added = await sibling.post({ id: call.id, origin: { type: 'agent', id, name: sender, ...(parent && { parent: parent.record.name }) }, text, summary, files: [] });
      if (by.record.run) by.record.run.sentMessage = true;
      if (added) await by.announce({ type: 'sent', to: sibling.record.name, text, summary, receiver: sibling.record.id, input: call.id });
      else if (by.record.run) await by.update(() => {});
      return `${sibling.record.name} has your message (${working ? 'it was working and will read it next' : 'starting now'}). Its reply, if it sends one, arrives as a new message.`;
    }

    const own = subagent(call, to);
    if (own) {
      if (!own.record.run) checkSubagentLimit(call);
      await own.post({ id: call.id, origin: { type: 'owner', id, name: sender }, text, files: [] });
      return `${own.record.name} has your message. Its answer arrives as a new message.`;
    }

    const found = await peer(call, to);
    if (!found) {
      const hint = subagentHint(call, to);
      throw new UserError(
        `There is no agent "${to}" that you can message. See list_agents.${hint ? ` Did you mean your subagent "${hint.record.name}"?` : ''}`,
      );
    }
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
