import { mkdir, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  ThreadAutoArchiveDuration,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Guild,
  type Interaction,
  type Message,
  type ThreadChannel,
} from 'discord.js';
import { UserError } from '../agent-session.ts';
import { adapterFor, adapters } from '../agents/index.ts';
import type { Config } from '../config.ts';
import { findMenu } from '../screen.ts';
import { Store, type RoomRecord } from '../store.ts';
import { commandDefinitions } from './commands.ts';
import { completePath, viewPath, withinRoots } from './files.ts';
import { CONTROL_KEYS, parseButtonId, terminalPanel } from './panels.ts';
import { Poster } from './poster.ts';
import { Room, type RelayContext } from './room.ts';
import { HANDLE, parseAddressee, stripBotMention, uniqueHandle } from './routing.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const EPHEMERAL = MessageFlags.Ephemeral;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

const expandHome = (p: string) => (p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p);

export class Relay {
  readonly client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [] },
  });
  readonly rooms = new Map<string, Room>();
  private readonly config: Config;
  private readonly store: Store;
  private readonly ctx: RelayContext;

  constructor(config: Config) {
    this.config = config;
    this.store = new Store(join(config.dataDir, 'state.json'));
    this.ctx = {
      client: this.client,
      config,
      poster: new Poster(this.client, config.agentIdentities),
      store: this.store,
      log: (message) => console.log(new Date().toISOString(), message),
      claimedTranscripts: () =>
        new Set([...this.rooms.values()].flatMap((r) => r.record.agents.map((a) => a.transcript).filter((t): t is string => !!t))),
    };
  }

  async start(): Promise<void> {
    await this.store.load();
    for (const record of Object.values(this.store.data.rooms)) {
      const room = new Room(record, this.ctx);
      this.rooms.set(record.channelId, room);
      room.restore();
    }
    this.client.once(Events.ClientReady, async (client) => {
      this.ctx.log(`Logged in as ${client.user.tag}; ${this.rooms.size} room(s) restored`);
      for (const guild of client.guilds.cache.values()) await this.registerCommands(guild);
    });
    this.client.on(Events.GuildCreate, (guild) => void this.registerCommands(guild));
    this.client.on(Events.MessageCreate, (m) => void this.onMessage(m).catch((e) => this.ctx.log(`message: ${e.message}`)));
    this.client.on(Events.InteractionCreate, (i) => void this.onInteraction(i));
    await this.client.login(this.config.token);
  }

  /** Stop polling and disconnect. Agents keep running in tmux. */
  async stop(): Promise<void> {
    for (const room of this.rooms.values()) for (const s of room.sessions.values()) s.stopWatching();
    await this.store.save();
    await this.client.destroy();
  }

  private servesGuild(id: string | null): boolean {
    return !!id && (this.config.guilds.length === 0 || this.config.guilds.includes(id));
  }

  /** Whitelisted by user id, or a member of an allowed guild (we only see members of guilds we act in). */
  private allowed(userId: string, guildId: string | null): boolean {
    return this.config.allowedUsers.includes(userId) || (!!guildId && this.config.allowedGuilds.includes(guildId));
  }

  private async registerCommands(guild: Guild): Promise<void> {
    if (!this.servesGuild(guild.id)) return;
    try {
      await guild.commands.set(commandDefinitions(Object.keys(adapters)));
    } catch (error) {
      this.ctx.log(`Could not register commands in ${guild.name}: ${(error as Error).message}`);
    }
  }

  // ---- chat messages -----------------------------------------------------------

  private async onMessage(m: Message): Promise<void> {
    if (m.author.bot || m.webhookId || !m.inGuild() || !this.servesGuild(m.guildId)) return;
    if (!this.allowed(m.author.id, m.guildId)) return;
    const room = this.rooms.get(m.channelId);
    const me = this.client.user!.id;
    const botRole = m.guild.members.me?.roles.botRole?.id;
    const stripped = stripBotMention(m.content, me, botRole ? [botRole] : []);
    if (!room) {
      if (stripped.mentioned || m.mentions.users.has(me)) await this.hintNoAgent(m);
      return;
    }

    const replyTo = m.reference?.messageId ? room.record.authorship[m.reference.messageId] : undefined;
    const addressed = stripped.mentioned || m.mentions.users.has(me) || replyTo !== undefined;
    if (this.config.requireMention && !addressed) return;

    const { handle, text } = parseAddressee(stripped.text, room.handles);
    const files = await this.download(m, room);
    if (!text && files.length === 0) return;
    const prompt = [text || 'See the attached file(s).', ...(files.length ? ['', 'Attached files:', ...files.map((f) => `- ${f}`)] : [])].join('\n');

    room.record.agentTurns = 0; // a human spoke: agent hand-offs may continue
    room.lastSpeaker = m.author.id;
    // A slash command for the agent (e.g. /compact) may not start a turn, so it is not tracked.
    const track = text.startsWith('/') ? undefined : m;
    const targets = handle === 'all' ? room.handles.filter((h) => room.sessions.get(h)?.record.status === 'running') : [handle || replyTo || room.record.defaultHandle];
    const failures: string[] = [];
    for (const target of targets) {
      try {
        await room.deliver(target, prompt, track);
      } catch (error) {
        failures.push(error instanceof UserError ? error.message : `@${target}: ${(error as Error).message}`);
      }
    }
    if (failures.length) await m.reply({ content: `⚠️ ${failures.join('\n')}`, allowedMentions: { repliedUser: false } });
    else if (!track) await m.react('✅').catch(() => {});
  }

  private readonly lastHint = new Map<string, number>();

  /** Someone mentioned the bot where no agent lives: explain how to start one (at most every 30 s per channel). */
  private async hintNoAgent(m: Message<true>): Promise<void> {
    if (Date.now() - (this.lastHint.get(m.channelId) ?? 0) < 30_000) return;
    this.lastHint.set(m.channelId, Date.now());
    const root = this.config.workspaceRoots[0] ?? '/path/to/project';
    const content = m.channel.isThread()
      ? `There is no agent in this thread. Run \`/new dir:${root}/…\` here to start one in it.`
      : `There is no agent in this channel. Run \`/new dir:${root}/…\` to start one; it opens a thread, and you talk to the agent by mentioning me there.`;
    await m.reply({ content, allowedMentions: { repliedUser: false } }).catch(() => {});
  }

  /** Save a message's attachments locally so the agent can read them. */
  private async download(m: Message, room: Room): Promise<string[]> {
    if (m.attachments.size === 0) return [];
    const dir = join(this.config.dataDir, 'inbox', room.id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const saved: string[] = [];
    for (const attachment of m.attachments.values()) {
      if (attachment.size > MAX_ATTACHMENT_BYTES) continue;
      const response = await fetch(attachment.url);
      if (!response.ok) continue;
      const path = join(dir, `${m.id}-${basename(attachment.name).replace(/[^\w.-]+/g, '_')}`);
      await writeFile(path, Buffer.from(await response.arrayBuffer()), { mode: 0o600 });
      saved.push(path);
    }
    return saved;
  }

  // ---- interactions ------------------------------------------------------------

  private async onInteraction(i: Interaction): Promise<void> {
    if (!this.servesGuild(i.guildId)) return;
    try {
      if (i.isAutocomplete()) return await this.autocomplete(i);
      if (!this.allowed(i.user.id, i.guildId)) {
        if (i.isRepliable()) await i.reply({ content: 'You are not allowed to control agents here.', flags: EPHEMERAL });
        return;
      }
      if (i.isChatInputCommand()) return await this.command(i);
      if (i.isButton()) return await this.button(i);
    } catch (error) {
      const message = error instanceof UserError ? error.message : `Error: ${(error as Error).message}`;
      if (!(error instanceof UserError)) this.ctx.log(`interaction: ${(error as Error).stack}`);
      if (!i.isRepliable()) return;
      const reply = { content: `⚠️ ${message}`.slice(0, 2000) };
      await (i.deferred || i.replied ? i.followUp({ ...reply, flags: EPHEMERAL }) : i.reply({ ...reply, flags: EPHEMERAL })).catch(() => {});
    }
  }

  private roomFor(i: { channelId: string | null }): Room {
    const room = i.channelId ? this.rooms.get(i.channelId) : undefined;
    if (!room) throw new UserError('This channel has no agents. Use /new in a text channel to start one.');
    return room;
  }

  private async command(i: ChatInputCommandInteraction): Promise<void> {
    const opt = (name: string) => i.options.getString(name)?.trim() || undefined;
    switch (i.commandName) {
      case 'new':
        return this.cmdNew(i, opt);
      case 'add': {
        const room = this.roomFor(i);
        await i.deferReply();
        const spec = await this.agentSpec(opt, room);
        const session = await room.addAgent(spec);
        await i.editReply(this.startedMessage(session.record.handle, spec.cwd, session.record.tmux, spec.kind, spec.model, spec.mode));
        void room.afterStart(session);
        return;
      }
      case 'status':
        return void (await i.reply({ content: this.status(i.channelId, i.guildId), flags: EPHEMERAL }));
      case 'screen': {
        const room = this.roomFor(i);
        const session = room.session(opt('to'));
        const screen = await session.screen();
        const panel = terminalPanel({ channelId: room.id, handle: session.record.handle, screen, menu: findMenu(screen), title: `🖥️ **@${session.record.handle}**` });
        return void (await i.reply({ content: panel.content, components: panel.components, flags: EPHEMERAL }));
      }
      case 'keys': {
        const session = this.roomFor(i).session(opt('to'));
        const keys = opt('keys')!.split(/\s+/);
        await session.keys(...keys);
        return void (await i.reply({ content: `Sent \`${keys.join(' ')}\` to @${session.record.handle}.`, flags: EPHEMERAL }));
      }
      case 'interrupt': {
        const session = this.roomFor(i).session(opt('to'));
        await session.keys('Escape');
        return void (await i.reply({ content: `Interrupted @${session.record.handle}.`, flags: EPHEMERAL }));
      }
      case 'restart': {
        const room = this.roomFor(i);
        const handle = room.session(opt('to')).record.handle;
        await i.deferReply({ flags: EPHEMERAL });
        await room.restart(handle);
        return void (await i.editReply(`Restarting @${handle}…`));
      }
      case 'kill': {
        const session = this.roomFor(i).session(opt('to'));
        await session.kill();
        return void (await i.reply({ content: `Stopped @${session.record.handle}.`, flags: EPHEMERAL }));
      }
      case 'default': {
        const room = this.roomFor(i);
        const handle = room.session(opt('to')).record.handle;
        room.record.defaultHandle = handle;
        await this.store.save();
        return void (await i.reply(`Messages that name no agent now go to **@${handle}**.`));
      }
      case 'file':
        return this.cmdFile(i, opt('path')!, i.options.getBoolean('private') ?? false);
      case 'close': {
        const room = this.roomFor(i);
        await i.reply('Closing: stopping every agent in this thread.');
        await room.close();
        this.rooms.delete(room.id);
        delete this.store.data.rooms[room.id];
        await this.store.save();
        const channel = await this.client.channels.fetch(room.id);
        if (channel?.isThread()) await channel.setArchived(true).catch(() => {});
        return;
      }
    }
  }

  private async cmdNew(i: ChatInputCommandInteraction, opt: (name: string) => string | undefined): Promise<void> {
    if (this.rooms.has(i.channelId)) throw new UserError('This thread already has agents. Use /add to add another.');
    const channel = i.channel;
    if (!channel || !i.inGuild()) throw new UserError('Use /new in a server channel.');
    await i.deferReply();
    const spec = await this.agentSpec(opt);
    const title = (opt('name') ?? `${spec.kind} · ${basename(spec.cwd) || spec.cwd}`).slice(0, 90);

    let thread: ThreadChannel;
    if (channel.isThread()) thread = channel;
    else if (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement) {
      thread = await channel.threads.create({ name: title, autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek });
    } else {
      throw new UserError('Use /new in a text channel or a thread.');
    }
    await thread.members.add(i.user.id).catch(() => {});

    const record: RoomRecord = { channelId: thread.id, guildId: i.guildId, title, agents: [], defaultHandle: spec.handle, agentTurns: 0, authorship: {} };
    const room = new Room(record, this.ctx);
    this.rooms.set(thread.id, room);
    this.store.data.rooms[thread.id] = record;
    try {
      const session = await room.addAgent(spec);
      const started = this.startedMessage(spec.handle, spec.cwd, session.record.tmux, spec.kind, spec.model, spec.mode);
      await room.notice(`${started}\nMention me to talk to it; start with \`name:\` to pick an agent once there are several.`);
      await i.editReply(thread.id === i.channelId ? started : `Started **@${spec.handle}** in <#${thread.id}>.`);
      void room.afterStart(session, opt('prompt'));
    } catch (error) {
      this.rooms.delete(thread.id);
      delete this.store.data.rooms[thread.id];
      await this.store.save();
      throw error;
    }
  }

  /** Rooms of one server. Servers are isolated: nothing about one is visible from another. */
  private roomsIn(guildId: string | null): Room[] {
    return [...this.rooms.values()].filter((r) => r.record.guildId === guildId);
  }

  /** Directory that relative /file paths start from: the thread's agent, else the first workspace root. */
  private fileBase(channelId: string | null): string {
    const room = channelId ? this.rooms.get(channelId) : undefined;
    return room?.session().record.cwd ?? resolve(expandHome(this.config.workspaceRoots[0] ?? homedir()));
  }

  /** /file may read inside workspace roots and agent directories, never the relay's own data (token!). */
  private fileRoots(guildId: string | null): { roots: string[]; denied: string[] } {
    const cwds = this.roomsIn(guildId).flatMap((r) => r.record.agents.map((a) => a.cwd));
    return { roots: [...this.config.workspaceRoots.map((r) => resolve(expandHome(r))), ...cwds], denied: [this.config.dataDir] };
  }

  private async cmdFile(i: ChatInputCommandInteraction, typed: string, ephemeral: boolean): Promise<void> {
    const base = this.fileBase(i.channelId);
    const expanded = expandHome(typed);
    const path = await realpath(isAbsolute(expanded) ? expanded : join(base, expanded)).catch(() => null);
    if (!path) throw new UserError(`\`${typed}\` does not exist.`);
    const { roots, denied } = this.fileRoots(i.guildId);
    if (!(await withinRoots(path, roots, denied))) {
      throw new UserError(`\`${path}\` is outside the directories /file may show: ${roots.map((r) => `\`${r}\``).join(', ')}`);
    }
    await i.deferReply(ephemeral ? { flags: EPHEMERAL } : {});
    let messages;
    try {
      const allowed = (p: string) => withinRoots(p, roots, denied);
      messages = await viewPath(path, { maxUploadBytes: this.config.maxUploadBytes, maxParts: this.config.maxReplyParts, base, allowed });
    } catch (error) {
      throw new UserError((error as Error).message);
    }
    const [first, ...rest] = messages;
    await i.editReply({ content: first?.content || undefined, files: first?.files ?? [] });
    for (const m of rest) await i.followUp({ content: m.content || undefined, files: m.files, ...(ephemeral ? { flags: EPHEMERAL } : {}) });
  }

  /** Validate the options shared by /new and /add. */
  private async agentSpec(opt: (name: string) => string | undefined, room?: Room) {
    const kind = opt('agent') ?? room?.session().record.kind ?? this.config.defaultAgent;
    const adapter = adapterFor(kind);
    const dirOption = opt('dir') ?? room?.session().record.cwd;
    if (!dirOption) throw new UserError('Pass `dir`.');
    if (!isAbsolute(expandHome(dirOption))) throw new UserError('`dir` must be an absolute path (or start with ~).');
    const cwd = resolve(expandHome(dirOption));
    const info = await stat(cwd).catch(() => null);
    if (info && !info.isDirectory()) throw new UserError(`\`${cwd}\` is not a directory.`);
    if (!info) {
      // Create missing directories only inside a workspace root, to keep typos contained.
      const roots = this.config.workspaceRoots.map((r) => resolve(expandHome(r)));
      if (!roots.some((root) => cwd.startsWith(root.replace(/\/?$/, '/')))) {
        throw new UserError(`\`${cwd}\` does not exist. Directories are created automatically only under: ${roots.map((r) => `\`${r}\``).join(', ')}`);
      }
      await mkdir(cwd, { recursive: true });
    }
    const mode = opt('mode');
    if (mode && !adapter.modes.includes(mode)) throw new UserError(`Unknown mode for ${kind}. Choose one of: ${adapter.modes.join(', ')}`);
    const name = opt('name');
    if (name && !HANDLE.test(name)) throw new UserError('`name` may use letters, digits, - and _ (max 32).');
    const handle = uniqueHandle(name ?? kind, [...(room?.handles ?? []), 'all']);
    return { kind, handle, cwd, model: opt('model'), mode, resume: opt('resume') };
  }

  private startedMessage(handle: string, cwd: string, tmux: string, kind: string, model?: string, mode?: string): string {
    const details = [kind, model, mode].filter(Boolean).join(' · ');
    return `🚀 **@${handle}** (${details}) in \`${cwd}\`\n-# Watch locally: \`tmux attach -t ${tmux}\``;
  }

  private status(channelId: string, guildId: string | null): string {
    const room = this.rooms.get(channelId);
    if (!room) {
      const rooms = this.roomsIn(guildId);
      if (rooms.length === 0) return 'No agent threads in this server yet. Use /new.';
      return rooms
        .map((r) => `<#${r.id}> — ${r.record.agents.map((a) => `@${a.handle}${a.status === 'running' ? '' : ' (exited)'}`).join(', ')}`)
        .join('\n');
    }
    return room.record.agents
      .map((a) => {
        const s = room.sessions.get(a.handle)!;
        const state = a.status === 'exited' ? '⏹️ exited' : s.busy ? '⏳ working' : '💤 idle';
        const star = a.handle === room.record.defaultHandle ? ' ★' : '';
        return `**@${a.handle}**${star} · ${a.kind} · ${state}\n-# \`${a.cwd}\` · \`tmux attach -t ${a.tmux}\`${a.sessionId ? ` · session \`${a.sessionId}\`` : ''}`;
      })
      .join('\n');
  }

  private async button(i: ButtonInteraction): Promise<void> {
    const parsed = parseButtonId(i.customId);
    if (!parsed) return;
    const room = this.rooms.get(parsed.channelId);
    // The id names a room; never act on one that belongs to a different server.
    if (!room || room.record.guildId !== i.guildId) throw new UserError('This thread no longer has agents.');
    const session = room.session(parsed.handle);

    if (parsed.action === 'restart') {
      await i.update({ components: [] });
      await room.restart(parsed.handle);
      return;
    }
    await i.deferUpdate();
    if (parsed.action === 'key') {
      const named = CONTROL_KEYS[parsed.arg];
      if (!named) {
        // A menu option: only press it if that menu is still open.
        const menu = findMenu(await session.screen());
        if (!menu?.some((o) => o.key === parsed.arg)) {
          await i.followUp({ content: 'That menu is no longer open; the view below is current.', flags: EPHEMERAL });
        } else {
          await session.keys(parsed.arg);
        }
      } else {
        await session.keys(named.key);
      }
      await sleep(900);
    }
    const screen = await session.screen();
    const title = `🖥️ **@${parsed.handle}**${parsed.action === 'key' ? ` · pressed ${CONTROL_KEYS[parsed.arg]?.label ?? parsed.arg} (<@${i.user.id}>)` : ''}`;
    const panel = terminalPanel({ channelId: room.id, handle: parsed.handle, screen, menu: findMenu(screen), title });
    await i.editReply({ content: panel.content, components: panel.components, allowedMentions: { parse: [] } });
  }

  // ---- autocomplete ------------------------------------------------------------

  private async autocomplete(i: AutocompleteInteraction): Promise<void> {
    if (!this.allowed(i.user.id, i.guildId)) return i.respond([]);
    const focused = i.options.getFocused(true);
    const value = String(focused.value);
    const room = this.rooms.get(i.channelId);
    let choices: { name: string; value: string }[] = [];
    if (focused.name === 'dir') {
      choices = await this.completeDir(value, i.guildId);
    } else if (focused.name === 'to') {
      choices = (room?.handles ?? []).filter((h) => h.startsWith(value.toLowerCase())).map((h) => ({ name: '@' + h, value: h }));
    } else if (focused.name === 'mode') {
      const kind = i.options.getString('agent') ?? room?.session().record.kind ?? this.config.defaultAgent;
      choices = (adapters[kind]?.modes ?? []).filter((m) => m.startsWith(value)).map((m) => ({ name: m, value: m }));
    } else if (focused.name === 'path') {
      const base = this.fileBase(i.channelId);
      const { roots, denied } = this.fileRoots(i.guildId);
      const inside = (p: string) => roots.some((r) => (p + '/').startsWith(r.replace(/\/?$/, '/'))) && !denied.some((d) => (p + '/').startsWith(d + '/'));
      choices = (await completePath(value, base))
        .filter(inside)
        .map((p) => {
          const shown = p.startsWith(base + '/') ? p.slice(base.length + 1) : p;
          return { name: shown.length > 100 ? '…' + shown.slice(-99) : shown, value: p.slice(0, 100) };
        });
    } else if (focused.name === 'model') {
      const kind = i.options.getString('agent') ?? room?.session().record.kind ?? this.config.defaultAgent;
      const models = (await adapters[kind]?.models?.()) ?? [];
      const typed = value.trim();
      choices = models
        .filter((m) => !typed || m.value.includes(typed) || m.label.toLowerCase().includes(typed.toLowerCase()))
        .map((m) => ({ name: m.label.slice(0, 100), value: m.value }));
      // Any model name works; offer exactly what was typed when it is not in the list.
      if (typed && !models.some((m) => m.value === typed)) choices.push({ name: typed, value: typed });
    } else if (focused.name === 'resume') {
      const kind = i.options.getString('agent') ?? room?.session().record.kind ?? this.config.defaultAgent;
      const dir = i.options.getString('dir') ?? room?.session().record.cwd;
      const sessions = dir ? ((await adapters[kind]?.listSessions?.(resolve(expandHome(dir)))) ?? []) : [];
      choices = sessions
        .filter((s) => !value || s.label.toLowerCase().includes(value.toLowerCase()) || s.id.startsWith(value))
        .map((s) => ({ name: `${ago(s.mtime)} · ${s.label}`.slice(0, 100), value: s.id }));
    }
    await i.respond(choices.slice(0, 25));
  }

  /** Directory completion: recent agent dirs and roots, then path-prefix completion. */
  private async completeDir(value: string, guildId: string | null): Promise<{ name: string; value: string }[]> {
    if (!value.includes('/')) {
      const recent = this.roomsIn(guildId).flatMap((r) => r.record.agents.map((a) => a.cwd));
      return [...new Set([...recent, ...this.config.workspaceRoots])]
        .filter((d) => !value || d.toLowerCase().includes(value.toLowerCase()))
        .map((d) => ({ name: d, value: d }));
    }
    const path = expandHome(value);
    const parent = path.endsWith('/') ? path : dirname(path);
    const prefix = path.endsWith('/') ? '' : basename(path);
    const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
    const dirs = entries
      .filter((e) => e.isDirectory() && e.name.startsWith(prefix) && (prefix.startsWith('.') || !e.name.startsWith('.')))
      .map((e) => join(parent, e.name))
      .sort();
    const choices = [...(prefix ? [] : [parent.replace(/\/$/, '') || '/']), ...dirs].map((d) => ({ name: d.slice(-100), value: d.slice(0, 100) }));
    const roots = this.config.workspaceRoots.map((r) => resolve(expandHome(r)).replace(/\/?$/, '/'));
    if (prefix && !dirs.includes(path) && roots.some((root) => path.startsWith(root))) {
      choices.unshift({ name: `${path} (new)`.slice(-100), value: path.slice(0, 100) });
    }
    return choices;
  }
}

function ago(ms: number): string {
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / 1440)}d ago`;
}
