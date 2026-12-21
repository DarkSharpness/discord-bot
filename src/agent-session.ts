import { access, constants, mkdir, rename, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentAdapter } from './agents/index.ts';
import type { HookSignal, TranscriptItem } from './agents/types.ts';
import type { AgentLaunchConfig } from './config.ts';
import type { Step } from './format/activity.ts';
import { fileSize, readJsonl } from './jsonl.ts';
import { findMenu, type MenuOption } from './screen.ts';
import type { ControlEntry, ControlReply, OutboxEntry } from './mcp/server.ts';
import type { AgentRecord } from './store.ts';
import * as tmux from './tmux.ts';

export interface SubagentState {
  id: string;
  /** Alphanumeric id compatible with Room.activitySteps / Show N steps buttons. */
  activityId: string;
  label: string;
  transcript?: string;
  offset: number;
  status: 'running' | 'done';
  startedAt: number;
  endedAt?: number;
  steps: Step[];
}

/** Where an agent's output goes. Implemented by the Discord room. */
export interface AgentSink {
  text(text: string): Promise<void>;
  tool(step: { summary: string; detail?: string; description?: string }): Promise<void>;
  /** A prompt that did not come from the relay (typed in the terminal). */
  terminalPrompt(text: string): Promise<void>;
  error(text: string): Promise<void>;
  busy(busy: boolean): void;
  /** The agent finished a turn and is waiting for input. */
  turnEnded(): void;
  attention(reason: string, menu: MenuOption[] | null, screen: string): Promise<void>;
  sessionChanged(source: string): Promise<void>;
  exited(): Promise<void>;
  /** The agent called the relay's send_message. */
  outgoing(entry: OutboxEntry | ControlEntry): Promise<void>;
  /** The agent messaged another agent natively, or received such a message. */
  /**
   * What became of a typed message: waiting in the input queue, started a new
   * turn, or absorbed into the running turn.
   */
  inputState(text: string, state: 'queued' | 'started' | 'absorbed'): void;
  /** `blocked` is the reason when the send was refused (e.g. by the guard hook). */
  nativeSent(to: string, text: string, blocked?: string): Promise<void>;
  nativeReceived(from: string, text: string): Promise<void>;
  subagentStarted(sub: SubagentState): Promise<void>;
  subagentEnded(sub: SubagentState): Promise<void>;
}

export interface SessionContext {
  dataDir: string;
  terminal: { width: number; height: number };
  launch: AgentLaunchConfig;
  instructions: string;
  /** The server's agent directory, read by the MCP server's list_agents. */
  directoryFile: string;
  save(): Promise<void>;
  /** Transcripts already owned by other agents (for discovery). */
  claimedTranscripts(): Set<string>;
  log(message: string): void;
}

/** Error whose message is meant for the Discord user. */
export class UserError extends Error {}

const HOOK_SCRIPT = fileURLToPath(new URL('./hooks/hook.ts', import.meta.url));
const MCP_SCRIPT = fileURLToPath(new URL('./mcp/server.ts', import.meta.url));
const GUARD_SCRIPT = fileURLToPath(new URL('./hooks/guard.ts', import.meta.url));
export const MCP_TOOLS = ['list_agents', 'send_message', 'spawn_agent', 'stop_agent'];
const POLL_MS = 700;
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
export const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function resolveCommand(command: string): Promise<string> {
  if (command.includes('/')) return command;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const candidate = join(dir, command);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  throw new UserError(`\`${command}\` was not found on the relay's PATH.`);
}

/**
 * One agent CLI running in its own tmux session. Feeds it input, and turns its
 * hook events and transcript into calls on an AgentSink.
 */
export class AgentSession {
  busy = false;
  private readonly sent: string[] = [];
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private lastAliveCheck = 0;
  private lastDiscover = 0;
  private lastSubagentScan = 0;
  private subagentsSeeded = false;
  readonly subagents = new Map<string, SubagentState>();
  private lastMenuCheck = 0;
  private reportedMenu: string | null = null;
  /** The latest fork / rewind point in the transcript: where a turn that just ended can be returned to. */
  lastPoint: string | undefined;
  /** A turn started in the transcript and its prompt has not shown up yet. */
  private freshTurn = false;
  /** Native sends awaiting their tool result. */
  private readonly pendingSends = new Map<string, { to: string; text: string }>();
  /** Reported a dialog and not yet seen the agent continue. */
  private awaitingAnswer = false;
  /** A turn-end is applied a moment late: agents may flush the final text after signalling it. */
  private turnEndAt = 0;
  private lastError = '';
  readonly record: AgentRecord;
  readonly adapter: AgentAdapter;
  private readonly sink: AgentSink;
  private readonly ctx: SessionContext;

  constructor(record: AgentRecord, adapter: AgentAdapter, sink: AgentSink, ctx: SessionContext) {
    this.record = record;
    this.adapter = adapter;
    this.sink = sink;
    this.ctx = ctx;
  }

  get stateDir(): string {
    return join(this.ctx.dataDir, 'agents', this.record.id);
  }

  private get outboxFile(): string {
    return join(this.stateDir, 'outbox.jsonl');
  }

  private get repliesDir(): string {
    return join(this.stateDir, 'replies');
  }

  /** Answer a spawn/stop request the agent's MCP server is waiting on. */
  async reply(id: string, reply: ControlReply): Promise<void> {
    await mkdir(this.repliesDir, { recursive: true, mode: 0o700 });
    const file = join(this.repliesDir, `${id}.json`);
    await writeFile(`${file}.tmp`, JSON.stringify(reply), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  }

  /** Running and waiting for input: not mid-turn, not on a dialog. */
  /** Text can be typed in now: running, with no menu or question open (a busy agent queues it). */
  get canType(): boolean {
    return this.record.status === 'running' && !this.awaitingAnswer;
  }

  get idle(): boolean {
    return this.record.status === 'running' && !this.busy && !this.awaitingAnswer && !this.turnEndAt;
  }

  private get eventsFile(): string {
    return join(this.stateDir, 'events.jsonl');
  }

  /**
   * Answer a side question in a fork of this agent's session: the agent and
   * its conversation are not touched, even while it works.
   */
  async ask(question: string): Promise<{ text: string; sessionId: string }> {
    const r = this.record;
    if (!this.adapter.ask) throw new UserError(`${r.kind} agents do not support side questions.`);
    if (!r.sessionId) throw new UserError(`${r.handle} has no conversation yet.`);
    return this.adapter.ask({
      binary: await resolveCommand(this.ctx.launch.command),
      cwd: r.cwd,
      sessionId: r.sessionId,
      question,
      model: r.model,
      mode: r.mode,
      timeoutMs: 10 * 60_000,
    });
  }

  /** The agent's context usage, as the CLI reports it (Markdown). */
  async context(): Promise<string> {
    const r = this.record;
    if (!this.adapter.context) throw new UserError(`${r.kind} agents do not report context usage.`);
    if (!r.sessionId) throw new UserError(`${r.handle} has no conversation yet.`);
    return this.adapter.context({
      binary: await resolveCommand(this.ctx.launch.command),
      cwd: r.cwd,
      sessionId: r.sessionId,
      model: r.model,
      stateDir: this.stateDir,
      transcript: r.transcript,
      instructions: this.ctx.instructions,
      timeoutMs: 90_000,
    });
  }

  /**
   * Rewind this session in place to point `at`, conversation only. Claude
   * drives its own /rewind; Codex is stopped, reverted through app-server and
   * resumed. 'latest' when there is nothing after `at`; 'failed' when nothing
   * was changed.
   */
  async rewindTo(at: string): Promise<'done' | 'latest' | 'failed'> {
    const r = this.record;
    if (!this.idle) return 'failed';
    if (this.adapter.revert) {
      if (!r.sessionId) return 'failed';
      const binary = await resolveCommand(this.ctx.launch.command);
      // Stop quietly (this is not the agent stopping), then revert with the writer free.
      await this.pollTranscript(Infinity);
      this.stopWatching();
      await tmux.killSession(r.tmux);
      r.status = 'exited';
      let result: { transcript: string } | null = null;
      try {
        result = await this.adapter.revert({ binary, cwd: r.cwd, sessionId: r.sessionId, at, timeoutMs: 120_000 });
      } finally {
        await this.start(r.sessionId, false, result?.transcript);
      }
      return result ? 'done' : 'latest';
    }
    const next = await this.promptAfter(at);
    if (!next) return 'latest';
    return (await this.rewind(next.text, next.laterTwins)) ? 'done' : 'failed';
  }

  /** A new session continuing this one only up to transcript message `at`. */
  async forkAt(at: string): Promise<string> {
    const r = this.record;
    if (!this.adapter.forkAt || !r.sessionId) throw new UserError(`${r.kind} agents cannot fork from an earlier point.`);
    return this.adapter.forkAt({ binary: await resolveCommand(this.ctx.launch.command), cwd: r.cwd, sessionId: r.sessionId, at, model: r.model, timeoutMs: 180_000 });
  }

  /**
   * The first prompt typed after transcript message `uuid` (what a rewind to
   * `uuid` takes back), and how many later prompts start the same way (the
   * rewind menu lists newest first, so those must be skipped).
   */
  async promptAfter(uuid: string): Promise<{ text: string; laterTwins: number } | null> {
    const t = this.record.transcript;
    if (!t) return null;
    const { records } = await readJsonl(t, 0);
    const at = records.findIndex((o) => (o as { uuid?: string }).uuid === uuid);
    if (at < 0) return null;
    const prompts = records
      .slice(at + 1)
      .flatMap((record) => this.adapter.parseTranscript(record))
      .flatMap((i) => (i.type === 'prompt' ? [i.text] : []));
    if (!prompts.length) return null;
    const key = (s: string) => normalize(s).slice(0, 40);
    return { text: prompts[0]!, laterTwins: prompts.slice(1).filter((p) => key(p) === key(prompts[0]!)).length };
  }

  /**
   * Claude's own /rewind, conversation only: back to before `prompt` was sent.
   * The menu row is found by its text and the confirmation is checked against
   * it; anything unexpected cancels. False if it could not be done.
   */
  rewind(prompt: string, laterTwins = 0): Promise<boolean> {
    return this.exclusive(async () => {
      if (!this.idle) return false;
      const name = this.record.tmux;
      const screen = () => tmux.capture(name);
      const key = normalize(prompt).slice(0, 60);
      const cancel = async () => {
        for (let i = 0; i < 3 && /Rewind/.test(await screen()); i++) {
          await tmux.sendKeys(name, 'Escape');
          await sleep(400);
        }
        return false;
      };
      await tmux.paste(name, '/rewind');
      await sleep(1500);
      if (!/Restore the code and\/or conversation/.test(await screen())) return cancel();
      let found = false;
      let skip = laterTwins;
      for (let i = 0; i < 300 && !found; i++) {
        await tmux.sendKeys(name, 'Up');
        await sleep(120);
        // Only rows of the panel: past prompts above it are drawn with ❯ too.
        const lines = (await screen()).split('\n');
        const top = lines.findLastIndex((l) => /Restore the code and\/or conversation/.test(l));
        const row = (top < 0 ? [] : lines.slice(top + 1)).find((l) => /^\s*❯ /.test(l)) ?? '';
        const text = normalize(row.replace(/^\s*❯\s*/, '').replace(/…$/, ''));
        const match = text.length > 0 && key.startsWith(text.slice(0, Math.min(text.length, 60)));
        if (match && skip > 0) skip--;
        else found = match;
        if (/^\s*❯\s*$/.test(row)) break;
      }
      if (!found) return cancel();
      await tmux.sendKeys(name, 'Enter');
      await sleep(800);
      const confirm = await screen();
      if (!/Restore to the point before/.test(confirm) || !normalize(confirm).includes(key.slice(0, 40)) || !/1\. Restore conversation/.test(confirm)) return cancel();
      await tmux.sendKeys(name, '1');
      await sleep(300);
      if (/1\. Restore conversation/.test(await screen())) await tmux.sendKeys(name, 'Enter');
      await sleep(800);
      // The message comes back into the input box: clear it.
      await tmux.sendKeys(name, '-N', String(prompt.length + 20), 'BSpace');
      return true;
    });
  }

  /**
   * Start the CLI in a fresh tmux session, optionally resuming (or forking) a
   * native session; `transcript` names the file it continues in, if known.
   */
  async start(resume?: string, fork = false, transcript?: string): Promise<void> {
    const r = this.record;
    if (await tmux.hasSession(r.tmux)) throw new UserError(`tmux session \`${r.tmux}\` already exists.`);
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    const binary = await resolveCommand(this.ctx.launch.command);
    let target = resume;
    let launchFork = fork;
    if (fork && resume && this.adapter.fork) {
      target = await this.adapter.fork({ binary, cwd: r.cwd, sessionId: resume, timeoutMs: 60_000 });
      launchFork = false;
    }
    const spec = this.adapter.launch({
      record: r,
      resume: target,
      fork: launchFork,
      stateDir: this.stateDir,
      hookCommand: [process.execPath, HOOK_SCRIPT, this.eventsFile].map(quote).join(' '),
      hookArgv: [process.execPath, HOOK_SCRIPT],
      events: this.eventsFile,
      guardCommand: [process.execPath, GUARD_SCRIPT, this.ctx.directoryFile].map(quote).join(' '),
      instructions: this.ctx.instructions,
      mcp: {
        name: 'relay',
        command: process.execPath,
        args: [MCP_SCRIPT],
        env: { RELAY_DIRECTORY: this.ctx.directoryFile, RELAY_OUTBOX: this.outboxFile, RELAY_REPLIES: this.repliesDir, RELAY_AGENT_ID: r.id },
        tools: MCP_TOOLS,
      },
    });
    for (const file of spec.files ?? []) await writeFile(file.path, file.content, { mode: 0o600 });

    Object.assign(r, {
      status: 'running',
      launchedAt: Date.now(),
      resumed: Boolean(target),
      // A fork's own id comes from the adapter or is discovered later, never the source's.
      sessionId: spec.sessionId ?? (launchFork ? undefined : target),
      transcript: transcript ?? spec.transcript,
      transcriptOffset: (transcript ?? spec.transcript) ? await fileSize((transcript ?? spec.transcript)!) : 0,
      eventsOffset: await fileSize(this.eventsFile),
      outboxOffset: await fileSize(this.outboxFile),
    } satisfies Partial<AgentRecord>);
    await this.ctx.save();

    await tmux.newSession({
      name: r.tmux,
      cwd: r.cwd,
      command: [binary, ...spec.argv, ...this.ctx.launch.args],
      env: { PATH: process.env.PATH ?? '', RELAY_AGENT: r.handle, ...spec.env },
      ...this.ctx.terminal,
    });
    this.watch();
  }

  /** Begin polling (also used to reattach after a relay restart). */
  watch(): void {
    this.stopWatching();
    this.timer = setInterval(() => void this.tick(), POLL_MS);
  }

  stopWatching(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async alive(): Promise<boolean> {
    return this.record.status === 'running' && (await tmux.hasSession(this.record.tmux));
  }

  async screen(): Promise<string> {
    return tmux.capture(this.record.tmux);
  }

  async keys(...keys: string[]): Promise<void> {
    if (!(await this.alive())) throw new UserError(`@${this.record.handle} is not running.`);
    await tmux.sendKeys(this.record.tmux, ...keys);
  }

  /** Serializes typing into the terminal (send, recall). */
  private typing: Promise<unknown> = Promise.resolve();
  /** Waiting for the queued messages ↑ pulled back (popAll). */
  private popWaiter: ((texts: string[]) => void) | undefined;
  private popped: string[] = [];

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.typing.then(fn, fn);
    this.typing = run.catch(() => {});
    return run;
  }

  /**
   * Take a queued message back, as ↑ does in the terminal: pull the queue into
   * the input, clear it, and queue the rest again. False if the agent already
   * took the message.
   */
  recall(text: string): Promise<boolean> {
    return this.exclusive(async () => {
      if (!this.adapter.inputQueue || !(await this.alive())) return false;
      const popped = new Promise<string[]>((resolve) => (this.popWaiter = resolve));
      await tmux.sendKeys(this.record.tmux, 'Up');
      const texts = await Promise.race([popped, sleep(3000).then(() => null)]);
      this.popWaiter = undefined;
      if (!texts) {
        // Nothing was queued, so ↑ showed input history: go back to the empty draft.
        await tmux.sendKeys(this.record.tmux, 'Down');
        return false;
      }
      await tmux.sendKeys(this.record.tmux, '-N', String(texts.join('\n').length + 8), 'BSpace');
      await sleep(300);
      const target = normalize(text);
      const at = texts.findIndex((t) => normalize(t) === target);
      for (const [i, t] of texts.entries()) {
        if (i === at) continue;
        this.sent.push(normalize(t));
        await tmux.paste(this.record.tmux, t);
      }
      return at >= 0;
    });
  }

  /** Type a message into the agent's input and submit it. */
  send(text: string): Promise<void> {
    return this.exclusive(() => this.type(text));
  }

  private async type(text: string): Promise<void> {
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new UserError('Message contains terminal control characters.');
    if (!(await this.alive())) throw new UserError(`@${this.record.handle} is not running. Use /restart to resume it.`);
    if (findMenu(await this.screen())) {
      throw new UserError(`@${this.record.handle} is waiting on a menu in its terminal. Answer it first (/screen), then resend.`);
    }
    let prompt = text;
    if (!this.adapter.systemPrompt && !this.record.introduced) {
      prompt = `${this.ctx.instructions}\n\n---\n\n${text}`;
      this.record.introduced = true;
      await this.ctx.save();
    }
    this.sent.push(normalize(prompt));
    if (this.sent.length > 50) this.sent.shift();
    await tmux.paste(this.record.tmux, prompt);
  }

  /**
   * Wait for the TUI to settle after launch. Returns 'menu' if it stopped on a
   * dialog (e.g. workspace trust), which is then reported as attention.
   */
  async waitUntilReady(timeoutMs = 30_000): Promise<'ready' | 'menu' | 'timeout'> {
    const deadline = Date.now() + timeoutMs;
    let previous = '';
    await sleep(1500);
    while (Date.now() < deadline) {
      if (!(await this.alive())) return 'timeout';
      const screen = await this.screen();
      if (findMenu(screen)) {
        await this.reportAttention(`@${this.record.handle} needs an answer before it can start`);
        return 'menu';
      }
      if (screen.trim() && screen === previous) return 'ready';
      previous = screen;
      await sleep(700);
    }
    return 'timeout';
  }

  async kill(): Promise<void> {
    this.stopWatching();
    await tmux.killSession(this.record.tmux);
    await this.markExited();
  }

  /** Stop the CLI without posting an exited notice (for an immediate in-place restart). */
  async stopQuietly(): Promise<void> {
    await this.pollTranscript(Infinity).catch(() => {});
    this.stopWatching();
    await tmux.killSession(this.record.tmux);
    this.record.status = 'exited';
    this.setBusy(false);
    await this.ctx.save();
  }

  private async markExited(): Promise<void> {
    if (this.record.status === 'exited') return;
    this.stopWatching();
    this.record.status = 'exited';
    this.setBusy(false);
    await this.ctx.save();
    await this.sink.exited();
  }

  private setBusy(busy: boolean): void {
    if (this.busy === busy) return;
    this.busy = busy;
    this.sink.busy(busy);
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.record.status !== 'running') return;
    this.ticking = true;
    try {
      // Transcript first, so a turn's text is delivered before its turn-end event.
      await this.pollTranscript();
      const before = this.record.transcript;
      await this.pollEvents();
      await this.pollOutbox();
      await this.discover();
      await this.pollSubagents();
      if (this.record.transcript !== before) await this.pollTranscript();
      this.finishTurn();
      await this.watchScreen();
      await this.checkAlive();
      this.lastError = '';
    } catch (error) {
      const message = (error as Error).message;
      if (message !== this.lastError) this.ctx.log(`@${this.record.handle}: ${message}`);
      this.lastError = message;
    } finally {
      this.ticking = false;
    }
  }

  /** Messages the agent sent with send_message (written by the MCP server). */
  private async pollOutbox(): Promise<void> {
    const { records, offset } = await readJsonl(this.outboxFile, this.record.outboxOffset);
    if (offset === this.record.outboxOffset) return;
    // Advance first: a message must never be sent twice, even if delivery fails.
    this.record.outboxOffset = offset;
    await this.ctx.save();
    for (const entry of records) await this.sink.outgoing(entry as OutboxEntry | ControlEntry);
  }

  private async pollEvents(): Promise<void> {
    const { records, offset } = await readJsonl(this.eventsFile, this.record.eventsOffset);
    if (offset === this.record.eventsOffset) return;
    for (const event of records) {
      const detected = !this.record.model ? this.adapter.detectModel?.(event) : undefined;
      if (detected && detected !== this.record.detectedModel) this.record.detectedModel = detected;
      const signals = this.adapter.parseHook(event);
      const receivedAt = (event as { relay_received_at?: number }).relay_received_at ?? Date.now();
      for (const signal of signals ? [signals].flat() : []) await this.onSignal(signal, Date.now() - receivedAt);
    }
    this.record.eventsOffset = offset;
    await this.ctx.save();
  }

  private async onSignal(signal: HookSignal, age: number): Promise<void> {
    const r = this.record;
    switch (signal.type) {
      case 'session': {
        if (signal.transcript === r.transcript) return; // e.g. compaction
        if (r.transcript) await this.pollTranscript(Infinity); // finish the old one first
        const skipHistory = signal.source === 'resume' || (signal.source === 'startup' && r.resumed);
        Object.assign(r, {
          sessionId: signal.sessionId,
          transcript: signal.transcript,
          transcriptOffset: skipHistory ? await fileSize(signal.transcript) : 0,
        });
        await this.ctx.save();
        // Resuming at launch (/restart, forks) is not a change of session.
        if (signal.source !== 'startup' && !(signal.source === 'resume' && skipHistory && Date.now() - r.launchedAt < 60_000)) await this.sink.sessionChanged(signal.source);
        return;
      }
      case 'turn-start':
        this.turnEndAt = 0;
        this.freshTurn = true;
        return this.setBusy(true);
      case 'turn-end':
        this.turnEndAt = Date.now() + 1000;
        return;
      case 'attention':
        if (age > 120_000) return; // stale, from before a relay restart
        await sleep(400); // let the dialog finish drawing
        return this.reportAttention(signal.message);
      case 'subagent-start':
        if (age > 120_000) return;
        await this.onSubagentStart(signal.id, signal.label, signal.transcript, true);
        return;
      case 'subagent-end':
        if (age > 120_000) return;
        return this.onSubagentEnd(signal.id, signal.label, signal.transcript);
    }
  }

  private async onSubagentStart(id: string, label: string | undefined, transcript: string | undefined, announce: boolean, startedAt = Date.now()): Promise<SubagentState> {
    let sub = this.subagents.get(id);
    if (sub) {
      if (label && sub.label.startsWith('subagent ')) sub.label = label;
      if (transcript && !sub.transcript) sub.transcript = transcript;
      return sub;
    }
    sub = {
      id,
      activityId: `sub${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      label: label?.trim() || `subagent ${id.slice(0, 8)}`,
      transcript,
      offset: 0,
      status: 'running',
      startedAt,
      steps: [],
    };
    this.subagents.set(id, sub);
    if (this.subagents.size > 30) {
      const oldest = [...this.subagents.values()].find((s) => s.status === 'done');
      if (oldest) this.subagents.delete(oldest.id);
    }
    if (announce) await this.sink.subagentStarted(sub);
    return sub;
  }

  private async onSubagentEnd(id: string, label?: string, transcript?: string): Promise<void> {
    let sub = this.subagents.get(id);
    if (!sub) sub = await this.onSubagentStart(id, label, transcript, false);
    if (transcript && !sub.transcript) sub.transcript = transcript;
    if (label && sub.label.startsWith('subagent ')) sub.label = label;
    await this.readSubagentTranscript(sub);
    if (sub.status === 'done') return;
    sub.status = 'done';
    sub.endedAt = Date.now();
    await this.sink.subagentEnded(sub);
  }

  private async readSubagentTranscript(sub: SubagentState): Promise<boolean> {
    if (!sub.transcript) return false;
    const { records, offset } = await readJsonl(sub.transcript, sub.offset);
    if (offset === sub.offset) return false;
    const parse = this.adapter.parseSubagentTranscript ?? this.adapter.parseTranscript;
    let sawEnd = false;
    for (const rec of records) {
      for (const item of parse(rec)) {
        if (item.type === 'tool') sub.steps.push({ summary: item.summary, detail: item.detail, description: item.description });
        else if (item.type === 'turn-end') sawEnd = true;
      }
    }
    sub.offset = offset;
    return sawEnd;
  }

  private async pollSubagents(): Promise<void> {
    if (this.adapter.discoverSubagents && Date.now() - this.lastSubagentScan >= 2500) {
      this.lastSubagentScan = Date.now();
      const discovered = await this.adapter.discoverSubagents(this.record).catch(() => []);
      const announce = this.subagentsSeeded;
      this.subagentsSeeded = true;
      for (const d of discovered) {
        if (d.startedAt < this.record.launchedAt - 2000) continue;
        const existed = this.subagents.has(d.id);
        const sub = await this.onSubagentStart(d.id, d.label, d.transcript, announce && !existed, d.startedAt);
        if (!announce && !existed) {
          // Seed existing subagents quietly on relay restart so /subagents shows them without re-announcing.
          const ended = await this.readSubagentTranscript(sub);
          if (ended) {
            sub.status = 'done';
            sub.endedAt = Date.now();
          }
        }
      }
    }
    for (const sub of this.subagents.values()) {
      if (sub.status !== 'running' || !sub.transcript) continue;
      const sawEnd = await this.readSubagentTranscript(sub);
      if (sawEnd && this.adapter.kind !== 'agy') {
        sub.status = 'done';
        sub.endedAt = Date.now();
        await this.sink.subagentEnded(sub);
      }
    }
  }

  private async reportAttention(reason: string): Promise<void> {
    const screen = await this.screen();
    const menu = findMenu(screen);
    const signature = menu ? JSON.stringify(menu) : null;
    // A question can be reported by both the transcript and a hook; show it once.
    if (signature && signature === this.reportedMenu) return;
    this.reportedMenu = signature;
    this.awaitingAnswer = true;
    this.setBusy(false);
    await this.sink.attention(reason, menu, screen);
  }

  private async discover(): Promise<void> {
    const r = this.record;
    if (r.transcript || !this.adapter.discover || Date.now() - this.lastDiscover < 2000) return;
    this.lastDiscover = Date.now();
    const found = await this.adapter.discover(r, this.ctx.claimedTranscripts());
    if (!found) return;
    Object.assign(r, {
      sessionId: found.sessionId,
      transcript: found.transcript,
      transcriptOffset: r.resumed ? await fileSize(found.transcript) : 0,
    });
    await this.ctx.save();
  }

  private async pollTranscript(maxRounds = 1): Promise<void> {
    const r = this.record;
    for (let round = 0; r.transcript && round < maxRounds; round++) {
      const { records, offset } = await readJsonl(r.transcript, r.transcriptOffset);
      if (offset === r.transcriptOffset) return;
      for (const record of records) {
        // A fork copies its history into the new transcript only once it is
        // first written to, so an offset taken at startup cannot skip it.
        const at = Date.parse((record as { timestamp?: string })?.timestamp ?? '');
        if (r.resumed && at < r.launchedAt - 1000) continue;
        const detected = !r.model ? this.adapter.detectModel?.(record) : undefined;
        if (detected && detected !== r.detectedModel) r.detectedModel = detected;
        this.lastPoint = this.adapter.checkpoint?.(record) ?? this.lastPoint;
        for (const item of this.adapter.parseTranscript(record)) await this.onItem(item);
      }
      if (this.popped.length) {
        this.popWaiter?.(this.popped);
        this.popped = [];
      }
      r.transcriptOffset = offset;
      await this.ctx.save();
    }
  }

  private async onItem(item: TranscriptItem): Promise<void> {
    // Output after a dialog means it was answered and the turn goes on.
    if (this.awaitingAnswer && (item.type === 'text' || item.type === 'tool')) {
      this.awaitingAnswer = false;
      this.setBusy(true);
    }
    switch (item.type) {
      case 'text':
        return this.sink.text(item.text);
      case 'tool':
        return this.sink.tool(item);
      case 'sent':
        // Shown once its result says whether it went through.
        this.pendingSends.set(item.id, item);
        return;
      case 'tool-result': {
        const send = this.pendingSends.get(item.id);
        if (!send) return;
        this.pendingSends.delete(item.id);
        return this.sink.nativeSent(send.to, send.text, item.error ? item.text || 'refused' : undefined);
      }
      case 'received':
        return this.sink.nativeReceived(item.from, item.text);
      case 'error':
        return this.sink.error(item.text);
      case 'prompt': {
        const key = normalize(item.text);
        const matched = this.sent.filter((s) => s === key || (s.length >= 8 && key.includes(s)));
        if (matched.length) {
          for (const s of matched) {
            const idx = this.sent.indexOf(s);
            if (idx >= 0) this.sent.splice(idx, 1);
          }
          // Without input-queue records (Codex steering, agy batching), a prompt that follows a turn start began
          // that turn; one that arrives mid-turn was folded into the running turn.
          this.sink.inputState(item.text, this.adapter.inputQueue || this.freshTurn ? 'started' : 'absorbed');
          this.freshTurn = false;
        } else await this.sink.terminalPrompt(item.text);
        return;
      }
      case 'queue':
        if (item.op === 'enqueue') this.sink.inputState(item.text, 'queued');
        else if (item.op === 'remove') this.sink.inputState(item.text, 'absorbed'); // read mid-turn
        else if (item.op === 'popAll') this.popped.push(item.text);
        return;
      case 'question':
        await sleep(800);
        return this.reportAttention(`@${this.record.handle} is asking a question`);
      case 'turn-start':
        this.turnEndAt = 0;
        this.freshTurn = true;
        return this.setBusy(true);
      case 'turn-end':
        this.turnEndAt = Date.now() + 1000;
        return;
    }
  }

  private finishTurn(): void {
    if (!this.turnEndAt || Date.now() < this.turnEndAt) return;
    this.turnEndAt = 0;
    this.reportedMenu = null;
    this.awaitingAnswer = false;
    this.setBusy(false);
    this.sink.turnEnded();
  }

  /** For agents without an attention hook: notice a menu appearing while busy. */
  private async watchScreen(): Promise<void> {
    if (this.adapter.attentionHook || !this.busy || Date.now() - this.lastMenuCheck < 1500) return;
    this.lastMenuCheck = Date.now();
    const screen = await this.screen();
    const menu = findMenu(screen);
    const signature = menu ? JSON.stringify(menu) : null;
    if (signature && signature !== this.reportedMenu) {
      this.reportedMenu = signature;
      await this.sink.attention(`@${this.record.handle} is waiting for an answer`, menu, screen);
    }
  }

  private async checkAlive(): Promise<void> {
    if (Date.now() - this.lastAliveCheck < 3000) return;
    this.lastAliveCheck = Date.now();
    if (!(await tmux.hasSession(this.record.tmux))) {
      await this.pollTranscript(Infinity); // deliver any last words
      await this.markExited();
    }
  }
}
