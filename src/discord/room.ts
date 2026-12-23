import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Client, type Message, type SendableChannels } from 'discord.js';
import { AgentSession, normalize, ReplyDeliveryError, UserError, type AgentSink, type SubagentState } from '../agent-session.ts';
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
  claimedTranscripts(): Set<string>;
  /** Where the server's (or private channel's) agent directory is written. */
  directoryFile(guildId: string, channelId?: string): string;
  /** Deliver a send_message from one agent to another agent of the same server. */
  routeAgentMessage(from: Room, entry: OutboxEntry, sourceUrl: string): Promise<void>;
  /** Whether `name` is a relay agent of the server (rather than a subagent or a local session). */
  isAgent(guildId: string, name: string): boolean;
  /** spawn_agent: start a peer agent in a new thread next to `from`'s. Returns its name. */
  spawnAgent(from: Room, request: Extract<ControlEntry, { type: 'spawn' }>): Promise<Room>;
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
  private turnMessages: string[] = [];
  /** Recently seen Discord messages, so reactions need no fetch. */
  private readonly messages = new Map<string, Message>();
  private draining = false;
  private pauseNoticed = false;
  /** A human asked something in the current turn: spawn_agent is allowed. */
  private humanTurn = false;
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
      claimedTranscripts: () => ctx.claimedTranscripts(),
      log: ctx.log,
    });
  }

  /** A record for a new agent, not yet launched. */
  static newRecord(o: { channelId: string; guildId: string; name: string; kind: string; cwd: string; model?: string; mode?: string }): RoomRecord {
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

  /** Reattach after a relay restart. */
  restore(): void {
    if (this.record.agent.status === 'running') this.session.watch();
  }

  async restart(force = false): Promise<void> {
    if (await this.session.alive()) {
      if (!force) throw new UserError(`${this.name} is already running.`);
      await this.session.stopQuietly();
    }
    await this.session.start(this.record.agent.sessionId);
    void this.afterStart();
  }

  /** Watch startup; surface dialogs, then send an optional first prompt. */
  async afterStart(prompt?: string): Promise<void> {
    const state = await this.session.waitUntilReady();
    if (!prompt) return;
    if (state === 'ready') {
      await this.session.send(prompt).catch((e) => this.notice(`⚠️ Could not send the first prompt: ${(e as Error).message}`));
    } else {
      await this.notice(`-# The first prompt was not sent because ${this.name} is not ready. Resend it when it is.`);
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

  /**
   * A human's message: typed in at once, like typing in the terminal. While the
   * agent is busy it waits in the agent's input queue (⏳) until read (👀): at
   * the next step of the running turn, or as the next turn. ✅ when that turn ends.
   */
  async fromHuman(text: string, message?: Message): Promise<void> {
    this.lastSpeaker = message?.author.id ?? this.lastSpeaker;
    this.record.agentDeliveries = []; // a human spoke: agent messages may flow again
    this.pauseNoticed = false;
    // Busy: it waits until the agent reads it (Claude's input queue, or Codex steering it in after the current tool call).
    const waits = !this.session.idle;
    await this.session.send(text);
    this.humanTurn = true;
    if (message) await this.track(message, text, waits ? 'waiting' : 'working');
    void this.drain();
  }

  /** Messages typed into the agent whose turn has not ended yet; stored, so reactions still settle after a restart. */
  private get inFlight(): TrackedMessage[] {
    return (this.record.inFlight ??= []);
  }

  private set inFlight(items: TrackedMessage[]) {
    this.record.inFlight = items;
    void this.ctx.store.save();
  }

  private async track(message: Message, text: string, state: TrackedMessage['state'], recallable = this.canRecall): Promise<void> {
    this.messages.set(message.id, message);
    this.inFlight = [...this.inFlight, { id: message.id, text, state, read: false }];
    await this.react(message.id, state === 'waiting' ? QUEUED : WORKING, recallable);
  }

  /** The agent's CLI can hand back a message it has not read yet (Claude can; Codex steers it in). */
  private get canRecall(): boolean {
    return !!adapterFor(this.record.agent.kind).inputQueue;
  }

  /** Show one status reaction of the bot's on a message (none: clear them). ⏳ comes with a ↩️ to recall it. */
  private async react(messageId: string, emoji: string | null, recallable = true): Promise<void> {
    let message = this.messages.get(messageId);
    if (!message) {
      message = await (await this.channel()).messages.fetch(messageId).catch(() => undefined);
      if (!message) return; // deleted
      this.messages.set(messageId, message);
    }
    if (this.messages.size > 200) this.messages.delete(this.messages.keys().next().value!);
    const me = this.ctx.client.user?.id;
    const keep = emoji === QUEUED ? (recallable ? [QUEUED, RECALL] : [QUEUED]) : emoji ? [emoji] : [];
    for (const other of [QUEUED, RECALL, WORKING, DONE, RECALLED]) {
      if (!keep.includes(other)) await message.reactions.cache.get(other)?.users.remove(me).catch(() => {});
    }
    for (const e of keep) await message.react(e).catch(() => {});
  }

  /** Match unread in-flight items against a transcript prompt (exact, or contained when CLI batches queued messages). */
  private matchInFlight(text: string): TrackedMessage[] {
    const key = normalize(text);
    const exact = this.inFlight.find((t) => !t.read && normalize(t.text) === key);
    if (exact) return [exact];
    return this.inFlight.filter((t) => {
      if (t.read) return false;
      const tk = normalize(t.text);
      return tk.length >= 8 && key.includes(tk);
    });
  }

  /** The agent's input queue moved: update the message(s) it concerns. */
  private async inputState(text: string, state: 'queued' | 'started' | 'absorbed'): Promise<void> {
    const items = this.matchInFlight(text);
    if (state === 'started') {
      // A new turn: whatever an earlier turn read is done.
      const finished = this.inFlight.filter((t) => t.read && t.state === 'working');
      this.inFlight = this.inFlight.filter((t) => !finished.includes(t));
      for (const t of finished) await this.react(t.id, DONE);
    }
    if (!items.length) return;
    for (const item of items) {
      if (state === 'queued') {
        if (item.state === 'working') await this.react(item.id, QUEUED);
        item.state = 'waiting';
      } else {
        item.read = true;
        if (item.state === 'waiting') await this.react(item.id, WORKING);
        item.state = 'working';
      }
    }
    await this.ctx.store.save();
  }

  /** The turn ended (done) or the agent stopped: settle the messages it was working on. */
  private async settle(done: boolean): Promise<void> {
    const settled = done ? this.inFlight.filter((t) => t.state === 'working') : this.inFlight;
    this.inFlight = this.inFlight.filter((t) => !settled.includes(t));
    for (const { id } of settled) await this.react(id, done ? DONE : null);
  }

  /**
   * The human deleted their message: if it is still waiting in the agent's
   * input queue, take it back. If the agent already read it, it stays sent.
   */
  async recall(messageId: string, deleted = true): Promise<void> {
    const item = this.inFlight.find((t) => t.id === messageId);
    if (!item || item.state !== 'waiting') return;
    if (!this.canRecall) {
      if (deleted) await this.notice(`-# ${this.record.agent.kind} agents cannot take back a message once it is sent: ${this.name} will still read the deleted one.`);
      return;
    }
    const recalled = await this.session.recall(item.text).catch(() => false);
    if (!recalled) {
      // Already read: it counts as sent and keeps its status.
      if (!deleted) return;
      this.inFlight = this.inFlight.filter((t) => t !== item);
    } else {
      this.inFlight = this.inFlight.filter((t) => t !== item);
      if (!deleted) await this.react(item.id, RECALLED);
    }
    const quoted = item.text.slice(0, 200).split('\n').map((l) => `> ${l}`).join('\n');
    await this.notice(recalled ? `-# ↩️ Recalled before ${this.name} read it:\n${quoted}` : `-# ${this.name} had already read that message, so it was not recalled:\n${quoted}`);
  }

  /**
   * ↩️ on a 📨 still waiting in the relay inbox: drop it, so the agent never
   * gets it. Returns false if the reaction was not on a queued agent message.
   */
  async recallAgentMessage(noticeId: string, by: string): Promise<boolean> {
    const inbox = this.record.agent.inbox;
    const at = inbox.findIndex((m) => m.noticeId === noticeId);
    if (at < 0 || (at === 0 && this.draining)) return false;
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
    if (this.draining) return;
    this.draining = true; // one loop at a time; also keeps the head of the inbox from being recalled mid-typing
    try {
      while (agent.inbox.length && this.session.canType && (await this.deliverNext()));
    } finally {
      this.draining = false;
    }
  }

  /** Type the first inbox message in; false if it must wait (window full, or it could not be typed). */
  private async deliverNext(): Promise<boolean> {
    const agent = this.record.agent;
    const { maxAgentTurns: limit, agentMessageWindowMinutes: minutes } = this.ctx.config;
    const { recent, nextAt } = agentWindow(this.record.agentDeliveries ?? [], Date.now(), limit, minutes * 60_000);
    this.record.agentDeliveries = recent;
    if (nextAt !== null) {
      // Housekeeping retries every few seconds, so delivery resumes on its own when the window has room.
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
    const item = agent.inbox[0]!;
    let file: string | undefined;
    if (item.text.length > INLINE_MESSAGE_LIMIT) {
      const dir = join(this.ctx.config.dataDir, 'messages', agent.id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      file = join(dir, `${item.at}-${item.from}.md`);
      await writeFile(file, item.text, { mode: 0o600 });
    }
    const waits = !this.session.idle;
    try {
      await this.session.send(agentMessage(item.from, item.text, file));
    } catch (error) {
      if (!(error instanceof UserError)) this.ctx.log(`${this.name}: inbox delivery failed: ${(error as Error).message}`);
      return false; // e.g. a dialog is open: retry on a later drain
    }
    agent.inbox.shift();
    this.record.agentDeliveries = [...(this.record.agentDeliveries ?? []), Date.now()];
    await this.ctx.store.save();
    const notice = item.noticeId ? await (await this.channel()).messages.fetch(item.noticeId).catch(() => null) : null;
    // Once typed in, it is the agent's input: no longer recalled from the inbox.
    if (notice) await this.track(notice, agentMessage(item.from, item.text, file), waits ? 'waiting' : 'working', false);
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
        if (text.startsWith(AGENT_MESSAGE_PREFIX)) return; // our own delivery, already shown as 📨
        this.humanTurn = true; // someone typed in the terminal
        const quoted = text.slice(0, 1500).split('\n').map((l) => `> ${l}`).join('\n');
        await this.notice(`-# 🖥️ typed in ${this.name}'s terminal\n${quoted}`);
      },
      error: async (text) => {
        await this.notice(`⚠️ **${this.name}**: ${text.slice(0, 1800)}`);
      },
      busy: () => this.updateTyping(),
      turnEnded: () => {
        this.humanTurn = false;
        this.checkpoint();
        if (this.stopAfterTurn) {
          this.stopAfterTurn = false;
          void this.settle(true).then(() => this.session.kill());
          return;
        }
        void this.settle(true).then(() => this.drain());
      },
      attention: async (reason, menu, screen) => {
        await this.closeActivity();
        const ping = this.lastSpeaker ?? this.ctx.config.allowedUsers[0];
        await this.post(terminalPanel({ channelId: this.id, handle: this.name, screen, menu, title: `🔐 **${this.name}** — ${reason}`, ping: ping ? [ping] : [] }));
      },
      sessionChanged: async (source) => {
        if (source === 'clear') {
          await this.settle(true); // /clear ends no turn of its own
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
    if (!this.humanTurn) {
      throw new Error('spawn_agent only runs when a human asked for a new agent in this turn. Ask the user in your reply; call it again once they say so.');
    }
    const child = await this.ctx.spawnAgent(this, entry);
    await this.closeActivity();
    await this.notice(`-# 🆕 **${this.name}** started **${child.name}** → <#${child.id}>`);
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
    await this.notice(`-# ⏹️ **${this.name}** stopped **${room.name}**.`);
    return `Stopped ${room.name}. Its thread stays; a human can /restart it.`;
  }

  /** The agent called send_message: show it here, then hand it to the recipient. */
  private async agentSent(entry: OutboxEntry | ControlEntry): Promise<void> {
    if (entry.type === 'spawn' || entry.type === 'stop') return this.control(entry);
    await this.closeActivity();
    const [first, ...rest] = await this.render(entry.message);
    const as = this.identity(`${this.name} → ${entry.to}`);
    const shown = await this.post({ ...first, content: `-# 📤 to **${entry.to}**\n${first?.content ?? ''}`.slice(0, 2000), files: first?.files }, as);
    for (const part of rest) await this.post(part, as);
    await this.ctx.routeAgentMessage(this, entry, shown.url).catch((e) => this.notice(`⚠️ Could not deliver to ${entry.to}: ${(e as Error).message}`));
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
  get state(): 'idle' | 'working' | 'stopped' {
    if (this.record.agent.status !== 'running') return 'stopped';
    return this.session.idle ? 'idle' : 'working';
  }
}
