// The small part of discord.js that the relay uses, in memory.
import { ChannelType, Collection, type Client, type Interaction, type Message } from 'discord.js';

let last = 10n ** 17n;
const snowflake = () => String(++last);

type Payload = { content?: string; components?: { toJSON(): any }[]; files?: { name: string }[]; username?: string };

/** A row as a message has it: discord.js reads the id of a component as `customId`. */
const sentRow = (row: { toJSON(): any }) => {
  const json = row.toJSON();
  return { ...json, components: json.components.map((c: any) => ({ ...c, customId: c.custom_id })) };
};

export class FakeMessage {
  readonly id = snowflake();
  readonly createdTimestamp = Date.now();
  readonly webhookId: string | null = null;
  content: string;
  components: any[];
  files: string[];
  readonly emojis = new Set<string>();
  readonly attachments = new Collection<string, any>();
  readonly channel: FakeThread;
  readonly author: { id: string; bot: boolean; displayName: string };
  readonly member = null;

  constructor(channel: FakeThread, author: string, { content = '', components = [], files = [] }: Payload) {
    this.channel = channel;
    this.author = { id: author, bot: author === 'bot', displayName: author };
    this.content = content;
    this.components = components.map(sentRow);
    this.files = files.map((f) => f.name);
  }

  get url(): string { return `https://discord.com/channels/${this.channel.guildId}/${this.channel.id}/${this.id}`; }
  get channelId(): string { return this.channel.id; }

  /** Every button and menu, by its label. */
  get controls(): Record<string, string> {
    return Object.fromEntries(this.components.flatMap((row) => row.components).map((c) => [c.label ?? c.placeholder, c.custom_id]));
  }

  async edit({ content, components }: Payload): Promise<void> {
    if (content !== undefined) this.content = content;
    if (components) this.components = components.map(sentRow);
  }

  async delete(): Promise<void> { this.channel.log.splice(this.channel.log.indexOf(this), 1); }

  async react(emoji: string): Promise<void> { this.emojis.add(emoji); }

  get reactions() {
    return { cache: new Collection([...this.emojis].map((name) => [name, { me: true, emoji: { name }, users: { remove: async () => void this.emojis.delete(name) } }])) };
  }
}

export class FakeChannel {
  readonly id = snowflake();
  readonly guild: FakeGuild;
  readonly name: string;
  readonly type: number = ChannelType.GuildText;
  /** Users who may see it; undefined: everyone. */
  readonly members0: Set<string> | undefined;

  constructor(guild: FakeGuild, name: string, members?: string[]) {
    this.guild = guild;
    this.name = name;
    this.members0 = members && new Set(members);
    guild.client.register(this);
  }

  get guildId(): string { return this.guild.id; }
  isDMBased() { return false; }
  isTextBased() { return true; }
  isThread() { return false; }

  permissionsFor(who: string | { everyone: true }) {
    return { has: () => !this.members0 || (typeof who === 'string' && this.members0.has(who)) };
  }

  threads = {
    create: async ({ name, type = ChannelType.PublicThread }: { name: string; type?: number }) => new FakeThread(this, name, type),
  };
}

export class FakeThread {
  readonly id = snowflake();
  readonly parent: FakeChannel;
  readonly type: number;
  name: string;
  archived = false;
  readonly log: FakeMessage[] = [];
  readonly people = new Set<string>();
  /** Set to make the next posts fail. */
  failing: Error | undefined;
  typed = 0;

  constructor(parent: FakeChannel, name: string, type: number) {
    this.parent = parent;
    this.name = name;
    this.type = type;
    parent.guild.client.register(this);
  }

  get guild(): FakeGuild { return this.parent.guild; }
  get guildId(): string { return this.guild.id; }
  isDMBased() { return false; }
  isTextBased() { return true; }
  isSendable() { return true; }
  isThread() { return true; }
  permissionsFor(who: string | { everyone: true }) { return { has: (what: string) => what !== 'ManageThreads' && this.parent.permissionsFor(who).has() }; }
  async setArchived(value: boolean) { this.archived = value; }
  async setName(name: string) { this.name = name; }
  async sendTyping() { this.typed++; }

  members = {
    add: async (user: string) => void this.people.add(user),
    fetch: async ({ member }: { member: string }) => {
      if (!this.people.has(member)) throw new Error('Unknown Member');
      return { id: member };
    },
  };

  async send(payload: Payload): Promise<FakeMessage> {
    if (this.failing) throw this.failing;
    const message = new FakeMessage(this, 'bot', payload);
    this.log.push(message);
    return message;
  }

  messages = {
    fetch: async (query: string | { after?: string; before?: string; limit?: number }): Promise<any> => {
      if (typeof query === 'string') {
        const found = this.log.find((m) => m.id === query);
        if (!found) throw new Error('Unknown Message');
        return found;
      }
      const { after = '0', before = '9'.repeat(20), limit = 50 } = query;
      const found = this.log.filter((m) => BigInt(m.id) > BigInt(after) && BigInt(m.id) < BigInt(before));
      return new Collection(found.slice(-limit).map((m) => [m.id, m]));
    },
  };

  /** The text of everything the relay posted here. */
  get text(): string { return this.log.filter((m) => m.author.bot).map((m) => m.content).join('\n---\n'); }

  find(what: RegExp): FakeMessage | undefined { return this.log.findLast((m) => m.author.bot && what.test(m.content)); }

  /** A person writes a message. */
  from(user: string, content: string, reply?: FakeMessage): Message<true> {
    const message = new FakeMessage(this, user, { content });
    this.log.push(message);
    return Object.assign(message, {
      guild: this.guild, guildId: this.guildId, inGuild: () => true,
      mentions: { users: new Set(content.includes('<@bot>') ? ['bot'] : []) },
      reference: reply && { messageId: reply.id },
      reply: (payload: Payload) => this.send(payload),
    }) as unknown as Message<true>;
  }
}

export class FakeGuild {
  readonly id = snowflake();
  readonly client: FakeClient;
  readonly name: string;
  readonly roles = { everyone: { everyone: true as const } };
  readonly members = { me: undefined, fetch: async ({ user }: { user: string }) => ({ id: user }) };
  readonly channels = { cache: new Collection<string, FakeChannel>() };

  constructor(client: FakeClient, name: string) {
    this.client = client;
    this.name = name;
    client.guilds.cache.set(this.id, this);
  }
}

export class FakeClient {
  readonly user = { id: 'bot', username: 'relay' };
  readonly guilds = { cache: new Collection<string, FakeGuild>() };
  readonly channels = {
    cache: new Collection<string, FakeChannel | FakeThread>(),
    fetch: async (id: string) => this.channels.cache.get(id) ?? null,
  };

  register(channel: FakeChannel | FakeThread): void {
    this.channels.cache.set(channel.id, channel);
    if (channel instanceof FakeChannel) channel.guild.channels.cache.set(channel.id, channel);
  }

  get real(): Client { return this as unknown as Client; }
}

export interface Asked {
  interaction: Interaction;
  /** What the person saw as an answer, latest last. */
  replies: string[];
  payloads: any[];
}

type Extra = { command?: string; options?: Record<string, string | boolean | number>; subcommand?: string; button?: string; on?: FakeMessage; pick?: string[]; written?: string; target?: FakeMessage; focused?: string };

/** One use of a command, a button, a menu or a form. */
export function interaction(where: FakeChannel | FakeThread, user: string, o: Extra): Asked {
  const replies: string[] = [];
  const payloads: any[] = [];
  const say = async (payload: any) => {
    const body = typeof payload === 'string' ? { content: payload } : payload;
    payloads.push(body);
    replies.push(body.content ?? '');
    return new FakeMessage(where as FakeThread, 'bot', {});
  };
  const get = (name: string) => o.options?.[name] ?? null;
  const self = {
    id: snowflake(), user: { id: user }, guildId: where.guildId, channelId: where.id, channel: where,
    commandName: o.command, customId: o.button, message: o.on, values: o.pick, targetId: o.target?.id, targetMessage: o.target,
    deferred: false, replied: false,
    inGuild: () => true, isRepliable: () => true,
    isAutocomplete: () => o.focused !== undefined,
    isChatInputCommand: () => !!o.command && !o.target && o.focused === undefined,
    isMessageContextMenuCommand: () => !!o.target,
    isButton: () => !!o.button && !o.pick && o.written === undefined,
    isStringSelectMenu: () => !!o.pick,
    isModalSubmit: () => o.written !== undefined,
    options: { getString: get, getBoolean: get, getInteger: get, getAttachment: get, getSubcommand: () => o.subcommand, getFocused: () => ({ name: o.focused, value: o.options?.[o.focused!] ?? '' }) },
    fields: { getTextInputValue: () => o.written },
    deferReply: async (opts?: any) => { self.deferred = true; if (opts) payloads.push({ deferred: true, ...opts }); },
    deferUpdate: async () => { self.deferred = true; },
    reply: (payload: any) => { self.replied = true; return say(payload); },
    editReply: async (payload: any) => {
      const body = typeof payload === 'string' ? { content: payload } : payload;
      if (o.button && o.on) await o.on.edit(body);
      return say(body);
    },
    followUp: say,
    update: async (payload: Payload) => { self.replied = true; payloads.push(payload); await o.on?.edit(payload); },
    showModal: async (modal: { toJSON(): any }) => { payloads.push(modal.toJSON()); },
    respond: async (choices: any[]) => { payloads.push(...choices); },
  };
  return { interaction: self as unknown as Interaction, replies, payloads };
}
