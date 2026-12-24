// What the relay's tools can do in Discord, with the rules of the server they are used in.
import { ChannelType, type Client } from 'discord.js';
import type { Config } from '../config.ts';
import type { Agent } from '../core/agent.ts';
import { UserError } from '../core/errors.ts';
import type { Fleet } from '../core/fleet.ts';
import type { Limits, NewAgent, ThreadMessage, ToolHost } from '../tools/tool.ts';
import type { Access } from './access.ts';
import { unfold } from './folded.ts';
import type { Folders } from './folders.ts';
import type { Model } from '../core/backend.ts';
import type { ServerSettings } from './settings.ts';
import type { AgentThread } from './thread.ts';
import type { Neighbours, Threads } from './threads.ts';

export interface ToolHostOptions {
  client: Client;
  config: Config;
  fleet: Fleet;
  threads: Threads;
  access: Access;
  folders: Folders;
  settings: ServerSettings;
  neighbours: Neighbours;
}

export class DiscordToolHost implements ToolHost {
  readonly fleet: Fleet;
  private readonly o: ToolHostOptions;

  constructor(options: ToolHostOptions) {
    this.fleet = options.fleet;
    this.o = options;
  }

  limits(): Limits {
    const { maxAgentTurns, agentMessageWindowMinutes, maxSubagents, subagentMinutes } = this.o.config;
    return { messages: maxAgentTurns, windowMs: agentMessageWindowMinutes * 60_000, subagents: maxSubagents, subagentMs: subagentMinutes * 60_000 };
  }

  private threadOf(agent: Agent): AgentThread {
    const thread = this.o.threads.of(agent.record.id);
    if (!thread) throw new UserError(`${agent.record.name} has no thread.`);
    return thread;
  }

  /** Agents of the same server as far as channels allow, and those of other servers that the owner allowed. */
  reachableNow(from: Agent): { agent: Agent; name: string }[] {
    const { threads, access, settings } = this.o;
    const mine = this.threadOf(from);
    if (!access.scope(mine.id).parentId) return [];
    const elsewhere = new Set((settings.data.serverPeers?.[mine.record.guild] ?? []).map((p) => p.agentId));
    return threads.all.filter((t) => t !== mine).flatMap((t) => {
      const { agent, record: { guild } } = t;
      if (access.sees(mine, t)) return [{ agent, name: agent.record.name }];
      return guild !== mine.record.guild && elsewhere.has(agent.record.id) ? [{ agent, name: `${access.guildLabel(guild)}/${agent.record.name}` }] : [];
    });
  }

  async reachable(from: Agent): Promise<{ agent: Agent; name: string }[]> {
    return this.reachableNow(from);
  }

  readable(by: Agent): { agent: Agent; channel: string }[] {
    const { threads, access } = this.o;
    return threads.inGuild(this.threadOf(by).record.guild).filter((t) => access.isPublic(t)).map((t) => ({ agent: t.agent, channel: access.parentName(t) }));
  }

  async messages(agent: Agent, limit: number, before?: string): Promise<ThreadMessage[]> {
    const { id, messagesDir } = this.threadOf(agent);
    const channel = await this.o.client.channels.fetch(id);
    if (!channel?.isTextBased()) throw new UserError(`The thread of ${agent.record.name} is not available.`);
    const found = await channel.messages.fetch({ limit, before });
    return Promise.all([...found.values()].map(async (m) => {
      // Folding is for people: an agent reads the whole text.
      const text = await unfold(m, messagesDir);
      return {
        id: m.id, at: m.createdTimestamp, author: m.member?.displayName ?? m.author.displayName,
        text: text ? `${m.content}\n${text}` : m.content, files: [...m.attachments.values()].map((a) => a.name),
      };
    }));
  }

  /**
   * The person an agent works for: whoever wrote what it is reading now, else the
   * manager of its thread. The manager did not ask for this turn, so it does not
   * give the agent an owner's access to every directory.
   */
  private personBehind(by: Agent): { user: string; present: boolean } {
    const { inputs, run } = by.record;
    const asked = inputs.findLast((i) => i.origin.type === 'person' && i.state.type === 'read' && i.state.turn === run?.turn)?.origin;
    if (asked?.type === 'person') return { user: asked.user, present: true };
    const { manager } = this.threadOf(by).record;
    if (!manager) throw new UserError('It is not known which person you work for. Ask someone to write to you in your thread.');
    return { user: manager, present: false };
  }

  async directory(by: Agent, path: string): Promise<string> {
    const { user, present } = this.personBehind(by);
    const own = await this.o.folders.within(path, [by.record.cwd]);
    return this.o.folders.forAgent(path, present || own ? user : undefined);
  }

  async createPeer(by: Agent, { id, name, backend, dir, model }: NewAgent): Promise<Agent> {
    const { threads, access, config, neighbours, client } = this.o;
    const known = this.fleet.get(id);
    if (known) return known;
    const mine = this.threadOf(by);
    const { guild } = mine.record;
    const running = threads.inGuild(guild).filter((t) => t.agent.record.run).length + neighbours.running(guild);
    if (running >= config.maxAgentsPerServer) throw new UserError(`This server already runs ${running} agents (limit ${config.maxAgentsPerServer}). Ask the user to stop one first.`);
    const { user, present } = this.personBehind(by);
    if (!access.isAllowed(user, guild) || !access.scope(mine.id).parentId || !(await access.canView(mine, user))) throw new UserError('The person you work for may not start agents here.');
    const cwd = await this.directory(by, dir);
    const thread = await client.channels.fetch(mine.id);
    const peer = await threads.open({
      id, name, backend, cwd, user,
      channel: await threads.parentOf(mine),
      privately: thread?.type === ChannelType.PrivateThread,
      model: await modelFor(this.fleet, config, backend, model ?? (backend === by.record.backend ? by.record.model : undefined)),
      profile: by.record.profile,
      parent: by.record.id,
      manager: user,
      listen: settingsOf(this.o.settings, user).listen,
      about: `Started by **${by.record.name}** (<#${mine.id}>)${present ? ` at the request of <@${user}>` : ''}.`,
    });
    return peer.agent;
  }
}

const settingsOf = (settings: ServerSettings, user: string) => settings.data.userPrefs?.[user] ?? {};

/**
 * The model as the CLI expects it. Discord may submit the label of a suggestion
 * ("name — description") instead of its value.
 */
export async function modelFor(fleet: Fleet, config: Config, backend: string, typed: string | undefined): Promise<string | undefined> {
  const wanted = typed?.trim();
  if (!wanted) return config.agents[backend]?.model;
  const known = await fleet.backend(backend).models().catch((): Model[] => []);
  return known.find((m) => m.value === wanted || m.label === wanted)?.value ?? wanted.replace(/\s+[—–-]\s.*$/, '').trim();
}
