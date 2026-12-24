import { mkdir, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  ThreadAutoArchiveDuration,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Guild,
  type GuildTextBasedChannel,
  type Interaction,
  type Message,
  type MessageContextMenuCommandInteraction,
  type PartialMessage,
  type ThreadChannel,
} from 'discord.js';
import { UserError } from '../agent-session.ts';
import { canContinue, childMode, modeLabel, nativeMode, profiles } from '../profiles.ts';
import { adapterFor, adapters } from '../agents/index.ts';
import { HOT_SETTINGS, loadConfig, type Config } from '../config.ts';
import { unwatchFile, watchFile } from 'node:fs';
import type { ControlEntry, DirectoryEntry, OutboxEntry } from '../mcp/server.ts';
import { subagentDuration, SubagentManager } from '../subagents.ts';
import { formatReadableMessages, parseMcpSelection } from '../mcp/reader.ts';
import { agentMessage } from '../instructions.ts';
import { localSessions } from '../backends/claude/registry.ts';
import { createBackends, INHERITED_IDENTITY } from '../backends/index.ts';
import { Tmux } from '../host/tmux.ts';
import type { Profile } from '../core/backend.ts';
import { convert, gone, losses, obstacle } from './move.ts';
import { Service } from './service.ts';
import { hasAgySession, localAgySessions } from '../backends/agy/registry.ts';
import { findMenu } from '../screen.ts';
import { Store, type RoomAvatar } from '../store.ts';
import * as tmux from '../tmux.ts';
import { commandDefinitions, FORK_HERE } from './commands.ts';
import { completePath, viewPath, withinRoots } from './files.ts';
import { buttonId, CONTROL_KEYS, parseButtonId, terminalPanel } from './panels.ts';
import { renderReply } from '../format/render.ts';
import { countSteps, paginateActivity, stepLabel } from '../format/activity.ts';
import { parseContext, renderContext } from '../format/context.ts';
import { helpCard, isHelpTopic, type HelpTopic } from './help.ts';
import { Poster } from './poster.ts';
import { Room, type RelayContext } from './room.ts';
import { accessLevel, canAgentSeeInGuild, forAgent, NAME, promptDenial, stripBotMention, uniqueName, type ChannelScope } from './routing.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const EPHEMERAL = MessageFlags.Ephemeral;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** How often agent directories are refreshed and inboxes retried. */
const HOUSEKEEPING_MS = 2000;

const expandHome = (p: string) => (p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p);

export class Relay {
  readonly client = new Client({
    // Never replay a POST after an ambiguous network error or 5xx. Discord
    // rate limits are handled separately by the REST queue.
    rest: { retries: 0 },
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMessageReactions],
    // Deletes of messages not in the cache (e.g. sent before a restart) still arrive, so a queued message can be recalled.
    partials: [Partials.Message, Partials.Reaction, Partials.User],
    allowedMentions: { parse: [] },
  });
  /** Rooms by thread id. */
  readonly rooms = new Map<string, Room>();
  private readonly config: Config;
  private readonly store: Store;
  private readonly subagents: SubagentManager;
  private readonly ctx: RelayContext;
  private housekeeping: NodeJS.Timeout | undefined;
  private directoryRefresh = Promise.resolve();
  private readonly legacyDirectories = new Map<string, string[]>();
  private readonly directories = new Map<string, string>();
  private readonly lastHint = new Map<string, number>();
  /** Threads of the rewritten relay. Everything about them happens there. */
  private readonly rewritten: Service;
  private readonly tmux: Tmux;

  constructor(config: Config) {
    this.config = config;
    this.store = new Store(join(config.dataDir, 'state.json'));
    this.subagents = new SubagentManager({
      dataDir: config.dataDir,
      command: (kind) => config.agents[kind]?.command ?? kind,
      args: (kind) => config.agents[kind]?.args ?? [],
      canRun: (sub) => canContinue(this.ctx.agentRoom(sub.owner)?.record.agent, sub),
      limits: () => ({ running: config.maxSubagents, minutes: config.subagentMinutes }),
      resumed: (sub) => void this.ctx.agentRoom(sub.owner)?.subagentStarted(sub),
      finished: async (sub, output) => {
        // No room: its thread was closed meanwhile, so nobody is waiting.
        await this.ctx.agentRoom(sub.owner)?.subagentFinished(sub, output);
      },
      log: (message) => this.ctx.log(message),
    });
    this.tmux = new Tmux({ drop: INHERITED_IDENTITY, size: config.terminal });
    this.rewritten = new Service({
      client: this.client,
      config,
      settings: this.store,
      tmux: this.tmux,
      backends: createBackends(this.tmux, config.agents),
      neighbours: {
        names: (guildId) => this.takenNames(guildId),
        running: (guildId) => this.roomsIn(guildId).filter((r) => r.record.agent.status === 'running').length,
      },
      log: (message) => this.ctx.log(message),
    });
    this.ctx = {
      client: this.client,
      config,
      poster: new Poster(this.client, config.agentIdentities),
      store: this.store,
      subagents: this.subagents,
      log: (message) => console.log(new Date().toISOString(), message),
      claimedTranscripts: (except) => new Set([...this.rooms.values()].filter(r => r.record.agent.id !== except).map((r) => r.record.agent.transcript).filter((t): t is string => !!t)),
      // Stable across startup cache misses and Discord permission changes.
      directoryFile: (guildId, channelId) => join(config.dataDir, 'directory', channelId ? `room-${guildId}-${channelId}.json` : `${guildId}.json`),
      routeAgentMessage: (from, entry, sourceUrl) => this.routeAgentMessage(from, entry, sourceUrl),
      isAgent: (guildId, name) => this.roomsIn(guildId).some((r) => r.name.toLowerCase() === name.toLowerCase()),
      maySubmit: (room, member, text, queued) => {
        if (!this.allowed(member, room.record.guildId) || promptDenial(text, this.canManage(room, member), room.record.agent.kind)) return false;
        if (!queued || this.isOwner(member)) return true;
        return this.canPostToRoom(room, member);
      },
      spawnAgent: (from, request, member, attended) => this.spawnAgent(from, request, member, attended),
      spawnedAgent: (from, name) =>
        this.roomsIn(from.record.guildId).find((r) => r.record.spawnedBy?.id === from.record.agent.id && r.name.toLowerCase() === name.toLowerCase()),
      canReach: (from, target) => this.canAgentReach(from, target),
      agentRoom: (id) => [...this.rooms.values()].find((r) => r.record.agent.id === id),
      listReadableSessions: (from) => this.listReadableSessions(from),
      readPublicSession: (from, target, limit, before) => this.readPublicSession(from, target, limit, before),
    };
  }

  async start(): Promise<void> {
    await this.store.load();
    await this.subagents.load();
    await this.rewritten.load();
    // Already running CLIs retain their old shared directory until restarted.
    const dir = join(this.config.dataDir, 'directory');
    const files = await readdir(dir).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
      return [];
    });
    for (const name of files) {
      const guild = name.match(/^(\d+)(?:-\d+)?\.json$/)?.[1];
      if (guild) this.legacyDirectories.set(guild, [...(this.legacyDirectories.get(guild) ?? []), join(dir, name)]);
    }
    await this.store.save(); // persist migrations
    // A move that was cut short: the new code has the agent already.
    for (const { channel } of this.rewritten.threads.all.map((t) => t.record)) delete this.store.data.rooms[channel];
    for (const record of Object.values(this.store.data.rooms)) {
      const room = new Room(record, this.ctx);
      room.session.prepareRestore();
      this.rooms.set(record.channelId, room);
    }
    await this.refreshDirectories();
    this.client.once(Events.ClientReady, async (client) => {
      for (const room of this.rooms.values()) room.restore();
      this.subagents.watch();
      await this.rewritten.start();
      this.ctx.log(`Logged in as ${client.user.tag}; ${this.rooms.size} agent(s) of the old relay and ${this.rewritten.count} of the new one restored`);
      for (const guild of client.guilds.cache.values()) await this.registerCommands(guild);
    });
    this.client.on(Events.GuildCreate, (guild) => void this.registerCommands(guild));
    this.client.on(Events.MessageDelete, (m) => void this.rewritten.onDelete(m).catch((e) => this.ctx.log(`recall: ${e.message}`)));
    this.client.on(Events.MessageDelete, (m) => void this.rooms.get(m.channelId)?.recall(m.id).catch((e) => this.ctx.log(`recall: ${e.message}`)));
    this.client.on(Events.MessageReactionAdd, (reaction, user) => { if (!user.bot) void this.rewritten.onReaction(reaction, user.id).catch((e) => this.ctx.log(`reaction: ${e.message}`)); });
    this.client.on(Events.MessageReactionAdd, (reaction, user) => void this.onReaction(reaction.message, reaction.emoji.name, user.id, user.bot).catch((e) => this.ctx.log(`reaction: ${e.message}`)));
    this.client.on(Events.MessageCreate, (m) => void this.onMessage(m).catch((e) => this.ctx.log(`message: ${e.message}`)));
    this.client.on(Events.InteractionCreate, (i) => void this.onInteraction(i));
    const refresh = () => void this.housekeep().catch(e => this.ctx.log(`Directory refresh failed: ${e.message}`));
    this.client.once(Events.ClientReady, () => {
      refresh();
      this.housekeeping = setInterval(refresh, HOUSEKEEPING_MS);
    });
    this.watchConfig();
    await this.client.login(this.config.token);
  }

  private get configFile(): string {
    return join(this.config.dataDir, 'config.json');
  }

  /**
   * Apply edits to config.json without a restart, for the settings read at use
   * time (HOT_SETTINGS). Others (token, agents, terminal…) need a restart.
   */
  private watchConfig(): void {
    watchFile(this.configFile, { interval: 2000 }, async (now, before) => {
      if (now.mtimeMs === before.mtimeMs) return;
      try {
        const fresh = await loadConfig(this.config.dataDir);
        const changed = HOT_SETTINGS.filter((k) => JSON.stringify(fresh[k]) !== JSON.stringify(this.config[k]));
        for (const key of changed) (this.config as unknown as Record<string, unknown>)[key] = fresh[key];
        if (changed.includes('rewrite')) for (const guild of this.client.guilds.cache.values()) await this.registerCommands(guild);
        if (changed.length) this.ctx.log(`config reloaded: ${changed.join(', ')}`);
      } catch (error) {
        this.ctx.log(`config.json not reloaded (${(error as Error).message}); keeping the current settings`);
      }
    });
  }

  /** Stop polling and disconnect. Agents keep running in tmux. */
  async stop(): Promise<void> {
    clearInterval(this.housekeeping);
    this.subagents.stopWatching();
    unwatchFile(this.configFile);
    for (const room of this.rooms.values()) room.session.stopWatching();
    this.rewritten.stop();
    await this.directoryRefresh;
    await this.store.save();
    await this.client.destroy();
  }

  private servesGuild(id: string | null): boolean {
    return !!id && (this.config.guilds.length === 0 || this.config.guilds.includes(id));
  }

  /**
   * ↩️ recalls a queued message: a 📨 from another agent still in the inbox
   * (any allowed user), or your own message still in the agent's queue.
   */
  private async onReaction(message: Message | PartialMessage, emoji: string | null, userId: string, bot: boolean | null): Promise<void> {
    if (bot || emoji?.replace(/\uFE0F/g, '') !== '↩') return;
    const room = this.rooms.get(message.channelId);
    if (!room || !this.allowed(userId, message.guildId)) return;
    if (await room.recallAgentMessage(message.id, userId)) return;
    const full = message.partial ? await message.fetch().catch(() => null) : message;
    if (full?.author.id === userId) await room.recall(message.id, false);
  }

  private allowed(userId: string, guildId: string | null): boolean {
    return accessLevel(this.config, guildId, userId) !== 'denied';
  }

  /** Rooms of one server. Servers are isolated: nothing about one is visible from another. */
  private roomsIn(guildId: string | null): Room[] {
    return [...this.rooms.values()].filter((r) => r.record.guildId === guildId);
  }

  private async registerCommands(guild: Guild): Promise<void> {
    if (!this.servesGuild(guild.id)) return;
    try {
      await guild.commands.set(commandDefinitions(Object.keys(adapters), { move: this.config.rewrite || this.rewritten.hasMoved }));
    } catch (error) {
      this.ctx.log(`Could not register commands in ${guild.name}: ${(error as Error).message}`);
    }
  }

  /** Whether a channel (or a thread's parent channel) is private (`@everyone` lacks ViewChannel). */
  private channelScope(channelId: string): ChannelScope {
    const ch = this.client.channels.cache.get(channelId);
    const unknown = { parentId: null, isPrivate: true };
    if (!ch || ch.isDMBased()) return unknown;
    const parent = ch.isThread() ? ch.parent : ch;
    if (!parent || parent.isDMBased()) return unknown;
    const view = parent.permissionsFor(parent.guild.roles.everyone)?.has('ViewChannel');
    if (view === undefined) return unknown;
    if (ch.type === ChannelType.PrivateThread) return { parentId: parent.id, isPrivate: true, privateThreadId: ch.id };
    return { parentId: parent.id, isPrivate: !view };
  }

  /** A queued prompt may outlive its author's thread membership or send permission. */
  private async canPostToRoom(room: Room, member: string): Promise<boolean> {
    const channel = this.client.channels.cache.get(room.id);
    if (!channel || channel.isDMBased() || channel.guildId !== room.record.guildId) return false;
    // The gateway member cache can be empty after a restart or stale after a role change.
    const current = await channel.guild.members.fetch({ user: member, force: true }).catch(() => null);
    if (!current || !(await this.canUserViewRoom(room, current.id))) return false;
    return channel.permissionsFor(member)?.has(channel.isThread() ? 'SendMessagesInThreads' : 'SendMessages') ?? false;
  }

  /** Cross-room listings need more than parent permissions for private threads. */
  private async canUserViewRoom(room: Room, userId: string): Promise<boolean> {
    if (this.isOwner(userId)) return true;
    const ch = this.client.channels.cache.get(room.id);
    if (!ch || ch.isDMBased() || ch.guildId !== room.record.guildId) return false;
    const permissions = ch.permissionsFor(userId);
    if (!permissions?.has('ViewChannel')) return false;
    if (ch.type !== ChannelType.PrivateThread || permissions.has('ManageThreads')) return true;
    return ch.members.fetch({ member: userId, force: true, cache: false }).then(m => m.id === userId, () => false);
  }

  private async visibleRooms(guildId: string | null, userId: string): Promise<Room[]> {
    const rooms = this.roomsIn(guildId);
    const visible = await Promise.all(rooms.map(r => this.canUserViewRoom(r, userId)));
    return rooms.filter((_, i) => visible[i]);
  }

  private canAgentReach(from: Room, target: Room): boolean {
    return canAgentSeeInGuild(this.channelScope(from.id), this.channelScope(target.id));
  }

  /** Strictly true only for cached public threads under public channels (fail-closed on private or unknown). */
  private isPublicRoom(room: Room): boolean {
    const scope = this.channelScope(room.id);
    return Boolean(scope.parentId && !scope.isPrivate && !scope.privateThreadId);
  }

  private parentChannelName(room: Room): string {
    const ch = this.client.channels.cache.get(room.id);
    const parent = ch && !ch.isDMBased() && ch.isThread() ? ch.parent : ch;
    return parent && !parent.isDMBased() && 'name' in parent && parent.name ? `#${parent.name}` : '(unknown)';
  }

  /** Built-in discord-reader MCP: list same-server public sessions with local session/transcript metadata. */
  private listReadableSessions(from: Room): string {
    const readable = this.roomsIn(from.record.guildId).filter((r) => this.isPublicRoom(r));
    if (!readable.length) return 'No readable public sessions in this server.';
    return readable
      .map((r) => {
        const a = r.record.agent;
        const model = a.model ?? a.detectedModel;
        const selfTag = r.id === from.id ? ' (you)' : '';
        const meta = [
          `cwd: ${a.cwd}`,
          ...(a.sessionId ? [`session_id: ${a.sessionId}`] : []),
          ...(a.transcript ? [`transcript: ${a.transcript}`] : []),
        ].join(' | ');
        return `${r.name}${selfTag} [id: ${a.id}] · ${a.kind}${model ? ` · ${model}` : ''} · ${r.state} · ${this.parentChannelName(r)}\n  ${meta}`;
      })
      .join('\n');
  }

  /** Built-in discord-reader MCP: read visible Discord messages + metadata from a same-server public session. */
  private async readPublicSession(from: Room, targetQuery: string, limit = 20, before?: string): Promise<string> {
    const query = targetQuery.replace(/^@/, '').trim().toLowerCase();
    const readable = this.roomsIn(from.record.guildId).filter((r) => this.isPublicRoom(r));
    const target = readable.find((r) => r.record.agent.id.toLowerCase() === query || r.name.toLowerCase() === query);
    if (!target) {
      throw new Error(`No readable public session matching "${targetQuery}" in this server.`);
    }
    if (before && !/^\d{15,25}$/.test(before)) {
      throw new Error('`before` must be a Discord message ID.');
    }
    const clamped = Math.min(Math.max(1, Math.trunc(limit || 20)), 50);
    const ch = await this.client.channels.fetch(target.id).catch(() => null);
    if (!ch || ch.isDMBased() || !ch.isTextBased()) {
      throw new Error(`Could not access thread for "${target.name}".`);
    }
    // Re-check scope after fetch in case permissions changed.
    if (!this.isPublicRoom(target)) {
      throw new Error(`No readable public session matching "${targetQuery}" in this server.`);
    }
    const fetched = await ch.messages.fetch({ limit: clamped, ...(before && { before }) });
    const formatted = formatReadableMessages(
      [...fetched.values()].map((m) => ({
        id: m.id,
        createdTimestamp: m.createdTimestamp,
        author: m.member?.displayName ?? m.author.displayName ?? m.author.username,
        content: m.content,
        attachments: [...m.attachments.values()].map((a) => a.name || a.url),
      })),
    );
    const a = target.record.agent;
    const model = a.model ?? a.detectedModel;
    const pageNote = formatted.oldestId
      ? `oldest: ${formatted.oldestId}${fetched.size >= clamped || formatted.skipped ? `, use before="${formatted.oldestId}" to read earlier` : ''}`
      : 'empty';
    const header = [
      `Session: ${target.name} [id: ${a.id}]`,
      `Kind: ${a.kind}${model ? ` | Model: ${model}` : ''} | Status: ${target.state} | Channel: ${this.parentChannelName(target)} (thread ${target.id})`,
      `CWD: ${a.cwd}`,
      `Session ID: ${a.sessionId ?? '(unknown yet)'}`,
      `Transcript: ${a.transcript ?? '(unknown yet)'}`,
      `Messages: ${formatted.shown}${formatted.skipped ? ` (${formatted.skipped} truncated for size)` : ''} (${pageNote})`,
      '---',
    ].join('\n');
    return `${header}\n${formatted.body}`;
  }

  /** Display name for a Discord server, disambiguated with its last 4 digits if two servers share a name. */
  private guildLabel(guildId: string): string {
    const guild = this.client.guilds.cache.get(guildId);
    const name = guild?.name?.trim().replaceAll('/', '-') || guildId;
    const dup = [...this.client.guilds.cache.values()].some((g) => g.id !== guildId && g.name.trim().toLowerCase() === name.toLowerCase());
    return dup ? `${name}#${guildId.slice(-4)}` : name;
  }

  /** Cross-server display/addressing label for a relay agent: `<serverName>/<agentName>`. */
  private remoteAgentLabel(room: Room): string {
    return `${this.guildLabel(room.record.guildId)}/${room.name}`;
  }

  /** Rooms in other servers that `guildId` is allowed to reach via Relay MCP. */
  private allowedRemoteRooms(guildId: string): Room[] {
    const ids = new Set((this.store.data.serverPeers?.[guildId] ?? []).map((p) => p.agentId));
    if (!ids.size) return [];
    return [...this.rooms.values()].filter((r) => r.record.guildId !== guildId && ids.has(r.record.agent.id));
  }

  private async writeDirectoryFile(file: string, body: string): Promise<void> {
    if (this.directories.get(file) === body) return;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(`${file}.tmp`, body, { mode: 0o600 });
    await rename(`${file}.tmp`, file);
    this.directories.set(file, body);
  }

  private async housekeep(): Promise<void> {
    const refresh = this.directoryRefresh.then(() => this.refreshDirectories());
    this.directoryRefresh = refresh.catch(() => {});
    await refresh;
    for (const room of this.rooms.values()) await room.checkWatches().catch((e) => this.ctx.log(`watch ${room.name}: ${e.message}`));
    for (const room of this.rooms.values()) await room.drain().catch((e) => this.ctx.log(`drain ${room.name}: ${e.message}`));
  }

  private async refreshDirectories(): Promise<void> {
    const serverPeers = (this.store.data.serverPeers ??= {});
    const guilds = new Set([
      ...[...this.rooms.values()].map((r) => r.record.guildId),
      ...Object.keys(this.store.data.peers),
      ...Object.keys(serverPeers),
      ...this.legacyDirectories.keys(),
    ]);
    const toEntry = (r: Room): DirectoryEntry => ({
      id: r.record.agent.id,
      name: r.name,
      sessionId: r.record.agent.sessionId,
      kind: r.record.agent.kind,
      cwd: r.record.agent.cwd,
      status: r.state,
      queued: r.record.agent.inbox.length,
    });
    for (const guildId of guilds) {
      const guildRooms = this.roomsIn(guildId);
      const scoped = guildRooms.map((r) => ({ room: r, scope: this.channelScope(r.id) }));
      const publicAgents = scoped.filter((x) => !x.scope.isPrivate).map((x) => toEntry(x.room));
      // Cross-server relay agents: exposed to Relay MCP only (no sessionId, never read by native guards).
      const remoteAgents: DirectoryEntry[] = this.allowedRemoteRooms(guildId).map((r) => ({
        id: r.record.agent.id,
        name: this.remoteAgentLabel(r),
        kind: r.record.agent.kind,
        cwd: r.record.agent.cwd,
        status: r.state,
        queued: r.record.agent.inbox.length,
      }));
      const peers = (this.store.data.peers[guildId] ?? []).map(({ sessionId, name, kind }) => ({ sessionId, name, ...(kind && { kind }) }));
      // Old shared paths cannot identify their reader. Never include private
      // rooms there, even when the old path was named after a private parent.
      for (const file of this.legacyDirectories.get(guildId) ?? []) {
        await this.writeDirectoryFile(file, JSON.stringify({ agents: publicAgents, remoteAgents, peers }, null, 1));
      }
      for (const { room, scope } of scoped) {
        const agents = scoped.filter(x => canAgentSeeInGuild(scope, x.scope)).map(x => toEntry(x.room));
        const file = this.ctx.directoryFile(guildId, room.id);
        const subagents = room.subagents.map(({ id, status, title }) => ({ id, status, title }));
        const directory = scope.parentId ? { agents, remoteAgents, peers, ...(subagents.length && { subagents }) } : { agents: [], remoteAgents: [], peers: [] };
        await this.writeDirectoryFile(file, JSON.stringify(directory, null, 1));
      }
    }
  }

  /** send_message from one agent to another: same server (respecting private channel isolation), or an allowed cross-server relay peer. */
  private async routeAgentMessage(from: Room, entry: OutboxEntry, sourceUrl: string): Promise<void> {
    // MCP resolves names per send. Once queued, the name is display-only.
    if (!entry.toId) throw new UserError('Missing recipient ID. Please resend the message.');
    const fromAvatar = await from.ensureFreshAvatar();
    if (!this.channelScope(from.id).parentId) throw new Error('Cannot verify source channel permissions.');
    const localTarget = this.roomsIn(from.record.guildId).find(
      (r) => r !== from && r.record.agent.id === entry.toId && this.canAgentReach(from, r),
    );
    if (localTarget) {
      await localTarget.receive(entry, from.name, from.record.agent.id, sourceUrl, fromAvatar);
      return;
    }
    const remoteTarget = this.allowedRemoteRooms(from.record.guildId).find((r) => r.record.agent.id === entry.toId);
    if (!remoteTarget) throw new UserError('The original recipient is no longer reachable. Check list_agents before resending.');
    await remoteTarget.receive(entry, this.remoteAgentLabel(from), from.record.agent.id, sourceUrl, fromAvatar);
  }

  // ---- chat messages -------------------------------------------------------------

  private async onMessage(m: Message): Promise<void> {
    if (m.author.bot || m.webhookId || !m.inGuild() || !this.servesGuild(m.guildId)) return;
    if (!this.allowed(m.author.id, m.guildId)) return;
    if (this.rewritten.threads.in(m.channelId)) return this.rewritten.onMessage(m);
    const room = this.rooms.get(m.channelId);
    const me = this.client.user!.id;
    const botRole = m.guild.members.me?.roles.botRole?.id;
    const stripped = stripBotMention(m.content, me, botRole ? [botRole] : []);
    const mentioned = stripped.mentioned || m.mentions.users.has(me);
    if (!room) {
      if (mentioned) await this.hintNoAgent(m);
      return;
    }
    const repliedToRelay = !!m.reference?.messageId && room.isRelayMessage(m.reference.messageId);
    const text = stripped.text;
    if (!forAgent({ addressed: mentioned || repliedToRelay, listening: !!room.record.listen, requireMention: this.config.requireMention, text })) return;

    const denial = promptDenial(text, this.canManage(room, m.author.id), room.record.agent.kind);
    if (denial) {
      await m.reply({ content: denial, allowedMentions: { repliedUser: false } });
      return;
    }
    // Serialize attachment downloads too: a later short text must not overtake them.
    return room.acceptHuman(async () => this.deliverHuman(room, m, text));
  }

  private async deliverHuman(room: Room, m: Message, text: string): Promise<void> {
    const files = await this.download(m, room);
    if (this.rooms.get(room.id) !== room || !this.allowed(m.author.id, room.record.guildId)) return;
    if (!text && files.length === 0) return;
    const prompt = [text || 'See the attached file(s).', ...(files.length ? ['', 'Attached files:', ...files.map((f) => `- ${f}`)] : [])].join('\n');
    try {
      await room.fromHuman(prompt, m, m.author.id, text.startsWith('/'));
    } catch (error) {
      const message = error instanceof UserError ? error.message : `${room.name}: ${(error as Error).message}`;
      await m.reply({ content: `⚠️ ${message}`, allowedMentions: { repliedUser: false } });
    }
  }

  /** The /help card, headed by what lives in this channel. */
  private help(topic: HelpTopic, i: { channelId: string | null; user: { id: string } }) {
    const room = i.channelId ? this.rooms.get(i.channelId) : undefined;
    const root = this.config.workspaceRoots[0] ?? '/path/to/project';
    let status: string;
    if (room) {
      const { kind, model, cwd } = room.record.agent;
      const state = { syncing: '同步中', unknown: '状态未确认', idle: '空闲', working: '工作中', stopped: '已停止（/restart 恢复）' }[room.state];
      status = `-# 这个子区：**${room.name}** · ${[kind, model].filter(Boolean).join(' · ')} · ${state} · \`${cwd}\``;
    } else {
      status = `-# 这里还没有 agent。在频道里执行 \`/new dir:${root}/…\` 新建一个。`;
    }
    return helpCard(topic, { status, root, isOwner: this.isOwner(i.user.id), channelId: i.channelId ?? '0' });
  }

  /** The bot was mentioned where no agent lives: explain how to start one (at most every 30 s per channel). */
  private async hintNoAgent(m: Message<true>): Promise<void> {
    if (Date.now() - (this.lastHint.get(m.channelId) ?? 0) < 30_000) return;
    this.lastHint.set(m.channelId, Date.now());
    const root = this.config.workspaceRoots[0] ?? '/path/to/project';
    const content = m.channel.isThread()
      ? `There is no agent in this thread. Run \`/new dir:${root}/…\` here to start one in it.`
      : `There is no agent in this channel. Run \`/new dir:${root}/…\` to start one; it opens a thread, and you talk to the agent by mentioning me there.`;
    await m.reply({ content: `${content}\n-# New here? \`/help\` explains everything.`, allowedMentions: { repliedUser: false } }).catch(() => {});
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

  // ---- interactions --------------------------------------------------------------

  private async onInteraction(i: Interaction): Promise<void> {
    if (!this.servesGuild(i.guildId)) return;
    if (i.isChatInputCommand() && i.commandName === 'move') return this.answer(i, () => this.cmdMove(i));
    if (this.isForRewritten(i)) return this.rewritten.onInteraction(i);
    await this.answer(i, () => this.dispatch(i));
  }

  private async dispatch(i: Interaction): Promise<void> {
    if (i.isAutocomplete()) return await this.autocomplete(i);
    if (!this.allowed(i.user.id, i.guildId)) {
      if (i.isRepliable()) await i.reply({ content: 'You are not allowed to control agents here.', flags: EPHEMERAL });
      return;
    }
    if (i.isChatInputCommand()) return await this.command(i);
    if (i.isButton()) return await this.button(i);
    if (i.isMessageContextMenuCommand()) return await this.fromHere(i);
  }

  /** Run it, and tell the person if it fails. */
  private async answer(i: Interaction, task: () => Promise<void>): Promise<void> {
    try {
      await task();
    } catch (error) {
      const message = error instanceof UserError ? error.message : `Error: ${(error as Error).message}`;
      if (!(error instanceof UserError)) this.ctx.log(`interaction: ${(error as Error).stack}`);
      if (!i.isRepliable()) return;
      const reply = { content: `⚠️ ${message}`.slice(0, 2000) };
      await (i.deferred || i.replied ? i.followUp({ ...reply, flags: EPHEMERAL }) : i.reply({ ...reply, flags: EPHEMERAL })).catch(() => {});
    }
  }

  /** Its own threads, and /new once the setting is on. */
  private isForRewritten(i: Interaction): boolean {
    if (this.rewritten.threads.in(i.channelId)) return true;
    return this.config.rewrite && !this.rooms.has(i.channelId ?? '') && (i.isChatInputCommand() || i.isAutocomplete()) && i.commandName === 'new';
  }

  /** /move, in a thread of either code. */
  private async cmdMove(i: ChatInputCommandInteraction): Promise<void> {
    this.ownerOnly(i.user.id, '/move');
    const confirmed = i.options.getBoolean('confirm');
    const back = this.rewritten.threads.in(i.channelId);
    if (back) {
      if (!confirmed) return void (await i.reply({ content: `**${back.agent.record.name}** would go back to the old relay code and resume the same conversation. Run \`/move confirm:True\` to do it.`, flags: EPHEMERAL }));
      await i.deferReply({ flags: EPHEMERAL });
      await this.rewritten.moveBack(i.channelId, async (record) => {
        this.store.data.rooms[i.channelId] = record;
        await this.store.save();
      });
      const room = new Room(this.store.data.rooms[i.channelId]!, this.ctx);
      this.rooms.set(i.channelId, room);
      await room.restart();
      return void (await i.editReply(`Moved ${room.name} back.`));
    }
    const room = this.roomFor(i);
    if (!this.config.rewrite) throw new UserError('The setting `rewrite` is off, so agents only move back.');
    const profile = (i.options.getString('mode') ?? undefined) as Profile | undefined;
    const why = obstacle(room, room.subagents.filter((s) => s.status === 'running').length);
    if (why) throw new UserError(why);
    convert(room.record, profile); // fails before anything is stopped
    if (!confirmed) {
      const facts = losses(room.record).map((line) => `- ${line}`).join('\n');
      return void (await i.reply({ content: `**${room.name}** would move to the rewritten relay and resume the same conversation:\n${facts}\nRun \`/move confirm:True\` to do it.`, flags: EPHEMERAL }));
    }
    await i.deferReply({ flags: EPHEMERAL });
    const leaders = await this.tmux.leaders(room.record.agent.tmux);
    await room.session.kill();
    await gone(leaders);
    // The old room must not take another message while its records are converted.
    this.rooms.delete(room.id);
    try {
      await this.rewritten.moveHere(room.record, profile);
    } catch (error) {
      this.rooms.set(room.id, room);
      throw error;
    }
    // If the relay ends before this is stored, start() drops the old record.
    delete this.store.data.rooms[room.id];
    await this.store.save();
    await i.editReply(`Moved ${room.name}.`);
  }

  private roomFor(i: { channelId: string | null }): Room {
    const room = i.channelId ? this.rooms.get(i.channelId) : undefined;
    if (!room) throw new UserError('This channel has no agent. Use /new to start one.');
    return room;
  }

  private async command(i: ChatInputCommandInteraction): Promise<void> {
    const opt = (name: string) => i.options.getString(name)?.trim() || undefined;
    switch (i.commandName) {
      case 'new':
        return this.cmdNew(i, opt);
      case 'status':
        return void (await i.reply({ content: await this.status(i.channelId, i.guildId, i.user.id), flags: EPHEMERAL }));
      case 'subagents': {
        const room = this.roomFor(i);
        return void (await i.reply({ ...this.renderSubagentsView(room), flags: EPHEMERAL, allowedMentions: { parse: [] } }));
      }
      case 'screen': {
        const room = this.roomFor(i);
        const screen = await room.session.screen();
        const panel = terminalPanel({ token: room.session.panelToken(screen), channelId: room.id, handle: room.name, screen, menu: findMenu(screen), title: `🖥️ **${room.name}**` });
        return void (await i.reply({ content: panel.content, components: panel.components, flags: EPHEMERAL }));
      }
      case 'keys': {
        this.ownerOnly(i.user.id, 'Sending raw keys to the terminal');
        const room = this.roomFor(i);
        const keys = opt('keys')!.split(/\s+/);
        await i.deferReply({ flags: EPHEMERAL }); // may wait for a message that is being typed in
        await room.session.press(...keys);
        return void (await i.editReply(`Sent \`${keys.join(' ')}\` to ${room.name}.`));
      }
      case 'interrupt': {
        const room = this.roomFor(i);
        await i.deferReply({ flags: EPHEMERAL });
        await room.session.press('Escape');
        return void (await i.editReply(`Interrupted ${room.name}.`));
      }
      case 'restart': {
        const room = this.roomFor(i);
        this.mayManage(room, i.user.id, 'restart');
        const newMode = opt('mode');
        const rawModel = opt('model');
        const changing = Boolean(newMode || rawModel);
        const mode = newMode ? nativeMode(room.record.agent.kind, newMode) : undefined;
        await i.deferReply({ flags: EPHEMERAL });
        const model = rawModel ? await this.cleanModel(room.record.agent.kind, rawModel) : undefined;
        const changes: string[] = [];
        if (mode) changes.push(`mode: \`${modeLabel({ kind: room.record.agent.kind, mode })}\``);
        if (model) changes.push(`model: \`${model}\``);
        await room.restart(changing, { mode, model });
        if (changes.length) await room.notice(`-# 🔄 Restarted **${room.name}** (${changes.join(' · ')})`);
        return void (await i.editReply(changes.length ? `Restarted ${room.name} (${changes.join(', ')}).` : `Restarting ${room.name}…`));
      }
      case 'kill': {
        const room = this.roomFor(i);
        this.mayManage(room, i.user.id, 'stop');
        await i.deferReply({ flags: EPHEMERAL }); // reading the last output can take longer than Discord waits
        await room.session.kill();
        return void (await i.editReply(`Stopped ${room.name}. Its conversation is kept; /restart resumes it.`));
      }
      case 'context': {
        const room = this.roomFor(i);
        await i.deferReply(i.options.getBoolean('private') ? { flags: EPHEMERAL } : {});
        const report = await room.session.context();
        const usage = parseContext(report);
        return void (await i.editReply(usage ? renderContext(usage, room.name) : report.split(/^### MCP Tools/m)[0]!.slice(0, 1900)));
      }
      case 'help':
        return void (await i.reply({ ...this.help('start', i), flags: EPHEMERAL }));
      case 'peers':
        return this.cmdPeers(i);
      case 'ask':
        return this.cmdAsk(i, opt('question')!, i.options.getBoolean('private') ?? false);
      case 'fork': {
        const room = this.roomFor(i);
        if (!room.record.agent.sessionId) throw new UserError(`${room.name} has no conversation to fork yet.`);
        const targetChannelId = opt('channel');
        const crossServer = Boolean(targetChannelId && this.client.channels.cache.get(targetChannelId)?.isTextBased() && !this.client.channels.cache.get(targetChannelId)?.isDMBased() && (this.client.channels.cache.get(targetChannelId) as GuildTextBasedChannel).guildId !== i.guildId);
        await i.deferReply(crossServer ? { flags: EPHEMERAL } : {});
        const fork = await this.forkAgent(room, room.record.agent.sessionId, {
          name: opt('name'),
          prompt: opt('prompt'),
          member: i.user.id,
          channelId: targetChannelId,
        });
        const dest =
          fork.record.guildId === room.record.guildId
            ? `<#${fork.id}>`
            : `[${this.guildLabel(fork.record.guildId)} / ${fork.name}](https://discord.com/channels/${fork.record.guildId}/${fork.id})`;
        return void (await i.editReply(`🔀 Forked **${room.name}** → ${dest}`));
      }
      case 'rename':
        return this.cmdRename(i, opt('name')!);
      case 'avatar':
        return this.cmdAvatar(i);
      case 'listen': {
        const room = this.roomFor(i);
        this.mayManage(room, i.user.id, 'change listening for');
        const on = i.options.getBoolean('on', true);
        room.record.listen = on || undefined;
        await this.store.save();
        return void (await i.reply(
          on
            ? `👂 **${room.name}** is listening: every message here goes to it, no @ needed. Start a message with \`//\` to keep it from the agent; \`@${this.client.user!.username} /…\` sends the agent a slash command. \`/listen on:False\` to stop.`
            : `🔕 **${room.name}** is no longer listening: @mention the bot to talk to it.`,
        ));
      }
      case 'prefs': {
        const prefs = ((this.store.data.userPrefs ??= {})[i.user.id] ??= {});
        const listen = i.options.getBoolean('listen');
        if (listen !== null) {
          prefs.listen = listen;
          await this.store.save();
        }
        const status = prefs.listen ? 'on (`true`)' : 'off (`false`)';
        const header = listen !== null ? 'Saved your personal defaults:' : 'Your personal defaults:';
        return void (await i.reply({
          content: `${header}\n• Default \`/listen\` on new agents: **${status}**\n-# Forks always inherit the source session's \`/listen\` setting. Change with \`/prefs listen:true|false\`.`,
          flags: EPHEMERAL,
        }));
      }
      case 'file':
        return this.cmdFile(i, opt('path')!, i.options.getBoolean('private') ?? false);
      case 'close': {
        const room = this.roomFor(i);
        this.mayManage(room, i.user.id, 'close');
        await i.reply(`Closing: stopping ${room.name} and archiving this thread.`);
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

  private readonly pendingThreads = new Set<string>();
  private readonly pendingNames = new Map<string, Set<string>>();

  private reserveName(guildId: string, name: string): () => void {
    const names = this.pendingNames.get(guildId) ?? new Set<string>();
    this.pendingNames.set(guildId, names);
    names.add(name);
    return () => {
      names.delete(name);
      if (!names.size) this.pendingNames.delete(guildId);
    };
  }

  private takenNames(guildId: string | null, except?: Room): string[] {
    return this.roomsIn(guildId).filter((r) => r !== except).map((r) => r.name)
      .concat(this.rewritten.threads.names(guildId ?? ''))
      .concat([...(this.pendingNames.get(guildId ?? '') ?? [])]);
  }

  private async cmdNew(i: ChatInputCommandInteraction, opt: (name: string) => string | undefined): Promise<void> {
    if (this.rooms.has(i.channelId)) throw new UserError('This thread already has an agent. Run /new in a channel to start another.');
    const channel = i.channel;
    if (!channel || !i.inGuild()) throw new UserError('Use /new in a server channel.');
    const kind = opt('agent') ?? this.config.defaultAgent;
    const adapter = adapterFor(kind);
    const selectedMode = opt('mode');
    const configured = this.config.agents[kind]?.mode ?? 'trusted';
    const mode = selectedMode ? nativeMode(kind, selectedMode)
      : profiles.some(p => p === configured) ? nativeMode(kind, configured) : configured;
    if (mode && !adapter.modes.includes(mode)) throw new UserError(`Unknown mode for ${kind}. Choose one of: ${adapter.modes.join(', ')}`);
    const { selected: mcps, unknown: unknownMcps } = parseMcpSelection(opt('mcps'), Object.keys(this.config.mcps));
    if (unknownMcps.length) {
      const known = Object.keys(this.config.mcps).join(', ') || '(none)';
      throw new UserError(`Unknown MCP(s): ${unknownMcps.join(', ')}. Available: ${known}`);
    }
    const denial = promptDenial(opt('prompt') ?? '', true, kind);
    if (denial) throw new UserError(denial);
    const name = this.checkName(i.guildId, opt('name'), kind);
    await i.deferReply();
    const cwd = await this.resolveDir(opt('dir')!, i.user.id);
    const room = await this.createAgent({
      channel: channel as GuildTextBasedChannel,
      guildId: i.guildId,
      name,
      kind,
      cwd,
      model: (await this.cleanModel(kind, opt('model'))) ?? this.config.agents[kind]?.model,
      mode,
      mcps: mcps.length ? mcps : undefined,
      prompt: opt('prompt'),
      member: i.user.id,
    });
    const started = await this.startedLine(room);
    await i.editReply(room.id === i.channelId ? started : `Started **${name}** in <#${room.id}>.`);
  }

  /**
   * The model as the CLI expects it. Discord can submit an autocomplete
   * choice's label instead of its value (after the choice was edited), e.g.
   * "gpt-6.3-astra — Our most capable…": map it back, or drop the description.
   */
  private async cleanModel(kind: string, model: string | undefined): Promise<string | undefined> {
    const typed = model?.trim();
    if (!typed) return undefined;
    const known = (await adapters[kind]?.models?.()) ?? [];
    return known.find((m) => m.value === typed || m.label === typed)?.value ?? typed.replace(/\s+[—–-]\s.*$/, '').trim();
  }

  /** A free agent name for the server: `requested` checked, or one made from `kind`. */
  private checkName(guildId: string, requested: string | undefined, kind: string): string {
    if (requested && !NAME.test(requested)) throw new UserError('`name` may use letters, digits, - and _ (max 32).');
    const taken = this.takenNames(guildId);
    if (requested && taken.some((t) => t.toLowerCase() === requested.toLowerCase())) {
      throw new UserError(`An agent named ${requested} already exists in this server.`);
    }
    // send_message would no longer reach that subagent.
    if (requested && this.roomsIn(guildId).some((r) => this.subagents.find(r.record.agent.id, requested))) {
      throw new UserError(`${requested} is the id of a subagent in this server.`);
    }
    return requested ?? uniqueName(kind, taken);
  }

  /** Posted in the thread, for everyone there: a directory outside the workspace is not named. */
  private async startedLine(room: Room): Promise<string> {
    const { kind, model, mode, cwd, mcps } = room.record.agent;
    const details = [kind, model, modeLabel({ kind, mode }), ...(mcps?.length ? [`mcps: ${mcps.join(', ')}`] : [])].filter(Boolean).join(' · ');
    return `🚀 **${room.name}** (${details}) in ${await this.shownDir(cwd, undefined)}\n-# The owner can watch it locally: see /status.`;
  }

  /**
   * Start an agent in a new thread of `channel` (or in `channel` itself if it
   * is a thread without one). Used by /new and spawn_agent.
   */
  private async createAgent(o: {
    channel: GuildTextBasedChannel;
    guildId: string;
    name: string;
    kind: string;
    cwd: string;
    model?: string;
    mode?: string;
    /** Optional MCP servers enabled for this session. */
    mcps?: string[];
    resume?: string;
    /** First message; with `spawnedBy` it is framed as a message from that agent. */
    prompt?: string;
    member?: string;
    spawnedBy?: Room;
    /** With `spawnedBy`: `member` asked for it in this very turn. */
    attended?: boolean;
    privateThread?: boolean;
    fork?: boolean;
    forkedFrom?: Room;
    /** Explicit /listen state (e.g. inherited by a fork); otherwise falls back to creator's personal prefs. */
    listen?: boolean;
    /** Custom avatar snapshot inherited by a fork. */
    avatar?: RoomAvatar;
  }): Promise<Room> {
    // Re-check after the command's asynchronous permission/model lookups.
    this.checkName(o.guildId, o.name, o.kind);
    const threadId = o.channel.isThread() ? o.channel.id : undefined;
    if (threadId && this.pendingThreads.has(threadId)) throw new UserError('An agent is already starting in this thread.');
    if (threadId) this.pendingThreads.add(threadId);
    const release = this.reserveName(o.guildId, o.name);
    try {
      return await this.launchAgent(o);
    } finally {
      if (threadId) this.pendingThreads.delete(threadId);
      release();
    }
  }

  private async launchAgent(o: Parameters<Relay['createAgent']>[0]): Promise<Room> {
    let thread: ThreadChannel;
    if (o.channel.isThread()) {
      if (this.rooms.has(o.channel.id)) throw new UserError('This thread already has an agent.');
      thread = o.channel;
    } else if (o.channel.type === ChannelType.GuildText || o.channel.type === ChannelType.GuildAnnouncement) {
      const options = { name: o.name, autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek };
      if (o.privateThread) {
        if (o.channel.type !== ChannelType.GuildText) throw new UserError('A private thread needs a text channel.');
        thread = await o.channel.threads.create({ ...options, type: ChannelType.PrivateThread, invitable: false });
      } else {
        thread = await o.channel.threads.create(options);
      }
    } else {
      throw new UserError('Agents start in a text channel or a thread.');
    }
    if (o.member) {
      if (o.privateThread) await thread.members.add(o.member);
      else await thread.members.add(o.member).catch(() => {});
    }

    // The new thread may have received /new while adding its member.
    if (this.rooms.has(thread.id)) throw new UserError('This thread already has an agent.');
    const record = Room.newRecord({
      channelId: thread.id,
      guildId: o.guildId,
      name: o.name,
      kind: o.kind,
      cwd: o.cwd,
      model: o.model,
      mode: o.mode,
      mcps: o.mcps,
    });
    if (o.spawnedBy) record.spawnedBy = { id: o.spawnedBy.record.agent.id, name: o.spawnedBy.name };
    // Membership, last speaker and management are independent. Unknown legacy
    // managers remain owner-only, including through repeated forks.
    record.createdBy = o.forkedFrom ? o.forkedFrom.record.createdBy : o.member;
    // A fork remembers the ids of the original's subagents: number its own after them.
    if (o.forkedFrom?.record.subagentCount) record.subagentCount = record.forkedSubagents = o.forkedFrom.record.subagentCount;
    if (o.forkedFrom) record.forkedFrom = { id: o.forkedFrom.record.agent.id, name: o.forkedFrom.name };
    const listen = o.listen !== undefined ? o.listen : Boolean(o.member && this.store.data.userPrefs?.[o.member]?.listen);
    if (listen) record.listen = true;
    if (o.avatar) record.avatar = { ...o.avatar };
    const room = new Room(record, this.ctx);
    this.rooms.set(thread.id, room);
    this.store.data.rooms[thread.id] = record;
    // Initial notification recipient only. Spawn authorization comes from a read prompt.
    if (!o.prompt) room.lastSpeaker = o.member;
    room.beginStartup(o.spawnedBy && o.prompt ? agentMessage(o.spawnedBy.name, o.prompt) : o.prompt, o.spawnedBy ? undefined : o.member);
    try {
      await room.session.start(o.resume, o.fork);
    } catch (error) {
      this.rooms.delete(thread.id);
      delete this.store.data.rooms[thread.id];
      await this.store.save();
      throw error;
    }
    void room.afterStart();
    // The process exists and start() has saved its record. A failed
    // announcement must not turn this into a failed spawn request.
    try {
      const by = o.spawnedBy
        ? `\n-# Started by **${o.spawnedBy.name}** (<#${o.spawnedBy.id}>)${o.member && o.attended ? ` at the request of <@${o.member}>` : ''}.`
        : o.forkedFrom
          ? `\n-# 🔀 Forked from **${o.forkedFrom.name}** (${
              o.forkedFrom.record.guildId === o.guildId
                ? `<#${o.forkedFrom.id}>`
                : `[source](https://discord.com/channels/${o.forkedFrom.record.guildId}/${o.forkedFrom.id})`
            }): it knows that conversation up to now; the original is not affected.`
          : '';
      const talkHint = record.listen
        ? '👂 Listening to every message here (start with `//` to chat without the agent).'
        : 'Mention me in this thread to talk to it.';
      await room.notice(`${await this.startedLine(room)}${by}\n${talkHint} New here? \`/help\``);
      if (o.spawnedBy && o.prompt) {
        const spawnerAvatar = await o.spawnedBy.ensureFreshAvatar();
        await room.post(
          { content: `-# 📋 Task from **${o.spawnedBy.name}**\n${o.prompt}`.slice(0, 2000) },
          { name: `📨 ${o.spawnedBy.name}`, ...(spawnerAvatar && { avatarURL: spawnerAvatar }) },
        );
      }
    } catch {
      this.ctx.log(`Started ${room.name}, but could not confirm its Discord announcement.`);
    }
    return room;
  }

  /**
   * /ask: answer in a fork of the agent's session, so the agent is not
   * interrupted and its context stays clean. A button continues the
   * conversation as a forked agent in its own thread.
   */
  private async cmdAsk(i: ChatInputCommandInteraction, question: string, ephemeral: boolean): Promise<void> {
    const room = this.roomFor(i);
    await i.deferReply(ephemeral ? { flags: EPHEMERAL } : {});
    const started = Date.now();
    const { text, sessionId } = await room.session.ask(question);
    const quoted = question.slice(0, 300).split('\n').map((l) => `> ${l}`).join('\n');
    const seconds = Math.round((Date.now() - started) / 1000);
    const [first, ...rest] = await renderReply(text, {
      cwd: room.record.agent.cwd,
      maxParts: this.config.maxReplyParts,
      maxUploadBytes: this.config.maxUploadBytes,
      header: `-# 🔀 side question to **${room.name}** · forked, its conversation is untouched · ${seconds}s\n${quoted}\n`,
      allowEmbed: async (path) => !(await withinRoots(path, [this.config.dataDir], [])),
    });
    const button = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(buttonId('fork', room.id, room.name, sessionId.replace(/-/g, ''))).setLabel('Continue in a thread').setEmoji('🔀').setStyle(ButtonStyle.Secondary),
    );
    const flags = ephemeral ? { flags: MessageFlags.Ephemeral as const } : {};
    if (!rest.length) return void (await i.editReply({ content: first?.content || undefined, files: first?.files ?? [], components: [button] }));
    await i.editReply({ content: first?.content || undefined, files: first?.files ?? [] });
    for (const [n, m] of rest.entries()) {
      await i.followUp({ content: m.content || undefined, files: m.files, ...(n === rest.length - 1 ? { components: [button] } : {}), ...flags });
    }
  }

  /** Fork at exactly the selected reply, even if it is the last saved checkpoint. */
  private async fromHere(i: MessageContextMenuCommandInteraction): Promise<void> {
    if (i.commandName !== FORK_HERE) throw new UserError('This action is no longer available. Use Fork from here.');
    const room = this.roomFor(i);
    const cp = room.checkpointFor(i.targetId);
    if (!cp) throw new UserError("Select the agent's last reply of a completed turn.");
    if (cp.sessionId !== room.record.agent.sessionId) throw new UserError('That reply belongs to a previous conversation.');
    await i.deferReply();
    const fork = await this.forkAgent(room, cp.sessionId, { member: i.user.id, checkpoint: cp.uuid });
    await i.editReply(`🔀 Forked **${room.name}** from [this point](${i.targetMessage.url}) → <#${fork.id}>`);
  }

  private async forkAgent(
    source: Room,
    sessionId: string,
    o: { name?: string; prompt?: string; member: string; checkpoint?: string; channelId?: string },
  ): Promise<Room> {
    const sourceGuildId = source.record.guildId;
    const agent = source.record.agent;
    if (!this.allowed(o.member, sourceGuildId)) throw new UserError('Fork requires an allowed user.');
    const owner = this.isOwner(o.member);
    const denial = promptDenial(o.prompt ?? '', this.canManage(source, o.member), agent.kind);
    if (denial) throw new UserError(denial);
    if (!owner && !(await this.inWorkspace(agent.cwd))) throw new UserError('Only the relay owner can fork outside the workspace.');
    if (adapterFor(agent.kind).noFork) throw new UserError(`${agent.kind} agents cannot be forked yet.`);
    let parent: GuildTextBasedChannel;
    let targetGuildId = sourceGuildId;
    if (o.channelId) {
      const ch = await this.client.channels.fetch(o.channelId).catch(() => null);
      if (!ch || ch.isDMBased() || (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement)) {
        throw new UserError('Target channel must be a text or announcement channel.');
      }
      if (!this.servesGuild(ch.guildId)) throw new UserError('Target server is not served by this relay.');
      if (ch.guildId !== sourceGuildId && !owner) {
        throw new UserError('Only the relay owner can fork to another server.');
      }
      parent = ch;
      targetGuildId = ch.guildId;
    } else {
      const thread = await this.client.channels.fetch(source.id);
      const found = thread?.isThread() ? thread.parent : thread;
      if (!found || !found.isTextBased() || found.isDMBased()) throw new UserError("Could not find this thread's channel.");
      parent = found;
    }
    const scope = this.channelScope(source.id);
    if (!scope.parentId) throw new UserError('Cannot verify source channel permissions.');
    if (!owner && (!parent.permissionsFor(o.member)?.has(['ViewChannel', 'SendMessagesInThreads']) || (scope.isPrivate && parent.id !== scope.parentId))) {
      throw new UserError('Fork requires a visible destination and private conversations must stay in their channel.');
    }
    if (scope.privateThreadId && parent.type !== ChannelType.GuildText) throw new UserError('A private thread needs a text channel.');
    const name = this.checkName(targetGuildId, o.name ?? uniqueName(`${agent.handle}-fork`.slice(0, 32), this.takenNames(targetGuildId)), agent.kind);
    if (o.checkpoint) sessionId = await source.session.forkAt(o.checkpoint);
    const room = await this.createAgent({
      channel: parent,
      privateThread: Boolean(scope.privateThreadId),
      guildId: targetGuildId,
      name,
      kind: agent.kind,
      cwd: agent.cwd,
      model: agent.model,
      mode: agent.mode,
      mcps: agent.mcps?.length ? [...agent.mcps] : undefined,
      resume: sessionId,
      // A session made by forkAt is already a copy: resume it as is.
      fork: !o.checkpoint,
      prompt: o.prompt,
      member: o.member,
      forkedFrom: source,
      listen: Boolean(source.record.listen),
      avatar: source.record.avatar ? { ...source.record.avatar } : undefined,
    });
    if (targetGuildId === sourceGuildId) {
      await source.notice(`-# 🔀 **${name}** forked from this conversation → <#${room.id}>`);
    } else {
      await source.notice(`-# 🔀 **${name}** forked from this conversation to another server.`);
    }
    return room;
  }

  /**
   * spawn_agent from an agent, with the access of `member`. In a turn they did not start themselves
   * (`attended` false), an owner's access to any directory does not carry over: someone else's
   * message could be behind it. Only the workspace and the agent's own directory are open then.
   */
  private async spawnAgent(from: Room, request: Extract<ControlEntry, { type: 'spawn' }>, member: string, attended: boolean): Promise<Room> {
    const guildId = from.record.guildId;
    const running = this.roomsIn(guildId).filter((r) => r.record.agent.status === 'running').length;
    if (running >= this.config.maxAgentsPerServer) {
      throw new UserError(`This server already runs ${running} agents (limit ${this.config.maxAgentsPerServer}). Ask the user to stop one first.`);
    }
    const kind = request.agent ?? from.record.agent.kind;
    adapterFor(kind);
    const name = this.checkName(guildId, request.name, kind);
    if (!member || !this.allowed(member, guildId)) throw new UserError('Spawn requires an allowed user.');
    const thread = await this.client.channels.fetch(from.id);
    const parent = thread?.isThread() ? thread.parent : null;
    if (!parent || !parent.isTextBased()) throw new UserError("Could not find the channel of this agent's thread.");
    if (!this.channelScope(from.id).parentId || !(await this.canUserViewRoom(from, member))) throw new UserError('Cannot verify access to this thread.');
    const own = await this.within(resolve(expandHome(request.dir)), [from.record.agent.cwd]);
    const cwd = await this.resolveDir(request.dir, attended || own ? member : undefined);
    const sameKind = kind === from.record.agent.kind;
    const model =
      (await this.cleanModel(kind, request.model)) ??
      (sameKind ? from.record.agent.model : undefined) ??
      this.config.agents[kind]?.model;
    const mode = childMode(from.record.agent, kind);
    return this.createAgent({
      channel: parent as GuildTextBasedChannel,
      guildId,
      name,
      kind,
      cwd,
      model,
      mode,
      prompt: request.task,
      member,
      privateThread: thread?.type === ChannelType.PrivateThread,
      spawnedBy: from,
      attended,
    });
  }

  /** Inside a workspace root. */
  private inWorkspace(path: string): Promise<boolean> {
    return this.within(path, this.config.workspaceRoots);
  }

  /** Inside one of `dirs` (itself counts), symlinks resolved as far as they exist. */
  private async within(path: string, dirs: readonly string[]): Promise<boolean> {
    let real = path;
    for (let p = path, rest = ''; ; rest = `/${basename(p)}${rest}`, p = dirname(p)) {
      const r = await realpath(p).catch(() => null);
      if (r) {
        real = r + rest;
        break;
      }
      if (p === dirname(p)) break;
    }
    const roots = await Promise.all(dirs.map((r) => realpath(resolve(expandHome(r))).catch(() => resolve(expandHome(r)))));
    return roots.some((root) => real === root || real.startsWith(root.replace(/\/?$/, '/')));
  }

  private ownerOnly(userId: string, what: string): void {
    if (!this.isOwner(userId)) throw new UserError(`${what} is limited to the relay owner.`);
  }

  /** Session management requires the room manager or relay owner. */
  private canManage(room: Room, userId: string): boolean {
    const level = accessLevel(this.config, room.record.guildId, userId, room.record.createdBy);
    return level === 'owner' || level === 'manager';
  }

  private mayManage(room: Room, userId: string, verb: string): void {
    if (this.canManage(room, userId)) return;
    throw new UserError(`Only the manager of ${room.name}${room.record.createdBy ? ` (<@${room.record.createdBy}>)` : ''} or the relay owner can ${verb} it.`);
  }

  /**
   * Validate `dir` for a new agent started for `userId`. Outside the owner,
   * agents start only inside a workspace root; a missing directory is created
   * only there.
   */
  private async resolveDir(dirOption: string, userId: string | undefined): Promise<string> {
    if (!isAbsolute(expandHome(dirOption))) throw new UserError('`dir` must be an absolute path (or start with ~).');
    const cwd = resolve(expandHome(dirOption));
    const roots = this.config.workspaceRoots.map((r) => resolve(expandHome(r)));
    const inside = await this.inWorkspace(cwd);
    if (!inside && !(userId && this.isOwner(userId))) {
      throw new UserError(`Agents start only under ${roots.map((r) => `\`${r}\``).join(', ')} (other directories are for the relay owner).`);
    }
    const info = await stat(cwd).catch(() => null);
    if (info && !info.isDirectory()) throw new UserError(`\`${cwd}\` is not a directory.`);
    if (!info) {
      if (!inside) {
        throw new UserError(`\`${cwd}\` does not exist. Directories are created automatically only under: ${roots.map((r) => `\`${r}\``).join(', ')}`);
      }
      await mkdir(cwd, { recursive: true });
    }
    return cwd;
  }

  private async cmdAvatar(i: ChatInputCommandInteraction): Promise<void> {
    const room = this.roomFor(i);
    this.mayManage(room, i.user.id, 'change the avatar for');
    const image = i.options.getAttachment('image');
    const url = i.options.getString('url')?.trim();
    const clear = i.options.getBoolean('clear') ?? false;
    if (clear) {
      delete room.record.avatar;
      await this.store.save();
      return void (await i.reply(`🖼️ Reset **${room.name}**'s avatar to the default \`${room.record.agent.kind}\` icon.`));
    }
    if (image) {
      const okType = image.contentType?.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(image.name ?? '');
      if (!okType) throw new UserError('Please upload an image file (PNG, JPG, WEBP, or GIF).');
      if (image.size > 8 * 1024 * 1024) throw new UserError('Avatar image must be 8 MiB or smaller.');
      await i.deferReply();
      const res = await fetch(image.url);
      if (!res.ok) throw new UserError('Could not download the uploaded image.');
      const buf = Buffer.from(await res.arrayBuffer());
      const reply = await i.editReply({
        content: `🖼️ Updated **${room.name}**'s avatar.`,
        files: [{ attachment: buf, name: image.name || 'avatar.png' }],
      });
      const savedUrl = reply.attachments.first()?.url ?? image.url;
      room.record.avatar = { url: savedUrl, channelId: reply.channelId, messageId: reply.id };
      await this.store.save();
      return;
    }
    if (url) {
      if (!/^https:\/\//i.test(url)) throw new UserError('Avatar URL must start with `https://`.');
      room.record.avatar = { url };
      await this.store.save();
      return void (await i.reply(`🖼️ Updated **${room.name}**'s avatar.`));
    }
    const cur = room.record.avatar;
    const status = cur
      ? `Custom avatar (${cur.messageId ? 'uploaded image, auto-refreshed' : `<${cur.url}>`}).`
      : `Default \`${room.record.agent.kind}\` icon.`;
    await i.reply({ content: `**${room.name}** avatar: ${status}\n-# Use \`/avatar image:…\`, \`/avatar url:https://…\`, or \`/avatar clear:True\`.`, flags: EPHEMERAL });
  }

  private async cmdRename(i: ChatInputCommandInteraction, name: string): Promise<void> {
    const room = this.roomFor(i);
    this.mayManage(room, i.user.id, 'rename');
    if (!NAME.test(name)) throw new UserError('Names may use letters, digits, - and _ (max 32).');
    if (this.takenNames(i.guildId, room).some((t) => t.toLowerCase() === name.toLowerCase())) {
      throw new UserError(`An agent named ${name} already exists in this server.`);
    }
    const agent = room.record.agent;
    const old = agent.handle;
    const tmuxName = `relay-${name}-${agent.id.slice(0, 6)}`;
    const release = this.reserveName(room.record.guildId, name);
    try {
      if (await tmux.hasSession(agent.tmux)) await tmux.renameSession(agent.tmux, tmuxName);
      agent.tmux = tmuxName;
      agent.handle = name;
    } finally {
      release();
    }
    await this.store.save();
    const channel = await this.client.channels.fetch(room.id);
    // Discord allows two thread renames per ten minutes; the agent is renamed regardless.
    const renamed = channel?.isThread() ? await channel.setName(name).then(() => true, () => false) : true;
    await i.reply(`Renamed **${old}** → **${name}**.${renamed ? '' : ' (Discord rate-limited the thread title; it keeps the old title for now.)'}`);
  }

  private isOwner(userId: string): boolean {
    return this.config.owners.includes(userId);
  }

  /** Claude session ids of every relay agent (all servers): never offered as local peers. */
  private agentSessionIds(): Set<string> {
    return new Set([...this.rooms.values()].map((r) => r.record.agent.sessionId).filter((s): s is string => !!s));
  }

  /** /peers list|allow|revoke, owner only: cross-server relay agents (MCP only) and local sessions (native only). */
  private async cmdPeers(i: ChatInputCommandInteraction): Promise<void> {
    if (!this.isOwner(i.user.id)) throw new UserError('/peers is limited to the relay owner.');
    if (!i.guildId) throw new UserError('Use /peers in a server.');
    const peers = (this.store.data.peers[i.guildId] ??= []);
    const allServerPeers = (this.store.data.serverPeers ??= {});
    const serverPeers = (allServerPeers[i.guildId] ??= []);
    const sub = i.options.getSubcommand();
    const liveClaude = new Map(localSessions().map((s) => [s.sessionId, s]));
    const roomsByAgentId = new Map([...this.rooms.values()].map((r) => [r.record.agent.id, r]));

    if (sub === 'list') {
      const thisGuildAgentIds = new Set(this.roomsIn(i.guildId).map((r) => r.record.agent.id));
      const remoteLines = serverPeers.map((p) => {
        const room = roomsByAgentId.get(p.agentId);
        const reverse = (allServerPeers[p.guildId] ?? []).some((rp) => thisGuildAgentIds.has(rp.agentId));
        const arrow = reverse ? '↔' : '→';
        return room
          ? `• ${arrow} **${this.remoteAgentLabel(room)}** (${room.record.agent.kind}, ${room.state})`
          : `• ${arrow} \`${p.agentId}\` · *removed*`;
      });
      const localLines = peers.map((p) => {
        const kind = p.kind ?? 'claude';
        if (kind === 'agy') {
          const exists = hasAgySession(p.sessionId);
          return `• [agy] **${p.name}** · \`${p.sessionId}\`${exists ? '' : ' · *not found*'}`;
        }
        const now = liveClaude.get(p.sessionId);
        return `• [claude] **${now?.name ?? p.name}** · \`${p.cwd}\` · \`${p.sessionId}\`${now ? '' : ' · *not running*'}`;
      });
      const parts: string[] = [];
      if (remoteLines.length) parts.push(`**Cross-server relay agents (MCP only):**\n${remoteLines.join('\n')}`);
      if (localLines.length) parts.push(`**Local non-relay sessions (native tools only):**\n${localLines.join('\n')}`);
      const content = parts.length
        ? parts.join('\n\n')
        : 'No peers allowed for this server. Use `/peers allow` to add a cross-server relay agent (MCP) or a local session (native).';
      return void (await i.reply({ content, flags: EPHEMERAL }));
    }

    const raw = i.options.getString('session', true).trim();
    const bidirectional = i.options.getBoolean('bidirectional') ?? false;
    const isAgentRef = raw.startsWith('agent:') || roomsByAgentId.has(raw);
    const agentId = raw.startsWith('agent:') ? raw.slice('agent:'.length) : raw;

    if (sub === 'allow') {
      if (isAgentRef) {
        const target = roomsByAgentId.get(agentId);
        if (!target) throw new UserError(`No relay agent has the id \`${agentId}\`.`);
        if (target.record.guildId === i.guildId) throw new UserError(`**${target.name}** is already in this server.`);
        if (!serverPeers.some((p) => p.agentId === target.record.agent.id)) {
          serverPeers.push({ agentId: target.record.agent.id, guildId: target.record.guildId, addedAt: Date.now() });
        }
        let reverseNote = '';
        if (bidirectional) {
          const reverseList = (allServerPeers[target.record.guildId] ??= []);
          const currentRoom = this.rooms.get(i.channelId);
          const sources = currentRoom ? [currentRoom] : this.roomsIn(i.guildId);
          const added: string[] = [];
          for (const src of sources) {
            if (!reverseList.some((p) => p.agentId === src.record.agent.id)) {
              reverseList.push({ agentId: src.record.agent.id, guildId: i.guildId, addedAt: Date.now() });
            }
            added.push(src.name);
          }
          reverseNote = added.length
            ? ` (↔ bidirectional: **${this.guildLabel(target.record.guildId)}** may also message ${added.map((n) => `**${n}**`).join(', ')})`
            : ' (no agents in this server yet for the reverse direction)';
        }
        await this.store.save();
        await this.housekeep();
        return void (await i.reply({
          content: `Agents of this server may now message **${this.remoteAgentLabel(target)}** via Relay MCP${reverseNote || ' (→ one-way)'}.`,
          flags: EPHEMERAL,
        }));
      }

      const agyId = raw.startsWith('agy:') ? raw.slice('agy:'.length) : raw;
      const claudeSession = liveClaude.get(raw);
      if (claudeSession) {
        if (this.agentSessionIds().has(raw)) {
          throw new UserError(`\`${claudeSession.name}\` is a relay agent; pick it as a \`[server]\` entry so it routes through Relay MCP.`);
        }
        if (!peers.some((p) => p.sessionId === raw)) {
          peers.push({ sessionId: raw, kind: 'claude', name: claudeSession.name, cwd: claudeSession.cwd, addedAt: Date.now() });
        }
        await this.store.save();
        await this.housekeep();
        return void (await i.reply({
          content: `Agents of this server may now message local Claude session **${claudeSession.name}** (\`${claudeSession.cwd}\`, \`${raw}\`) natively.`,
          flags: EPHEMERAL,
        }));
      }

      if (hasAgySession(agyId)) {
        if (this.agentSessionIds().has(agyId)) {
          throw new UserError(`\`${agyId}\` belongs to a relay agent; pick it as a \`[server]\` entry so it routes through Relay MCP.`);
        }
        if (!peers.some((p) => p.sessionId === agyId)) {
          peers.push({ sessionId: agyId, kind: 'agy', name: `agy-${agyId.slice(0, 8)}`, cwd: '', addedAt: Date.now() });
        }
        await this.store.save();
        await this.housekeep();
        return void (await i.reply({
          content: `Agents of this server may now message local agy conversation \`${agyId}\` natively.`,
          flags: EPHEMERAL,
        }));
      }

      throw new UserError(`No cross-server relay agent, running Claude session, or local agy conversation matches \`${raw}\`.`);
    }

    // revoke
    if (isAgentRef || serverPeers.some((p) => p.agentId === agentId)) {
      const targetEntry = serverPeers.find((p) => p.agentId === agentId);
      const before = serverPeers.length;
      allServerPeers[i.guildId] = serverPeers.filter((p) => p.agentId !== agentId);
      let reverseRemoved = 0;
      const targetGuildId = targetEntry?.guildId ?? roomsByAgentId.get(agentId)?.record.guildId;
      if (bidirectional && targetGuildId && allServerPeers[targetGuildId]) {
        const thisGuildAgentIds = new Set(this.roomsIn(i.guildId).map((r) => r.record.agent.id));
        const revBefore = allServerPeers[targetGuildId]!.length;
        allServerPeers[targetGuildId] = allServerPeers[targetGuildId]!.filter((p) => !thisGuildAgentIds.has(p.agentId));
        reverseRemoved = revBefore - allServerPeers[targetGuildId]!.length;
      }
      await this.store.save();
      await this.housekeep();
      const removed = before !== allServerPeers[i.guildId]!.length;
      return void (await i.reply({
        content: !removed && !reverseRemoved ? 'That cross-server agent was not allowed.' : `Revoked${reverseRemoved ? ' (both directions)' : ''}.`,
        flags: EPHEMERAL,
      }));
    }

    const cleanId = raw.startsWith('agy:') ? raw.slice('agy:'.length) : raw;
    const before = peers.length;
    this.store.data.peers[i.guildId] = peers.filter((p) => p.sessionId !== cleanId);
    await this.store.save();
    await this.housekeep();
    await i.reply({ content: before === this.store.data.peers[i.guildId]!.length ? 'That session was not allowed.' : 'Revoked.', flags: EPHEMERAL });
  }

  /** Directory that relative /file paths start from: the thread's agent, else the first workspace root. */
  private fileBase(channelId: string | null): string {
    const room = channelId ? this.rooms.get(channelId) : undefined;
    return room?.record.agent.cwd ?? resolve(expandHome(this.config.workspaceRoots[0] ?? homedir()));
  }

  /**
   * What /file may show `userId`: the workspace roots and this server's agent
   * directories, never the relay's own data (token!). A directory outside the
   * workspace (an agent the owner started elsewhere) is for the owner only.
   */
  private async fileRoots(guildId: string | null, userId: string): Promise<{ roots: string[]; denied: string[] }> {
    const owner = this.isOwner(userId);
    // Every in-workspace cwd is already covered. Avoid exposing private room
    // paths in errors or autocomplete by listing extra roots only for owners.
    const cwds = owner ? this.roomsIn(guildId).map(r => r.record.agent.cwd) : [];
    return { roots: [...this.config.workspaceRoots.map((r) => resolve(expandHome(r))), ...cwds], denied: [this.config.dataDir] };
  }

  /** An agent directory as `userId` may see it: outside the workspace, only the owner sees where. */
  private async shownDir(cwd: string, userId: string | undefined): Promise<string> {
    return (userId && this.isOwner(userId)) || (await this.inWorkspace(cwd)) ? `\`${cwd}\`` : '*(outside the workspace)*';
  }

  private async cmdFile(i: ChatInputCommandInteraction, typed: string, ephemeral: boolean): Promise<void> {
    const base = this.fileBase(i.channelId);
    const expanded = expandHome(typed);
    const path = await realpath(isAbsolute(expanded) ? expanded : join(base, expanded)).catch(() => null);
    const { roots, denied } = await this.fileRoots(i.guildId, i.user.id);
    // One answer for "missing" and "not yours", so /file cannot probe what exists elsewhere.
    if (!path || !(await withinRoots(path, roots, denied))) {
      throw new UserError(`\`${typed}\` was not found in the directories /file may show: ${roots.map((r) => `\`${r}\``).join(', ')}`);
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

  private async status(channelId: string, guildId: string | null, userId: string): Promise<string> {
    const icon = { syncing: '🔄 syncing', unknown: '❓ unknown', idle: '💤 idle', working: '⏳ working', stopped: '⏹️ stopped' };
    const room = this.rooms.get(channelId);
    if (!room) {
      const rooms = await this.visibleRooms(guildId, userId);
      const others = await this.rewritten.list(guildId, userId);
      if (rooms.length + others.length === 0) return 'No agents in this server yet. Use /new.';
      return rooms
        .map((r) => {
          const m = r.record.agent.model ?? r.record.agent.detectedModel;
          return `<#${r.id}> **${r.name}** · ${r.record.agent.kind}${m ? ` · ${m}` : ''} · ${icon[r.state]}${r.record.agent.inbox.length ? ` · ${r.record.agent.inbox.length} queued` : ''}`;
        })
        .concat(others)
        .join('\n');
    }
    const a = room.record.agent;
    const model = a.model ?? a.detectedModel;
    return [
      `**${a.handle}** · ${a.kind}${model ? ` · ${model}` : ''} · ${modeLabel(a)} · ${icon[room.state]}${room.record.listen ? ' · 👂 listening' : ''}${a.mcps?.length ? ` · 🔌 ${a.mcps.join(', ')}` : ''}`,
      // tmux and session ids are local handles: the owner's business.
      this.isOwner(userId)
        ? `-# \`${a.cwd}\` · \`tmux attach -t ${a.tmux}\`${a.sessionId ? ` · session \`${a.sessionId}\`` : ''}`
        : `-# ${await this.shownDir(a.cwd, userId)}`,
      ...(a.inputBlocked ? ['⚠️ Terminal input uncertain. Inspect /screen and restart the CLI before sending more.'] : []),
      ...(a.starting ? ['⏳ Waiting for startup inputs.'] : []),
      ...(a.deliveryIssues?.length ? [`⚠️ Recent delivery issues: ${a.deliveryIssues.slice(-5).map(d => `${d.stream} #${d.offset} ${d.failed ? 'failed' : 'unconfirmed'} <t:${Math.floor(d.at / 1000)}:R>`).join(', ')}`] : []),
      ...(a.inbox.length ? [`📨 ${a.inbox.length} queued: ${a.inbox.map((m) => m.from).join(', ')}`] : []),
    ].join('\n');
  }

  private async button(i: ButtonInteraction): Promise<void> {
    const parsed = parseButtonId(i.customId);
    if (!parsed) return;
    if (parsed.action === 'help') {
      const topic = isHelpTopic(parsed.arg) && (parsed.arg !== 'owner' || this.isOwner(i.user.id)) ? parsed.arg : 'start';
      return void (await i.update(this.help(topic, i)));
    }
    const room = this.rooms.get(parsed.channelId);
    // Bind the action to the thread where the interaction actually happened.
    if (!room || room.id !== i.channelId || room.record.guildId !== i.guildId) throw new UserError('This thread no longer has an agent.');
    const session = room.session;

    if (parsed.action === 'fork') {
      // "Continue in a thread" under an /ask answer: fork the side question's own session.
      await i.deferReply();
      const sessionId = parsed.arg.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
      const fork = await this.forkAgent(room, sessionId, { member: i.user.id });
      await i.message.edit({ components: [] }).catch(() => {});
      await i.editReply(`🔀 Continuing in <#${fork.id}>`);
      return;
    }
    if (parsed.action === 'subagents') {
      const page = Math.max(0, Number.parseInt(parsed.arg.split('.')[1] ?? '0', 10) || 0);
      await i.update({ ...this.renderSubagentsView(room, page), allowedMentions: { parse: [] } });
      return;
    }
    if (parsed.action === 'stopsub') {
      const sub = room.subagents.find((x) => x.key === parsed.arg);
      if (!sub || !(await this.subagents.stop(sub))) throw new UserError('That subagent is not working any more.');
      this.ctx.log(`subagent ${sub.key} stopped by ${i.user.id}`);
      await i.update({ ...this.renderSubagentsView(room), allowedMentions: { parse: [] } });
      return;
    }
    if (parsed.action === 'tools') {
      // Two-level paginated activity view: Level 1 summary -> Level 2 full details, all in one ephemeral message.
      const [activityId = '', rawMode, rawPage] = parsed.arg.split('.');
      const steps = await room.activitySteps(activityId);
      if (!steps) throw new UserError('Those steps are no longer available.');
      const isUpdate = rawMode === 's' || rawMode === 'd';
      const mode: 'summary' | 'details' = rawMode === 'd' ? 'details' : 'summary';
      const code = mode === 'details' ? 'd' : 's';
      const reqPage = Math.max(0, Number.parseInt(rawPage ?? '0', 10) || 0);
      const sourceUrl = isUpdate ? i.message.content.match(/https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+/)?.[0] : i.message.url;
      const { content, page, totalPages } = paginateActivity(steps, mode, reqPage, room.record.agent.cwd, undefined, sourceUrl);
      const row = new ActionRowBuilder<ButtonBuilder>();
      if (totalPages > 1) {
        row.addComponents(
          new ButtonBuilder()
            .setCustomId(buttonId('tools', room.id, room.name, `${activityId}.${code}.${Math.max(0, page - 1)}`))
            .setLabel('◀ Prev')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page === 0),
          new ButtonBuilder()
            .setCustomId(buttonId('tools', room.id, room.name, `${activityId}.${code}.cur`))
            .setLabel(`${page + 1} / ${totalPages}`)
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(true),
          new ButtonBuilder()
            .setCustomId(buttonId('tools', room.id, room.name, `${activityId}.${code}.${Math.min(totalPages - 1, page + 1)}`))
            .setLabel('Next ▶')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page >= totalPages - 1),
        );
      }
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(buttonId('tools', room.id, room.name, `${activityId}.${mode === 'summary' ? 'd' : 's'}.0`))
          .setLabel(mode === 'summary' ? '🔍 View details' : '📋 Summary')
          .setStyle(mode === 'summary' ? ButtonStyle.Primary : ButtonStyle.Secondary),
      );
      if (isUpdate) await i.update({ content, components: [row], allowedMentions: { parse: [] } });
      else await i.reply({ content, components: [row], flags: EPHEMERAL, allowedMentions: { parse: [] } });
      return;
    }
    if (parsed.action === 'restart') {
      this.mayManage(room, i.user.id, 'restart');
      await i.update({ components: [] });
      await room.restart();
      return;
    }
    await i.deferUpdate();
    let pressed = '';
    if (parsed.action === 'key') {
      const [key = '', token = ''] = parsed.arg.split('.');
      const named = CONTROL_KEYS[key];
      if (named && !this.isOwner(i.user.id)) {
        await i.followUp({ content: 'Only the relay owner can press terminal keys. Answering an open menu works for everyone.', flags: EPHEMERAL });
        return;
      }
      if (!token || !(await session.pressPanel(token, key, named?.key))) {
        await i.followUp({ content: 'That terminal view expired. Check the refreshed panel before answering.', flags: EPHEMERAL });
      } else {
        pressed = ` · pressed ${named?.label ?? key} (<@${i.user.id}>)`;
        await sleep(900);
      }
    }
    const screen = await session.screen();
    const title = `🖥️ **${room.name}**${pressed}`;
    const panel = terminalPanel({ token: room.session.panelToken(screen), channelId: room.id, handle: room.name, screen, menu: findMenu(screen), title });
    await i.editReply({ content: panel.content, components: panel.components, allowedMentions: { parse: [] } });
  }

  // ---- autocomplete --------------------------------------------------------------

  private async autocomplete(i: AutocompleteInteraction): Promise<void> {
    if (!this.allowed(i.user.id, i.guildId)) return i.respond([]);
    const focused = i.options.getFocused(true);
    const value = String(focused.value);
    const kind = i.options.getString('agent') ?? this.rooms.get(i.channelId)?.record.agent.kind ?? this.config.defaultAgent;
    let choices: { name: string; value: string }[] = [];
    if (focused.name === 'dir') {
      choices = await this.completeDir(value, i.guildId, i.user.id);
    } else if (focused.name === 'mcps') {
      const parts = value.split(',');
      const prefix = parts.slice(0, -1).map((p) => p.trim()).filter(Boolean);
      const selectedLower = new Set(prefix.map((p) => p.toLowerCase()));
      const fragment = (parts.at(-1) ?? '').trim().toLowerCase();
      choices = Object.entries(this.config.mcps)
        .filter(([name]) => !selectedLower.has(name.toLowerCase()))
        .filter(([name, cfg]) => !fragment || name.toLowerCase().includes(fragment) || (cfg.description ?? '').toLowerCase().includes(fragment))
        .map(([name, cfg]) => {
          const full = [...prefix, name].join(', ');
          const label = cfg.description ? `${full} — ${cfg.description}` : full;
          return { name: label.slice(0, 100), value: full.slice(0, 100) };
        });
    } else if (focused.name === 'path') {
      const base = this.fileBase(i.channelId);
      const { roots, denied } = await this.fileRoots(i.guildId, i.user.id);
      const inside = (p: string) => roots.some((r) => (p + '/').startsWith(r.replace(/\/?$/, '/'))) && !denied.some((d) => (p + '/').startsWith(d + '/'));
      choices = (await completePath(value, base))
        .filter(inside)
        .map((p) => {
          const shown = p.startsWith(base + '/') ? p.slice(base.length + 1) : p;
          return { name: shown.length > 100 ? '…' + shown.slice(-99) : shown, value: p.slice(0, 100) };
        });
    } else if (focused.name === 'session') {
      if (!this.isOwner(i.user.id) || !i.guildId) return i.respond([]);
      const allowedLocal = this.store.data.peers[i.guildId] ?? [];
      const allowedServer = this.store.data.serverPeers?.[i.guildId] ?? [];
      const roomsByAgentId = new Map([...this.rooms.values()].map((r) => [r.record.agent.id, r]));
      const typed = value.toLowerCase();
      if (i.options.getSubcommand() === 'revoke') {
        const serverChoices = allowedServer.map((p) => {
          const r = roomsByAgentId.get(p.agentId);
          const label = r ? `[server] ${this.remoteAgentLabel(r)} (${r.record.agent.kind})` : `[server] ${p.agentId}`;
          return { name: label.slice(0, 100), value: `agent:${p.agentId}` };
        });
        const localChoices = allowedLocal.map((p) => {
          const kind = p.kind ?? 'claude';
          const label = `[local ${kind}] ${p.name}${p.cwd ? ` · ${p.cwd}` : ''} · ${p.sessionId.slice(0, 8)}`;
          return { name: label.slice(0, 100), value: kind === 'agy' ? `agy:${p.sessionId}` : p.sessionId };
        });
        choices = [...serverChoices, ...localChoices];
      } else {
        const agentSids = this.agentSessionIds();
        const serverChoices = [...this.rooms.values()]
          .filter((r) => r.record.guildId !== i.guildId && !allowedServer.some((p) => p.agentId === r.record.agent.id))
          .map((r) => ({
            name: `[server] ${this.remoteAgentLabel(r)} (${r.record.agent.kind}, ${r.state})`.slice(0, 100),
            value: `agent:${r.record.agent.id}`,
          }));
        const claudeChoices = localSessions()
          .filter((s) => !agentSids.has(s.sessionId) && !allowedLocal.some((p) => p.sessionId === s.sessionId))
          .map((s) => ({
            name: `[local claude] ${s.name} · ${s.cwd} · ${s.sessionId.slice(0, 8)}`.slice(0, 100),
            value: s.sessionId,
          }));
        const agyChoices = localAgySessions(15)
          .filter((s) => !agentSids.has(s.sessionId) && !allowedLocal.some((p) => p.sessionId === s.sessionId))
          .map((s) => ({
            name: `[local agy] ${s.sessionId}`.slice(0, 100),
            value: `agy:${s.sessionId}`,
          }));
        choices = [...serverChoices, ...claudeChoices, ...agyChoices];
      }
      choices = choices.filter((c) => !typed || c.name.toLowerCase().includes(typed) || c.value.toLowerCase().includes(typed));
    } else if (focused.name === 'channel') {
      if (!i.guildId) return i.respond([]);
      const owner = this.isOwner(i.user.id);
      const typed = value.toLowerCase();
      const guilds = owner
        ? [this.client.guilds.cache.get(i.guildId), ...[...this.client.guilds.cache.values()].filter((g) => g.id !== i.guildId && this.servesGuild(g.id))].filter(
            (g): g is Guild => Boolean(g),
          )
        : [this.client.guilds.cache.get(i.guildId)].filter((g): g is Guild => Boolean(g));
      const scope = this.channelScope(i.channelId);
      if (!scope.parentId) return i.respond([]);
      for (const g of guilds) {
        const prefix = g.id === i.guildId ? '' : `${this.guildLabel(g.id)} / `;
        const list = [...g.channels.cache.values()]
          .filter((c) => {
            if (c.type !== ChannelType.GuildText && c.type !== ChannelType.GuildAnnouncement) return false;
            if (!owner && scope.isPrivate && scope.parentId !== c.id) return false;
            if (scope.privateThreadId && c.type !== ChannelType.GuildText) return false;
            if (!owner && !c.permissionsFor(i.user.id)?.has(['ViewChannel', 'SendMessagesInThreads'])) return false;
            return true;
          })
          .sort((a, b) => a.name.localeCompare(b.name));
        for (const c of list) {
          const label = `${prefix}#${c.name}`.slice(0, 100);
          if (!typed || label.toLowerCase().includes(typed) || c.id === typed) choices.push({ name: label, value: c.id });
        }
      }
    } else if (focused.name === 'model') {
      const models = (await adapters[kind]?.models?.()) ?? [];
      const typed = value.trim();
      choices = models
        .filter((m) => !typed || m.value.includes(typed) || m.label.toLowerCase().includes(typed.toLowerCase()))
        .map((m) => ({ name: m.label.slice(0, 100), value: m.value }));
      // Any model name works; offer exactly what was typed when it is not in the list.
      if (typed && !models.some((m) => m.value === typed)) choices.push({ name: typed, value: typed });
    }
    await i.respond(choices.slice(0, 25));
  }

  /** Private /subagents dashboard: sectioned (Running / Waiting / Done) and paginated (5 per page) with Refresh & step buttons. */
  private renderSubagentsView(room: Room, reqPage = 0): { content: string; components: ActionRowBuilder<ButtonBuilder>[] } {
    const PER_PAGE = 5;
    const order = { running: 0, waiting: 1, done: 2 };
    const all = [...room.session.subagents.values()].sort((a, b) => {
      if (a.status !== b.status) return order[a.status] - order[b.status];
      return b.startedAt - a.startedAt;
    });
    const runningCount = all.filter((s) => s.status === 'running').length;
    const waitingCount = all.filter((s) => s.status === 'waiting').length;
    const doneCount = all.length - runningCount - waitingCount;
    const totalPages = Math.max(1, Math.ceil(all.length / PER_PAGE));
    const page = Math.min(Math.max(0, reqPage), totalPages - 1);
    const slice = all.slice(page * PER_PAGE, (page + 1) * PER_PAGE);

    const fmtDur = (ms: number) => {
      const s = Math.max(1, Math.round(ms / 1000));
      return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
    };
    const fmtItem = (sub: (typeof slice)[number], num: number) => {
      const dur = fmtDur((sub.endedAt ?? Date.now()) - sub.startedAt);
      if (sub.status === 'waiting') return `${num}. ⏳ **${sub.label}** · waiting for background work (${dur}) · ${sub.steps.length} steps`;
      if (sub.status === 'running') {
        const last = sub.steps.at(-1);
        const cur = last ? ` · ${stepLabel(last)}` : '';
        return `${num}. 🟠 **${sub.label}** · running (${dur}) · ${sub.steps.length} steps${cur}`;
      }
      const summary = sub.steps.length ? countSteps(sub.steps) : '0 steps';
      return `${num}. ✅ **${sub.label}** · done (${dur}) · ${summary}`;
    };

    const pageInfo = totalPages > 1 ? ` · Page ${page + 1}/${totalPages}` : '';
    const header = all.length
      ? `**Subagents of ${room.name}** (🟠 ${runningCount} running${waitingCount ? ` · ⏳ ${waitingCount} waiting` : ''} · ✅ ${doneCount} done${pageInfo})`
      : `**Subagents of ${room.name}**${room.subagents.length ? '' : '\nNo subagents recorded in this session yet.'}`;

    const sections: string[] = [];
    const pageRunning = slice.map((s, i) => ({ s, num: page * PER_PAGE + i + 1 })).filter(({ s }) => s.status === 'running');
    const pageWaiting = slice.map((s, i) => ({ s, num: page * PER_PAGE + i + 1 })).filter(({ s }) => s.status === 'waiting');
    const pageDone = slice.map((s, i) => ({ s, num: page * PER_PAGE + i + 1 })).filter(({ s }) => s.status === 'done');
    if (pageRunning.length) sections.push(`**🟠 Running**\n${pageRunning.map(({ s, num }) => fmtItem(s, num)).join('\n')}`);
    if (pageWaiting.length) sections.push(`**⏳ Waiting**\n${pageWaiting.map(({ s, num }) => fmtItem(s, num)).join('\n')}`);
    if (pageDone.length) sections.push(`**✅ Done**\n${pageDone.map(({ s, num }) => fmtItem(s, num)).join('\n')}`);
    // From spawn_subagent, apart from the CLI's own.
    const spawned = room.subagents.slice(0, 5);
    if (spawned.length) {
      sections.unshift(`**🧩 On chosen models**\n${spawned.map((x) => `- ${x.status === 'running' ? '🟠' : '▫️'} **${x.id}** · ${x.title} · ${x.status} (${subagentDuration(x)})`).join('\n')}`);
    }
    const content = sections.length ? `${header}\n\n${sections.join('\n\n')}`.slice(0, 1950) : header;

    const components: ActionRowBuilder<ButtonBuilder>[] = [];
    const stepButtons = slice
      .map((sub, i) => ({ sub, num: page * PER_PAGE + i + 1 }))
      .filter(({ sub }) => sub.steps.length > 0)
      .map(({ sub, num }) =>
        new ButtonBuilder()
          .setCustomId(buttonId('tools', room.id, room.name, sub.activityId))
          .setLabel(`${num}. ${sub.label.slice(0, 18)} (${sub.steps.length})`)
          .setStyle(ButtonStyle.Primary),
      );
    const stopButtons = spawned.filter((x) => x.status === 'running').map((x) =>
      new ButtonBuilder().setCustomId(buttonId('stopsub', room.id, room.name, x.key)).setLabel(`Stop ${x.id}`).setStyle(ButtonStyle.Danger));
    if (stopButtons.length) components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(...stopButtons));
    if (stepButtons.length) components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(...stepButtons));

    const nav = new ActionRowBuilder<ButtonBuilder>();
    if (totalPages > 1) {
      nav.addComponents(
        new ButtonBuilder()
          .setCustomId(buttonId('subagents', room.id, room.name, `p.${Math.max(0, page - 1)}`))
          .setLabel('◀ Prev')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page === 0),
        new ButtonBuilder()
          .setCustomId(buttonId('subagents', room.id, room.name, 'p.cur'))
          .setLabel(`${page + 1} / ${totalPages}`)
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(true),
        new ButtonBuilder()
          .setCustomId(buttonId('subagents', room.id, room.name, `p.${Math.min(totalPages - 1, page + 1)}`))
          .setLabel('Next ▶')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page >= totalPages - 1),
      );
    }
    nav.addComponents(
      new ButtonBuilder().setCustomId(buttonId('subagents', room.id, room.name, `r.${page}`)).setLabel('🔄 Refresh').setStyle(ButtonStyle.Secondary),
    );
    components.push(nav);
    return { content, components };
  }

  /** Directory completion: recent agent dirs and roots, then path-prefix completion. */
  private async completeDir(value: string, guildId: string | null, userId: string): Promise<{ name: string; value: string }[]> {
    const owner = this.isOwner(userId);
    const rootDirs = this.config.workspaceRoots.map((r) => resolve(expandHome(r)));
    const under = (p: string) => rootDirs.some((root) => p === root || p.startsWith(root.replace(/\/?$/, '/')));
    // Everyone but the owner browses only inside the workspace roots.
    if (!owner && value.includes('/') && !(await this.inWorkspace(dirname(expandHome(value).replace(/\/$/, '/x'))))) value = '';
    if (!value.includes('/')) {
      const recent = (await this.visibleRooms(guildId, userId))
        .map((r) => r.record.agent.cwd)
        .filter((d) => owner || under(d));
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

