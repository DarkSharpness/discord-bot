import { UserError } from '../core/errors.ts';
import { child, flag, optional, plainName, subagent, subagentHint, type Tool } from './tool.ts';

const DRAIN_MS = 5_000;

export const stopAgent: Tool = {
  name: 'stop_agent',
  description:
    'Stop an agent; threads with human participation stay so a person can /resume them, while unattended ones may be archived, from where a person can /resume them, too. ' +
    'Without `name`, you stop yourself once this turn ends (when your work is finished). ' +
    'With `name`, you stop an agent you started, or end the current work of a subagent from spawn_subagent (its conversation is kept unless `remove: true` is set to permanently discard it and free its name).',
  properties: {
    name: { type: 'string', description: 'An agent or subagent you started (omit to stop yourself)' },
    remove: {
      type: 'boolean',
      description: 'For a subagent from spawn_subagent only: permanently discard it and free its name so it cannot be continued later (default false)',
    },
  },
  async run(call, args) {
    const { by, host } = call;
    const name = plainName(optional(args, 'name') ?? '');
    const remove = flag(args, 'remove');
    if (!name || name === by.record.name || name === by.record.id) {
      if (remove) throw new UserError('remove: true only applies to subagents from spawn_subagent.');
      await by.stopAt('turn-end');
      return 'You will be stopped when this turn ends. A thread in which no person took part may be archived then.';
    }
    const own = subagent(call, name);
    if (own) {
      const unread = await own.halt();
      const unreadNote = unread
        ? ` It had not read ${unread === 1 ? 'its last queued message' : `${unread} queued messages`}, which ${unread === 1 ? 'was' : 'were'} taken back.`
        : '';
      if (remove) {
        await Promise.race([own.shown(), new Promise((resolve) => setTimeout(resolve, DRAIN_MS).unref())]);
        // A sibling may have woken it while draining; halt until stopped with no await before remove().
        while (own.record.run || own.waiting > 0) await own.halt();
        await host.fleet.remove(own.record.id);
        return `${own.record.name} has been stopped and removed.${unreadNote} Its name is now free.`;
      }
      return `${own.record.name} has stopped.${unreadNote} send_message continues it.`;
    }
    let found;
    try {
      found = await child(call, name);
    } catch (error) {
      const hint = subagentHint(call, name);
      if (hint && error instanceof UserError) throw new UserError(`${error.message} Did you mean your subagent "${hint.record.name}"?`);
      throw error;
    }
    if (remove) throw new UserError('remove: true only applies to subagents from spawn_subagent.');
    const { agent } = found;
    // Whoever stops it need not be told.
    await by.update((record) => { record.watches = record.watches.filter((w) => w.agent !== agent.record.id); });
    await host.fleet.stop(agent);
    return `${agent.record.name} has stopped. Its waiting messages (${agent.waiting}) stay in its queue.`;
  },
};
