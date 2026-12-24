import { child, optional, plainName, subagent, type Tool } from './tool.ts';

export const stopAgent: Tool = {
  name: 'stop_agent',
  description:
    'Stop an agent; its thread, conversation and waiting messages stay, and a person can /restart it. ' +
    'Without `name`, you stop yourself once this turn ends (when your work is finished). With `name`, you stop an agent you started, or end the current work of a subagent from spawn_subagent (its conversation is kept).',
  properties: { name: { type: 'string', description: 'An agent or subagent you started (omit to stop yourself)' } },
  async run(call, args) {
    const { by, host } = call;
    const name = plainName(optional(args, 'name') ?? '');
    if (!name || name === by.record.name || name === by.record.id) {
      await by.stopAt('turn-end');
      return 'You will be stopped when this turn ends. Your thread and conversation stay.';
    }
    const own = subagent(call, name);
    if (own) {
      for (const input of own.record.inputs) await own.recall(input.id);
      await own.stop();
      return `${own.record.name} has stopped. send_message continues it.`;
    }
    const { agent } = await child(call, name);
    for (const s of host.fleet.subagentsOf(agent.record.id)) await s.stop();
    await agent.stop();
    return `${agent.record.name} has stopped. Its waiting messages (${agent.queued}) stay in its queue.`;
  },
};
