// Shows one agent in its Discord thread. Everything arrives as display items,
// in order; an item that could not be shown is offered again later.
import { join } from 'node:path';
import type { Config } from '../config.ts';
import type { Agent } from '../core/agent.ts';
import type { Outcome, Point, SessionId } from '../core/backend.ts';
import type { Document } from '../core/document.ts';
import { isSettled, isWaiting, type Input, type InputId, type InputState } from '../core/input.ts';
import type { Display } from '../core/record.ts';
import { pendingTodos } from '../core/todo.ts';
import { countSteps } from '../format/activity.ts';
import { illustrate } from '../format/illustrate.ts';
import { renderReply, type RenderOptions } from '../format/render.ts';
import { Activity, StepFile, type QuietLine } from './activity.ts';
import { isHopeless, isRefused, type Chat } from './chat.ts';
import { Reactions } from './reactions.ts';
import { withinRoots } from './files.ts';
import { fold, isLong, sourceButton } from './folded.ts';
import { withoutLinks, type Copy, type Links } from './links.ts';
import { withName, type Identity, type Post } from './poster.ts';
import { Requests, type OpenRequest } from './requests.ts';
import { button, cutLines, discreet, duration, quote, rows, type Row } from './ui.ts';

export interface Avatar {
  url: string;
  /** The message an uploaded image is attached to: its signed URL expires and is read again from there. */
  channelId?: string;
  messageId?: string;
}

/** A subagent's work, as /subagents lists it. */
export interface SubagentRun {
  id: string;
  label: string;
  startedAt: number;
  endedAt?: number;
  /** File with its steps. */
  steps?: string;
}

/** What the relay stores about an agent's thread. */
export interface ThreadRecord {
  channel: string;
  guild: string;
  /** Who may restart, stop and rename the agent, besides the owner. */
  manager?: string;
  /** Every message here goes to the agent, without a mention. */
  listen?: boolean;
  avatar?: Avatar;
  /** Recent messages of the relay, oldest first. */
  posted: string[];
  /** The last of them when the last item had been shown completely. */
  shownUntil?: string;
  /** Replies of the running turn. */
  turn: string[];
  /** Where finished turns can be forked, found by their replies. */
  points: { messages: string[]; session: SessionId; point: Point }[];
  requests: Record<string, OpenRequest>;
  /** Says for how long the agent has been silent. */
  quiet?: QuietLine;
  subagents: SubagentRun[];
  /** Messages whose emojis were still being changed. */
  reacting?: string[];
  /** Whether a human created or interacted with this thread. */
  humanParticipated?: boolean;
  /** When the agent cleanly stopped (and became eligible for auto-close). */
  stoppedAt?: number;
}

export const newThreadRecord = (o: Pick<ThreadRecord, 'channel' | 'guild'> & Partial<ThreadRecord>): ThreadRecord =>
  ({ posted: [], turn: [], points: [], requests: {}, subagents: [], ...o });

export interface ThreadOptions {
  agent: Agent;
  document: Document<ThreadRecord>;
  /** The agent's directory. */
  dir: string;
  chat: Chat;
  config: Config;
  /** Name and picture of an agent's messages. */
  identity(agent: Agent): Promise<Identity>;
  /** The thread of the agent with this id. */
  other(id: string): AgentThread | undefined;
  links: Links;
  onAutoClose?(thread: AgentThread): void;
  log(message: string): void;
}

/** A message with a picture. `text` is the same without it. */
interface Part extends Post {
  text?: () => Promise<Post[]>;
}

const TODO: Record<Extract<Display, { type: 'todo' }>['what'], (id: number) => string> = {
  added: (id) => `📌 Todo #${id}`,
  changed: (id) => `✏️ Todo #${id} was changed`,
  pending: (id) => `📌 Todo #${id} is pending again`,
  done: (id) => `✅ Todo #${id} is done`,
  dropped: (id) => `🗑️ Todo #${id} was dropped`,
};

/** It works in a closed thread as well. */
export const resumeButton = (): Row[] => rows([button('resume', '', 'Resume')]);

const TYPING_MS = 8000;
const KEEP_POSTED = 300;
const KEEP_POINTS = 200;
const KEEP_SUBAGENTS = 20;

export class AgentThread {
  readonly agent: Agent;
  readonly record: ThreadRecord;
  readonly requests: Requests;
  /** Where the steps of its tool calls are kept. */
  readonly stepsDir: string;
  /** The texts behind buttons. */
  readonly messagesDir: string;
  private readonly o: ThreadOptions;
  private readonly activity: Activity;
  /** After a restart or a failure, part of the next item may already be in the thread. */
  private unsure = true;
  private closed = false;
  /** It is about to be closed, so its end needs no notice and no button to resume it. */
  closing = false;
  private compacting: string | undefined;
  private typing: NodeJS.Timeout | undefined;
  readonly reactions: Reactions;
  /** Messages whose emojis the last relay process left unfinished. */
  private readonly unfinished: readonly string[];
  /** The steps of private subagents that are working now. */
  private readonly subagentSteps = new Map<string, StepFile>();
  /** Messages from people are taken one after the other, although attachments take time. */
  private accepting: Promise<unknown> = Promise.resolve();

  constructor(options: ThreadOptions) {
    this.o = options;
    this.agent = options.agent;
    this.record = options.document.data;
    this.stepsDir = join(options.dir, 'steps');
    this.messagesDir = join(options.dir, 'messages');
    const post = (post: Post) => this.post(post);
    const edit = (message: string, post: Post) => options.chat.edit(message, post);
    this.requests = new Requests({ agent: this.agent, open: this.record.requests, post, edit, dir: this.messagesDir, link: (message) => this.link(message), save: () => this.save() });
    this.unfinished = this.record.reacting ?? [];
    this.reactions = new Reactions({
      chat: options.chat,
      soon: (input) => this.isReadSoon(input),
      canHurry: () => this.agent.canHurry,
      open: (refs) => {
        if (refs.length) this.record.reacting = refs;
        else delete this.record.reacting;
        void this.save().catch(() => {}); // saved again with the next change
      },
      log: (message) => options.log(`${this.agent.record.name}: ${message}`),
    });
    this.activity = new Activity({
      dir: this.stepsDir,
      mode: () => options.config.showTools,
      post: async (post) => this.post(post, await options.identity(this.agent)),
      edit,
      remove: (message) => options.chat.remove(message),
      remember: async (line) => {
        if (line) this.record.quiet = line;
        else delete this.record.quiet;
        await this.save();
      },
      log: (message) => options.log(`${this.agent.record.name}: ${message}`),
    });
  }

  get id(): string {
    return this.record.channel;
  }

  async save(): Promise<void> {
    if (!this.closed) await this.o.document.save();
  }

  /** Whether a human created or actively interacted with this thread. */
  get hasHuman(): boolean {
    return this.record.humanParticipated ?? (!this.agent.record.parent || this.agent.record.inputs.some((i) => i.origin.type === 'person'));
  }

  /** Record human participation so unattended auto-close no longer applies. */
  async noteHuman(): Promise<void> {
    if (this.record.humanParticipated) return;
    this.record.humanParticipated = true;
    await this.save();
  }

  /** Configured auto-close delay after a clean stop, in ms, or null for never. */
  autoCloseDelayMs(): number | null {
    const { unattended, human } = this.o.config.autoCloseStoppedMinutes;
    const minutes = this.hasHuman ? human : unattended;
    return minutes === null ? null : minutes * 60_000;
  }

  /** Whether this thread is cleanly stopped with nothing waiting or in doubt. */
  canAutoClose(code?: number | null): boolean {
    const { record } = this.agent;
    if (record.run || this.agent.isRestarting || this.closed) return false;
    if (code !== undefined && code !== null && code !== 0) return false;
    return !this.agent.waiting && !record.inputs.some((i) => i.state.type === 'unknown' || i.state.type === 'sending');
  }

  /** Run after all earlier calls. */
  inOrder<T>(task: () => Promise<T>): Promise<T> {
    const result = this.accepting.then(task);
    this.accepting = result.catch(() => {});
    return result;
  }

  // ---- posting ------------------------------------------------------------------

  private async post(post: Post, as?: Identity): Promise<string> {
    const id = await this.o.chat.post(post, as);
    this.record.posted.push(id);
    this.record.posted.splice(0, this.record.posted.length - KEEP_POSTED);
    return id;
  }

  /** Something the relay itself has to say. */
  async notice(content: string, extra: Omit<Post, 'content'> = {}): Promise<string> {
    await this.activity.close();
    return this.post({ content: content.slice(0, 2000), ...extra });
  }

  /** Post a text, skipping parts that an earlier attempt got through. */
  private async say(parts: readonly Part[], as?: Identity): Promise<string[]> {
    await this.activity.close();
    // A thread's id is older than all its messages.
    const { shownUntil = this.id } = this.record;
    const there = this.unsure ? await this.o.chat.after(shownUntil).catch(() => []) : [];
    const ids: string[] = [];
    const left = [...parts];
    for (let part = left.shift(); part; part = left.shift()) {
      const found = part.content.trim() ? there.findIndex((m) => [part.content, withName(part.content, as)].some((text) => withoutLinks(m.content).trim() === withoutLinks(text).trim())) : -1;
      if (found >= 0) {
        ids.push(there.splice(found, 1)[0]!.id);
        continue;
      }
      try {
        ids.push(await this.post(part, as));
      } catch (error) {
        if (!part.text || !isRefused(error)) throw error;
        this.o.log(`${this.agent.record.name}: picture refused: ${(error as Error).message}`);
        left.unshift(...(await part.text()));
      }
    }
    return ids;
  }

  /** `embeds`: local images may be uploaded. Not for text the agent did not write itself. */
  private async render(text: string, { embeds, header }: { embeds: boolean; header?: string }): Promise<Part[]> {
    const { config } = this.o;
    const options: RenderOptions = {
      cwd: this.agent.record.cwd,
      maxParts: config.maxReplyParts,
      maxUploadBytes: config.maxUploadBytes,
      header,
      // The relay's token lives in its data directory.
      allowEmbed: async (path) => embeds && !(await withinRoots(path, [config.dataDir], [])),
    };
    const log = (message: string) => this.o.log(`${this.agent.record.name}: ${message}`);
    const messages = await renderReply(text, { ...options, illustrate: (body) => illustrate(body, { maxBytes: config.maxUploadBytes, log }) });
    return Promise.all(messages.map(async ({ content, files, picture }): Promise<Part> => !picture ? { content, files } : {
      content, files,
      components: await sourceButton(this.messagesDir, picture.source),
      text: async () => [...(content ? [{ content }] : []), ...(await renderReply(picture.plain, { ...options, header: undefined }))],
    }));
  }

  /** A message between agents. Long ones are folded. */
  private async exchanged(text: string, { direction, summary }: { direction?: string; summary?: string } = {}): Promise<Part[]> {
    if (isLong(text)) return [await fold(this.messagesDir, text, { direction, summary })];
    return this.render(text, { embeds: false, header: direction && `-# ${direction}` });
  }

  /** Post this thread's copy of a message between agents, with a link to the other one in that agent's thread. */
  private async postCopy(side: Copy['side'], id: InputId | undefined, partner: { id?: string; name: string }, text: string, summary: string | undefined, as?: Identity): Promise<string[]> {
    const { links, other } = this.o;
    const otherSide = side === 'sent' ? 'received' : 'sent';
    const to = (id && links.to(id, otherSide)) ?? (partner.id && other(partner.id)?.url);
    const name = to ? `[**${partner.name}**](${to})` : `**${partner.name}**`;
    const parts = await this.exchanged(text, { direction: side === 'sent' ? `📤 to ${name}` : `from ${name}`, summary });
    const ids = await this.say(parts, as);
    if (id && to) {
      // Nothing waits for this: the link to the thread is good enough.
      void links.posted(id, { side, url: this.link(ids[0]!), to, replace: (old, by) => this.o.chat.replace(ids[0]!, old, by) })
        .catch((error: Error) => this.o.log(`${this.agent.record.name}: link not completed: ${error.message}`));
    }
    return ids;
  }

  get url(): string {
    return `https://discord.com/channels/${this.record.guild}/${this.record.channel}`;
  }

  link(message: string): string {
    return `${this.url}/${message}`;
  }

  /** Called once when the relay has started. */
  async tidy(): Promise<void> {
    for (const input of this.agent.record.inputs) if (input.ref && this.unfinished.includes(input.ref)) this.reactions.update(input);
    if (this.record.quiet) await this.activity.tidy(this.record.quiet);
  }

  /** Say so if the agent has been silent for long. */
  lookAtSilence(now: number): void {
    if (!this.closed) this.activity.look(now);
  }

  /** Remind people of what the agent has been waiting for since long before `now`. */
  async remind(now: number): Promise<void> {
    if (!this.closed) await this.requests.remind(now);
  }

  // ---- what the agent does --------------------------------------------------------

  async show(item: Display): Promise<void> {
    if (this.closed) return;
    try {
      await this.draw(item);
    } catch (error) {
      if (!isHopeless(error)) {
        this.unsure = true;
        throw error;
      }
      this.o.log(`${this.agent.record.name}: ${item.type} can not be shown: ${(error as Error).message}`);
    }
    this.updateTyping();
    // Messages to it are no sign of life. What it is at while it compacts, the thread says already.
    if (item.type !== 'input') this.activity.heard(this.agent.status === 'working' && !this.compacting);
    if (item.type === 'tool' || item.type === 'tool-ended') return;
    this.unsure = false;
    this.record.shownUntil = this.record.posted.at(-1);
    await this.save();
    if (item.type === 'exited' && this.record.stoppedAt !== undefined && this.autoCloseDelayMs() === 0) this.o.onAutoClose?.(this);
  }

  private async draw(item: Display): Promise<void> {
    const { record, requests, o: { chat } } = this;
    const { name } = this.agent.record;
    switch (item.type) {
      case 'input': return this.showInput(item.id, item.state);
      case 'text':
        record.turn.push(...(await this.say(await this.render(item.text, { embeds: true }), await this.o.identity(this.agent))));
        return;
      case 'tool':
        this.activity.started(item.step, item.id);
        return this.activity.add(item.step);
      case 'tool-ended': return this.activity.ended(item.id);
      case 'turn-start':
        delete record.stoppedAt;
        record.turn = [];
        return this.updateWaiting();
      case 'turn-end':
        await this.endTurn(item);
        return this.updateWaiting();
      case 'request': {
        if (item.request.type === 'plan') await this.say(await this.render(item.request.plan, { embeds: false }), await this.o.identity(this.agent));
        await this.activity.close();
        return requests.show(item.request, this.askedBy());
      }
      case 'request-closed': return requests.close(item.id, item.by);
      case 'subagent': return this.showSubagent(item);
      case 'terminal-input': {
        await this.say(item.from
          ? await this.exchanged(item.text, { direction: `📨 from **${item.from}**, a native message` })
          : await this.render(item.text, { embeds: false, header: '-# 🖥️ from the terminal' }));
        return;
      }
      case 'sent':
        await this.activity.omit(item.text);
        await this.postCopy('sent', item.input, { id: item.receiver, name: item.to }, item.text, item.summary, await this.o.identity(this.agent));
        return;
      case 'compacting':
        this.compacting ??= await this.notice('-# 🗜️ Compacting the conversation…');
        return;
      case 'compacted': {
        const text = `-# 🗜️ Conversation compacted${item.auto ? ' automatically' : ''}${item.tokens ? ` (from ${Math.round(item.tokens / 1000)}k tokens)` : ''}`;
        if (this.compacting) await chat.edit(this.compacting, { content: text });
        else await this.notice(text);
        this.compacting = undefined;
        return;
      }
      case 'warning': return void (await this.notice(`⚠️ ${discreet(item.text)}`));
      case 'still-running':
        return void (await this.notice(`⚠️ Still running after the interrupt: \`${item.command.replaceAll('`', 'ˋ').slice(0, 300)}\``));
      case 'session-changed':
        return void (await this.notice(`-# 🔀 **${name}** continues in another session now.`));
      case 'menu': return void (await this.notice(`⌨️ **${name}** waits at a menu of its own (${item.what}). ${this.whereToLook}`, { components: this.lookButton }));
      case 'stalled':
        return void (await this.notice(item.what === 'start'
          ? `⏳ **${name}** is taking long to start. Messages wait in its queue. ${this.whereToLook}`
          : `⏳ **${name}** has not taken the last message yet; it will not be sent twice. ${this.whereToLook}`, { components: this.lookButton }));
      case 'untested-version':
        return void (await this.notice(`-# ℹ️ This relay was not tested with ${this.agent.record.backend} ${item.version}. If something looks wrong, say so.`));
      case 'todo':
        return void (await this.notice(`-# ${TODO[item.what](item.id)}: ${item.text}${item.by ? ` (<@${item.by}>)` : ''}`,
          item.what === 'added' ? { components: rows([button('todo-drop', item.id, 'Drop')]) } : {}));
      case 'detached': return void (await this.notice(`⚠️ The relay lost its connection to **${name}** (${discreet(item.reason)}). It may still be working. /restart ends it and starts it again.`));
      case 'exited':
        await this.closeCompacting();
        if (this.closing) return;
        if (this.canAutoClose(item.code)) {
          record.stoppedAt = Date.now();
          if (this.autoCloseDelayMs() === 0) {
            const left = pendingTodos(this.agent).map((t) => `- ${t.text}`);
            await this.notice(cutLines([`⏹️ **${name}** stopped and archived. /resume brings it back.`, ...(left.length ? ['Still to do were:', ...left] : [])]), { components: resumeButton() });
            return this.updateWaiting();
          }
        } else {
          delete record.stoppedAt;
        }
        await this.showExit(item.code);
        return this.updateWaiting();
      case 'answer': return; // only subagents have it, and they have no thread
    }
  }

  /**
   * Whom a question is for: everybody whose message the agent has read in this turn, or is just being given.
   * Messages that still wait have nothing to do with it. Without any, the manager.
   */
  private askedBy(): string[] {
    const { inputs, run } = this.agent.record;
    const people = inputs.flatMap(({ origin, state }) =>
      origin.type === 'person' && ((state.type === 'read' && state.turn === run?.turn) || (state.type === 'sending' && !state.held)) ? [origin.user] : []);
    const { manager } = this.record;
    return people.length ? [...new Set(people)] : manager ? [manager] : [];
  }

  private get whereToLook(): string {
    return this.agent.backend.caps.terminal === 'shared' ? '/screen shows its terminal.' : 'If this lasts, stop it with /stop and open it in a terminal.';
  }

  private get lookButton(): Row[] {
    return this.agent.backend.caps.terminal === 'shared' ? rows([button('look', '', '🖥️ Show screen')]) : [];
  }

  private async endTurn({ outcome, error, point }: { outcome: Outcome; error?: string; point?: Point }): Promise<void> {
    const { record } = this;
    await this.activity.endTurn();
    await this.closeCompacting();
    if (outcome === 'interrupted') await this.notice('-# ⏹️ Interrupted');
    if (outcome === 'error') await this.notice(`⚠️ The turn failed${error ? `: ${discreet(error)}` : '.'}`);
    const { session } = this.agent.record;
    if (point && session && record.turn.length) {
      record.points.push({ messages: record.turn, session, point });
      record.points.splice(0, record.points.length - KEEP_POINTS);
    }
    record.turn = [];
  }

  /** A compaction that failed or was cancelled reports no end. */
  private async closeCompacting(): Promise<void> {
    const line = this.compacting;
    this.compacting = undefined;
    // The end of a turn must be shown even if this line is gone.
    if (line) await this.o.chat.edit(line, { content: '-# 🗜️ The compaction did not finish.' }).catch(() => {});
  }

  private async showExit(code: number | null): Promise<void> {
    if (this.agent.record.run) return; // restarted meanwhile
    const { name } = this.agent.record;
    const how = code ? ` with code ${code}` : '';
    const waiting = this.agent.waiting ? ` Waiting messages: ${this.agent.waiting}.` : '';
    await this.notice(`⏹️ **${name}** stopped${how}. Its conversation is kept.${waiting}`, {
      components: rows([button('resume', '', 'Resume'), ...(this.agent.opensInTerminal ? [button('terminal', '', 'Terminal command')] : [])]),
    });
  }

  // ---- messages to the agent ------------------------------------------------------

  private async showInput(id: InputId, state: InputState): Promise<void> {
    const input = this.agent.record.inputs.find((i) => i.id === id);
    // The thread shows when a subagent starts and ends; its answer is for the agent.
    if (!input || input.origin.type === 'subagent') return;
    if (!input.ref) {
      const ref = await this.postInput(input);
      await this.agent.update(() => { input.ref = ref; });
    }
    this.reactions.update(input);
    const link = this.link(input.ref!);
    if (state.type === 'failed') await this.notice(`❌ [This message](${link}) was not delivered: ${discreet(state.reason)}`);
    if (state.type === 'unknown') {
      const verdict = (what: string, label: string) => button('resolve', `${what}.${id}`, label);
      await this.notice(
        `❓ The process ended just when [this message](${link}) was being delivered, so it is not known whether **${this.agent.record.name}** read it. Later messages wait until you decide.`,
        { components: rows([verdict('arrived', 'It arrived'), verdict('again', 'Send again'), verdict('drop', 'Drop')]) },
      );
    }
  }

  /** Whether a message can be hurried, or is read soon, changes with the turns. */
  private updateWaiting(): void {
    for (const input of this.agent.record.inputs) if (input.ref && isWaiting(input)) this.reactions.update(input);
  }

  /** Whether nothing is in its way. If something comes up after all, its emojis only come later. */
  private isReadSoon({ id, state }: Input): boolean {
    if (state.type === 'sending') return !state.held;
    const { status, record: { inputs } } = this.agent;
    return state.type === 'queued' && status === 'idle' && inputs.slice(0, inputs.findIndex((i) => i.id === id)).every(isSettled);
  }

  /** Inputs that did not come from a message here are shown first. */
  private async postInput({ id, origin, text, summary }: Input): Promise<string> {
    if (origin.type === 'person') return (await this.say([{ content: `-# 📋 ${summary ?? 'First message'}, from <@${origin.user}>\n${quote(text, 1800)}` }]))[0]!;
    if (origin.type === 'watch') return (await this.say([{ content: `-# 👁️ ${text.split('\n')[0]!.slice(0, 500)}` }]))[0]!;
    const sender = this.o.other(origin.id);
    const as = { ...(sender && (await this.o.identity(sender.agent))), name: `📨 ${origin.name}` };
    return (await this.postCopy('received', id, origin, text, summary, as))[0]!;
  }

  // ---- subagents ------------------------------------------------------------------

  /** One of the CLI's own. */
  private async showSubagent({ id, label, state, steps = [] }: Extract<Display, { type: 'subagent' }>): Promise<void> {
    this.activity.subagent(id, label, state === 'started');
    if (state !== 'ended') return this.subagentStarted(id, `🤖 subagent **${label}** started${state === 'launched' ? '; its end is not reported' : ''}`, label);
    const file = new StepFile(this.stepsDir);
    for (const step of steps) await file.add(step);
    await this.subagentEnded(id, `🤖 subagent **${label}** done`, file);
  }

  /** What a private subagent of this agent has to show. */
  async showPrivate(subagent: Agent, item: Display): Promise<void> {
    const { id, name, backend, model } = subagent.record;
    const isOpen = () => this.record.subagents.some((s) => s.id === id && !s.endedAt);
    switch (item.type) {
      case 'turn-start':
        // Reuse an open entry across background wake-ups or back-to-back sibling turns; closed by answer or exited.
        if (isOpen()) {
          if (!this.subagentSteps.has(id)) this.subagentSteps.set(id, new StepFile(this.stepsDir));
          return;
        }
        this.subagentSteps.set(id, new StepFile(this.stepsDir));
        return this.subagentStarted(id, `🧩 **${name}** (${[backend, model].filter(Boolean).join(' · ')}) started`, name);
      case 'tool': return this.subagentSteps.get(id)?.add(item.step);
      case 'sent':
        return void (await this.notice(`-# 🧩 **${name}** → **${item.to}**${item.summary ? `: ${discreet(item.summary)}` : ''}`));
      case 'answer': {
        const how = item.outcome === 'answered' ? 'answered' : `did not finish (${discreet(item.error ?? item.outcome)})`;
        await this.subagentEnded(id, `🧩 **${name}** ${how}`, this.subagentSteps.get(id));
        this.subagentSteps.delete(id);
        return;
      }
      case 'exited':
        if (isOpen()) {
          await this.subagentEnded(id, `🧩 **${name}** done`, this.subagentSteps.get(id));
          this.subagentSteps.delete(id);
        }
        return;
      case 'input':
        if (item.state.type === 'failed') await this.notice(`-# 🧩 **${name}** did not get its message: ${discreet(item.state.reason)}`);
    }
  }

  private async subagentStarted(id: string, line: string, label: string): Promise<void> {
    this.record.subagents = [...this.record.subagents, { id, label, startedAt: Date.now() }].slice(-KEEP_SUBAGENTS);
    await this.notice(`-# ${line}`);
  }

  private async subagentEnded(id: string, line: string, file: StepFile | undefined): Promise<void> {
    const run = this.record.subagents.findLast((s) => s.id === id && !s.endedAt);
    if (run) Object.assign(run, { endedAt: Date.now(), ...(file?.steps.length && { steps: file.id }) });
    const facts = [file?.steps.length && countSteps(file.steps), run && duration(Date.now() - run.startedAt)].filter(Boolean);
    await this.notice(`-# ${[line, ...facts].join(' · ')}`, { components: file?.button });
  }

  // ---- typing ----------------------------------------------------------------------

  private updateTyping(): void {
    const working = this.agent.status === 'working';
    if (working === !!this.typing) return;
    clearInterval(this.typing);
    this.typing = undefined;
    if (!working) return;
    const pulse = () => void (this.agent.status === 'working' ? this.o.chat.typing().catch(() => {}) : this.updateTyping());
    this.typing = setInterval(pulse, TYPING_MS).unref();
    pulse();
  }

  detach(): void {
    this.reactions.stop();
    clearInterval(this.typing);
  }

  /** Nothing is shown or stored from now on. */
  async close(): Promise<void> {
    this.detach();
    const saved = this.save();
    this.closed = true;
    await saved;
  }
}
