// What the relay's tools can do in Discord, with the rules of the server they are used in.
import { ChannelType, type Client } from 'discord.js';
import type { Config } from '../config.ts';
import type { Agent } from '../core/agent.ts';
import { UserError } from '../core/errors.ts';
import type { Fleet } from '../core/fleet.ts';
import type { AgentId } from '../core/input.ts';
import type { SystemPromptFile } from '../core/record.ts';
import { workOf } from '../tools/describe.ts';
import { asked, type Limits, type NewAgent, type ReadableSession, type ThreadMessage, type ToolHost } from '../tools/tool.ts';
import type { Access } from './access.ts';
import type { Archive } from './archive.ts';
import { unfold } from './folded.ts';
import type { Folders } from './folders.ts';
import type { Model } from '../core/backend.ts';
import type { ServerSettings } from './settings.ts';
import type { AgentThread } from './thread.ts';
import type { Threads } from './threads.ts';

export interface ToolHostOptions {
  client: Client;
  config: Config;
  fleet: Fleet;
  threads: Threads;
  access: Access;
  archive: Archive;
  folders: Folders;
  settings: ServerSettings;
}

export class DiscordToolHost implements ToolHost {
  readonly fleet: Fleet;
  private readonly o: ToolHostOptions;

  constructor(options: ToolHostOptions) {
    this.fleet = options.fleet;
    this.o = options;
  }

  limits(): Limits {
    const { maxAgentTurns, agentMessageWindowMinutes, maxSubagents, subagentMinutes, maxSystemPromptChars } = this.o.config;
    return {
      messages: maxAgentTurns, windowMs: agentMessageWindowMinutes * 60_000,
      subagents: maxSubagents, subagentMs: subagentMinutes * 60_000,
      systemPromptChars: maxSystemPromptChars,
    };
  }

  private threadOf(agent: Agent): AgentThread {
    const thread = this.o.threads.of(agent.record.id);
    if (!thread) throw new UserError(`${agent.record.name} has no thread.`);
    return thread;
  }

  /** For a subagent, resolve the Discord thread of its owner agent (for same-server guild scope). */
  private ownerThreadOf(agent: Agent): AgentThread {
    const host = agent.record.owner ? this.fleet.get(agent.record.owner) : agent;
    if (!host) throw new UserError(`${agent.record.name} has no thread.`);
    return this.threadOf(host);
  }

  /** Agents of the same server as far as channels allow, and those the owner linked it to. */
  reachableNow(from: Agent): { agent: Agent; name: string }[] {
    if (from.record.owner) return [];
    const { threads, access, settings } = this.o;
    const mine = this.threadOf(from);
    if (!access.scope(mine.id).parentId) return [];
    const linked = new Set(
      (settings.data.serverPeers[mine.record.guild] ?? [])
        .filter((p) => !p.fromAgentId || p.fromAgentId === from.record.id)
        .map((p) => p.agentId),
    );
    return threads.all.filter((t) => t !== mine).flatMap((t) => {
      const { agent } = t;
      return access.sees(mine, t) || linked.has(agent.record.id) ? [{ agent, name: this.nameFor(agent, from) }] : [];
    });
  }

  nameFor(agent: Agent, reader: Agent): string {
    const [{ guild }, theirs] = [this.threadOf(agent).record, this.threadOf(reader).record];
    return guild === theirs.guild ? agent.record.name : `${this.o.access.guildLabel(guild)}/${agent.record.name}`;
  }

  async reachable(from: Agent): Promise<{ agent: Agent; name: string }[]> {
    return this.reachableNow(from);
  }

  readable(by: Agent, options: { archived?: boolean } = {}): ReadableSession[] {
    const { threads, access, archive } = this.o;
    const { guild } = this.ownerThreadOf(by).record;
    const active: ReadableSession[] = threads.inGuild(guild)
      .filter((t) => access.isPublic(t))
      .map((t) => {
        const { id, name, backend, model, cwd, session } = t.agent.record;
        return { id, name, backend, ...(model && { model }), cwd, ...(session && { session }), channel: access.parentName(t), status: workOf(t.agent).text };
      });
    if (!options.archived) return active;
    const archived: ReadableSession[] = archive.inGuild(guild).flatMap((e) => {
      const channel = access.archivedChannel(e);
      if (!channel) return [];
      const at = new Date(e.closedAt).toISOString().slice(0, 16).replace('T', ' ');
      return [{
        id: e.id, name: e.name, backend: e.backend, ...(e.model && { model: e.model }), cwd: e.cwd,
        ...(e.session && { session: e.session }), channel, status: `archived (${at}Z)`, archived: true, closedAt: e.closedAt,
      }];
    });
    return [...active, ...archived];
  }

  async messages(by: Agent, sessionId: AgentId, limit: number, before?: string): Promise<ThreadMessage[]> {
    const { threads, access, archive, client } = this.o;
    const { guild } = this.ownerThreadOf(by).record;
    const active = threads.of(sessionId);
    if (active) {
      if (active.record.guild !== guild || !access.isPublic(active)) throw new UserError(`There is no public agent thread "${sessionId}" in this server.`);
      const channel = await client.channels.fetch(active.id);
      if (!channel?.isTextBased()) throw new UserError(`The thread of ${active.agent.record.name} is not available.`);
      const found = await channel.messages.fetch({ limit, before });
      return Promise.all([...found.values()].map(async (m) => {
        // Folding is for people: an agent reads the whole text.
        const text = await unfold(m, active.messagesDir);
        return {
          id: m.id, at: m.createdTimestamp, author: m.member?.displayName ?? m.author.displayName,
          text: text ? `${m.content}\n${text}` : m.content, files: [...m.attachments.values()].map((a) => a.name),
        };
      }));
    }
    const entry = archive.get(sessionId);
    if (!entry || entry.guild !== guild || entry.privately) throw new UserError(`There is no public agent thread "${sessionId}" in this server.`);
    const channel = await client.channels.fetch(entry.threadId).catch(() => null);
    const parent = channel && !channel.isDMBased() && channel.isThread() ? channel.parent : undefined;
    const isPublic = !!channel && !channel.isDMBased() && channel.guildId === guild
      && channel.type !== ChannelType.PrivateThread
      && !!parent?.permissionsFor(parent.guild.roles.everyone)?.has('ViewChannel');
    if (!isPublic || !channel.isTextBased()) throw new UserError(`There is no public agent thread "${entry.name}" in this server.`);
    // Reading an archived thread must not unarchive it.
    const found = await channel.messages.fetch({ limit, before });
    return [...found.values()].map((m) => ({
      id: m.id, at: m.createdTimestamp, author: m.member?.displayName ?? m.author.displayName,
      text: m.content, files: [...m.attachments.values()].map((a) => a.name),
    }));
  }

  link(agent: Agent, message: string): string | undefined {
    return this.o.threads.of(agent.record.id)?.link(message);
  }

  /**
   * The person an agent works for: whoever wrote what it is reading now, else the
   * manager of its thread. The manager did not ask for this turn, so it does not
   * give the agent an owner's access to every directory.
   */
  private personBehind(by: Agent): { user: string; present: boolean } {
    const origin = asked(by)?.origin;
    if (origin?.type === 'person') return { user: origin.user, present: true };
    const { manager } = this.threadOf(by).record;
    if (!manager) throw new UserError('It is not known which person you work for. Ask someone to write to you in your thread.');
    return { user: manager, present: false };
  }

  async directory(by: Agent, path: string): Promise<string> {
    const { user, present } = this.personBehind(by);
    const own = await this.o.folders.within(path, [by.record.cwd]);
    return this.o.folders.forAgent(path, present || own ? user : undefined);
  }

  async readPromptFiles(by: Agent, paths: readonly string[], base: string): Promise<SystemPromptFile[]> {
    const { user, present } = this.personBehind(by);
    return this.o.folders.readPromptFiles(paths, base, present ? user : undefined, [by.record.cwd, base]);
  }

  async createPeer(by: Agent, { id, name, backend, dir, model, effort, mcps, systemPrompt, start, fork }: NewAgent): Promise<Agent> {
    const { threads, access, config, client, settings } = this.o;
    const known = this.fleet.get(id);
    if (known) return known;
    const mine = this.threadOf(by);
    const { guild } = mine.record;
    const running = threads.inGuild(guild).filter((t) => t.agent.record.run).length;
    if (running >= config.maxAgentsPerServer) throw new UserError(`This server already runs ${running} agents (limit ${config.maxAgentsPerServer}). Ask the user to stop one first.`);
    const { user, present } = this.personBehind(by);
    if (!access.isAllowed(user, guild) || !access.scope(mine.id).parentId || !(await access.canView(mine, user))) throw new UserError('The person you work for may not start agents here.');
    const cwd = await this.directory(by, dir);
    const thread = await client.channels.fetch(mine.id);
    const enabledMcps = (mcps ?? []).filter((m) => m in config.mcps);
    const peer = await threads.open({
      id, name, backend, cwd, user,
      channel: await threads.parentOf(mine),
      privately: thread?.type === ChannelType.PrivateThread,
      model: await modelFor(this.fleet, config, backend, model ?? (backend === by.record.backend ? by.record.model : undefined)),
      effort: effort ?? (backend === by.record.backend ? by.record.effort : config.agents[backend]?.effort),
      ...(enabledMcps.length && { mcps: enabledMcps }),
      ...(systemPrompt && { systemPrompt }),
      ...(start && { start }),
      ...(fork && { fork }),
      profile: by.record.profile,
      parent: by.record.id,
      manager: user,
      listen: settings.data.userPrefs[user]?.listen,
      about: `Started by **${by.record.name}** (<#${mine.id}>)${present ? ` at the request of <@${user}>` : ''}${fork ? ', with a copy of its conversation' : ''}.`,
    });
    return peer.agent;
  }
}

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
