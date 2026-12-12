import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Client, Message, SendableChannels } from 'discord.js';
import { AgentSession, UserError, type AgentSink } from '../agent-session.ts';
import { adapterFor } from '../agents/index.ts';
import type { Config } from '../config.ts';
import { renderReply } from '../format/render.ts';
import { handoffMessage, relayInstructions } from '../instructions.ts';
import type { AgentRecord, RoomRecord, Store } from '../store.ts';
import { withinRoots } from './files.ts';
import { restartButton, terminalPanel } from './panels.ts';
import type { Post, Poster } from './poster.ts';
import { parseHandoff } from './routing.ts';

export interface RelayContext {
  client: Client;
  config: Config;
  poster: Poster;
  store: Store;
  log(message: string): void;
  claimedTranscripts(): Set<string>;
}

export interface NewAgent {
  kind: string;
  handle: string;
  cwd: string;
  model?: string;
  mode?: string;
  resume?: string;
}

/** Pending tool lines for one agent, shown as a single message that is edited as it grows. */
interface Activity {
  lines: string[];
  posted: number;
  message?: Message;
  timer?: NodeJS.Timeout;
}

/** Reaction on a delivered message while the agent works on it; replaced by ✅ when its turn ends. */
const WORKING = '👀';
const DONE = '✅';
const ACTIVITY_DEBOUNCE_MS = 1200;
const TYPING_REFRESH_MS = 8000;
const TYPING_MAX_MS = 60 * 60 * 1000;
const HANDOFF_INLINE_LIMIT = 3000;

/** A Discord thread hosting one or more agents. Owns their sessions and their Discord output. */
export class Room {
  readonly sessions = new Map<string, AgentSession>();
  readonly record: RoomRecord;
  private readonly ctx: RelayContext;
  private output: Promise<unknown> = Promise.resolve();
  private readonly activity = new Map<string, Activity>();
  private typing: NodeJS.Timeout | undefined;
  private typingSince = 0;
  /** Delivered messages awaiting a turn end, with the agents still working on them. */
  private readonly inFlight = new Map<string, { message: Message; agents: Set<string> }>();
  /** Last human who addressed an agent here; pinged on permission prompts. */
  lastSpeaker: string | undefined;

  constructor(record: RoomRecord, ctx: RelayContext) {
    this.record = record;
    this.ctx = ctx;
  }

  get id(): string {
    return this.record.channelId;
  }

  get handles(): string[] {
    return this.record.agents.map((a) => a.handle);
  }

  /** The named session, or the room's default one. */
  session(handle?: string | null): AgentSession {
    const name = handle || this.record.defaultHandle;
    const session = this.sessions.get(name);
    if (!session) throw new UserError(`No agent @${name} in this thread. Agents here: ${this.handles.map((h) => '@' + h).join(', ')}`);
    return session;
  }

  /** Re-create sessions from saved records after a relay restart. */
  restore(): void {
    for (const record of this.record.agents) {
      const session = this.attach(record);
      if (record.status === 'running') session.watch();
    }
  }

  async addAgent(spec: NewAgent): Promise<AgentSession> {
    const id = randomUUID();
    const record: AgentRecord = {
      id,
      handle: spec.handle,
      kind: spec.kind,
      cwd: spec.cwd,
      tmux: `relay-${spec.handle}-${id.slice(0, 6)}`,
      model: spec.model ?? this.ctx.config.agents[spec.kind]?.model,
      mode: spec.mode ?? this.ctx.config.agents[spec.kind]?.mode,
      launchedAt: Date.now(),
      status: 'exited',
      transcriptOffset: 0,
      eventsOffset: 0,
    };
    this.record.agents.push(record);
    const session = this.attach(record);
    try {
      await session.start(spec.resume);
    } catch (error) {
      this.record.agents = this.record.agents.filter((a) => a !== record);
      this.sessions.delete(record.handle);
      throw error;
    }
    await this.ctx.store.save();
    return session;
  }

  /** Resume an exited agent's native session in a fresh tmux session. */
  async restart(handle: string): Promise<void> {
    const session = this.session(handle);
    if (await session.alive()) throw new UserError(`@${handle} is already running.`);
    await session.start(session.record.sessionId);
    void this.afterStart(session);
  }

  /** Watch an agent's startup; surface dialogs, then send an optional first prompt. */
  async afterStart(session: AgentSession, prompt?: string): Promise<void> {
    const state = await session.waitUntilReady();
    if (!prompt) return;
    if (state === 'ready') {
      await session.send(prompt).catch((e) => this.notice(`⚠️ Could not send the first prompt: ${(e as Error).message}`));
    } else {
      await this.notice(`-# The first prompt was not sent because @${session.record.handle} is not ready. Resend it when it is.`);
    }
  }

  private attach(record: AgentRecord): AgentSession {
    const session = new AgentSession(record, adapterFor(record.kind), this.sink(record.handle), {
      dataDir: this.ctx.config.dataDir,
      terminal: this.ctx.config.terminal,
      launch: this.ctx.config.agents[record.kind] ?? { command: record.kind, args: [] },
      instructions: relayInstructions(record.handle),
      save: () => this.ctx.store.save(),
      claimedTranscripts: () => this.ctx.claimedTranscripts(),
      log: this.ctx.log,
    });
    this.sessions.set(record.handle, session);
    return session;
  }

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

  /** Post as an agent (when `handle` is set) or as the relay itself. */
  post(post: Post, handle?: string): Promise<Message> {
    return this.enqueue(async () => {
      const message = await this.ctx.poster.send(await this.channel(), post, handle ? { name: handle } : undefined);
      this.remember(message.id, handle ?? '');
      return message;
    });
  }

  notice(content: string, extra: Omit<Post, 'content'> = {}): Promise<Message> {
    return this.post({ content, ...extra });
  }

  private remember(messageId: string, handle: string): void {
    const map = this.record.authorship;
    map[messageId] = handle;
    const ids = Object.keys(map);
    if (ids.length > 300) for (const id of ids.slice(0, ids.length - 300)) delete map[id];
  }

  /**
   * Deliver text from a human (or another agent) to an agent. With `message`,
   * the Discord message shows 👀 until the agent's turn ends, then ✅. A message
   * sent mid-turn joins that turn, so "the next turn end" covers both cases.
   */
  async deliver(handle: string, text: string, message?: Message): Promise<void> {
    const session = this.session(handle);
    await session.send(text);
    if (!message) return;
    const tracked = this.inFlight.get(message.id) ?? { message, agents: new Set<string>() };
    tracked.agents.add(session.record.handle);
    this.inFlight.set(message.id, tracked);
    await message.react(WORKING).catch(() => {});
  }

  /** The agent finished a turn (done = true) or exited: settle the messages it was working on. */
  private async settle(handle: string, done: boolean): Promise<void> {
    for (const [id, tracked] of this.inFlight) {
      if (!tracked.agents.delete(handle) || tracked.agents.size) continue;
      this.inFlight.delete(id);
      const me = this.ctx.client.user?.id;
      await tracked.message.reactions.cache.get(WORKING)?.users.remove(me).catch(() => {});
      if (done) await tracked.message.react(DONE).catch(() => {});
    }
  }

  async close(): Promise<void> {
    for (const session of this.sessions.values()) await session.kill();
    this.stopTyping();
  }

  // ---- agent output ----------------------------------------------------------

  private sink(handle: string): AgentSink {
    return {
      text: (text) => this.agentText(handle, text),
      tool: async (summary) => this.agentTool(handle, summary),
      terminalPrompt: async (text) => {
        const quoted = text.slice(0, 1500).split('\n').map((l) => `> ${l}`).join('\n');
        await this.notice(`-# 🖥️ typed in @${handle}'s terminal\n${quoted}`);
      },
      error: async (text) => {
        await this.notice(`⚠️ **@${handle}**: ${text.slice(0, 1800)}`);
      },
      busy: () => this.updateTyping(),
      turnEnded: () => void this.settle(handle, true),
      attention: async (reason, menu, screen) => {
        await this.closeActivity(handle);
        await this.post(
          terminalPanel({ channelId: this.id, handle, screen, menu, title: `🔐 **@${handle}** — ${reason}`, ping: this.pingTarget() }),
        );
      },
      sessionChanged: async (source) => {
        await this.notice(`-# ↪️ @${handle} switched to a new session (${source}).`);
      },
      exited: async () => {
        await this.settle(handle, false);
        await this.closeActivity(handle);
        this.updateTyping();
        await this.notice(`⏹️ **@${handle}** exited.`, { components: [restartButton(this.id, handle)] });
      },
    };
  }

  private pingTarget(): string[] {
    const who = this.lastSpeaker ?? this.ctx.config.allowedUsers[0];
    return who ? [who] : [];
  }

  private async agentText(handle: string, text: string): Promise<void> {
    await this.closeActivity(handle);
    const record = this.session(handle).record;
    const { config } = this.ctx;
    const messages = await renderReply(text, {
      cwd: record.cwd,
      maxParts: config.maxReplyParts,
      maxUploadBytes: config.maxUploadBytes,
      allowEmbed: async (path) => !(await withinRoots(path, [config.dataDir], [])), // the relay's token lives there
    });
    for (const message of messages) await this.post(message, handle);
    await this.handoff(handle, text);
  }

  /** If the reply starts with @other, pass it to that agent (bounded by maxAgentTurns). */
  private async handoff(from: string, text: string): Promise<void> {
    const handoff = parseHandoff(text, this.handles, from);
    if (!handoff) return;
    const limit = this.ctx.config.maxAgentTurns;
    if (this.record.agentTurns >= limit) {
      await this.notice(`⏸️ Paused agent-to-agent hand-off after ${limit} turns. Address an agent yourself to continue.`);
      return;
    }
    this.record.agentTurns++;
    let file: string | undefined;
    if (handoff.body.length > HANDOFF_INLINE_LIMIT) {
      const dir = join(this.ctx.config.dataDir, 'handoff', this.id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      file = join(dir, `${Date.now()}-${from}-to-${handoff.target}.md`);
      await writeFile(file, handoff.body, { mode: 0o600 });
    }
    try {
      await this.deliver(handoff.target, handoffMessage(from, handoff.body, file));
      await this.notice(`-# ↪️ handed to @${handoff.target} (${this.record.agentTurns}/${limit})`);
    } catch (error) {
      await this.notice(`⚠️ Could not hand off to @${handoff.target}: ${(error as Error).message}`);
    }
    await this.ctx.store.save();
  }

  private agentTool(handle: string, summary: string): void {
    if (!this.ctx.config.showTools) return;
    const [name, ...rest] = summary.split(' · ');
    const detail = rest.join(' · ').replaceAll('`', 'ˋ');
    const line = `-# 🔧 ${name}${detail ? ` \`${detail}\`` : ''}`;
    let activity = this.activity.get(handle);
    if (!activity) this.activity.set(handle, (activity = { lines: [], posted: 0 }));
    activity.lines.push(line);
    activity.timer ??= setTimeout(() => void this.flushActivity(handle), ACTIVITY_DEBOUNCE_MS);
  }

  private flushActivity(handle: string): Promise<void> {
    const activity = this.activity.get(handle);
    if (!activity) return Promise.resolve();
    clearTimeout(activity.timer);
    activity.timer = undefined;
    return this.enqueue(async () => {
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
        activity.message = await this.ctx.poster.send(channel, { content }, { name: handle });
        this.remember(activity.message.id, handle);
      }
      activity.posted = activity.lines.length;
    });
  }

  /** Flush pending tool lines; the next tool call starts a new activity message. */
  private async closeActivity(handle: string): Promise<void> {
    await this.flushActivity(handle);
    this.activity.delete(handle);
  }

  private updateTyping(): void {
    const busy = [...this.sessions.values()].some((s) => s.busy);
    if (!busy) return this.stopTyping();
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
}
