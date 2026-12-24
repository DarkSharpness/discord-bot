import { UserError } from './core/errors.ts';
import { createHash, randomBytes } from 'node:crypto';
import { access, constants, mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentAdapter } from './agents/index.ts';
import type { HookSignal, McpServer, TranscriptItem } from './agents/types.ts';
import type { AgentLaunchConfig, OptionalMcpConfig } from './config.ts';
import type { Step } from './format/activity.ts';
import { fileSize, readJsonl, reverseLines } from './jsonl.ts';
import { findMenu, findMenuCursor, menuSignature, type MenuOption } from './screen.ts';
import type { ControlEntry, ControlReply, OutboxEntry } from './mcp/server.ts';
import type { AgentRecord, DeliveryReceipt, SessionProgress } from './store.ts';
import * as tmux from './tmux.ts';

export interface SubagentState {
  id: string;
  /** Alphanumeric id compatible with Room.activitySteps / Show N steps buttons. */
  activityId: string;
  label: string;
  transcript?: string;
  offset: number;
  /** Fixed at discovery. Keep replay quiet across all JSONL batches. */
  replay?: { until: number; mtime: number; endedAt?: number };
  /** Agy can resume an existing transcript after the relay loses its cursor. */
  resumeAfter?: number;
  status: 'running' | 'waiting' | 'done';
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
  turnEnded(confirmed?: boolean, advancing?: boolean): void;
  /** A later prompt is already active but an earlier Agy receipt is still outstanding. */
  turnAdvanced?(): void;
  priorInputs?(seq: number, confirmed: boolean): void;
  /** Discard unassignable reply IDs without declaring a successful turn. */
  discardTurn?(): void;
  processChanged?(): void;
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
  /** The running turn is paused while the agent summarizes its conversation. */
  compacting?(): Promise<void>;
  compacted?(info: { reason: 'manual' | 'full' | 'idle'; tokens?: number; ms?: number }): Promise<void>;
}

export interface SessionContext {
  dataDir: string;
  terminal: { width: number; height: number };
  launch: AgentLaunchConfig;
  /** Optional MCP server registry from config.json. */
  mcps?: Record<string, OptionalMcpConfig>;
  instructions: string;
  /** The server's agent directory, read by the MCP server's list_agents. */
  directoryFile: string;
  save(): Promise<void>;
  /** Transcripts already owned by other agents (for discovery). */
  claimedTranscripts(): Set<string>;
  log(message: string): void;
}

/** Error whose message is meant for the Discord user. */
export { UserError };

/** Keep the failure stage and part number without exposing request bodies or webhook URLs. */
export class ReplyDeliveryError extends Error {
  readonly unsent: boolean;

  constructor(sent: number, total: number, cause: unknown) {
    const status = (cause as { status?: unknown } | null)?.status;
    const http = typeof status === 'number' && Number.isInteger(status) ? ` (HTTP ${status})` : '';
    const beforeSend = cause instanceof UserError;
    super(`Reply part ${sent + 1}/${total} ${beforeSend ? 'was not sent' : 'could not be confirmed'}${http}. ${sent} part(s) confirmed.`);
    this.unsent = beforeSend && sent === 0;
  }
}

export const hasTerminalControls = (text: string) => /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text);

const HOOK_SCRIPT = fileURLToPath(new URL('./hooks/hook.ts', import.meta.url));
const MCP_SCRIPT = fileURLToPath(new URL('./mcp/server.ts', import.meta.url));
const READER_SCRIPT = fileURLToPath(new URL('./mcp/reader.ts', import.meta.url));
const GUARD_SCRIPT = fileURLToPath(new URL('./hooks/guard.ts', import.meta.url));
/** Relay tools that never prompt. Not spawn_subagent: it may use tools the caller would have to ask for. */
export const MCP_TOOLS = ['list_agents', 'send_message', 'spawn_agent', 'stop_agent', 'watch_agent'];
export const READER_TOOLS = ['list_readable_sessions', 'read_session'];

/** Resolve per-session optional MCP names against the config registry. */
export function buildExtraMcps(
  selected: readonly string[] | undefined,
  registry: Record<string, OptionalMcpConfig> | undefined,
  ipcEnv: Record<string, string>,
  log?: (message: string) => void,
): McpServer[] {
  if (!selected?.length || !registry) return [];
  const out: McpServer[] = [];
  for (const name of selected) {
    const cfg = registry[name];
    if (!cfg) {
      log?.(`Optional MCP "${name}" is not configured; skipping.`);
      continue;
    }
    if (cfg.builtin === 'discord-reader') {
      out.push({
        name,
        command: process.execPath,
        args: [READER_SCRIPT],
        env: { ...ipcEnv, RELAY_READER_ENABLED: '1' },
        tools: READER_TOOLS,
        autoApprove: cfg.autoApprove ?? true,
        envGate: 'RELAY_READER_ENABLED',
        selfGated: true,
      });
    } else if (cfg.command) {
      const gate = `RELAY_MCP_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
      out.push({
        name,
        command: cfg.command,
        args: cfg.args ?? [],
        env: { ...(cfg.env ?? {}), [gate]: '1' },
        tools: [],
        autoApprove: Boolean(cfg.autoApprove),
        envGate: gate,
        selfGated: false,
      });
    }
  }
  return out;
}
const POLL_MS = 700;
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
export const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();
/** One prompt consumes one exact match, or a contiguous batch of whole inputs.
 * Never acknowledge a short substring merely quoted by another message. */
export function matchInputs<T>(text: string, inputs: T[], body: (item: T) => string): T[] {
  const prompt = normalize(text);
  const exact = inputs.findIndex(item => normalize(body(item)) === prompt);
  if (exact >= 0) return [inputs[exact]!];
  for (let i = 0; i < inputs.length; i++) {
    let rest = prompt;
    for (let j = i; j < inputs.length; j++) {
      const part = normalize(body(inputs[j]!));
      if (!part || !rest.startsWith(part)) break;
      rest = rest.slice(part.length);
      if (!rest) return inputs.slice(i, j + 1);
      if (!rest.startsWith(' ')) break;
      rest = rest.trimStart();
    }
  }
  return [];
}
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
  /** Persist these fields alongside log cursors, including before external effects. */
  get progress(): SessionProgress { return this.record.progress!; }
  get busy(): boolean { return this.progress.busy; }
  /** Busy, and the turn has not reported its end. */
  private get midTurn(): boolean { return this.busy && !this.progress.turnEndAt; }
  get lastPoint(): string | undefined { return this.progress.lastPoint; }
  syncing = false;
  private probing = false;
  private stopping = false;
  private activePoll?: Promise<void>;
  private readonly sent: string[] = [];
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private lastAliveCheck = 0;
  private lastDiscover = 0;
  private discoveryWarned = false;
  private lastSubagentScan = 0;
  /** When the latest compaction seen in the transcript ended. */
  private compactedAt = 0;
  private subagentsSeeded = false;
  private readonly retiredSubagents = new Set<string>();
  readonly subagents = new Map<string, SubagentState>();
  private lastMenuCheck = 0;
  private reportedMenu: string | null = null;
  /** Native sends awaiting their tool result. */
  private readonly pendingSends = new Map<string, { to: string; text: string }>();
  private transcriptPoll: Promise<void> = Promise.resolve();
  private lastError = '';
  readonly record: AgentRecord;
  readonly adapter: AgentAdapter;
  private readonly sink: AgentSink;
  private readonly ctx: SessionContext;

  constructor(record: AgentRecord, adapter: AgentAdapter, sink: AgentSink, ctx: SessionContext) {
    this.record = record;
    const saved = record.progress;
    if (!saved || saved.launchedAt !== record.launchedAt || saved.sessionId !== record.sessionId) {
      record.progress = this.newProgress(record.status !== 'running');
    }
    this.adapter = adapter;
    this.sink = sink;
    this.ctx = ctx;
  }

  private newProgress(known: boolean): SessionProgress {
    return {
      launchedAt: this.record.launchedAt, sessionId: this.record.sessionId, known,
      busy: false, awaitingAnswer: false, turnEndAt: 0, turnConfirmed: true,
      lastPromptAt: 0, freshTurn: false, replyIds: [],
    };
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
    return this.record.status === 'running' && !this.stopping && !this.syncing && !this.record.inputBlocked && !this.progress.awaitingAnswer;
  }

  get idle(): boolean {
    return this.canType && !this.record.starting && this.progress.known && !this.busy && !this.progress.turnEndAt;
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

  /** A new session continuing this one only up to transcript message `at`. */
  async forkAt(at: string): Promise<string> {
    const r = this.record;
    if (!this.adapter.forkAt || !r.sessionId) throw new UserError(`${r.kind} agents cannot fork from an earlier point.`);
    return this.adapter.forkAt({ binary: await resolveCommand(this.ctx.launch.command), cwd: r.cwd, sessionId: r.sessionId, at, model: r.model, timeoutMs: 180_000 });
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
      extraMcps: buildExtraMcps(
        r.mcps,
        this.ctx.mcps,
        { RELAY_OUTBOX: this.outboxFile, RELAY_REPLIES: this.repliesDir, RELAY_AGENT_ID: r.id },
        this.ctx.log,
      ),
    });
    for (const file of spec.files ?? []) await writeFile(file.path, file.content, { mode: 0o600 });

    const sessionId = spec.sessionId ?? (launchFork ? undefined : target);
    let path = transcript ?? spec.transcript;
    if (sessionId && this.adapter.discover) {
      const known = path ?? (sessionId === r.sessionId ? r.transcript : undefined);
      const found = await this.adapter.discover({ ...r, sessionId, transcript: known }, this.ctx.claimedTranscripts());
      path = found?.transcript;
    }
    // Snapshot before launching. Anything appended afterwards belongs to the
    // new run, even if it arrives before the first poll.
    const transcriptOffset = path ? await fileSize(path) : 0;
    const eventsOffset = await fileSize(this.eventsFile);
    const outboxOffset = await fileSize(this.outboxFile);
    if (outboxOffset > r.outboxOffset) {
      // Old control requests cannot be safely executed by a replacement CLI.
      await this.deliveryIssue({ stream: 'outbox', offset: r.outboxOffset, at: Date.now() });
    }
    if (path && this.ctx.claimedTranscripts().has(path)) throw new UserError('Another agent owns this transcript.');
    this.lastError = '';
    this.lastDiscover = this.lastSubagentScan = this.lastAliveCheck = this.lastMenuCheck = 0;
    this.stopping = this.syncing = this.probing = this.subagentsSeeded = false;
    this.subagents.clear();
    this.retiredSubagents.clear();
    this.pendingSends.clear();
    this.popped = [];
    this.popWaiter = undefined;
    this.sent.length = 0;
    this.sink.processChanged?.();
    this.discoveryWarned = false;
    this.menuView = undefined;
    this.reportedMenu = null;
    Object.assign(r, {
      status: 'running',
      inputBlocked: false,
      inputBlockedReason: undefined,
      initialTask: undefined,
      startupTimeoutAlertedAt: undefined,
      launchedAt: Date.now(),
      resumed: Boolean(target),
      sessionId,
      rolloutMarker: spec.rolloutMarker,
      transcript: path,
      transcriptOffset,
      eventsOffset,
      outboxOffset,
    } satisfies Partial<AgentRecord>);
    r.progress = this.newProgress(true);
    await this.ctx.save();

    try {
      await tmux.newSession({
        name: r.tmux,
        cwd: r.cwd,
        command: [binary, ...spec.argv, ...this.ctx.launch.args],
        env: { PATH: process.env.PATH ?? '', RELAY_AGENT: r.handle, ...spec.env },
        ...this.ctx.terminal,
      });
    } catch (error) {
      r.status = 'exited';
      await this.ctx.save();
      throw error;
    }
    this.watch();
  }

  /** Block automatic input and history operations while replaying saved cursors. */
  prepareRestore(): void {
    if (this.record.status !== 'running') return;
    this.syncing = true;
    this.probing = !this.progress.known;
    if (this.record.pendingDeliveries?.some(d => d.stream === 'transcript' || d.stream === 'events')) {
      // An interrupted callback may have delivered only part of a reply.
      this.record.progress = this.newProgress(false);
      this.probing = false;
    }
  }

  /** Old state files have no progress. Inspect only already-consumed records
   * for a native boundary, without forwarding messages or restoring authority. */
  private async recoverBoundary(): Promise<void> {
    const r = this.record;
    const native = r.kind === 'codex';
    const path = native ? r.transcript : this.eventsFile;
    const until = native ? r.transcriptOffset : r.eventsOffset;
    if (!path || !until || until > await fileSize(path)) return;
    try {
      for await (const line of reverseLines(path, prefix => {
        if (!native || !this.adapter.ignoreOversizedTranscript?.(prefix)) throw new Error('oversized');
      }, until)) {
        const row = JSON.parse(line);
        if (native && row?.type !== 'event_msg') continue;
        if (!native) {
          if (row?.relay_received_at < r.launchedAt) break;
          const session = row?.session_id ?? row?.rootConversationId ?? row?.conversationId;
          if (session && session !== r.sessionId) continue;
        }
        const events = native ? this.adapter.parseTranscript(row) : [this.adapter.parseHook(row)].flat();
        const boundary = events.find(e => e?.type === 'turn-end' || e?.type === 'turn-start');
        if (!boundary) continue;
        this.progress.known = true;
        this.progress.busy = boundary.type === 'turn-start';
        if (boundary.type === 'turn-start' && 'id' in boundary) this.progress.turnId = boundary.id;
        break;
      }
    } catch {
      this.ctx.log(`@${r.handle}: no reliable previous turn boundary`);
    }
  }

  /** Begin polling (also used to reattach after a relay restart). */
  watch(): void {
    this.stopWatching();
    const pending = this.record.pendingDeliveries?.splice(0) ?? [];
    for (const receipt of pending) {
      void this.deliveryIssue(receipt).catch(() => this.ctx.log('Could not save interrupted delivery.'));
    }
    this.timer = setInterval(() => {
      if (!this.activePoll) this.activePoll = this.tick().finally(() => { this.activePoll = undefined; });
    }, POLL_MS);
  }

  stopWatching(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async alive(): Promise<boolean> {
    return this.record.status === 'running' && (await tmux.hasSession(this.record.tmux));
  }

  private menuView?: { token: string; screen: string };

  panelToken(screen: string): string {
    if (this.menuView?.screen !== screen) this.menuView = { token: randomBytes(12).toString('base64url'), screen };
    return this.menuView.token;
  }

  async screen(): Promise<string> {
    const screen = await tmux.capture(this.record.tmux);
    if (this.menuView?.screen !== screen) this.menuView = undefined;
    return screen;
  }

  /** Consume a panel once, serialized with other clicks and typing. */
  pressPanel(token: string, key: string, control?: string): Promise<boolean> {
    return this.exclusive(async () => {
      const view = this.menuView;
      if (!view || token !== view.token || view.screen !== await this.screen() || view !== this.menuView) return false;
      this.menuView = undefined;
      if (control) {
        await this.keys(control);
        return true;
      }
      const menu = findMenu(view.screen);
      if (!menu?.some(o => o.key === key)) return false;
      const launch = this.record.launchedAt;
      const sameQuestion = (screen: string) => launch === this.record.launchedAt &&
        !!findMenu(screen) && menuSignature(screen) === menuSignature(view.screen);
      await this.keys(key);
      // Some TUIs submit on a digit. Others require moving the cursor and
      // pressing Enter. Never send the remaining keys to a different question.
      await sleep(250);
      let screen = await this.screen();
      if (!sameQuestion(screen)) return true;
      const current = menu.findIndex(o => o.key === findMenuCursor(screen));
      const target = menu.findIndex(o => o.key === key);
      if (current < 0) return true;
      const step = Math.sign(target - current);
      for (let n = current; n !== target; n += step) {
        await this.keys(step > 0 ? 'Down' : 'Up');
        await sleep(120);
        screen = await this.screen();
        if (!sameQuestion(screen) || findMenuCursor(screen) !== menu[n + step]?.key) return true;
      }
      if (findMenuCursor(screen) === key) await this.keys('Enter');
      return true;
    });
  }

  /** Press keys for a user, after any message that is being typed in. */
  press(...keys: string[]): Promise<void> {
    return this.exclusive(() => this.keys(...keys));
  }

  /** Not serialized: for code that already holds `exclusive`. */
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
    if (this.stopping || this.syncing) throw new UserError('Still synchronizing with the terminal. Wait for /status before sending.');
    if (this.record.inputBlocked) throw new UserError('Check /screen and restart before sending more.');
    if (hasTerminalControls(text)) throw new UserError('Message contains terminal control characters.');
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
    const key = normalize(prompt);
    this.sent.push(key);
    if (this.sent.length > 50) this.sent.shift();
    try {
      await tmux.paste(this.record.tmux, prompt);
    } catch (error) {
      if (error instanceof tmux.UncertainPaste) {
        this.record.inputBlocked = true;
      } else {
        const idx = this.sent.lastIndexOf(key);
        if (idx >= 0) this.sent.splice(idx, 1);
      }
      throw error;
    }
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
      if (screen.trim() && screen === previous && (!this.adapter.isReady || this.adapter.isReady(screen))) {
        this.progress.awaitingAnswer = false;
        this.reportedMenu = null;
        return 'ready';
      }
      previous = screen;
      await sleep(700);
    }
    return 'timeout';
  }

  async kill(): Promise<void> {
    await this.stopProcess();
    await this.markExited();
  }

  private async stopProcess(): Promise<void> {
    this.stopping = true;
    this.stopWatching();
    await tmux.killSession(this.record.tmux);
    await this.activePoll;
    // Read only complete, unconsumed transcript records. Never replay controls.
    await this.pollTranscript(Infinity).catch(() => this.ctx.log(`@${this.record.handle}: final transcript read failed`));
    if (this.progress.turnEndAt) this.finishTurn(true);
  }

  /** Stop without posting an exited notice (for an immediate restart). */
  async stopQuietly(): Promise<void> {
    await this.stopProcess();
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
    this.progress.known = true;
    if (this.busy === busy) return;
    this.progress.busy = busy;
    this.sink.busy(busy);
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.record.status !== 'running') return;
    this.ticking = true;
    try {
      if (this.probing) {
        await this.recoverBoundary();
        this.probing = false;
      }
      // Catch up to a bounded snapshot before applying any expired turn timer.
      const rounds = this.syncing ? Infinity : 1;
      await this.pollTranscript(rounds);
      const before = this.record.transcript;
      const eventSnapshot = this.syncing ? await fileSize(this.eventsFile) : 0;
      do {
        const previous = this.record.eventsOffset;
        await this.pollEvents();
        if (this.record.eventsOffset <= previous) break;
      } while (this.record.eventsOffset < eventSnapshot);
      await this.discover();
      await this.pollSubagents();
      if (this.record.transcript !== before) await this.pollTranscript(rounds);
      if (this.stopping) return;
      // Resolve prompt ownership before authorizing an outbox control.
      await this.pollOutbox();
      this.finishTurn();
      await this.watchScreen();
      await this.checkAlive();
      if (this.syncing && this.record.status === 'running') {
        const screen = await this.screen();
        if (findMenu(screen)) {
          this.progress.awaitingAnswer = true;
          this.progress.known = true;
        }
        this.syncing = false;
        this.sink.busy(this.busy);
        await this.ctx.save();
      }
      this.lastError = '';
    } catch (error) {
      const message = (error as Error).message;
      if (message !== this.lastError) this.ctx.log(`@${this.record.handle}: ${message}`);
      this.lastError = message;
    } finally {
      this.ticking = false;
    }
  }

  async deliveryIssue(issue: DeliveryReceipt, reason = ''): Promise<void> {
    const issues = this.record.deliveryIssues ??= [];
    issues.push(issue);
    if (issues.length > 30) issues.shift();
    await this.ctx.save();
    const status = issue.failed ? 'failed' : 'unconfirmed';
    const message = `${reason}${issue.stream} delivery ${status} (ref ${issue.offset}). Check before resending. No automatic replay.`;
    this.ctx.log(`@${this.record.handle}: ${message}`);
    await this.sink.error(message).catch(() => {});
  }

  /** Persist a single record's intent before any external effects. A crash
   * leaves that record uncertain, never an entire batch marked delivered. */
  private async consume(stream: 'outbox' | 'transcript' | 'events', offset: number, apply: () => Promise<void>): Promise<void> {
    const r = this.record;
    const key = `${stream}Offset` as const;
    const previous = r[key];
    const receipt = { stream, offset, at: Date.now() };
    r[key] = offset;
    const pending = r.pendingDeliveries ??= [];
    pending.push(receipt);
    const clear = () => {
      const index = pending.indexOf(receipt);
      if (index >= 0) pending.splice(index, 1);
    };
    try {
      await this.ctx.save();
    } catch (error) {
      r[key] = previous;
      clear();
      throw error;
    }
    try {
      await apply();
    } catch (error) {
      clear();
      const reply = error instanceof ReplyDeliveryError ? error : undefined;
      await this.deliveryIssue({ ...receipt, failed: reply?.unsent ?? error instanceof UserError }, reply ? reply.message + ' ' : '');
      return;
    }
    clear();
    await this.ctx.save();
  }

  private async skipOversize(stream: 'outbox' | 'events' | 'transcript', offset: number): Promise<void> {
    this.record[`${stream}Offset`] = offset;
    if (stream !== 'outbox') {
      this.progress.lastPoint = undefined;
      this.progress.turnId = undefined;
      this.sink.discardTurn?.();
    }
    await this.deliveryIssue({ stream, offset, at: Date.now(), failed: true }, 'Record exceeds 32 MiB. ');
  }

  private async pollOutbox(): Promise<void> {
    const r = this.record;
    const { records, ends, offset, oversized } = await readJsonl(this.outboxFile, r.outboxOffset);
    if (oversized) return this.skipOversize('outbox', offset);
    for (const [i, raw] of records.entries()) {
      if (this.stopping) return;
      const entry = raw as OutboxEntry | ControlEntry;
      const recent = r.recentOutboxIds ?? [];
      if (entry?.id && recent.includes(entry.id)) continue;
      if (entry?.id) r.recentOutboxIds = [...recent.slice(-127), entry.id];
      try {
        await this.consume('outbox', ends[i]!, async () => {
          if (!entry?.id) throw new UserError('Missing outbox request ID.');
          await this.sink.outgoing(entry);
        });
      } catch (error) {
        // Failure to save the reservation happens before the operation.
        if (r.outboxOffset !== ends[i]) r.recentOutboxIds = recent;
        throw error;
      }
    }
    if (r.outboxOffset !== offset) {
      r.outboxOffset = offset;
      await this.ctx.save();
    }
  }

  private async pollEvents(): Promise<void> {
    const { records, ends, offset, oversized } = await readJsonl(this.eventsFile, this.record.eventsOffset);
    if (oversized) return this.skipOversize('events', offset);
    if (offset === this.record.eventsOffset) return;
    for (const [i, event] of records.entries()) {
      await this.consume('events', ends[i]!, async () => {
        const detected = !this.record.model ? this.adapter.detectModel?.(event) : undefined;
        if (detected && detected !== this.record.detectedModel) this.record.detectedModel = detected;
        const signals = this.adapter.parseHook(event);
        const receivedAt = (event as { relay_received_at?: number })?.relay_received_at ?? Date.now();
        if (!signals) return;
        for (const signal of [signals].flat()) {
          // A hook can trail an entire subsequent prompt in the transcript.
          if (signal.type === 'turn-end' && this.adapter.kind !== 'agy' && !this.progress.claudeStops &&
            receivedAt < this.progress.lastPromptAt) continue;
          // The transcript is polled first, so this compaction may be over already.
          if (signal.type === 'compacting' && receivedAt <= this.compactedAt) continue;
          await this.onSignal(signal, Date.now() - receivedAt);
        }
      });
    }
    if (this.record.eventsOffset === offset) return;
    this.record.eventsOffset = offset;
    await this.ctx.save();
  }

  private async onSignal(signal: HookSignal, age: number): Promise<void> {
    const r = this.record;
    if (this.adapter.kind === 'agy' && (signal.type === 'turn-start' || signal.type === 'turn-end')) {
      return this.agyBoundary(signal);
    }
    switch (signal.type) {
      case 'session': {
        if (signal.transcript === r.transcript) return; // e.g. compaction
        if (r.transcript) await this.pollTranscript(Infinity); // finish the old one first
        const skipHistory = signal.source === 'resume' || (signal.source === 'startup' && r.resumed);
        const transcriptOffset = skipHistory ? await fileSize(signal.transcript) : 0;
        if (this.ctx.claimedTranscripts().has(signal.transcript)) {
          await this.sink.error('Another agent owns this transcript. Refusing to attach.');
          return;
        }
        if (r.transcript) {
          this.sink.discardTurn?.();
          r.progress = this.newProgress(false);
        }
        Object.assign(r, {
          sessionId: signal.sessionId,
          transcript: signal.transcript,
          transcriptOffset,
        });
        this.progress.sessionId = r.sessionId;
        await this.ctx.save();
        // Resuming at launch (/restart, forks) is not a change of session.
        if (signal.source !== 'startup' && !(signal.source === 'resume' && skipHistory && Date.now() - r.launchedAt < 60_000)) await this.sink.sessionChanged(signal.source);
        return;
      }
      case 'turn-start':
        // A delayed UserPromptSubmit must never flush a newer input. The transcript
        // owns Claude's boundaries, including prompts absorbed during tool use.
        if (this.progress.claudeStops) return;
        if (this.progress.turnEndAt && !this.progress.hookEnd) this.finishTurn(true, true);
        if (this.progress.hookEnd) {
          this.progress.turnEndAt = 0;
          this.progress.hookEnd = false;
        }
        this.progress.freshTurn = true;
        return this.setBusy(true);
      case 'turn-end':
        if (this.progress.claudeStops) {
          this.progress.claudeStops--;
          if (!this.progress.turnEndAt || this.progress.claudeStops) return;
        } else if (this.busy && !this.progress.turnEndAt) {
          this.progress.hookEnd = true;
          this.progress.turnEndAt = Date.now() + 1000;
        }
        this.progress.background = signal.background;
        this.progress.timers = signal.timers;
        return;
      case 'compacting':
        // Idle and requested compactions hold nothing up: their result is enough.
        if (age <= 120_000 && signal.auto && this.midTurn) await this.sink.compacting?.();
        return;
      case 'attention':
        if (age > 120_000) return; // stale, from before a relay restart
        await sleep(400); // let the dialog finish drawing
        return this.reportAttention(signal.message);
      case 'subagent-start':
        if (age > 120_000) return;
        await this.onSubagentStart(signal.id, signal.label, signal.transcript, true);
        return;
      case 'subagent-active':
      case 'subagent-waiting': {
        if (age > 120_000) return;
        const previous = this.subagents.get(signal.id);
        if (previous?.status === 'done') {
          if (signal.type === 'subagent-waiting') return;
          // A new work period needs its own steps and button, but the same
          // transcript cursor. The prior button still reads its saved file.
          this.subagents.delete(signal.id);
        }
        const sub = await this.onSubagentStart(signal.id, undefined, signal.transcript ?? previous?.transcript, false, Date.now() - age);
        if (previous?.status === 'done') sub.offset = previous.offset;
        // Agy created_at has second precision. Do not count older work in a
        // new activity card when the first observed event is a wakeup.
        if (!previous) sub.resumeAfter = Math.floor(sub.startedAt / 1000) * 1000;
        sub.status = signal.type === 'subagent-waiting' ? 'waiting' : 'running';
        return;
      }
      case 'subagent-end':
        if (age > 120_000) return;
        return this.onSubagentEnd(signal.id, signal.label, signal.transcript);
    }
  }

  private async onSubagentStart(id: string, label: string | undefined, transcript: string | undefined, announce: boolean, startedAt = Date.now()): Promise<SubagentState> {
    let sub = this.subagents.get(id);
    if (sub) {
      if (label && sub.label === id.slice(0, 8)) sub.label = label;
      if (transcript && !sub.transcript) sub.transcript = transcript;
      return sub;
    }
    sub = {
      id,
      activityId: `sub${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      label: label?.trim() || id.slice(0, 8),
      transcript,
      offset: 0,
      status: 'running',
      startedAt,
      steps: [],
    };
    this.subagents.set(id, sub);
    if (this.subagents.size > 30) {
      const oldest = [...this.subagents.values()].find((s) => s.status === 'done');
      if (oldest) {
        this.retiredSubagents.add(oldest.id);
        this.subagents.delete(oldest.id);
      }
    }
    if (announce) await this.sink.subagentStarted(sub);
    return sub;
  }

  private async onSubagentEnd(id: string, label?: string, transcript?: string): Promise<void> {
    let sub = this.subagents.get(id);
    if (!sub) sub = await this.onSubagentStart(id, label, transcript, false);
    if (transcript && !sub.transcript) sub.transcript = transcript;
    if (label && sub.label === id.slice(0, 8)) sub.label = label;
    if (sub.status === 'done') return;
    // A live Stop hook can arrive while we are still catching up.
    delete sub.replay;
    const until = sub.transcript ? await fileSize(sub.transcript) : 0;
    while (sub.offset < until) {
      const before = sub.offset;
      await this.readSubagentTranscript(sub, until);
      if (sub.offset <= before) break;
    }
    sub.status = 'done';
    sub.endedAt = Date.now();
    await this.sink.subagentEnded(sub);
  }

  private async readSubagentTranscript(sub: SubagentState, until?: number): Promise<number | undefined> {
    if (!sub.transcript) return;
    const { records, offset, oversized } = await readJsonl(sub.transcript, sub.offset, undefined, until, this.adapter.ignoreOversizedTranscript);
    if (oversized) this.ctx.log(`@${this.record.handle}: skipped oversized subagent record ending at ${offset}`);
    const parse = this.adapter.parseSubagentTranscript ?? this.adapter.parseTranscript;
    let endedAt = sub.replay?.endedAt;
    for (const rec of records) {
      if (sub.resumeAfter !== undefined) {
        const at = Date.parse((rec as { created_at?: string })?.created_at ?? '');
        if (at < sub.resumeAfter) continue;
      }
      for (const item of parse(rec)) {
        // Claude may append tool records after the last end_turn. Only an
        // explicit turn start supersedes an earlier completion during replay.
        if (item.type === 'turn-start') endedAt = undefined;
        if (item.type === 'tool') sub.steps.push({ summary: item.summary, detail: item.detail, description: item.description });
        else if (item.type === 'turn-end') {
          const at = Date.parse((rec as { timestamp?: string })?.timestamp ?? '');
          endedAt = Number.isFinite(at) ? at : sub.replay?.mtime ?? Date.now();
        }
      }
    }
    sub.offset = offset;
    return endedAt;
  }

  private async pollSubagents(): Promise<void> {
    if (this.adapter.discoverSubagents && Date.now() - this.lastSubagentScan >= 2500) {
      this.lastSubagentScan = Date.now();
      const discovered = await this.adapter.discoverSubagents(this.record).catch(() => null);
      const announce = this.subagentsSeeded;
      if (discovered) this.subagentsSeeded = true;
      for (const d of discovered ?? []) {
        if (d.startedAt < this.record.launchedAt - 2000 || this.retiredSubagents.has(d.id)) continue;
        const existed = this.subagents.has(d.id);
        const sub = await this.onSubagentStart(d.id, d.label, d.transcript, announce && !existed, d.startedAt);
        if (!announce && !existed) {
          const snapshot = await stat(d.transcript).catch(() => null);
          if (snapshot?.size) sub.replay = { until: snapshot.size, mtime: snapshot.mtimeMs };
        }
      }
    }
    for (const sub of this.subagents.values()) {
      if (sub.status === 'done' || !sub.transcript) continue;
      const before = sub.offset;
      const endedAt = await this.readSubagentTranscript(sub, sub.replay?.until);
      if (sub.replay) {
        sub.replay.endedAt = endedAt;
        // No progress at the boundary means a partial line. Leave it for live polling.
        if (sub.offset < sub.replay.until && sub.offset > before) continue;
        delete sub.replay;
        if (endedAt !== undefined && sub.offset === (await fileSize(sub.transcript))) {
          sub.status = 'done';
          sub.endedAt = endedAt;
        }
      } else if (endedAt !== undefined && this.adapter.kind !== 'agy') {
        sub.status = 'done';
        sub.endedAt = endedAt;
        await this.sink.subagentEnded(sub);
      }
    }
  }

  private async reportAttention(reason: string): Promise<void> {
    const screen = await this.screen();
    const menu = findMenu(screen);
    const signature = menu ? menuSignature(screen) : null;
    // A question can be reported by both the transcript and a hook; show it once.
    if (signature && signature === this.reportedMenu) return;
    this.reportedMenu = signature;
    this.progress.awaitingAnswer = true;
    this.setBusy(false);
    await this.sink.attention(reason, menu, screen);
  }

  private async discover(): Promise<void> {
    const r = this.record;
    if (r.transcript || !this.adapter.discover || Date.now() - this.lastDiscover < 2000) return;
    this.lastDiscover = Date.now();
    const launchedAt = r.launchedAt;
    const found = await this.adapter.discover({ ...r }, this.ctx.claimedTranscripts());
    if (r.launchedAt !== launchedAt || r.transcript || r.status !== 'running') return;
    // Re-check and publish in the same synchronous section: another poll
    // may have claimed the file while we were reading metadata.
    if (!found || this.ctx.claimedTranscripts().has(found.transcript)) {
      const expected = r.sessionId || !r.rolloutMarker || this.busy || this.sent.length;
      if (!this.discoveryWarned && Date.now() - launchedAt > 30000 && expected) {
        this.discoveryWarned = true;
        await this.sink.error('Could not verify the session transcript. Output forwarding is paused while the relay retries.');
      }
      return;
    }
    Object.assign(r, {
      sessionId: found.sessionId,
      transcript: found.transcript,
      transcriptOffset: 0,
    });
    this.progress.sessionId = r.sessionId;
    await this.ctx.save();
  }

  private pollTranscript(maxRounds = 1): Promise<void> {
    const poll = this.transcriptPoll.then(() => this.readTranscript(maxRounds));
    this.transcriptPoll = poll.catch(() => {});
    return poll;
  }

  private async readTranscript(maxRounds: number): Promise<void> {
    const r = this.record;
    const until = maxRounds === Infinity && r.transcript ? await fileSize(r.transcript) : Infinity;
    for (let round = 0; r.transcript && round < maxRounds; round++) {
      const { records, ends, offset, oversized } = await readJsonl(r.transcript, r.transcriptOffset, undefined, until, this.adapter.ignoreOversizedTranscript);
      if (oversized) {
        await this.skipOversize('transcript', offset);
        continue;
      }
      if (offset === r.transcriptOffset) return;
      for (const [index, record] of records.entries()) {
        // A fork copies its history into the new transcript only once it is
        // first written to, so an offset taken at startup cannot skip it.
        const row = record as { timestamp?: string; created_at?: string };
        const at = Date.parse(row?.timestamp ?? row?.created_at ?? '');
        if (r.resumed && (this.adapter.discover ? !(at >= r.launchedAt) : at < r.launchedAt - 1000)) continue;
        let point: string | undefined;
        let items: TranscriptItem[];
        try {
          const detected = !r.model ? this.adapter.detectModel?.(record) : undefined;
          if (detected && detected !== r.detectedModel) r.detectedModel = detected;
          point = this.adapter.checkpoint?.(record);
          items = this.adapter.parseTranscript(record);
        } catch {
          // Valid JSON with an unexpected CLI payload must not block later
          // records or let a previous turn's authority leak into this one.
          this.progress.lastPoint = undefined;
          this.progress.turnId = undefined;
          this.sink.discardTurn?.();
          r.transcriptOffset = ends[index]!;
          await this.deliveryIssue({ stream: 'transcript', offset: r.transcriptOffset, at: Date.now(), failed: true });
          continue;
        }
        // A replayed Codex completion must not replace another turn's checkpoint or arm its end timer.
        if (this.adapter.kind === 'codex' && items.some(i => i.type === 'turn-end' &&
          this.progress.turnId && i.id !== this.progress.turnId)) continue;
        if (!items.length && !point) continue;
        await this.consume('transcript', ends[index]!, async () => {
          if (point || items.some(item => item.type === 'turn-end')) this.progress.lastPoint = point;
          for (const item of items) {
            if (item.type === 'prompt' && Number.isFinite(at)) this.progress.lastPromptAt = at;
            if (item.type === 'compacted') this.compactedAt = Number.isFinite(at) ? at : Date.now();
            await this.onItem(item);
          }
        });
      }
      if (this.popped.length) {
        this.popWaiter?.(this.popped);
        this.popped = [];
      }
      if (r.transcriptOffset !== offset) {
        r.transcriptOffset = offset;
        await this.ctx.save();
      }
    }
  }

  private async onItem(item: TranscriptItem): Promise<void> {
    // Output after a dialog means it was answered and the turn goes on.
    if (this.progress.awaitingAnswer && (item.type === 'text' || item.type === 'tool')) {
      this.progress.awaitingAnswer = false;
      this.menuView = undefined;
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
      case 'compacted':
        return this.sink.compacted?.({ reason: !item.auto ? 'manual' : this.midTurn ? 'full' : 'idle', tokens: item.tokens, ms: item.ms });
      case 'prompt': {
        // Hooks can trail the transcript. A new prompt is a hard boundary
        // when an end is pending, even inside the one-second flush window.
        if (this.adapter.kind === 'agy') this.agyBoundary(item);
        else if (this.progress.turnEndAt) this.finishTurn(true, true);
        // A Claude tool call is an intermediate assistant record, not a turn boundary.
        // Preserve the requester and replies until a native end or Stop hook arrives.
        if (this.adapter.inputQueue) this.progress.lastPoint = undefined;
        this.setBusy(true);
        const matched = matchInputs(item.text, this.sent, s => s);
        if (matched.length) {
          for (const s of matched) {
            const idx = this.sent.indexOf(s);
            if (idx >= 0) this.sent.splice(idx, 1);
          }
          // Without input-queue records (Codex steering, agy batching), a prompt that follows a turn start began
          // that turn; one that arrives mid-turn was folded into the running turn.
          this.sink.inputState(item.text, this.adapter.inputQueue || this.progress.freshTurn ? 'started' : 'absorbed');
          this.progress.freshTurn = false;
        } else await this.sink.terminalPrompt(item.text);
        return;
      }
      case 'queue':
        if (item.op === 'enqueue') this.sink.inputState(item.text, 'queued');
        else if (item.op === 'remove') {
          if (this.progress.turnEndAt) this.finishTurn(true, true);
          this.sink.inputState(item.text, 'absorbed');
        }
        else if (item.op === 'popAll') this.popped.push(item.text);
        return;
      case 'question':
        await sleep(800);
        return this.reportAttention(`@${this.record.handle} is asking a question`);
      case 'turn-start':
        if (this.progress.turnEndAt) this.finishTurn(true, true);
        else if (!item.id || item.id !== this.progress.turnId) {
          this.sink.discardTurn?.();
          this.advanceTurn();
        }
        this.progress.lastPoint = undefined;
        this.progress.turnId = item.id;
        this.progress.freshTurn = true;
        return this.setBusy(true);
      case 'turn-end':
        if (this.adapter.kind === 'claude' && !this.progress.hookEnd) {
          this.progress.claudeStops = (this.progress.claudeStops ?? 0) + 1;
        }
        this.progress.hookEnd = false;
        this.progress.turnConfirmed = !item.aborted && (this.adapter.kind !== 'codex' || (!!item.id && item.id === this.progress.turnId));
        if (!this.progress.turnConfirmed) this.progress.lastPoint = undefined;
        this.progress.turnEndAt = Date.now() + 1000;
        return;
    }
  }

  /**
   * Join Agy USER_INPUT and PreInvocation(0)/Stop in either arrival order.
   * Step positions distinguish repeated inputs. Stop has no step, so pair it
   * with its open invocation, checking lastUserInput without persisting text.
   */
  private agyBoundary(event: Extract<HookSignal, { type: 'turn-start' | 'turn-end' }> | Extract<TranscriptItem, { type: 'prompt' }>): void {
    const p = this.progress;
    const legacy = !p.agyTurns && this.busy;
    const turns = p.agyTurns ??= [];
    const input = event.type === 'prompt' ? event.text : event.input;
    const key = input ? createHash('sha256').update(normalize(input)).digest('hex') : undefined;
    const step = event.type === 'turn-end' ? undefined : event.step;
    const matches = (t: typeof turns[number]) =>
      (step === undefined || t.step === undefined || t.step === step) && (!key || !t.key || key === t.key);
    const seq = p.turnSeq ?? 0;
    const current = turns.find(t => t.seq === seq);
    if (event.type === 'prompt') {
      if (legacy) {
        // No identity was saved by an older relay. Never attach its read inputs to this prompt.
        if (p.turnEndAt) this.finishTurn(true, true);
        else {
          this.sink.discardTurn?.();
          this.advanceTurn();
        }
      } else if (current) {
        if (current.stopped) {
          this.finishTurn(true, true);
        } else {
          // The old Stop may still be in the other log. Keep its messages
          // addressable, but do not transfer the previous author's authority.
          this.sink.turnAdvanced?.();
          this.advanceTurn();
        }
      }
      const pending = turns.find(t => t.seq === undefined && matches(t));
      const turn = pending ?? { step, key };
      if (!pending) turns.push(turn);
      turn.seq = p.turnSeq ?? 0;
      turn.step ??= step;
      turn.key ??= key;
      p.turnEndAt = turn.stopped ? Date.now() + 1000 : 0;
      p.freshTurn = true;
    } else if (event.type === 'turn-start') {
      const pending = turns.find(t => !t.started && !t.stopped && matches(t));
      if (pending) {
        pending.started = true;
        if (pending.seq !== seq) return; // the transcript is already further ahead
      } else {
        if (turns.some(t => t.started && !t.stopped && step !== undefined && t.step === step)) return;
        if (current?.stopped) this.finishTurn(true, true);
        else if (current && step !== undefined && current.step !== undefined && step > current.step) {
          this.sink.turnAdvanced?.();
          this.advanceTurn();
        }
        turns.push({ step, key, started: true });
        if (!current || current.stopped) p.turnEndAt = 0;
      }
      this.setBusy(true);
    } else {
      const turn = turns.find(t => t.started && !t.stopped && matches(t))
        ?? turns.find(t => !t.stopped && matches(t));
      if (turn) {
        turn.stopped = true;
        if (turn.seq !== undefined && turn.seq !== seq) {
          this.sink.priorInputs?.(turn.seq, true);
          turns.splice(turns.indexOf(turn), 1);
        } else if (turn.seq === seq || (!current && !turns.some(t => t.started && !t.stopped && t.seq === undefined))) {
          p.turnEndAt = Date.now() + 1000;
        }
      } else if (!current && this.busy && !turns.length) {
        // A relay upgraded mid-turn has no saved join information.
        p.turnEndAt = Date.now() + 1000;
      }
    }
    // Bound unmatched history when a CLI omits a hook or a background
    // invocation never writes a USER_INPUT.
    while (turns.length > 64) {
      const stale = turns.shift()!;
      if (stale.seq !== undefined) this.sink.priorInputs?.(stale.seq, false);
    }
  }

  private advanceTurn(): void {
    this.progress.turnSeq = (this.progress.turnSeq ?? 0) + 1;
    this.progress.hookEnd = false;
  }

  private finishTurn(force = false, advancing = false): void {
    if (!this.progress.turnEndAt || (!force && Date.now() < this.progress.turnEndAt)) return;
    this.progress.turnEndAt = 0;
    this.reportedMenu = null;
    this.menuView = undefined;
    this.progress.awaitingAnswer = false;
    if (!advancing) this.setBusy(false);
    const turns = this.progress.agyTurns;
    const active = turns?.findIndex(t => t.seq === (this.progress.turnSeq ?? 0)) ?? -1;
    if (turns && active >= 0) turns.splice(active, 1);
    this.sink.turnEnded(this.progress.turnConfirmed, advancing);
    this.advanceTurn();
    this.progress.turnConfirmed = true;
    this.progress.lastPoint = undefined;
    this.progress.turnId = undefined;
    void this.ctx.save().catch(() => this.ctx.log('Could not persist turn completion.'));
  }

  /** For agents without an attention hook: notice a menu appearing while busy. */
  private async watchScreen(): Promise<void> {
    if (this.adapter.attentionHook || !this.busy || Date.now() - this.lastMenuCheck < 1500) return;
    this.lastMenuCheck = Date.now();
    const screen = await this.screen();
    const menu = findMenu(screen);
    const signature = menu ? menuSignature(screen) : null;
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
      if (this.progress.turnEndAt) this.finishTurn(true);
      await this.markExited();
    }
  }
}
