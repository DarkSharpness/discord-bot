// Who may do what, and which threads may know of each other. Servers are
// isolated: nothing about one is visible from another unless the owner allowed it.
import { ChannelType, type Client, type GuildBasedChannel } from 'discord.js';
import type { Config } from '../config.ts';
import { UserError } from '../core/errors.ts';
import { accessLevel, canAgentSeeInGuild, promptDenial, type ChannelScope } from './routing.ts';
import type { AgentThread } from './thread.ts';

export class Access {
  private readonly client: Client;
  private readonly config: Config;

  constructor(client: Client, config: Config) {
    this.client = client;
    this.config = config;
  }

  serves(guild: string | null): guild is string {
    return !!guild && (!this.config.guilds.length || this.config.guilds.includes(guild));
  }

  isAllowed(user: string, guild: string | null): boolean {
    return accessLevel(this.config, guild, user) !== 'denied';
  }

  isOwner(user: string): boolean {
    return this.config.owners.includes(user);
  }

  ownerOnly(user: string, what: string): void {
    if (!this.isOwner(user)) throw new UserError(`${what} is limited to the relay owner.`);
  }

  canManage({ record }: { record: { guild: string; manager?: string } }, user: string): boolean {
    return ['owner', 'manager'].includes(accessLevel(this.config, record.guild, user, record.manager));
  }

  mustManage(thread: AgentThread, user: string, verb: string): void {
    if (this.canManage(thread, user)) return;
    const { manager } = thread.record;
    throw new UserError(`Only the manager of ${thread.agent.record.name}${manager ? ` (<@${manager}>)` : ''} or the relay owner can ${verb} it.`);
  }

  /** Why this text may not go to the agent, if so. */
  denial(thread: AgentThread, user: string, text: string): string | undefined {
    return promptDenial(text, this.canManage(thread, user));
  }

  private channel(id: string): GuildBasedChannel | undefined {
    const channel = this.client.channels.cache.get(id);
    return channel && !channel.isDMBased() ? channel : undefined;
  }

  /** How private a thread is. Anything unknown counts as private. */
  scope(id: string): ChannelScope {
    const channel = this.channel(id);
    const parent = channel?.isThread() ? channel.parent : channel;
    const everyone = parent?.permissionsFor(parent.guild.roles.everyone);
    if (!channel || !parent || !everyone) return { parentId: null, isPrivate: true };
    if (channel.type === ChannelType.PrivateThread) return { parentId: parent.id, isPrivate: true, privateThreadId: id };
    return { parentId: parent.id, isPrivate: !everyone.has('ViewChannel') };
  }

  isPublic(thread: AgentThread): boolean {
    const { parentId, isPrivate } = this.scope(thread.id);
    return !!parentId && !isPrivate;
  }

  /** Live public check for an archived thread (whose thread channel may no longer be cached). */
  archivedChannel(entry: { threadId: string; channelId?: string; privately?: boolean }): string | undefined {
    if (entry.privately) return undefined;
    const cached = this.channel(entry.threadId);
    if (cached) {
      const { parentId, isPrivate } = this.scope(entry.threadId);
      if (!parentId || isPrivate) return undefined;
      const parent = cached.isThread() ? cached.parent : cached;
      return parent ? `#${parent.name}` : undefined;
    }
    const parent = entry.channelId ? this.channel(entry.channelId) : undefined;
    const everyone = parent?.permissionsFor(parent.guild.roles.everyone);
    if (!parent || !everyone?.has('ViewChannel')) return undefined;
    return `#${parent.name}`;
  }

  parentName(thread: AgentThread): string {
    const channel = this.channel(thread.id);
    const parent = channel?.isThread() ? channel.parent : channel;
    return parent ? `#${parent.name}` : '(unknown channel)';
  }

  /** Whether an agent may know of another one in the same server. */
  sees(from: AgentThread, to: AgentThread): boolean {
    if (from.record.guild !== to.record.guild) return false;
    // Each private thread is a world of its own, but an agent must reach those it started there.
    const [a, b] = [from.agent.record, to.agent.record];
    return a.parent === b.id || b.parent === a.id || canAgentSeeInGuild(this.scope(from.id), this.scope(to.id));
  }

  async canView({ id, record }: { id: string; record: { guild: string } }, user: string): Promise<boolean> {
    if (this.isOwner(user)) return true;
    const channel = this.channel(id);
    if (!channel || channel.guildId !== record.guild) return false;
    const permissions = channel.permissionsFor(user);
    if (!permissions?.has('ViewChannel')) return false;
    // The parent's permissions say nothing about membership of a private thread.
    if (channel.type !== ChannelType.PrivateThread || permissions.has('ManageThreads')) return true;
    return channel.members.fetch({ member: user, force: true, cache: false }).then((m) => m.id === user, () => false);
  }

  /** Whether this person may still write in the thread; asked again just before a queued message is sent. */
  async canPost(thread: AgentThread, user: string): Promise<boolean> {
    if (!this.isAllowed(user, thread.record.guild)) return false;
    if (this.isOwner(user)) return true;
    const channel = this.channel(thread.id);
    // Cached members may be outdated.
    const member = await channel?.guild.members.fetch({ user, force: true }).catch(() => undefined);
    if (!channel || !member || !(await this.canView(thread, user))) return false;
    return channel.permissionsFor(user)?.has(channel.isThread() ? 'SendMessagesInThreads' : 'SendMessages') ?? false;
  }

  /** A server's name; with a few digits of its id if two have the same. */
  guildLabel(id: string): string {
    const guilds = [...this.client.guilds.cache.values()];
    const name = guilds.find((g) => g.id === id)?.name.trim().replaceAll('/', '-') || id;
    return guilds.some((g) => g.id !== id && g.name.trim().toLowerCase() === name.toLowerCase()) ? `${name}#${id.slice(-4)}` : name;
  }
}
