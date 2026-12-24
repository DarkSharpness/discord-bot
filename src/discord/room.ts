import { childMode } from '../profiles.ts';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Client, type Message, type SendableChannels } from 'discord.js';
import { AgentSession, hasTerminalControls, matchInputs, normalize, ReplyDeliveryError, UserError, type AgentSink, type SubagentState } from '../agent-session.ts';
import { UncertainPaste } from '../tmux.ts';
import { adapterFor } from '../agents/index.ts';
import type { Config } from '../config.ts';
import { activityLine, countSteps, type Step } from '../format/activity.ts';
import { formatTokens } from '../format/context.ts';
import { renderReply } from '../format/render.ts';
import { roundId, subagentDuration, subagentLabel, subagentReport, type RunOutput, type Subagent, type SubagentManager } from '../subagents.ts';
import { AGENT_MESSAGE_PREFIX, agentMessage, relayInstructions } from '../instructions.ts';
import { localSessions, targetName } from '../backends/claude/registry.ts';
import { SUBAGENT_ID, type ControlEntry, type ControlReply, type OutboxEntry } from '../mcp/server.ts';
import type { Checkpoint, InboxMessage, RoomRecord, Store, TrackedMessage, Watch } from '../store.ts';
import { withinRoots } from './files.ts';
import { buttonId, restartButton, terminalPanel } from './panels.ts';
import { agentWindow } from './routing.ts';
import type { Identity, Post, Poster } from './poster.ts';

export interface RelayContext {
  client: Client;
  config: Config;
  poster: Poster;
  store: Store;
  /** Subagents started with spawn_subagent. */
  subagents: SubagentManager;
  log(message: string): void;
  claimedTranscripts(except: string): Set<string>;
  /** Stable file for a room’s visible agents. */
  directoryFile(guildId: string, channelId?: string): string;
  /** Deliver a send_message from one agent to another agent of the same server. */
  routeAgentMessage(from: Room, entry: OutboxEntry, sourceUrl: string): Promise<void>;
  /** Whether `name` is a relay agent of the server (rather than a subagent or a local session). */
  isAgent(guildId: string, name: string): boolean;
  maySubmit(room: Room, member: string, text: string, queued?: boolean): boolean | Promise<boolean>;
  /** `attended`: `member` is confirmed to have started this turn (otherwise: the agent's manager). */
  spawnAgent(from: Room, request: Extract<ControlEntry, { type: 'spawn' }>, member: string, attended: boolean): Promise<Room>;
  /** An agent of the same server spawned by `from`. */
  spawnedAgent(from: Room, name: string): Room | undefined;
  agentRoom(id: string): Room | undefined;
  /** Whether `from` may learn what `target` says (as for send_message). */
  canReach(from: Room, target: Room): boolean;
  /** List same-server public sessions readable by `from` (discord-reader MCP). */
  listReadableSessions(from: Room): string;
  /** Read visible Discord messages + metadata from a same-server public session (discord-reader MCP). */
  readPublicSession(from: Room, target: string, limit?: number, before?: string): Promise<string>;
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

/** Prefix of an inbox item's `fromId` when it is the answer of a subagent (then its key). */
const SUBAGENT_SENDER = 'subagent:';
/** The same for a watch_agent notice. */
const WATCH_SENDER = 'watch:';
/** A person often answers a prompt right away; only then is it worth a watcher's turn. */
const ASKING_GRACE_MS = 60_000;
/** Time before an unconfirmed initial startup task is treated as uncertain and alerts child + parent. */
export const INITIAL_CONFIRM_MS = 45_000;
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
  private activeDrain?: Promise<void>;
  private drainAgain = false;
  private pauseNoticed = false;
  /** The one confirmed Discord author of this turn: spawn_agent runs with their access. */
  private requester?: string;
  private requesterSince = 0;
  private ambiguous = false;
  private readonly reactions = new Map<string, Promise<void>>();
  private checkingStartup = false;
  private startupReady = false;
  private startingProcess = false;
  private startupWarning = false;
  /** The agent asked to stop itself once its turn ends. */
  /** The "Compacting…" line of a compaction under way. */
  private compactNotice?: Message;
  private stopAfterTurn = false;
  /** For watch_agent: the latest reply, when a prompt last appeared, and agents messaged without an answer yet. */
  private lastReply = '';
  private askedAt = 0;
  private readonly unanswered = new Map<string, { name: string; at: number }>();

  constructor(record: RoomRecord, ctx: RelayContext) {
    this.record = record;
    this.ctx = ctx;
    const agent = record.agent;
    this.session = new AgentSession(agent, adapterFor(agent.kind), this.sink(), {
      dataDir: ctx.config.dataDir,
      terminal: ctx.config.terminal,
      launch: ctx.config.agents[agent.kind] ?? { command: agent.kind, args: [] },
      mcps: ctx.config.mcps,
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
    mcps?: string[];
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
        ...(o.mcps?.length && { mcps: [...o.mcps] }),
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

  /** True while the current launch's initial startup task was typed in and awaits CLI confirmation. */
  private awaitingInitialConfirmation(): boolean {
    const a = this.record.agent;
    return a.initialTask?.state === 'pending' && a.initialTask.launchedAt === a.launchedAt;
  }

  /** Recover interrupted writes as unknown, never as fresh queue entries. */
  restore(): void {
    const a = this.record.agent;
    let interruptedInitial = false;
    for (const t of this.inFlight) {
      if (!t.submitting) continue;
      delete t.submitting;
      if (t.read) continue;
      t.uncertain = true;
      a.inputBlocked = true;
      a.inputBlockedReason = 'paste';
      if (!t.silent) void this.react(t.id, '❓');
      if (t.initial) {
        a.initialTask = {
          id: t.id,
          launchedAt: a.launchedAt,
          sentAt: t.sentAt ?? Date.now(),
          state: 'uncertain',
          alerted: a.initialTask?.id === t.id ? a.initialTask.alerted : false,
        };
        interruptedInitial = true;
      }
    }
    if (a.inbox[0]?.attempting) {
      const item = a.inbox.shift()!;
      const confirmed = Boolean(item.trackedId && this.inFlight.some((t) => t.id === item.trackedId && t.read));
      if (confirmed) {
        void this.ctx.store.save();
      } else {
        a.inputBlocked = true;
        a.inputBlockedReason = 'paste';
        if (item.noticeId) void this.react(item.noticeId, '❓');
        void this.session.deliveryIssue({ stream: 'input', offset: item.at, at: Date.now() }).catch(() => {});
      }
    }
    if (interruptedInitial) void this.alertInitialUnconfirmed('was interrupted during startup delivery');
    else if (a.inputBlocked) void this.ctx.store.save();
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

  async restart(force = false, changes: { mode?: string; model?: string } = {}): Promise<void> {
    if (this.startingProcess) throw new UserError('Already starting.');
    const alive = await this.session.alive();
    // Only a restart unblocks the input, so a running process must not prevent it then.
    if (alive && !force && !this.record.agent.inputBlocked) throw new UserError(`${this.name} is already running.`);
    if (this.startingProcess) throw new UserError('Already starting.');
    this.beginStartup();
    try {
      if (alive) {
        await this.session.stopQuietly();
      }
      const agent = this.record.agent;
      if (alive || changes.mode) await this.ctx.subagents.stopAll(agent.id);
      await this.settle(false);
      // If the prior launch's initial task was never confirmed, hold any queued
      // messages non-destructively until a human explicitly sends the next input.
      const holdForRecovery = Boolean(agent.initialTask && agent.initialTask.state !== 'confirmed');
      if (holdForRecovery) agent.awaitingManualRecovery = true;
      if (changes.mode) agent.mode = changes.mode;
      if (changes.model) {
        agent.model = changes.model;
        delete agent.detectedModel;
      }
      if (changes.mode || changes.model || holdForRecovery) await this.ctx.store.save();
      await this.session.start(this.record.agent.sessionId);
      if (holdForRecovery) {
        const held = agent.inbox.length;
        const suffix = held ? ` ${held} queued message(s) are held — send your next instruction (or resend the task) here to resume.` : ' Send your task here once ready.';
        await this.notice(`⚠️ Restarted after an unconfirmed initial task.${suffix}`).catch(() => {});
      }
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
      } else if (state === 'timeout' && !this.startupWarning && a.startupTimeoutAlertedAt !== launch) {
        const hasInitial = a.inbox.some((m) => m.origin === 'initial' || m.origin === 'task');
        this.startupWarning = true;
        if (hasInitial) {
          const id = `startup-timeout:${a.id}:${launch}`;
          await this.alertStartupTimeout(id, launch);
        } else {
          a.startupTimeoutAlertedAt = launch;
          await this.ctx.store.save().catch(() => {});
          await this.notice('⚠️ Startup is still waiting for the terminal. Inputs remain queued. Check /screen.').catch(() => {});
        }
      }
    } catch {
      this.ctx.log(`${this.name}: startup not confirmed, will retry`);
    } finally {
      this.checkingStartup = false;
    }
  }

  async close(): Promise<void> {
    await this.session.kill();
    await this.ctx.subagents.drop(this.record.agent.id).saved;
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

  /** `embeds` false: text from outside the agent's own permissions, whose local file links are not uploaded. */
  private async render(text: string, embeds = true): Promise<Post[]> {
    const { config } = this.ctx;
    return renderReply(text, {
      cwd: this.record.agent.cwd,
      maxParts: config.maxReplyParts,
      maxUploadBytes: config.maxUploadBytes,
      allowEmbed: async (path) => embeds && !(await withinRoots(path, [config.dataDir], [])), // the relay's token lives there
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
    if (userId && !(await this.ctx.maySubmit(this, userId, text))) throw new UserError('This input is no longer permitted.');
    if (a.awaitingManualRecovery) {
      if (this.startingProcess || a.starting) {
        if (!this.startingProcess && a.status !== 'running') throw new UserError('Agent stopped. Restart it first.');
        // Keep held while restart is still in progress so concurrent input cannot overtake recovery.
        const id = message?.id ?? randomUUID();
        a.inbox.push({ id, noticeId: message?.id, fromId: userId ?? '', from: 'user', userId, command,
          at: Date.now(), text, origin: 'human' });
        if (message) void this.react(id, QUEUED, true);
        await this.ctx.store.save();
        return;
      }
      if (command) throw new UserError('Send a normal message (not a slash command) to resume after an unconfirmed initial task.');
      // Treat the human's recovery message as the new initial task at inbox[0],
      // so it goes through the full confirmation gate before any held items run.
      const id = message?.id ?? randomUUID();
      a.inbox.unshift({ id, noticeId: message?.id, fromId: userId ?? '', from: 'user', userId, command: false,
        at: Date.now(), text, origin: 'initial' });
      a.starting = true;
      delete a.awaitingManualRecovery;
      if (message) void this.react(id, QUEUED, true);
      await this.ctx.store.save();
      return this.drain();
    }
    if (a.starting || this.awaitingInitialConfirmation() || a.inbox.some((m) => m.origin === 'initial' || m.origin === 'task')) {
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
    const initial = queued?.origin === 'initial' || queued?.origin === 'task';
    const now = Date.now();
    const tracked: TrackedMessage = { id: id ?? randomUUID(), silent: !id, ...(initial && { initial: true }), userId, text, submitting: true,
      agent: !!queued && !queued.origin, state: 'waiting', read: false, sentAt: now };
    if (queued && (this.startingProcess || this.record.agent.inbox[0] !== queued)) throw new UserError('Queued delivery was cancelled.');
    if (queued) {
      queued.attempting = true;
      queued.trackedId = tracked.id;
    }
    if (initial) {
      this.record.agent.initialTask = { id: tracked.id, launchedAt: this.record.agent.launchedAt, sentAt: now, state: 'pending' };
    }
    this.inFlight.push(tracked);
    try {
      await this.ctx.store.save();
      if (id && !command && !tracked.read) void this.react(id, QUEUED, this.canRecall && !tracked.agent);
      if (queued && (this.startingProcess || this.record.agent.inbox[0] !== queued)) throw new UserError('Queued delivery was cancelled.');
      await this.session.send(text);
    } catch (error) {
      const uncertain = error instanceof UncertainPaste || tracked.read;
      this.inFlight = this.inFlight.filter(t => t !== tracked);
      if (queued && !uncertain) {
        delete queued.attempting;
        delete queued.trackedId;
      }
      if (initial && !uncertain && this.record.agent.initialTask?.id === tracked.id) {
        delete this.record.agent.initialTask;
      }
      if (uncertain) {
        this.record.agent.inputBlocked = true;
        this.record.agent.inputBlockedReason = 'paste';
        if (queued && this.record.agent.inbox[0] === queued) this.record.agent.inbox.shift();
        this.ambiguous = true;
        if (initial) {
          this.record.agent.initialTask = { id: tracked.id, launchedAt: this.record.agent.launchedAt, sentAt: tracked.sentAt!, state: 'uncertain' };
          await this.alertInitialUnconfirmed('had an uncertain paste result during startup');
          void this.session.deliveryIssue({ stream: 'input', at: Date.now(), offset: tracked.sentAt! }).catch(() => {});
        } else {
          await this.session.deliveryIssue({ stream: 'input', at: Date.now(), offset: tracked.sentAt! });
        }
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
    let confirmedInitial = false;
    const init = this.record.agent.initialTask;
    for (const item of items) {
      item.read = true;
      item.turnSeq = this.session.progress.turnSeq ?? 0;
      item.state = 'working';
      if (init && init.id === item.id && init.launchedAt === this.record.agent.launchedAt && init.state !== 'confirmed') {
        init.state = 'confirmed';
        confirmedInitial = true;
        if (this.record.agent.inputBlocked && this.record.agent.inputBlockedReason === 'initial-timeout') {
          this.record.agent.inputBlocked = false;
          delete this.record.agent.inputBlockedReason;
        }
      }
      if (!item.userId || item.uncertain || (this.requester && this.requester !== item.userId)) {
        this.ambiguous = true;
      } else {
        this.requester = item.userId;
        this.requesterSince = item.sentAt ?? Date.now();
      }
      if (!item.silent) void this.react(item.id, WORKING);
    }
    void this.ctx.store.save();
    if (confirmedInitial) void this.drain();
  }

  private async settle(done: boolean, all = !done, seq = this.session.progress.turnSeq ?? 0): Promise<void> {
    const settled = this.inFlight.filter(t => all || (t.read && (t.turnSeq ?? 0) === seq));
    if (!settled.length) return;
    this.inFlight = this.inFlight.filter(t => !settled.includes(t));
    await Promise.all(settled.filter(t => !t.silent).map(t => this.react(t.id, done && t.read ? DONE : '❓')));
  }

  /** Lost confirmation is not evidence of completion or permission to resend. */
  private expireInputs(now = Date.now(), initialConfirmMs = INITIAL_CONFIRM_MS): void {
    const a = this.record.agent;
    let changed = false;
    let triggerInitialAlert = false;
    // Never judge initial task confirmation while offline history is still replaying.
    if (!this.session.syncing) {
      const init = a.initialTask;
      if (init && init.launchedAt === a.launchedAt && init.state === 'pending' && now - init.sentAt >= initialConfirmMs) {
        init.state = 'uncertain';
        const tracked = this.inFlight.find((t) => t.id === init.id);
        if (tracked && !tracked.read) {
          tracked.uncertain = true;
          if (!tracked.silent) void this.react(tracked.id, '❓');
        }
        if (!a.inputBlocked) {
          a.inputBlocked = true;
          a.inputBlockedReason = 'initial-timeout';
        }
        changed = true;
        triggerInitialAlert = true;
      } else if (init && init.launchedAt === a.launchedAt && init.state === 'uncertain' && !init.alerted) {
        triggerInitialAlert = true;
      }
    }
    for (const t of this.inFlight) {
      if (t.sentAt === undefined) { t.sentAt = now; changed = true; }
      if (t.uncertain || now - t.sentAt < 15 * 60_000 || (t.read && this.session.busy)) continue;
      t.uncertain = true;
      changed = true;
      if (!t.silent) void this.react(t.id, '❓');
    }
    if (triggerInitialAlert) {
      void this.alertInitialUnconfirmed(`was not confirmed by the CLI within ${Math.round(initialConfirmMs / 1000)}s`);
    } else if (changed) {
      void this.ctx.store.save();
    }
  }

  /**
   * Persist `initialTask.alerted` AND enqueue the parent inbox alert in ONE atomic
   * `store.save()` before any Discord I/O, so a failed child notice or crash can
   * never drop the parent alert or cause duplicate alerts.
   */
  private async alertInitialUnconfirmed(reason: string): Promise<void> {
    const a = this.record.agent;
    const init = a.initialTask;
    const launch = a.launchedAt;
    if (!init || init.launchedAt !== launch || init.alerted) return;
    const alertId = `startup-alert:${a.id}:${init.id}`;
    const parent = this.parentRoom();
    const visible = Boolean(parent && this.ctx.canReach(parent, this));
    const childLabel = visible ? `${this.name} (<#${this.id}>)` : 'A spawned agent';
    const parentText = `${visible ? this.name : 'A spawned agent'} started, and its initial task ${reason}. Check current status before acting — do NOT automatically resend without confirming with the user or inspecting ${childLabel}.`;
    const parentNotice = visible
      ? `-# ⚠️ **${this.name}** (<#${this.id}>) initial task ${reason}; input paused.`
      : `-# ⚠️ A spawned agent's initial task ${reason}; input paused.`;

    const addedToParent = Boolean(parent && !parent.record.agent.inbox.some((m) => m.id === alertId));
    init.alerted = true;
    if (parent && addedToParent) {
      parent.record.agent.inbox.push({
        id: alertId,
        from: visible ? `startup alert for ${this.name}` : 'startup alert',
        fromId: `${WATCH_SENDER}${a.id}`,
        text: parentText,
        at: Date.now(),
        startupAlert: { childAgentId: a.id, launchedAt: launch, initialId: init.id, kind: 'unconfirmed' },
      });
    }
    try {
      await this.ctx.store.save();
    } catch {
      init.alerted = false;
      if (parent && addedToParent) parent.record.agent.inbox = parent.record.agent.inbox.filter((m) => m.id !== alertId);
      return;
    }
    if (a.launchedAt !== launch || a.initialTask?.id !== init.id || a.initialTask.state === 'confirmed') {
      if (parent && addedToParent) {
        parent.record.agent.inbox = parent.record.agent.inbox.filter((m) => m.id !== alertId);
        await this.ctx.store.save().catch(() => {});
      }
      return;
    }
    const childMsg = `⚠️ Initial task ${reason}. Input is paused to avoid duplicate execution — inspect /screen, then /restart the CLI and resend if it was dropped.`;
    await Promise.allSettled([
      this.notice(childMsg),
      ...(parent ? [parent.notice(parentNotice), parent.drain()] : []),
    ]);
  }

  private async alertStartupTimeout(alertId: string, launch: number): Promise<void> {
    const a = this.record.agent;
    if (a.startupTimeoutAlertedAt === launch) return;
    const parent = this.parentRoom();
    const visible = Boolean(parent && this.ctx.canReach(parent, this));
    const childLabel = visible ? `${this.name} (<#${this.id}>)` : 'A spawned agent';
    const parentText = `${visible ? this.name : 'A spawned agent'} started, but its terminal has not become ready for input yet; its initial task is still queued. Inspect ${childLabel} via /screen.`;
    const parentNotice = visible
      ? `-# ⚠️ **${this.name}** (<#${this.id}>) startup is still waiting for the terminal; initial task remains queued.`
      : `-# ⚠️ A spawned agent's startup is still waiting for the terminal; initial task remains queued.`;

    const addedToParent = Boolean(parent && !parent.record.agent.inbox.some((m) => m.id === alertId));
    a.startupTimeoutAlertedAt = launch;
    if (parent && addedToParent) {
      parent.record.agent.inbox.push({
        id: alertId,
        from: visible ? `startup alert for ${this.name}` : 'startup alert',
        fromId: `${WATCH_SENDER}${a.id}`,
        text: parentText,
        at: Date.now(),
        startupAlert: { childAgentId: a.id, launchedAt: launch, kind: 'timeout' },
      });
    }
    try {
      await this.ctx.store.save();
    } catch {
      delete a.startupTimeoutAlertedAt;
      if (parent && addedToParent) parent.record.agent.inbox = parent.record.agent.inbox.filter((m) => m.id !== alertId);
      this.startupWarning = false;
      return;
    }
    if (a.launchedAt !== launch) return;
    await Promise.allSettled([
      this.notice('⚠️ Startup is still waiting for the terminal. Inputs remain queued. Check /screen.'),
      ...(parent ? [parent.notice(parentNotice), parent.drain()] : []),
    ]);
  }

  private parentRoom(): Room | undefined {
    const parentId = this.record.spawnedBy?.id;
    if (!parentId) return undefined;
    const parent = this.ctx.agentRoom(parentId);
    return parent && parent.record.guildId === this.record.guildId ? parent : undefined;
  }

  /**
   * The human deleted their message: if it is still waiting in the agent's
   * input queue, take it back. If the agent already read it, it stays sent.
   */
  async recall(messageId: string, deleted = true): Promise<void> {
    const item = this.inFlight.find((t) => t.id === messageId);
    const queued = this.record.agent.inbox;
    const at = queued.findIndex(m => m.origin === 'human' && m.noticeId === messageId);
    if (at >= 0 && !queued[at]?.attempting) {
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
    if (at < 0 || inbox[at]?.origin || inbox[at]?.attempting) return false;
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
    this.unanswered.delete(fromId);
    this.endWatch(fromId); // it reported
    await this.ctx.store.save();
    if (this.record.agent.status !== 'running') {
      await this.notice(`-# ${this.name} is stopped; the message waits in its inbox. /restart delivers it.`);
    }
    void this.drain();
  }

  /** Type queued agent messages into the agent while it can take input and the loop guard allows. */
  drain(): Promise<void> {
    if (this.activeDrain) {
      this.drainAgain = true;
      return this.activeDrain;
    }
    this.activeDrain = this.runDrain().finally(() => {
      this.activeDrain = undefined;
      if (this.drainAgain) {
        this.drainAgain = false;
        void this.drain();
      }
    });
    return this.activeDrain;
  }

  private async runDrain(): Promise<void> {
    const agent = this.record.agent;
    this.expireInputs();
    if (this.startingProcess || agent.inputBlocked) return;
    if (agent.starting && !this.session.canType) this.startupReady = false;
    if (agent.starting && !this.startupReady) {
      if (agent.status === 'running') void this.afterStart();
      return;
    }
    if (agent.awaitingManualRecovery) {
      if (agent.starting && this.startupReady) {
        agent.starting = false;
        await this.ctx.store.save();
      }
      return;
    }
    while (!this.startingProcess && !agent.awaitingManualRecovery && !this.awaitingInitialConfirmation() && agent.inbox.length && this.session.canType && !agent.inputBlocked && (await this.deliverNext()));
    if (agent.starting && !agent.awaitingManualRecovery && !this.awaitingInitialConfirmation() && !agent.inbox.some(m => m.origin) && this.startupReady) {
      agent.starting = false;
      await this.ctx.store.save();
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
      (!item.userId || !(await this.ctx.maySubmit(this, item.userId, item.text, true)));
    if (agent.inbox[0] !== item) return true;
    if (malformed || denied || hasTerminalControls(item.from) || hasTerminalControls(item.text)) {
      const wasInitial = item?.origin === 'initial' || item?.origin === 'task';
      if (agent.inbox[0] === item) agent.inbox.shift();
      const held = wasInitial ? agent.inbox.length : 0;
      if (held) agent.awaitingManualRecovery = true;
      await this.ctx.store.save();
      if (item?.noticeId) void this.react(item.noticeId, '❌');
      const reason = malformed ? 'invalid message format' : denied ? 'permission denied' : 'terminal control characters';
      this.ctx.log(`${this.name}: skipped an inbox message (${reason})`);
      const id = item?.noticeId;
      const link = id ? ` [message](https://discord.com/channels/${this.record.guildId}/${this.id}/${id})` : ' message';
      const extra = held ? ` ${held} queued message(s) are held — send a message here when ready to resume.` : '';
      await this.notice(`⚠️ Could not deliver queued${link} (${reason}).${extra} Please correct it and resend.`).catch(() => {});
      return !wasInitial;
    }
    // Cancel stale startup alerts before delivering to a parent whose child already confirmed, drained, or restarted.
    if (item.startupAlert) {
      const child = this.ctx.agentRoom(item.startupAlert.childAgentId);
      const stale = !child ||
        child.record.agent.launchedAt !== item.startupAlert.launchedAt ||
        (item.startupAlert.kind === 'timeout'
          ? !child.record.agent.inbox.some((m) => m.origin === 'initial' || m.origin === 'task')
          : Boolean(item.startupAlert.initialId && child.record.agent.initialTask?.id === item.startupAlert.initialId && child.record.agent.initialTask?.state === 'confirmed'));
      if (stale) {
        if (agent.inbox[0] === item) agent.inbox.shift();
        await this.ctx.store.save();
        return true;
      }
    }
    if (item.origin) {
      try {
        await this.submit(item.text, item.noticeId, item.userId, item.command, item);
      } catch {
        this.startupReady = false;
        return false;
      }
      if (agent.inbox[0] === item) agent.inbox.shift();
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
      await this.submit(agentMessage(item.from, item.text, file, item.fromId.startsWith(SUBAGENT_SENDER) ? 'subagent' : item.fromId.startsWith(WATCH_SENDER) ? 'watch' : 'agent'), item.noticeId, undefined, false, item);
    } catch (error) {
      if (!(error instanceof UserError)) this.ctx.log(`${this.name}: inbox delivery failed: ${(error as Error).message}`);
      return false; // e.g. a dialog is open: retry on a later drain
    }
    if (agent.inbox[0] === item) agent.inbox.shift();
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
      priorInputs: (seq, confirmed) => { void this.settle(confirmed, false, seq); },
      turnAdvanced: () => {
        // A later prompt is already running. Never kill it or release the queue for an earlier Stop.
        this.requester = undefined;
        this.ambiguous = false;
        this.turnMessages = [];
        this.stopAfterTurn = false;
      },
      turnEnded: (confirmed = true, advancing = false) => {
        if (this.compactNotice) void this.endCompacting('-# 🗜️ Compaction did not finish.').catch(() => {});
        this.requester = undefined;
        this.ambiguous = false;
        if (confirmed) this.checkpoint();
        else this.turnMessages = [];
        if (advancing) {
          this.stopAfterTurn = false;
          void this.settle(confirmed, false);
          return;
        }
        if (this.stopAfterTurn) {
          this.stopAfterTurn = false;
          const launch = this.session.progress;
          const next = (launch.turnSeq ?? 0) + 1;
          void this.settle(confirmed, false).then(() => {
            if (launch === this.session.progress && launch.turnSeq === next && !this.session.busy) return this.session.kill();
          });
          return;
        }
        void this.settle(confirmed, false).then(() => this.drain());
      },
      attention: async (reason, menu, screen) => {
        this.askedAt = Date.now();
        await this.closeActivity();
        const ping = this.lastSpeaker ?? this.ctx.config.allowedUsers[0];
        await this.post(terminalPanel({ token: this.session.panelToken(screen), channelId: this.id, handle: this.name, screen, menu, title: `🔐 **${this.name}** — ${reason}`, ping: ping ? [ping] : [] }));
      },
      sessionChanged: async (source) => {
        this.requester = undefined;
        this.turnMessages = [];
        await this.dropSubagents();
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
        if (this.compactNotice) await this.endCompacting('-# 🗜️ Compaction did not finish.').catch(() => {});
        this.requester = undefined;
        this.turnMessages = [];
        await this.settle(false);
        await this.ctx.subagents.stopAll(this.record.agent.id);
        await this.closeActivity();
        this.updateTyping();
        await this.notice(`⏹️ **${this.name}** stopped.`, { components: [restartButton(this.id, this.name)] });
      },
      outgoing: (entry) => this.agentSent(entry),
      nativeSent: async (to, text, blocked) => {
        if (!blocked) return this.nativeMessage('sent', targetName(to), text);
        await this.notice(`-# 🚫 ${this.name} → ${targetName(to)}: native SendMessage refused — ${blocked.slice(0, 300)}`);
      },
      nativeReceived: (from, text) => {
        this.ambiguous = true;
        for (const w of this.record.watches ?? []) if ((this.ctx.agentRoom(w.agentId)?.name ?? w.name).toLowerCase() === from.toLowerCase()) this.endWatch(w.agentId);
        return this.nativeMessage('received', from, text);
      },
      inputState: (text, state) => void this.inputState(text, state),
      subagentStarted: (sub) => this.onSubagentStarted(sub),
      subagentEnded: (sub) => this.onSubagentEnded(sub),
      compacting: async () => {
        this.compactNotice = await this.notice('-# 🗜️ Compacting the context…');
      },
      compacted: ({ reason, tokens, ms }) => {
        const what = { idle: 'Context auto-compacted while idle', full: 'Context auto-compacted mid-task', manual: 'Context compacted' }[reason];
        const facts = [tokens && `was ${formatTokens(tokens)} tokens`, ms && `took ${Math.max(1, Math.round(ms / 1000))}s`].filter(Boolean).join(', ');
        return this.endCompacting(`-# 🗜️ ${what}${facts ? ` (${facts})` : ''}. The conversation continues from a summary.`);
      },
    };
  }

  /** Turn the "Compacting…" line into `text`, or post it when there is none. */
  private async endCompacting(text: string): Promise<void> {
    const line = this.compactNotice;
    this.compactNotice = undefined;
    if (line) {
      try {
        return await this.ctx.poster.edit(await this.channel(), line, text);
      } catch {
        this.ctx.log(`${this.name}: could not update the compaction line`);
      }
    }
    await this.notice(text);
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
    this.lastReply = text;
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

  /** A turn ended: its replies become a point to fork from. */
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

  /** A control request from an MCP server (spawn/stop/read): act, then answer it. */
  private async control(entry: ControlEntry): Promise<void> {
    let reply: ControlReply;
    try {
      let text: string;
      if (entry.type === 'spawn') text = await this.spawn(entry);
      else if (entry.type === 'stop') text = await this.stop(entry.target);
      else if (entry.type === 'watch') text = await this.watch(entry.target, entry.idleMinutes, entry.maxMinutes);
      else if (entry.type === 'spawn-subagent') text = await this.spawnSubagent(entry);
      else if (entry.type === 'message-subagent') text = await this.messageSubagent(entry.target, entry.message);
      else if (entry.type === 'list-readable') {
        if (!this.hasReaderMcp()) throw new Error('discord-reader MCP is not enabled for this session.');
        text = this.ctx.listReadableSessions(this);
      } else if (entry.type === 'read-session') {
        if (!this.hasReaderMcp()) throw new Error('discord-reader MCP is not enabled for this session.');
        text = await this.ctx.readPublicSession(this, entry.target, entry.limit, entry.before);
      } else {
        // From an MCP server started before the relay was updated.
        throw new Error('The relay no longer has this tool. A human can /restart you to get the current ones.');
      }
      reply = { ok: true, text };
    } catch (error) {
      reply = { ok: false, text: (error as Error).message };
    }
    await this.session.reply(entry.id, reply);
  }

  private hasReaderMcp(): boolean {
    return Boolean(this.record.agent.mcps?.some((name) => this.ctx.config.mcps[name]?.builtin === 'discord-reader'));
  }

  private async spawn(entry: Extract<ControlEntry, { type: 'spawn' }>): Promise<string> {
    // Whether the user allowed new agents is for the caller to judge (see the tool's description).
    // The relay only decides whose access applies: this turn's author if certain, else the manager.
    const attended = Boolean(this.requester) && !this.ambiguous && !this.record.agent.inputBlocked
      && !this.inFlight.some(t => t.submitting) && Number.isFinite(entry.at) && entry.at >= this.requesterSince;
    const member = attended ? this.requester : this.record.createdBy;
    if (!member) throw new Error('This agent has no recorded manager, so it can only start agents in a turn a user started. Ask the user in your reply.');
    const child = await this.ctx.spawnAgent(this, entry, member, attended);
    try {
      await this.closeActivity();
      await this.notice(`-# 🆕 **${this.name}** started **${child.name}** → <#${child.id}>`);
    } catch {
      this.ctx.log(`Started ${child.name}, but could not confirm notification to ${this.name}.`);
    }
    return `Started ${child.name} in its own thread; your task is its first message. It answers with send_message; watch_agent tells you if it stops or goes idle without doing so; stop it with stop_agent when its work is done.`;
  }

  // ---- subagents on a chosen CLI and model ------------------------------------------

  /** Those this agent can still use, newest first. */
  get subagents(): Subagent[] {
    return this.ctx.subagents.of(this.record.agent.id);
  }

  private async spawnSubagent(entry: Extract<ControlEntry, { type: 'spawn-subagent' }>): Promise<string> {
    const { record } = this;
    const { id: owner, cwd, kind, model } = record.agent;
    const same = entry.agent === kind;
    const defaults = this.ctx.config.agents[entry.agent];
    const itsModel = entry.model ?? (same ? model : undefined) ?? defaults?.model;
    let id: string;
    do {
      record.subagentCount = (record.subagentCount ?? 0) + 1;
      id = `${subagentLabel(entry.agent, itsModel)}-${record.subagentCount.toString(16).padStart(4, '0')}`;
    } while (this.ctx.isAgent(record.guildId, id)); // send_message must not be ambiguous
    await this.ctx.store.save();
    const sub = await this.ctx.subagents.spawn({
      owner,
      id,
      kind: entry.agent,
      task: entry.task,
      dir: resolve(cwd, entry.dir ?? '.'),
      model: itsModel,
      effort: entry.effort,
      mode: childMode(record.agent, entry.agent, true),
      directoryFile: this.ctx.directoryFile(record.guildId, record.channelId),
    });
    await this.subagentStarted(sub);
    return `Started ${sub.id}. Its answer will arrive as a new message.`;
  }

  /** This agent's subagent of that id, or why there is none; undefined if the id is not one of a subagent at all. */
  private ownSubagent(target: string): Subagent | undefined {
    const sub = this.ctx.subagents.find(this.record.agent.id, target);
    if (sub) return sub;
    const number = SUBAGENT_ID.test(target) && !this.ctx.isAgent(this.record.guildId, target) ? Number.parseInt(target.split('-').at(-1)!, 16) : 0;
    if (number && number <= (this.record.forkedSubagents ?? 0)) throw new Error(`${target} was started before this conversation was forked and belongs to the original agent.`);
    if (number && number <= (this.record.subagentCount ?? 0)) throw new Error(`${target} no longer exists.`);
    return undefined;
  }

  private async messageSubagent(target: string, message: string): Promise<string> {
    const sub = this.ownSubagent(target);
    if (!sub) throw new Error(`No agent or subagent named "${target}". list_agents shows them.`);
    const started = await this.ctx.subagents.message(sub, message);
    if (!started) return `Queued: ${sub.id} gets it once its current work is over and there is room. Its answer will arrive as a new message.`;
    await this.subagentStarted(sub);
    return `${sub.id} is working on it. Its answer will arrive as a new message.`;
  }

  /** Like the CLI's own subagents: one line when it starts, one when it is done. Trouble showing them changes nothing. */
  async subagentStarted(sub: Subagent): Promise<void> {
    await this.closeActivity();
    await this.notice(`-# 🤖 subagent **${sub.id}** (${sub.title}) ${sub.round > 1 ? 'continues' : 'started'}`)
      .catch(() => this.ctx.log(`${this.name}: could not show subagent ${sub.key}`));
  }

  private async subagentEnded(sub: Subagent, { steps }: RunOutput): Promise<void> {
    const components = steps.length
      ? [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(buttonId('tools', this.id, this.name, roundId(sub)))
              .setLabel(`Show ${steps.length === 1 ? 'step' : `${steps.length} steps`}`)
              .setStyle(ButtonStyle.Secondary),
          ),
        ]
      : undefined;
    const what = { running: 'running', done: 'done', failed: '❌ failed', timeout: '⌛ timed out', stopped: 'stopped' }[sub.status];
    await this.notice(`-# 🤖 subagent **${sub.id}** ${what}${steps.length ? ` · ${countSteps(steps)}` : ''} (${subagentDuration(sub)})`, components ? { components } : {})
      .catch(() => this.ctx.log(`${this.name}: could not show subagent ${sub.key}`));
  }

  /** A round is over: its answer goes to the agent only. */
  async subagentFinished(sub: Subagent, output: RunOutput): Promise<void> {
    const { inbox } = this.record.agent;
    const id = roundId(sub);
    const recent = (this.record.recentAnswers ??= []);
    // A previous save may have failed after the in-memory reservation. Do not
    // acknowledge a retry to the manager until the queue snapshot is durable.
    if (recent.includes(id)) return this.ctx.store.save();
    recent.push(id); // saved together with the inbox
    if (recent.length > 100) recent.splice(0, recent.length - 100);
    inbox.push({
      id,
      from: sub.id,
      fromId: `${SUBAGENT_SENDER}${sub.key}`,
      // Its text is typed into a terminal: drop control characters rather than lose the answer.
      text: subagentReport(sub, output).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ''),
      at: Date.now(),
    });
    await this.ctx.store.save();
    await this.subagentEnded(sub, output);
    void this.drain();
  }

  /** Terminal-only session changes invalidate every private subagent and pending answer. */
  private async dropSubagents(): Promise<void> {
    const { agent } = this.record;
    this.lastReply = '';
    const saved = this.ctx.subagents.drop(agent.id).saved;
    agent.inbox = agent.inbox.filter(m => !m.fromId?.startsWith(SUBAGENT_SENDER));
    await saved;
    await this.ctx.store.save();
  }

  private async stop(target?: string): Promise<string> {
    if (!target) {
      this.stopAfterTurn = true;
      return 'You will be stopped when this turn ends. The thread stays; a human can /restart you.';
    }
    const sub = this.ownSubagent(target);
    if (sub) {
      if (!(await this.ctx.subagents.stop(sub, true))) return `${sub.id} is not working (${sub.status}). If its latest answer has not arrived yet, it is on its way.`;
      await this.subagentEnded(sub, await this.ctx.subagents.output(sub));
      return `Stopped ${sub.id}.${sub.sessionId ? ' Its conversation is kept: send_message continues it.' : ''}`;
    }
    const room = this.ctx.spawnedAgent(this, target);
    if (!room) throw new Error(`You can only stop agents you spawned; ${target} is not one of them.`);
    this.endWatch(room.record.agent.id);
    await room.session.kill();
    await this.notice(`-# ⏹️ **${this.name}** stopped **${room.name}**.`).catch(() => {});
    return `Stopped ${room.name}. Its thread stays; a human can /restart it.`;
  }

  // ---- watch_agent ---------------------------------------------------------------

  private endWatch(agentId: string): void {
    if (this.record.watches) this.record.watches = this.record.watches.filter((w) => w.agentId !== agentId);
  }

  private async watch(target: string, idleMinutes = 5, maxMinutes = 60): Promise<string> {
    const room = this.ctx.spawnedAgent(this, target);
    if (!room) throw new Error(`You can only watch agents you spawned; ${target} is not one of them.`);
    const status = room.workStatus();
    const now = `${room.name} is ${status.text}.${this.quote(room)}`;
    if (status.what === 'stopped') return `${now}\nNot watching: a human can /restart it.`;
    const { id: agentId } = room.record.agent;
    this.endWatch(agentId);
    const at = Date.now();
    (this.record.watches ??= []).push({ agentId, name: room.name, at, since: at, idleMs: idleMinutes * 60_000, until: at + maxMinutes * 60_000 });
    await this.ctx.store.save();
    return `${now}\nWatching it: you get one message when it stops, asks for input, is idle for ${idleMinutes} min, or after ${maxMinutes} min.`;
  }

  /**
   * What this agent is up to, as far as the relay can tell. 'quiet': idle, and
   * nothing it started is known to be running. Prompts of CLIs without an
   * attention hook count only if they appeared after `since`.
   */
  workStatus(since = Infinity): { what: NonNullable<Watch['what']>; text: string } {
    const { agent } = this.record;
    const { progress, adapter, busy, subagents } = this.session;
    if (agent.status !== 'running' && !agent.starting) return { what: 'stopped', text: 'stopped' };
    if (progress.awaitingAnswer || (!adapter.attentionHook && busy && this.askedAt > since)) {
      return { what: 'asking', text: 'waiting for a person to answer a prompt in its thread' };
    }
    const { state } = this;
    if (state !== 'idle') return { what: 'active', text: state === 'working' ? 'working' : 'in a state the relay cannot confirm (see its thread)' };
    const pending = ([
      [agent.inbox.length + this.inFlight.filter((t) => !t.uncertain).length, 'undelivered message'],
      [[...subagents.values()].filter((s) => s.status !== 'done').length
        + this.subagents.filter((s) => s.status === 'running' || s.queue.length).length, 'running subagent'],
      [progress.background ?? 0, 'background command'],
      [progress.timers ?? 0, 'scheduled wake-up'],
    ] as const).filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}${n > 1 ? 's' : ''}`);
    if (pending.length) return { what: 'active', text: `idle, but has ${pending.join(', ')}` };
    return { what: 'quiet', text: 'idle' };
  }

  /** The last reply of an agent it started, unless that one's thread is closed to it. */
  private quote(room: Room): string {
    if (!this.ctx.canReach(this, room)) return '';
    // Typed into a terminal: no control characters.
    const text = room.lastReply.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim();
    return text ? `\nIts last reply:\n${text.length > 1500 ? `${text.slice(0, 1500)}… (cut)` : text}` : '';
  }

  private mayName(agentId: string): boolean {
    const room = this.ctx.agentRoom(agentId);
    return room?.record.guildId === this.record.guildId && (room === this || this.ctx.canReach(this, room));
  }

  /** Called every few seconds. */
  async checkWatches(now = Date.now()): Promise<void> {
    if (this.record.agent.status !== 'running') return; // the watch goes on once this agent is back
    for (const w of [...(this.record.watches ?? [])]) {
      const room = this.ctx.agentRoom(w.agentId);
      const { what, text } = room?.workStatus(w.at) ?? { what: 'stopped' as const, text: 'gone: its thread was closed' };
      // A turn shorter than the check interval still restarts the clock.
      if (w.what !== what || (room && room.session.progress.lastPromptAt > w.since)) Object.assign(w, { what, since: now });
      const patience = { stopped: 0, asking: ASKING_GRACE_MS, quiet: w.idleMs, active: Infinity }[what];
      if (now - w.since < patience && now < w.until) continue;
      if (!this.record.watches?.includes(w)) continue; // ended while an earlier notice was sent
      this.endWatch(w.agentId);
      const name = room?.name ?? w.name;
      const minutes = Math.floor((now - (what === 'active' ? w.at : w.since)) / 60_000);
      const fact = what === 'active' ? `${name} is still ${text} after ${minutes} min` : `${name} is ${text}${what !== 'stopped' && minutes ? ` (for ${minutes} min)` : ''}`;
      const waiting = room ? [...room.unanswered].filter(([id, m]) => id !== this.record.agent.id && m.at > w.at && this.mayName(id)).map(([, m]) => m.name) : [];
      const notes = [
        `${fact}. It has not messaged you since you started watching.`,
        waiting.length && `It messaged ${waiting.join(', ')} and has had no message back.`,
        what === 'quiet' && room?.session.progress.background === undefined && 'The relay cannot see whether it left a command running in the background.',
        'This watch is over; call watch_agent again to keep watching.',
      ].filter(Boolean).join(' ');
      this.record.agent.inbox.push({ id: randomUUID(), from: `watch on ${name}`, fromId: `${WATCH_SENDER}${w.agentId}`, text: notes + (room ? this.quote(room) : ''), at: now });
      await this.ctx.store.save();
      await this.notice(`-# 👁️ ${fact.replace(name, () => `**${name}**`)}${room ? ` · <#${room.id}>` : ''}`).catch(() => {});
    }
  }

  /** The agent called send_message: show it here, then hand it to the recipient. */
  private async agentSent(entry: OutboxEntry | ControlEntry): Promise<void> {
    if (entry.type && entry.type !== 'message') return this.control(entry as ControlEntry);
    await this.closeActivity();
    const [first, ...rest] = await this.render(entry.message);
    const as = this.identity(`${this.name} → ${entry.to}`);
    const shown = await this.post({ ...first, content: `-# 📤 to **${entry.to}**\n${first?.content ?? ''}`.slice(0, 2000), files: first?.files }, as);
    for (const part of rest) await this.post(part, as);
    await this.ctx.routeAgentMessage(this, entry, shown.url);
    this.unanswered.set(entry.toId, { name: entry.to, at: Date.now() });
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
    const [, key, round] = id.match(/^(s[0-9a-f]{8})r(\d+)$/) ?? [];
    const sub = key ? this.ctx.subagents.all.get(key) : undefined;
    if (sub?.owner === this.record.agent.id) return (await this.ctx.subagents.output(sub, Number(round))).steps;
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
