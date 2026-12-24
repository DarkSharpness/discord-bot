import { workOf } from './describe.ts';
import type { Tool } from './tool.ts';

export const listAgents: Tool = {
  name: 'list_agents',
  description: 'Show your own current name and id, and list the other agents you can message: name, id, CLI, what they are doing and their working directory. Also lists your subagents from spawn_subagent.',
  properties: {},
  async run({ by, host }) {
    const line = (name: string, agent: typeof by) => `${name} [id: ${agent.record.id}] · ${agent.record.backend} · ${workOf(agent, host.fleet.subagentsOf(agent.record.id)).text} · ${agent.record.cwd}`;
    const others = await host.reachable(by);
    const subagents = host.fleet.subagentsOf(by.record.id);
    return [
      `You are: ${by.record.name} [id: ${by.record.id}] (${by.record.backend} · ${by.record.cwd})`,
      '',
      ...(others.length ? ['Other agents:', ...others.map(({ agent, name }) => line(name, agent))] : ['There are no other agents you can message.']),
      ...(subagents.length ? ['', 'Your subagents:', ...subagents.map((s) => `${s.record.name} · ${s.record.run ? 'working' : 'waiting for a message'}`)] : []),
    ].join('\n');
  },
};
