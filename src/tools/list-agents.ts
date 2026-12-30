import { workOf } from './describe.ts';
import type { Tool } from './tool.ts';

export const listAgents: Tool = {
  name: 'list_agents',
  description: 'Show your own current name and id, and list the other agents you can message: name, id, CLI, what they are doing and their working directory. Also lists your subagents from spawn_subagent (or sibling subagents, if you are one).',
  properties: {},
  async run({ by, host }) {
    const mcpsNote = by.record.mcps.length ? ` · mcps: ${by.record.mcps.join(', ')}` : '';
    const subLine = (s: typeof by) => `${s.record.name} [id: ${s.record.id}] · ${s.record.backend} · ${s.record.run ? 'working' : 'waiting for a message'} · ${s.record.cwd}`;
    if (by.record.owner) {
      const parent = host.fleet.get(by.record.owner);
      const siblings = host.fleet.subagentsOf(by.record.owner).filter((s) => s !== by);
      return [
        `You are: ${by.record.name} [id: ${by.record.id}] (${by.record.backend} · ${by.record.cwd}${mcpsNote})`,
        ...(parent ? [`Parent agent: ${parent.record.name} [id: ${parent.record.id}] (address as "parent" or "${parent.record.name}"; replies to its messages go back automatically, and you can also send_message to it after sibling exchanges).`] : []),
        '',
        ...(siblings.length ? ['Sibling subagents you can message:', ...siblings.map(subLine)] : ['There are no sibling subagents you can message.']),
      ].join('\n');
    }
    const line = (name: string, agent: typeof by) => `${name} [id: ${agent.record.id}] · ${agent.record.backend} · ${workOf(agent, host.fleet.subagentsOf(agent.record.id)).text} · ${agent.record.cwd}`;
    const others = await host.reachable(by);
    const subagents = host.fleet.subagentsOf(by.record.id);
    return [
      `You are: ${by.record.name} [id: ${by.record.id}] (${by.record.backend} · ${by.record.cwd}${mcpsNote})`,
      '',
      ...(others.length ? ['Other agents:', ...others.map(({ agent, name }) => line(name, agent))] : ['There are no other agents you can message.']),
      ...(subagents.length ? ['', 'Your subagents:', ...subagents.map(subLine)] : []),
    ].join('\n');
  },
};
