import { child, optional, plainName, subagent, type Tool } from './tool.ts';

export const stopAgent: Tool = {
  name: 'stop_agent',
  description:
    'Stop an agent; threads with human participation stay so a person can /resume them, while unattended ones may be archived, from where a person can /resume them, too. ' +
    'Without `name`, you stop yourself once this turn ends (when your work is finished). With `name`, you stop an agent you started, or end the current work of a subagent from spawn_subagent (its conversation is kept).',
  properties: { name: { type: 'string', description: 'An agent or subagent you started (omit to stop yourself)' } },
  async run(call, args) {
    const { by, host } = call;
    const name = plainName(optional(args, 'name') ?? '');
    if (!name || name === by.record.name || name === by.record.id) {
      await by.stopAt('turn-end');
      return 'You will be stopped when this turn ends. A thread in which no person took part may be archived then.';
    }
    const own = subagent(call, name);
    if (own) {
      const unread = await own.halt();
      return `${own.record.name} has stopped.${unread ? ` It had not read ${unread === 1 ? 'your last message' : `${unread} of your messages`}, which ${unread === 1 ? 'was' : 'were'} taken back.` : ''} send_message continues it.`;
    }
    const { agent } = await child(call, name);
    // Whoever stops it need not be told.
    await by.update((record) => { record.watches = record.watches.filter((w) => w.agent !== agent.record.id); });
    await host.fleet.stop(agent);
    return `${agent.record.name} has stopped. Its waiting messages (${agent.waiting}) stay in its queue.`;
  },
};
