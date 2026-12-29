// All agents that have a Discord thread: opening, forking, renaming and closing them.
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { ChannelType, ThreadAutoArchiveDuration, type Client, type GuildTextBasedChannel, type ThreadChannel } from 'discord.js';
import type { Config } from '../config.ts';
import type { Agent } from '../core/agent.ts';
import type { AgentId } from '../core/input.ts';
import type { SessionId } from '../core/backend.ts';
import type { Todo } from '../core/todo.ts';
import type { Profile, Start } from '../core/backend.ts';
import { Document } from '../core/document.ts';
import { UserError } from '../core/errors.ts';
import type { Fleet } from '../core/fleet.ts';
import { newRecord, type Fork, type SystemPrompt } from '../core/record.ts';
import type { Access } from './access.ts';
import type { Archive } from './archive.ts';
import { identityOf } from './avatars.ts';
import { DiscordChat } from './chat.ts';
import { Links } from './links.ts';
import type { Folders } from './folders.ts';
import { Poster } from './poster.ts';
import { NAME, uniqueName } from './routing.ts';
import type { ArchivedSession } from './archive.ts';
import { AgentThread, newThreadRecord, type Avatar, type ThreadRecord } from './thread.ts';

export interface NewThread {
  /** Names the request: repeated, it returns the same agent. */
  id?: AgentId;
  /** A channel, or a thread without an agent. */
  channel: GuildTextBasedChannel;
  privately?: boolean;
  name: string;
  backend: string;
  cwd: string;
  model?: string;
  effort?: string;
  profile: Profile;
  mcps?: string[];
  start?: Start;
  fork?: Fork;
  systemPrompt?: SystemPrompt;
  /** The conversation it goes on with, if it is no new agent. */
  session?: SessionId;
  todos?: Todo[];
  /** Who asked for it. */
  user?: string;
  manager?: string;
  parent?: AgentId;
  listen?: boolean;
  avatar?: Avatar;
  /** Added to the first message in the thread. */
  about?: string;
}

const FILE = 'thread.json';
/** How long closing waits for what the agent still had to show. */
const SHOWN_MS = 5000;

export class Threads {
  private readonly client: Client;
  private readonly config: Config;
  private readonly fleet: Fleet;
  private readonly access: Access;
  private readonly archive: Archive;
  private readonly folders: Folders;
  private readonly onAutoClose: ((thread: AgentThread) => void) | undefined;
  private readonly onClosed: ((id: AgentId) => Promise<void>) | undefined;
  private readonly log: (message: string) => void;
  private readonly poster: Poster;
  private readonly links = new Links();
  private readonly byAgent = new Map<AgentId, AgentThread>();
  /** Names of agents that are being created, by server. */
  private readonly reserved = new Set<string>();
  private readonly opening = new Set<string>();
  private readonly closing = new Set<AgentId>();

  constructor(o: { client: Client; config: Config; fleet: Fleet; access: Access; archive: Archive; folders: Folders; onAutoClose?(thread: AgentThread): void; onClosed?(id: AgentId): Promise<void>; log(message: string): void }) {
    this.client = o.client;
    this.config = o.config;
    this.fleet = o.fleet;
    this.access = o.access;
    this.archive = o.archive;
    this.folders = o.folders;
    this.onAutoClose = o.onAutoClose;
    this.onClosed = o.onClosed;
    this.log = o.log;
    this.poster = new Poster(o.client, o.config.agentIdentities);
  }

  async load(): Promise<void> {
    for (const agent of this.fleet.all) {
      if (agent.record.owner) continue;
      const document = await Document.load<ThreadRecord>(join(this.fleet.dirOf(agent.record.id), FILE)).catch(() => undefined);
      if (document) this.add(agent, document);
      else this.log(`${agent.record.name} has no thread`);
    }
  }

  private add(agent: Agent, document: Document<ThreadRecord>): AgentThread {
    const thread = new AgentThread({
      agent, document,
      dir: this.fleet.dirOf(agent.record.id),
      chat: new DiscordChat(this.client, this.poster, document.data.channel),
      config: this.config,
      identity: (other) => identityOf(this.client, this.config, other, this.of(other.record.id)),
      other: (id) => this.of(id),
      links: this.links,
      onAutoClose: this.onAutoClose,
      log: this.log,
    });
    this.byAgent.set(agent.record.id, thread);
    return thread;
  }

  get all(): AgentThread[] {
    return [...this.byAgent.values()];
  }

  of(agent: AgentId): AgentThread | undefined {
    return this.byAgent.get(agent);
  }

  in(channel: string | null): AgentThread | undefined {
    return this.all.find((thread) => thread.id === channel);
  }

  inGuild(guild: string | null): AgentThread[] {
    return this.all.filter((thread) => thread.record.guild === guild);
  }

  // ---- names ---------------------------------------------------------------------

  names(guild: string): string[] {
    const reserved = [...this.reserved].filter((r) => r.startsWith(`${guild}/`)).map((r) => r.slice(guild.length + 1));
    return [...this.inGuild(guild).map((t) => t.agent.record.name), ...reserved];
  }

  /** `wanted` if it is free, or a free name made from `base`. */
  freeName(guild: string, wanted: string | undefined, base: string, except?: AgentThread): string {
    const taken = this.names(guild).filter((name) => name !== except?.agent.record.name);
    if (!wanted) return uniqueName(base.slice(0, 28), taken);
    if (!NAME.test(wanted)) throw new UserError('A name may use letters, digits, - and _ (at most 32).');
    if (taken.some((name) => name.toLowerCase() === wanted.toLowerCase())) throw new UserError(`An agent named ${wanted} already exists in this server.`);
    return wanted;
  }

  // ---- opening -------------------------------------------------------------------

  /** Create an agent with its thread. It is not started. */
  async open(o: NewThread): Promise<AgentThread> {
    const known = o.id && this.of(o.id);
    if (known) return known;
    const guild = o.channel.guildId;
    const name = this.freeName(guild, o.name, o.backend);
    const [slot, place] = [`${guild}/${name}`, o.channel.id];
    if (o.channel.isThread()) {
      if (this.in(place) || this.opening.has(place)) throw new UserError('This thread already has an agent.');
      this.opening.add(place);
    }
    this.reserved.add(slot);
    try {
      return await this.create(o, name);
    } finally {
      this.reserved.delete(slot);
      this.opening.delete(place);
    }
  }

  private async create(o: NewThread, name: string): Promise<AgentThread> {
    const { id = randomUUID(), backend, cwd, model, effort, profile, mcps, start, fork, systemPrompt, parent, session, todos } = o;
    this.fleet.backend(backend);
    const channel = await this.newThread(o, name);
    // The record of the thread first: an agent without one could not be shown.
    const document = new Document(join(this.fleet.dirOf(id), FILE), newThreadRecord({
      channel: channel.id, guild: channel.guildId, manager: o.manager, listen: o.listen, avatar: o.avatar,
      humanParticipated: !parent || !!session,
    }));
    await document.save();
    const agent = await this.fleet.create(newRecord({ id, name, backend, cwd, model, effort, profile, parent, ...(mcps && { mcps }), ...(start && { start }), ...(fork && { fork }), ...(systemPrompt && { systemPrompt }), ...(session && { session }), ...(todos && { todos }) }));
    const thread = this.add(agent, document);
    const promptFact = systemPrompt?.files?.length
      ? `system prompt: ${systemPrompt.files.map((f) => basename(f.path)).join(', ')}${systemPrompt.text ? ' + inline' : ''}`
      : systemPrompt && 'system prompt';
    const facts = [backend, model, effort, profile, mcps?.length && `mcps: ${mcps.join(', ')}`, promptFact].filter(Boolean).join(' · ');
    const talk = o.listen ? '👂 Every message here goes to it (start with `//` to talk without it).' : 'Mention me in this thread to talk to it.';
    await thread.notice([`🚀 **${name}** (${facts}) in ${await this.folders.shown(cwd)}`, ...(o.about ? [`-# ${o.about}`] : []), `${talk} New here? \`/help\``].join('\n'))
      .catch((error: Error) => this.log(`${name}: not announced: ${error.message}`));
    return thread;
  }

  private async newThread({ channel, privately, user }: NewThread, name: string): Promise<ThreadChannel> {
    if (channel.isThread()) return channel;
    const options = { name, autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek };
    let thread: ThreadChannel;
    if (channel.type === ChannelType.GuildText && privately) thread = await channel.threads.create({ ...options, type: ChannelType.PrivateThread, invitable: false });
    else if (!privately && (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement)) thread = await channel.threads.create(options);
    else throw new UserError(privately ? 'A private thread needs a text channel.' : 'Agents start in a text channel or a thread.');
    // Without being added, nobody would find a private thread.
    if (user) await thread.members.add(user).catch((error: Error) => { if (privately) throw error; });
    return thread;
  }

  /** The channel that holds this thread. */
  async parentOf(thread: AgentThread): Promise<GuildTextBasedChannel> {
    const channel = await this.client.channels.fetch(thread.id);
    const parent = channel?.isThread() ? channel.parent : undefined;
    if (!parent?.isTextBased()) throw new UserError("Could not find this thread's channel.");
    return parent;
  }

  /** A new agent that continues a copy of the conversation of `source`. `native`: as the CLI does it, without telling the agent. */
  async fork(source: AgentThread, start: Extract<Start, { type: 'fork' }>, { user, name, to, native, aside }: { user: string; name?: string; to?: string; native?: boolean; aside?: true }): Promise<AgentThread> {
    const { record: agent } = source.agent;
    const { guild, listen, avatar } = source.record;
    const owner = this.access.isOwner(user);
    if (!owner && !(await this.folders.inWorkspace(agent.cwd))) throw new UserError('Only the relay owner can fork outside the workspace.');

    const channel = to ? await this.client.channels.fetch(to).catch(() => null) : await this.parentOf(source);
    if (!channel || channel.isDMBased() || (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)) throw new UserError('Choose a text or announcement channel.');
    if (!this.access.serves(channel.guildId)) throw new UserError('This relay does not serve that server.');
    if (channel.guildId !== guild) this.access.ownerOnly(user, 'Forking to another server');
    const scope = this.access.scope(source.id);
    if (!scope.parentId) throw new UserError("Cannot verify who may see this thread's channel.");
    if (!owner) {
      if (!channel.permissionsFor(user)?.has(['ViewChannel', 'SendMessagesInThreads'])) throw new UserError('You cannot write in threads of that channel.');
      if (scope.isPrivate && channel.id !== scope.parentId) throw new UserError('A private conversation must stay in its channel.');
    }

    const here = channel.guildId === guild;
    const fork = await this.open({
      channel, user, manager: user, listen, start,
      ...(!native && { fork: { of: agent.name, ...(aside && { aside }) } }),
      privately: !!scope.privateThreadId,
      name: this.freeName(channel.guildId, name, `${agent.name}-fork`),
      backend: agent.backend, cwd: agent.cwd, model: agent.model, effort: agent.effort, profile: agent.profile, mcps: [...agent.mcps],
      ...(agent.systemPrompt && {
        systemPrompt: {
          ...agent.systemPrompt,
          ...(agent.systemPrompt.files && { files: agent.systemPrompt.files.map((f) => ({ ...f })) }),
        },
      }),
      avatar: avatar && { ...avatar },
      about: `🔀 Forked from **${agent.name}** (${here ? `<#${source.id}>` : `[there](https://discord.com/channels/${guild}/${source.id})`}). It knows that conversation; the original is not affected.${native ? ' It was not told that it is a fork.' : ''}`,
    });
    await source.notice(`-# 🔀 **${fork.agent.record.name}** was forked from this conversation → ${here ? `<#${fork.id}>` : 'another server'}`).catch(() => {});
    return fork;
  }

  /** Open a closed agent again, in its old thread and with its conversation. It is not started. */
  async reopen(entry: ArchivedSession, user: string): Promise<AgentThread> {
    const { id, name, guild, threadId, backend, cwd, model, effort, session, fork, systemPrompt, parent, manager, listen, avatar, todos } = entry;
    this.fleet.backend(backend);
    const channel = await this.client.channels.fetch(threadId).catch(() => null);
    if (!channel?.isThread() || channel.guildId !== guild) throw new UserError(`The thread of ${name} does not exist any more.`);
    if (!(await this.access.canView({ id: threadId, record: { guild } }, user))) throw new UserError(`You cannot see the thread of ${name}.`);
    if (this.in(threadId)) throw new UserError(`Another agent lives in the thread of ${name} now.`);
    await channel.setArchived(false).catch((error: Error) => { throw new UserError(`Discord did not open the thread of ${name} again: ${error.message}`); });
    const taken = this.names(guild).some((other) => other.toLowerCase() === name.toLowerCase());
    const thread = await this.open({
      id, channel, name: taken ? uniqueName(name, this.names(guild)) : name, backend, cwd, model, effort, session, fork, systemPrompt, parent, manager, listen, avatar, todos,
      profile: entry.profile ?? this.config.agents[backend]?.mode ?? 'trusted',
      mcps: (entry.mcps ?? []).filter((mcp) => mcp in this.config.mcps),
      about: `▶️ Opened again by <@${user}>.${session ? ' It goes on with the conversation above.' : ' It had no conversation yet.'}`,
    });
    this.archive.remove(id);
    return thread;
  }

  // ---- changing -------------------------------------------------------------------

  /** False if Discord did not accept the new title; it allows two changes in ten minutes. */
  async rename(thread: AgentThread, name: string): Promise<boolean> {
    this.freeName(thread.record.guild, name, name, thread);
    await thread.agent.update((record) => { record.name = name; });
    const channel = await this.client.channels.fetch(thread.id);
    return !!channel?.isThread() && channel.setName(name).then(() => true, () => false);
  }

  /** Stop the agent, record lightweight archive metadata, forget it, and archive its thread. */
  async close(thread: AgentThread): Promise<void> {
    const { record } = thread.agent;
    const { id } = record;
    if (this.closing.has(id) || !this.byAgent.has(id)) return;
    this.closing.add(id);
    try {
      const scope = this.access.scope(thread.id);
      thread.closing = true;
      await this.fleet.stop(thread.agent);
      // A message that comes after the archiving would open the thread again.
      await Promise.race([thread.agent.shown().then(() => thread.reactions.done()), new Promise((resolve) => setTimeout(resolve, SHOWN_MS).unref())]);
      await this.archive.add({
        id,
        name: record.name,
        guild: thread.record.guild,
        threadId: thread.id,
        ...(scope.parentId && { channelId: scope.parentId }),
        ...(scope.privateThreadId && { privately: true }),
        backend: record.backend,
        ...(record.model && { model: record.model }),
        ...(record.effort && { effort: record.effort }),
        cwd: record.cwd,
        ...(record.session && { session: record.session }),
        ...(record.fork && { fork: record.fork }),
        ...(record.systemPrompt && { systemPrompt: record.systemPrompt }),
        ...(record.parent && { parent: record.parent }),
        closedAt: Date.now(),
        profile: record.profile,
        mcps: record.mcps,
        ...(record.todos && { todos: record.todos }),
        ...(({ manager, listen, avatar }) => ({ manager, listen, avatar }))(thread.record),
      }).catch((error: Error) => this.log(`${record.name}: could not record archive: ${error.message}`));
      await thread.close();
      await this.fleet.remove(id);
      this.byAgent.delete(id);
      await this.onClosed?.(id).catch((error: Error) => this.log(`${record.name}: could not clean up peer links: ${error.message}`));
      const channel = await this.client.channels.fetch(thread.id).catch(() => null);
      if (channel?.isThread()) await channel.setArchived(true).catch(() => {});
    } finally {
      thread.closing = false;
      this.closing.delete(id);
    }
  }
}
