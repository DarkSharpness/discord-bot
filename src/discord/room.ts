import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Client, type Message, type SendableChannels } from 'discord.js';
import { AgentSession, hasTerminalControls, matchInputs, normalize, ReplyDeliveryError, UserError, type AgentSink, type SubagentState } from '../agent-session.ts';
import { UncertainPaste } from '../tmux.ts';
import { adapterFor } from '../agents/index.ts';
import type { Config } from '../config.ts';
import { activityLine, countSteps, type Step } from '../format/activity.ts';
import { renderReply } from '../format/render.ts';
import { AGENT_MESSAGE_PREFIX, agentMessage, relayInstructions } from '../instructions.ts';
import { localSessions, targetName } from '../claude-registry.ts';
import type { ControlEntry, ControlReply, OutboxEntry } from '../mcp/server.ts';
import type { Checkpoint, InboxMessage, RoomRecord, Store, TrackedMessage } from '../store.ts';
import { withinRoots } from './files.ts';
import { buttonId, restartButton, terminalPanel } from './panels.ts';
import { agentWindow } from './routing.ts';
import type { Identity, Post, Poster } from './poster.ts';

export interface RelayContext {
  client: Client;
  config: Config;
  poster: Poster;
  store: Store;
  log(message: string): void;
  claimedTranscripts(except: string): Set<string>;
  /** Stable file for a room’s visible agents. */
  directoryFile(guildId: string, channelId?: string): string;
  /** Deliver a send_message from one agent to another agent of the same server. */
  routeAgentMessage(from: Room, entry: OutboxEntry, sourceUrl: string): Promise<void>;
  /** Whether `name` is a relay agent of the server (rather than a subagent or a local session). */
  isAgent(guildId: string, name: string): boolean;
  maySubmit(room: Room, member: string, text: string): boolean;
  spawnAgent(from: Room, request: Extract<ControlEntry, { type: 'spawn' }>, member: string): Promise<Room>;
  /** An agent of the same server spawned by `from`. */
  spawnedAgent(from: Room, name: string): Room | undefined;
}

/** Tool lines shown as one message that is edited as it grows. */
/** The tool calls between two pieces of agent text: one Discord message, edited as it grows. */
interface Activity {
  id: string;
  steps: Step[];
  /** showTools 'full': the lines of the current message. */
  lines: string[];
  /** Steps (or lines) already on Discord. */
  posted: number;
  message?: Message;
  timer?: NodeJS.Timeout;
  failed?: boolean;
}

/** Reactions: waiting (relay inbox or the agent's input queue) → read by the agent → its turn ended. */
const QUEUED = '⏳';
const WORKING = '👀';
const DONE = '✅';
const RECALLED = '🗑️';
/** Offered next to ⏳: one tap recalls the message (see Relay.onReaction). */
const RECALL = '↩️';
const ACTIVITY_DEBOUNCE_MS = 1200;
const TYPING_REFRESH_MS = 8000;
const TYPING_MAX_MS = 60 * 60 * 1000;
/** Parse Discord signed attachment URL expiry (`?ex=<hex>`) in ms, or null if not a signed Discord URL. */
export function discordUrlExpiryMs(url: string): number | null {
  try {
    const ex = new URL(url).searchParams.get('ex');
    if (!ex || !/^[0-9a-f]+$/i.test(ex)) return null;
    const ms = Number.parseInt(ex, 16) * 1000;
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

const INLINE_MESSAGE_LIMIT = 3000;
const AVATAR_REFRESH_LEAD_MS = 60 * 60 * 1000;

/** A Discord thread and its one agent. Owns the agent's session and everything it shows in Discord. */
export class Room {
  readonly record: RoomRecord;
  readonly session: AgentSession;
  /** Last human who spoke here; pinged on permission prompts. */
  lastSpeaker: string | undefined;
  private readonly ctx: RelayContext;
  private output: Promise<unknown> = Promise.resolve();
  private activity: Activity | undefined;
  private typing: NodeJS.Timeout | undefined;
  private typingSince = 0;
  /** The agent's reply messages in the current turn (for its checkpoint). */
  private get turnMessages(): string[] { return this.session.progress.replyIds; }
  private set turnMessages(ids: string[]) { this.session.progress.replyIds = ids; }
  /** Recently seen Discord messages, so reactions need no fetch. */
  private readonly messages = new Map<string, Message>();
  private draining = false;
  private pauseNoticed = false;
  /** Only one confirmed Discord author may authorize spawn in a turn. */
  private requester?: string;
  private requesterSince = 0;
  private ambiguous = false;
  private readonly reactions = new Map<string, Promise<void>>();
  private checkingStartup = false;
  private startupReady = false;
  private startingProcess = false;
  private startupWarning = false;
  /** The agent asked to stop itself once its turn ends. */
  private stopAfterTurn = false;

  constructor(record: RoomRecord, ctx: RelayContext) {
    this.record = record;
    this.ctx = ctx;
    const agent = record.agent;
    this.session = new AgentSession(agent, adapterFor(agent.kind), this.sink(), {
      dataDir: ctx.config.dataDir,
      terminal: ctx.config.terminal,
      launch: ctx.config.agents[agent.kind] ?? { command: agent.kind, args: [] },
      // A getter, so a launch after /rename uses the new name.
      get instructions() {
        return relayInstructions(agent.handle);
      },
      directoryFile: ctx.directoryFile(record.guildId, record.channelId),
      save: () => ctx.store.save(),
      claimedTranscripts: () => ctx.claimedTranscripts(agent.id),
      log: ctx.log,
    });
  }

  /** A record for a new agent, not yet launched. */
  static newRecord(o: {
    channelId: string;
    guildId: string;
    name: string;
    kind: string;
    cwd: string;
    model?: string;
    mode?: string;
  }): RoomRecord {
    const id = randomUUID();
    return {
      channelId: o.channelId,
      guildId: o.guildId,
      agentTurns: 0,
      relayMessages: [],
      agent: {
        id,
        handle: o.name,
        kind: o.kind,
        cwd: o.cwd,
        tmux: `relay-${o.name}-${id.slice(0, 6)}`,
        model: o.model,
        mode: o.mode,
        launchedAt: Date.now(),
        status: 'exited',
        transcriptOffset: 0,
        eventsOffset: 0,
        outboxOffset: 0,
        inbox: [],
      },
    };
  }

  get id(): string {
    return this.record.channelId;
  }

  get name(): string {
    return this.record.agent.handle;
  }

  get avatarURL(): string | undefined {
    const custom = this.record.avatar?.url?.trim();
    if (custom && /^https:\/\//i.test(custom)) return custom;
    const url = this.ctx.config.agents[this.record.agent.kind]?.avatarURL?.trim();
    return url && /^https:\/\//i.test(url) ? url : undefined;
  }

  /** Refresh a Discord-uploaded avatar's signed CDN URL if it is within 1 hour of expiring. */
  async ensureFreshAvatar(): Promise<string | undefined> {
    const av = this.record.avatar;
    if (av?.channelId && av.messageId) {
      const exp = discordUrlExpiryMs(av.url);
      if (exp !== null && Date.now() >= exp - AVATAR_REFRESH_LEAD_MS) {
        try {
          const ch = await this.ctx.client.channels.fetch(av.channelId);
          if (ch?.isTextBased()) {
            const msg = await ch.messages.fetch(av.messageId);
            const fresh = msg.attachments.first()?.url;
            if (fresh && fresh !== av.url) {
              av.url = fresh;
              void this.ctx.store.save();
            }
          }
        } catch {}
      }
    }
    return this.avatarURL;
  }

  private identity(name = this.name, avatarURL = this.avatarURL): Identity {
    return avatarURL ? { name, avatarURL } : { name };
  }

  /** Recover interrupted writes as unknown, never as fresh queue entries. */
  restore(): void {
    const a = this.record.agent;
    for (const t of this.inFlight) {
      if (!t.submitting) continue;
      t.uncertain = true;
      delete t.submitting;
      a.inputBlocked = true;
      if (!t.silent) void this.react(t.id, '❓');
    }
    if (a.inbox[0]?.attempting) {
      const item = a.inbox.shift()!;
      a.inputBlocked = true;
      if (item.noticeId) void this.react(item.noticeId, '❓');
      void this.session.deliveryIssue({ stream: 'input', offset: item.at, at: Date.now() }).catch(() => {});
    }
    if (a.inputBlocked) void this.ctx.store.save();
    // A process restart may have interrupted the last Discord reaction update.
    for (const t of this.inFlight) {
      if (!t.silent && !t.uncertain) void this.react(t.id, t.read ? WORKING : QUEUED, this.canRecall && !t.agent);
    }
    if (a.status === 'running') {
      this.session.prepareRestore();
      this.session.watch();
      if (a.starting && !a.inputBlocked) void this.afterStart();
    }
  }

  /** Reserve the initial input before the room is visible to new messages. */
  beginStartup(prompt?: string, member?: string): void {
    const a = this.record.agent;
    a.starting = true;
    this.startingProcess = true;
    this.startupReady = false;
    this.startupWarning = false;
    if (prompt) a.inbox.unshift({
      id: randomUUID(), at: Date.now(), text: prompt, from: 'initial task', fromId: '',
      origin: member ? 'initial' : 'task', userId: member,
    });
  }

  async restart(force = false): Promise<void> {
    if (this.startingProcess) throw new UserError('Already starting.');
    const alive = await this.session.alive();
    if (alive && !force) throw new UserError(`${this.name} is already running.`);
    if (this.startingProcess) throw new UserError('Already starting.');
    this.beginStartup();
    try {
      if (alive) await this.session.stopQuietly();
      await this.settle(false);
      await this.session.start(this.record.agent.sessionId);
    } finally {
      this.startingProcess = false;
    }
    void this.afterStart();
  }

  async afterStart(): Promise<void> {
    this.startingProcess = false;
    if (this.checkingStartup) return;
    const a = this.record.agent;
    const launch = a.launchedAt;
    this.checkingStartup = true;
    try {
      const state = await this.session.waitUntilReady();
      if (launch !== a.launchedAt || a.status !== 'running') return;
      if (state === 'ready') {
        this.startupReady = true;
        await this.drain();
      } else if (state === 'timeout' && !this.startupWarning) {
        this.startupWarning = true;
        await this.notice('⚠️ Startup is still waiting for the terminal. Inputs remain queued. Check /screen.');
      }
    } catch {
      this.ctx.log(`${this.name}: startup not confirmed, will retry`);
    } finally {
      this.checkingStartup = false;
    }
  }

  async close(): Promise<void> {
    await this.session.kill();
    this.stopTyping();
  }

  // ---- Discord output ------------------------------------------------------------

  async channel(): Promise<SendableChannels> {
    const channel = await this.ctx.client.channels.fetch(this.id);
    if (!channel?.isSendable()) throw new Error(`Channel ${this.id} is not available`);
    if (channel.isThread() && channel.archived) await channel.setArchived(false);
    return channel;
  }

  /** Run Discord output strictly in order. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.output.catch(() => {}).then(task);
    this.output = next.catch((error) => this.ctx.log(`room ${this.id}: ${(error as Error).message}`));
    return next;
  }

  /** Resolving and unarchiving the destination is safe to repeat. Never wrap the message POST. */
  private async prepareChannel(): Promise<SendableChannels> {
    for (const delay of [300, 1200, 0]) {
      try {
        return await this.channel();
      } catch (error) {
        const { status, code } = (error ?? {}) as { status?: number; code?: string };
        const transient = (status && status >= 500 && status < 600) ||
          ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code ?? '');
        if (!delay || !transient) break;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    throw new UserError('Discord channel unavailable before sending.');
  }

  /** Post as `as` (an agent or forwarded identity) or as the relay itself. */
  post(post: Post, as?: Identity): Promise<Message> {
    return this.enqueue(async () => {
      let identity = as;
      if (identity && this.record.avatar && identity.avatarURL === this.record.avatar.url) {
        const fresh = await this.ensureFreshAvatar();
        identity = fresh ? { ...identity, avatarURL: fresh } : { name: identity.name };
      }
      const message = await this.ctx.poster.send(await this.prepareChannel(), post, identity);
      this.remember(message.id);
      return message;
    });
  }

  notice(content: string, extra: Omit<Post, 'content'> = {}): Promise<Message> {
    return this.post({ content, ...extra });
  }

  private remember(messageId: string): void {
    this.record.relayMessages.push(messageId);
    if (this.record.relayMessages.length > 300) this.record.relayMessages.splice(0, this.record.relayMessages.length - 300);
  }

  isRelayMessage(id: string): boolean {
    return this.record.relayMessages.includes(id);
  }

  private async render(text: string): Promise<Post[]> {
    const { config } = this.ctx;
    return renderReply(text, {
      cwd: this.record.agent.cwd,
      maxParts: config.maxReplyParts,
      maxUploadBytes: config.maxUploadBytes,
      allowEmbed: async (path) => !(await withinRoots(path, [config.dataDir], [])), // the relay's token lives there
    });
  }

  // ---- input ---------------------------------------------------------------------

  private humanInput = Promise.resolve();

  acceptHuman(task: () => Promise<void>): Promise<void> {
    const next = this.humanInput.then(task);
    this.humanInput = next.catch(() => {});
    return next;
  }

  async fromHuman(text: string, message?: Message, userId = message?.author.id, command = false): Promise<void> {
    const a = this.record.agent;
    if (a.inputBlocked) throw new UserError('Previous input uncertain. Inspect /screen and restart the CLI before sending more.');
    if (message) this.messages.set(message.id, message);
    if (userId && !this.ctx.maySubmit(this, userId, text)) throw new UserError('This input is no longer permitted.');
    if (a.starting) {
      if (!this.startingProcess && a.status !== 'running') throw new UserError('Agent stopped. Restart it first.');
      const id = message?.id ?? randomUUID();
      a.inbox.push({ id, noticeId: message?.id, fromId: userId ?? '', from: 'user', userId, command,
        at: Date.now(), text, origin: 'human' });
      if (message) void this.react(id, QUEUED, true);
      await this.ctx.store.save();
      return this.drain();
    }
    await this.submit(text, message?.id, userId, command);
    void this.drain();
  }

  /** Register before paste: a transcript event may arrive before send resolves. */
  private async submit(text: string, id?: string, userId?: string, command = false, queued?: InboxMessage): Promise<void> {
    const tracked: TrackedMessage = { id: id ?? randomUUID(), silent: !id, userId, text, submitting: true,
      agent: !!queued && !queued.origin, state: 'waiting', read: false, sentAt: Date.now() };
    if (queued) queued.attempting = true;
    this.inFlight.push(tracked);
    try {
      await this.ctx.store.save();
      if (id && !command && !tracked.read) void this.react(id, QUEUED, this.canRecall && !tracked.agent);
      await this.session.send(text);
    } catch (error) {
      const uncertain = error instanceof UncertainPaste || tracked.read;
      this.inFlight = this.inFlight.filter(t => t !== tracked);
      if (queued && !uncertain) delete queued.attempting;
      if (uncertain) {
        this.record.agent.inputBlocked = true;
        if (queued) this.record.agent.inbox.shift();
        this.ambiguous = true;
        await this.session.deliveryIssue({ stream: 'input', at: Date.now(), offset: tracked.sentAt! });
      }
      if (id) void this.react(id, uncertain ? '❓' : queued ? QUEUED : '❌', !!queued && !queued.origin);
      await this.ctx.store.save();
      throw error;
    }
    delete tracked.submitting;
    if (userId) {
      this.lastSpeaker = userId;
      this.record.agentDeliveries = [];
      this.pauseNoticed = false;
    }
    if (command) {
      this.inFlight = this.inFlight.filter(t => t !== tracked);
      if (id) void this.react(id, '📤');
    }
    if (!queued) await this.ctx.store.save().catch(() => this.ctx.log('Could not persist input confirmation.'));
  }

  /** Messages typed into the agent whose turn has not ended yet; stored, so reactions still settle after a restart. */
  private get inFlight(): TrackedMessage[] {
    return (this.record.inFlight ??= []);
  }

  private set inFlight(items: TrackedMessage[]) {
    this.record.inFlight = items;
    void this.ctx.store.save();
  }

  /** The agent's CLI can hand back a message it has not read yet (Claude can; Codex steers it in). */
  private get canRecall(): boolean {
    return !!adapterFor(this.record.agent.kind).inputQueue;
  }

  /** Show one status reaction of the bot's on a message (none: clear them). ⏳ comes with a ↩️ to recall it. */
  private react(messageId: string, emoji: string | null, recallable = true): Promise<void> {
    const previous = this.reactions.get(messageId) ?? Promise.resolve();
    const next = previous.then(() => this.updateReaction(messageId, emoji, recallable))
      .catch(() => this.ctx.log(`${this.name}: reaction update failed`));
    this.reactions.set(messageId, next);
    void next.then(() => {
      if (this.reactions.get(messageId) === next) this.reactions.delete(messageId);
    });
    return next;
  }

  private async updateReaction(messageId: string, emoji: string | null, recallable: boolean): Promise<void> {
    let message = this.messages.get(messageId);
    if (!message) {
      message = await (await this.channel()).messages.fetch(messageId).catch(() => undefined);
      if (!message) return; // deleted
      this.messages.set(messageId, message);
    }
    if (this.messages.size > 200) this.messages.delete(this.messages.keys().next().value!);
    const me = this.ctx.client.user?.id;
    const keep = emoji === QUEUED ? (recallable ? [QUEUED, RECALL] : [QUEUED]) : emoji ? [emoji] : [];
    for (const other of [QUEUED, RECALL, WORKING, DONE, RECALLED, '❓', '❌', '📤']) {
      if (!keep.includes(other)) await message.reactions.cache.get(other)?.users.remove(me).catch(() => {});
    }
    for (const e of keep) await message.react(e).catch(() => {});
  }

  private matchInFlight(text: string): TrackedMessage[] {
    return matchInputs(text, this.inFlight.filter(t => !t.read), item => item.text);
  }

  /** Mutate synchronously. Discord reaction I/O must never delay turn state. */
  private inputState(text: string, state: 'queued' | 'started' | 'absorbed'): void {
    const items = this.matchInFlight(text);
    if (state === 'queued') return;
    if (!items.length) this.ambiguous = true;
    if (items.some(item => this.inFlight.some(other => !other.read && other.userId !== item.userId &&
      normalize(other.text) === normalize(item.text)))) this.ambiguous = true;
    for (const item of items) {
      item.read = true;
      item.state = 'working';
      if (!item.userId || item.uncertain || (this.requester && this.requester !== item.userId)) {
        this.ambiguous = true;
      } else {
        this.requester = item.userId;
        this.requesterSince = item.sentAt ?? Date.now();
      }
      if (!item.silent) void this.react(item.id, WORKING);
    }
    void this.ctx.store.save();
  }

  private async settle(done: boolean, all = !done): Promise<void> {
    const settled = this.inFlight.filter(t => all || t.read);
    if (!settled.length) return;
    this.inFlight = this.inFlight.filter(t => !settled.includes(t));
    await Promise.all(settled.filter(t => !t.silent).map(t => this.react(t.id, done && t.read ? DONE : '❓')));
  }

  /** Lost confirmation is not evidence of completion or permission to resend. */
  private expireInputs(): void {
    const now = Date.now();
    let changed = false;
    for (const t of this.inFlight) {
      if (t.sentAt === undefined) { t.sentAt = now; changed = true; }
      if (t.uncertain || now - t.sentAt < 15 * 60_000 || (t.read && this.session.busy)) continue;
      t.uncertain = true;
      changed = true;
      if (!t.silent) void this.react(t.id, '❓');
    }
    if (changed) void this.ctx.store.save();
  }

  /**
   * The human deleted their message: if it is still waiting in the agent's
   * input queue, take it back. If the agent already read it, it stays sent.
   */
  async recall(messageId: string, deleted = true): Promise<void> {
    const item = this.inFlight.find((t) => t.id === messageId);
    const queued = this.record.agent.inbox;
    const at = queued.findIndex(m => m.origin === 'human' && m.noticeId === messageId);
    if (at >= 0 && !(at === 0 && this.draining)) {
      queued.splice(at, 1);
      await this.ctx.store.save();
      if (!deleted) await this.react(messageId, RECALLED);
      return;
    }
    if (!item || item.state !== 'waiting' || item.uncertain || item.agent) return;
    if (this.inFlight.some(t => t !== item && !t.read && normalize(t.text) === normalize(item.text))) {
      await this.notice('⚠️ Multiple identical inputs are pending. Cannot safely recall just one.');
      return;
    }
    if (!this.canRecall) {
      if (deleted) await this.notice(`-# ${this.record.agent.kind} agents cannot take back a message once it is sent: ${this.name} will still read the deleted one.`);
      return;
    }
    const recalled = await this.session.recall(item.text).catch(() => false);
    if (!recalled) {
      // A missing queue event is not proof that the agent read the message.
      if (!deleted) {
        await this.notice('⚠️ Could not confirm recall. Check /screen before sending again.');
        return;
      }
      this.inFlight = this.inFlight.filter((t) => t !== item);
    } else {
      this.inFlight = this.inFlight.filter((t) => t !== item);
      if (!deleted) await this.react(item.id, RECALLED);
    }
    const quoted = item.text.slice(0, 200).split('\n').map((l) => `> ${l}`).join('\n');
    await this.notice(recalled ? `-# ↩️ Recalled before ${this.name} read it:\n${quoted}` : `-# ${this.name} could not confirm recall of this message:\n${quoted}`);
  }

  /**
   * ↩️ on a 📨 still waiting in the relay inbox: drop it, so the agent never
   * gets it. Returns false if the reaction was not on a queued agent message.
   */
  async recallAgentMessage(noticeId: string, by: string): Promise<boolean> {
    const inbox = this.record.agent.inbox;
    const at = inbox.findIndex((m) => m.noticeId === noticeId);
    if (at < 0 || inbox[at]?.origin || (at === 0 && this.draining)) return false;
    const [item] = inbox.splice(at, 1);
    await this.ctx.store.save();
    await this.react(noticeId, RECALLED);
    await this.notice(`-# ↩️ <@${by}> recalled the message from **${item!.from}** before ${this.name} got it.`);
    return true;
  }

  /**
   * A message from another agent: shown here at once and typed in right away,
   * like Claude's own SendMessage: a busy agent takes it in at its next step
   * (Claude's input queue, Codex steering), never interrupted.
   */
  async receive(entry: OutboxEntry, from: string, fromId: string, sourceUrl: string, fromAvatarURL?: string): Promise<void> {
    const header = `-# 📨 from **${from}** · [source](${sourceUrl})`;
    const [first, ...rest] = await this.render(entry.message);
    const as = this.identity(`📨 ${from}`, fromAvatarURL);
    const notice = await this.post({ ...first, content: `${header}\n${first?.content ?? ''}`.slice(0, 2000), files: first?.files }, as);
    for (const part of rest) await this.post(part, as);
    this.messages.set(notice.id, notice);
    await this.react(notice.id, QUEUED);
    const item: InboxMessage = { id: entry.id, from, fromId, text: entry.message, at: entry.at, sourceUrl, noticeId: notice.id };
    this.record.agent.inbox.push(item);
    await this.ctx.store.save();
    if (this.record.agent.status !== 'running') {
      await this.notice(`-# ${this.name} is stopped; the message waits in its inbox. /restart delivers it.`);
    }
    void this.drain();
  }

  /** Type queued agent messages into the agent while it can take input and the loop guard allows. */
  async drain(): Promise<void> {
    const agent = this.record.agent;
    this.expireInputs();
    if (this.draining || this.startingProcess || agent.inputBlocked) return;
    if (agent.starting && !this.session.canType) this.startupReady = false;
    if (agent.starting && !this.startupReady) {
      if (agent.status === 'running') void this.afterStart();
      return;
    }
    this.draining = true; // one loop at a time; also keeps the head of the inbox from being recalled mid-typing
    try {
      while (agent.inbox.length && this.session.canType && !agent.inputBlocked && (await this.deliverNext()));
      if (agent.starting && !agent.inbox.some(m => m.origin) && this.startupReady) {
        agent.starting = false;
        await this.ctx.store.save();
      }
    } finally {
      this.draining = false;
    }
  }

  /** Type the first inbox message in; false if it must wait (window full, or it could not be typed). */
  private async deliverNext(): Promise<boolean> {
    const agent = this.record.agent;
    const item = agent.inbox[0]!;
    // Only discard deterministic input errors. A stopped CLI, open menu or
    // transport failure must leave the head in place for the next drain.
    const malformed = !item || typeof item.text !== 'string' || typeof item.from !== 'string' ||
      typeof item.id !== 'string' || !Number.isFinite(item.at);
    const denied = !malformed && (item.origin === 'initial' || item.origin === 'human') &&
      (!item.userId || !this.ctx.maySubmit(this, item.userId, item.text));
    if (malformed || denied || hasTerminalControls(item.from) || hasTerminalControls(item.text)) {
      agent.inbox.shift();
      await this.ctx.store.save();
      if (item?.noticeId) void this.react(item.noticeId, '❌');
      const reason = malformed ? 'invalid message format' : denied ? 'permission denied' : 'terminal control characters';
      this.ctx.log(`${this.name}: skipped an inbox message (${reason})`);
      const id = item?.noticeId;
      const link = id ? ` [message](https://discord.com/channels/${this.record.guildId}/${this.id}/${id})` : ' message';
      await this.notice(`⚠️ Could not deliver queued${link} (${reason}). Please correct it and resend.`).catch(() => {});
      return true;
    }
    if (item.origin) {
      try {
        await this.submit(item.text, item.noticeId, item.userId, item.command, item);
      } catch {
        this.startupReady = false;
        return false;
      }
      agent.inbox.shift();
      await this.ctx.store.save();
      return true;
    }
    const { maxAgentTurns: limit, agentMessageWindowMinutes: minutes } = this.ctx.config;
    const { recent, nextAt } = agentWindow(this.record.agentDeliveries ?? [], Date.now(), limit, minutes * 60_000);
    this.record.agentDeliveries = recent;
    if (nextAt !== null) {
      // Housekeeping retries every few seconds, so delivery resumes on its own when the window has room.
      if (agent.starting && agent.inbox.some(m => m.origin === 'human')) {
        // Strict FIFO cannot let a later human input jump a rate-limited entry.
        // The user can recall the blocked relay message instead.
        if (!this.pauseNoticed) await this.notice('⏸️ Startup queue rate-limited. Wait for the window or recall the queued agent message with ↩️.');
        this.pauseNoticed = true;
        return false;
      }
      if (!this.pauseNoticed) {
        this.pauseNoticed = true;
        const when = Number.isFinite(nextAt)
          ? `until <t:${Math.ceil(nextAt / 1000)}:t> (<t:${Math.ceil(nextAt / 1000)}:R>)`
          : 'until a human says something here';
        await this.notice(
          `⏸️ ${limit} agent messages ${minutes > 0 ? `within ${minutes} min` : 'in a row'}: holding ${agent.inbox.length} queued message(s) ${when}. Saying anything here releases them now.`,
        );
      }
      return false;
    }
    this.pauseNoticed = false;
    let file: string | undefined;
    if (item.text.length > INLINE_MESSAGE_LIMIT) {
      const dir = join(this.ctx.config.dataDir, 'messages', agent.id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // A remote sender label contains a slash. Use the stable message ID.
      file = join(dir, `${item.at}-${item.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80)}.md`);
      await writeFile(file, item.text, { mode: 0o600 });
    }
    try {
      await this.submit(agentMessage(item.from, item.text, file), item.noticeId, undefined, false, item);
    } catch (error) {
      if (!(error instanceof UserError)) this.ctx.log(`${this.name}: inbox delivery failed: ${(error as Error).message}`);
      return false; // e.g. a dialog is open: retry on a later drain
    }
    agent.inbox.shift();
    this.record.agentDeliveries = [...(this.record.agentDeliveries ?? []), Date.now()];
    await this.ctx.store.save();
    return true;
  }

  // ---- agent output --------------------------------------------------------------

  private sink(): AgentSink {
    return {
      text: (text) => this.agentText(text),
      tool: async (step) => this.agentTool(step),
      terminalPrompt: async (text) => {
        // After a restart the session no longer knows what the relay typed: a tracked message is ours.
        if (this.matchInFlight(text).length) return this.inputState(text, 'started');
        this.ambiguous = true;
        if (text.startsWith(AGENT_MESSAGE_PREFIX)) return; // our own delivery, already shown as 📨
        const quoted = text.slice(0, 1500).split('\n').map((l) => `> ${l}`).join('\n');
        await this.notice(`-# 🖥️ typed in ${this.name}'s terminal\n${quoted}`);
      },
      error: async (text) => {
        await this.notice(`⚠️ **${this.name}**: ${text.slice(0, 1800)}`);
      },
      busy: () => this.updateTyping(),
      processChanged: () => {
        void this.settle(false);
        this.stopAfterTurn = false;
        this.requester = undefined;
        this.ambiguous = false;
        this.stopTyping();
        clearTimeout(this.activity?.timer);
        this.activity = undefined;
      },
      discardTurn: () => {
        this.turnMessages = [];
        this.requester = undefined;
        this.ambiguous = false;
        void this.settle(false, false);
      },
      turnEnded: (confirmed = true) => {
        this.requester = undefined;
        this.ambiguous = false;
        if (confirmed) this.checkpoint();
        else this.turnMessages = [];
        if (this.stopAfterTurn) {
          this.stopAfterTurn = false;
          void this.settle(confirmed, false).then(() => this.session.kill());
          return;
        }
        void this.settle(confirmed, false).then(() => this.drain());
      },
      attention: async (reason, menu, screen) => {
        await this.closeActivity();
        const ping = this.lastSpeaker ?? this.ctx.config.allowedUsers[0];
        await this.post(terminalPanel({ token: this.session.panelToken(screen), channelId: this.id, handle: this.name, screen, menu, title: `🔐 **${this.name}** — ${reason}`, ping: ping ? [ping] : [] }));
      },
      sessionChanged: async (source) => {
        this.requester = undefined;
        this.turnMessages = [];
        await this.settle(false);
        if (source === 'clear') {
          await this.closeActivity();
          await this.notice(
            `🧹 ───── **${this.name}**'s context was cleared ─────\n` +
              `-# It no longer remembers anything above this line. The old conversation is kept on this machine.`,
          );
          return;
        }
        await this.notice(`-# ↪️ ${this.name} switched to a new session (${source}).`);
      },
      exited: async () => {
        this.requester = undefined;
        this.turnMessages = [];
        await this.settle(false);
        await this.closeActivity();
        this.updateTyping();
        await this.notice(`⏹️ **${this.name}** stopped.`, { components: [restartButton(this.id, this.name)] });
      },
      outgoing: (entry) => this.agentSent(entry),
      nativeSent: async (to, text, blocked) => {
        if (!blocked) return this.nativeMessage('sent', targetName(to), text);
        await this.notice(`-# 🚫 ${this.name} → ${targetName(to)}: native SendMessage refused — ${blocked.slice(0, 300)}`);
      },
      nativeReceived: (from, text) => this.nativeMessage('received', from, text),
      inputState: (text, state) => void this.inputState(text, state),
      subagentStarted: (sub) => this.onSubagentStarted(sub),
      subagentEnded: (sub) => this.onSubagentEnded(sub),
    };
  }

  private async onSubagentStarted(sub: SubagentState): Promise<void> {
    await this.notice(`-# 🤖 subagent **${sub.label}** started`);
  }

  private async onSubagentEnded(sub: SubagentState): Promise<void> {
    const secs = Math.max(1, Math.round(((sub.endedAt ?? Date.now()) - sub.startedAt) / 1000));
    const dur = secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`;
    const summary = sub.steps.length ? ` · ${countSteps(sub.steps)}` : '';
    const components = sub.steps.length
      ? [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(buttonId('tools', this.id, this.name, sub.activityId))
              .setLabel(`Show ${sub.steps.length === 1 ? 'step' : `${sub.steps.length} steps`}`)
              .setStyle(ButtonStyle.Secondary),
          ),
        ]
      : undefined;
    if (sub.steps.length) {
      await mkdir(this.activityDir, { recursive: true, mode: 0o700 });
      await writeFile(join(this.activityDir, `${sub.activityId}.json`), JSON.stringify(sub.steps), { mode: 0o600 });
    }
    await this.notice(`-# 🤖 subagent **${sub.label}** done${summary} (${dur})`, components ? { components } : {});
  }

  private async agentText(text: string): Promise<void> {
    await this.closeActivity();
    const parts = await this.render(text);
    for (const [index, part] of parts.entries()) {
      try {
        this.turnMessages.push((await this.post(part, this.identity())).id);
      } catch (error) {
        throw new ReplyDeliveryError(index, parts.length, error);
      }
    }
  }

  /** A turn ended: its replies become a point to fork or rewind to. */
  private checkpoint(): void {
    const { sessionId } = this.record.agent;
    const uuid = this.session.lastPoint;
    const messageIds = this.turnMessages;
    this.turnMessages = [];
    if (!sessionId || !uuid || !messageIds.length) return;
    const list = (this.record.checkpoints ??= []);
    list.push({ messageIds, sessionId, uuid, at: Date.now() });
    if (list.length > 200) list.splice(0, list.length - 200);
    void this.ctx.store.save();
  }

  checkpointFor(messageId: string): Checkpoint | undefined {
    return this.record.checkpoints?.find((c) => c.messageIds.includes(messageId));
  }

  /**
   * Rewind in place to checkpoint `cp` (conversation only),
   * then fold what the relay posted after it. The caller checked it is allowed.
   */
  async rewindTo(cp: Checkpoint): Promise<string> {
    if (cp.sessionId !== this.record.agent.sessionId) throw new UserError('That point belongs to an earlier session of this agent (before a /clear). Use Fork from here.');
    if (this.state === 'syncing' || this.state === 'unknown') throw new UserError('Cannot verify the active turn. Check /status before rewinding.');
    if (!this.session.idle) throw new UserError(`${this.name} is working. Wait for it to finish or /interrupt it, then rewind.`);
    const outcome = await this.session.rewindTo(cp.uuid);
    if (outcome === 'latest') throw new UserError(`${this.name} is already at that point.`);
    if (outcome === 'failed') {
      throw new UserError('That point could not be reached (it may be before a compaction), so nothing was changed. Use Fork from here instead.');
    }
    void this.afterStart();
    const last = BigInt(cp.messageIds.at(-1)!);
    const later = this.record.relayMessages.filter((id) => BigInt(id) > last);
    const folded = await this.fold(later);
    this.record.checkpoints = this.record.checkpoints!.filter((c) => BigInt(c.messageIds.at(-1)!) <= last);
    await this.ctx.store.save();
    const link = `https://discord.com/channels/${this.record.guildId}/${this.id}/${cp.messageIds.at(-1)}`;
    await this.notice(`⏪ ───── **${this.name}** rewound to [this point](${link}) ─────\n-# It no longer remembers anything after it${folded ? `; ${folded} message(s) of the relay's below that point were folded` : ''}. Files on disk were not changed.`);
    return link;
  }

  /** Replace the relay's own messages with a one-line stub; the originals are kept on disk. */
  private async fold(ids: string[]): Promise<number> {
    const channel = await this.channel();
    const dir = join(this.ctx.config.dataDir, 'rewound', this.record.agent.id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let n = 0;
    for (const id of ids.slice(-60)) {
      const message = await channel.messages.fetch(id).catch(() => null);
      if (!message?.content || message.content.startsWith('-# ⏪')) continue;
      await writeFile(join(dir, `${id}.md`), message.content, { mode: 0o600 });
      const preview = message.content.replace(/\s+/g, ' ').replace(/[`*_~|]/g, '').slice(0, 80);
      await this.ctx.poster.edit(channel, message, `-# ⏪ rewound · ${preview}${message.content.length > 80 ? '…' : ''}`).catch(() => {});
      n++;
    }
    return n;
  }

  /** A spawn_agent / stop_agent request from the agent's MCP server: act, then answer it. */
  private async control(entry: ControlEntry): Promise<void> {
    let reply: ControlReply;
    try {
      reply = { ok: true, text: entry.type === 'spawn' ? await this.spawn(entry) : await this.stop(entry.target) };
    } catch (error) {
      reply = { ok: false, text: (error as Error).message };
    }
    await this.session.reply(entry.id, reply);
  }

  private async spawn(entry: Extract<ControlEntry, { type: 'spawn' }>): Promise<string> {
    if (!this.requester || this.ambiguous || this.record.agent.inputBlocked || this.inFlight.some(t => t.submitting)
      || !Number.isFinite(entry.at) || entry.at < this.requesterSince) {
      throw new Error('spawn_agent only runs when a human asked for a new agent in this turn. Ask the user in your reply; call it again once they say so.');
    }
    const child = await this.ctx.spawnAgent(this, entry, this.requester);
    try {
      await this.closeActivity();
      await this.notice(`-# 🆕 **${this.name}** started **${child.name}** → <#${child.id}>`);
    } catch {
      this.ctx.log(`Started ${child.name}, but could not confirm notification to ${this.name}.`);
    }
    return `Started ${child.name} in its own thread; your task is its first message. It answers with send_message; stop it with stop_agent when its work is done.`;
  }

  private async stop(target?: string): Promise<string> {
    if (!target) {
      this.stopAfterTurn = true;
      return 'You will be stopped when this turn ends. The thread stays; a human can /restart you.';
    }
    const room = this.ctx.spawnedAgent(this, target);
    if (!room) throw new Error(`You can only stop agents you spawned; ${target} is not one of them.`);
    await room.session.kill();
    await this.notice(`-# ⏹️ **${this.name}** stopped **${room.name}**.`).catch(() => {});
    return `Stopped ${room.name}. Its thread stays; a human can /restart it.`;
  }

  /** The agent called send_message: show it here, then hand it to the recipient. */
  private async agentSent(entry: OutboxEntry | ControlEntry): Promise<void> {
    if (entry.type === 'spawn' || entry.type === 'stop') {
      return this.control(entry);
    }
    await this.closeActivity();
    const [first, ...rest] = await this.render(entry.message);
    const as = this.identity(`${this.name} → ${entry.to}`);
    const shown = await this.post({ ...first, content: `-# 📤 to **${entry.to}**\n${first?.content ?? ''}`.slice(0, 2000), files: first?.files }, as);
    for (const part of rest) await this.post(part, as);
    await this.ctx.routeAgentMessage(this, entry, shown.url);
  }

  /**
   * Claude's own SendMessage, to a subagent, an agent of this server or an
   * allowed local session (the guard hook blocks the rest). Delivery is
   * Claude's; the relay only shows it, like its own send_message.
   */
  private async nativeMessage(direction: 'sent' | 'received', peer: string, text: string): Promise<void> {
    const isAgent = this.ctx.isAgent(this.record.guildId, peer);
    const isLocal = !isAgent && localSessions().some((s) => s.name.toLowerCase() === peer.toLowerCase());
    // Subagents and teammates are the agent's own helpers: one activity line is enough.
    if (!isAgent && !isLocal) return this.agentTool({ summary: `SendMessage · ${direction === 'sent' ? '→' : '←'} ${peer}: ${text}` });
    await this.closeActivity();
    const label = isAgent ? peer : `${peer} (local)`;
    const header = direction === 'sent' ? `-# 📤 to **${label}** · native SendMessage` : `-# 📨 from **${label}** · native SendMessage`;
    const as = this.identity(direction === 'sent' ? `${this.name} → ${peer}` : `📨 ${peer}`);
    const [first, ...rest] = await this.render(text);
    await this.post({ ...first, content: `${header}\n${first?.content ?? ''}`.slice(0, 2000), files: first?.files }, as);
    for (const part of rest) await this.post(part, as);
  }

  private agentTool(step: Step): void {
    const mode = this.ctx.config.showTools;
    if (mode === 'off') return;
    if (step.summary.startsWith('mcp__relay__send_message')) return; // shown as 📤 instead
    const activity = (this.activity ??= { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, steps: [], lines: [], posted: 0 });
    activity.steps.push(step);
    if (mode === 'full') {
      const [name, ...rest] = step.summary.split(' · ');
      const detail = rest.join(' · ').replaceAll('`', 'ˋ');
      activity.lines.push(`-# 🔧 ${name}${detail ? ` \`${detail}\`` : ''}`);
    }
    activity.timer ??= setTimeout(() => void this.flushActivity().catch(() => {}), ACTIVITY_DEBOUNCE_MS);
  }

  private get activityDir(): string {
    return join(this.ctx.config.dataDir, 'activity', this.record.agent.id);
  }

  /** The steps of activity `id`, kept on disk for its expand button. */
  async activitySteps(id: string): Promise<Step[] | null> {
    if (!/^[a-z0-9]+$/.test(id)) return null;
    if (this.activity?.id === id) return this.activity.steps;
    for (const sub of this.session.subagents.values()) {
      if (sub.activityId === id) return sub.steps;
    }
    return readFile(join(this.activityDir, `${id}.json`), 'utf8').then((t) => JSON.parse(t) as Step[], () => null);
  }

  private flushActivity(done = false): Promise<void> {
    const activity = this.activity;
    if (!activity) return Promise.resolve();
    clearTimeout(activity.timer);
    activity.timer = undefined;
    return this.enqueue(async () => {
      // The timer and final flush can overlap. Never re-post a card after an ambiguous failure.
      if (activity.failed) return;
      try {
        if (this.ctx.config.showTools !== 'full') await this.showFolded(activity, done);
        else await this.showFull(activity);
      } catch (error) {
        activity.failed = true;
        throw error;
      }
    });
  }

  private async showFull(activity: Activity): Promise<void> {
    if (activity.posted === activity.lines.length) return;
    const channel = await this.channel();
    let content = activity.lines.join('\n');
    if (activity.message && content.length <= 1900) {
      await this.ctx.poster.edit(channel, activity.message, content);
    } else {
      // Start a fresh activity message with the lines not shown yet.
      activity.lines = activity.lines.slice(activity.message ? activity.posted : 0);
      while (activity.lines.join('\n').length > 1900) activity.lines.shift();
      content = activity.lines.join('\n');
      activity.message = await this.ctx.poster.send(channel, { content }, this.identity(this.name, await this.ensureFreshAvatar()));
      this.remember(activity.message.id);
    }
    activity.posted = activity.lines.length;
  }

  /** showTools 'compact': one line for the whole run, the steps behind a button. */
  private async showFolded(activity: Activity, done: boolean): Promise<void> {
    if (!activity.steps.length || (activity.posted === activity.steps.length && !done)) return;
    const channel = await this.channel();
    const content = activityLine(activity.steps, done);
    const components = [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(buttonId('tools', this.id, this.name, activity.id)).setLabel(`Show ${activity.steps.length === 1 ? 'step' : `${activity.steps.length} steps`}`).setStyle(ButtonStyle.Secondary),
      ),
    ];
    if (activity.message) await this.ctx.poster.edit(channel, activity.message, content, components).catch(() => {});
    else {
      activity.message = await this.ctx.poster.send(channel, { content, components }, this.identity(this.name, await this.ensureFreshAvatar()));
      this.remember(activity.message.id);
    }
    activity.posted = activity.steps.length;
    if (done) {
      await mkdir(this.activityDir, { recursive: true, mode: 0o700 });
      await writeFile(join(this.activityDir, `${activity.id}.json`), JSON.stringify(activity.steps), { mode: 0o600 });
    }
  }

  /** Flush pending tool lines; the next tool call starts a new activity message. */
  private async closeActivity(): Promise<void> {
    // enqueue already logs failures. A best-effort activity card must never swallow the next reply.
    const pending = this.flushActivity(true);
    this.activity = undefined;
    await pending.catch(() => {});
  }

  private updateTyping(): void {
    if (!this.session.busy) return this.stopTyping();
    if (this.typing) return;
    this.typingSince = Date.now();
    const pulse = () => {
      if (Date.now() - this.typingSince > TYPING_MAX_MS) return this.stopTyping();
      void this.channel().then((c) => c.sendTyping()).catch(() => {});
    };
    pulse();
    this.typing = setInterval(pulse, TYPING_REFRESH_MS);
  }

  private stopTyping(): void {
    clearInterval(this.typing);
    this.typing = undefined;
  }

  /** One-line state for /status and the agent directory. */
  get state(): 'idle' | 'working' | 'stopped' | 'syncing' | 'unknown' {
    if (this.record.agent.status !== 'running') return 'stopped';
    if (this.session.syncing) return 'syncing';
    if (this.record.agent.starting) return 'working';
    if (!this.session.progress.known || this.record.agent.inputBlocked) return 'unknown';
    return this.session.idle ? 'idle' : 'working';
  }
}
