// Holds one agent's `codex app-server` and speaks with it. The TUI is another
// client of the same server and may come and go.
//
//   flock … node host.ts <run directory> <lock>
import { openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Answer, ContextReport, Step } from '../../core/backend.ts';
import { UserError } from '../../core/errors.ts';
import { keep } from '../../host/keeper.ts';
import { reporter, serve, type HostedCli, type Report } from '../hosted.ts';
import type { Json } from '../journal-session.ts';
import { contextReport, noteItem, readCodexCatalogWindow, replyFrom, requestFrom, stepFrom, subagentLabel, textOf } from './protocol.ts';
import type { Rpc } from '../rpc.ts';
import { Commands } from './commands.ts';
import { connect, endCommands } from './server.ts';

/** Relative to the run directory: the whole path would be too long for a socket. */
export const SOCKET = 'app.sock';

export interface HostConfig {
  command: string[];
  name: string;
  cwd: string;
  /** The call that opens the thread: thread/start, thread/resume or thread/fork. */
  open: { method: string; params: Json };
  /** Added to a thread that is a fork. */
  note?: string;
}

class CodexHost implements HostedCli {
  private readonly rpc: Rpc;
  private readonly report: Report;
  private readonly thread: string;
  private model: string | undefined;
  private readonly cwd: string;
  private turn: string | undefined;
  private lastTurn: Json | undefined;
  private wakeAtTurnEnd: (() => void)[] = [];
  /** Inputs of the relay, to tell them from what the TUI sends. */
  private readonly own = new Set<string>();
  /** Those of them that entered the conversation. */
  private readonly seen = new Set<string>();
  /** Accepted by the server, but not seen in the conversation yet. */
  private handedOver: { input: string; turn: string } | undefined;
  /** The input that asked for the compaction that starts next. */
  private compaction: string | undefined;
  /** For the next `turn/start`. Codex keeps them for the turns after it. */
  private next: { model?: string; effort?: string } = {};
  private usage: Json | undefined;
  /** Items that run now, for the requests that refer to them. */
  private readonly running = new Map<string, Json>();
  /** The commands of the running turn. */
  private readonly commands = new Commands();
  private readonly subagentSteps = new Map<string, Step[]>();
  private readonly requests = new Map<string, { id: string | number; method: string; params: Json; shown: boolean; answered: boolean }>();

  constructor(rpc: Rpc, report: Report, { thread, model, cwd }: { thread: string; model?: string; cwd: string }) {
    this.rpc = rpc;
    this.report = report;
    this.thread = thread;
    this.model = model;
    this.cwd = cwd;
  }

  // ---- commands -------------------------------------------------------------------

  async submit(input: string, text: string): Promise<void> {
    if (text.trim() === '/compact') return this.compact(input);
    this.own.add(input);
    const message = { threadId: this.thread, clientUserMessageId: input, input: [{ type: 'text', text, text_elements: [] }] };
    while (this.turn) {
      const { turn } = this;
      this.handedOver = { input, turn };
      try {
        await this.rpc.request('turn/steer', { ...message, expectedTurnId: turn });
        return;
      } catch {
        // The turn has just ended, or it is one that takes no input, such as a compaction.
        this.handedOver = undefined;
        await this.endOf(turn);
      }
    }
    const { next } = this;
    const { turn } = await this.rpc.request('turn/start', { ...message, ...next });
    // Unless there was a change meanwhile.
    this.next = Object.fromEntries(Object.entries(this.next).filter(([key, value]) => next[key as keyof typeof next] !== value));
    if (this.seen.has(input)) return;
    this.handedOver = { input, turn: turn.id };
    if (this.lastTurn?.id === turn.id) this.settle(this.lastTurn!);
  }

  async setModel(model: string): Promise<void> {
    this.model = model;
    this.next.model = model;
  }

  async setEffort(effort: string): Promise<void> {
    this.next.effort = effort;
  }

  private async compact(input: string): Promise<void> {
    while (this.turn) await this.endOf(this.turn);
    this.compaction = input;
    await this.rpc.request('thread/compact/start', { threadId: this.thread });
  }

  private async endOf(turn: string): Promise<void> {
    while (this.turn === turn) await new Promise<void>((resolve) => this.wakeAtTurnEnd.push(resolve));
  }

  async interrupt(turn: string): Promise<void> {
    if (turn !== this.turn) return;
    const { foreground, background } = this.commands.take();
    await this.rpc.request('turn/interrupt', { threadId: this.thread, turnId: turn });
    // Codex leaves all commands running. What the agent put in the background is meant to go on.
    const left = foreground.length ? await endCommands(SOCKET, this.thread, foreground.map((item) => item.processId)) : [];
    for (const item of [...foreground.filter((c) => left.includes(c.processId)), ...background]) {
      this.report({ type: 'still-running', command: stepFrom(item, this.cwd)?.detail ?? '' });
    }
  }

  async answer(key: string, answer: Answer): Promise<void> {
    const request = this.requests.get(key);
    if (!request || request.answered) return;
    request.answered = true;
    this.rpc.reply(request.id, replyFrom(request.method, request.params, answer));
  }

  async context(): Promise<ContextReport> {
    if (!this.usage) throw new UserError('Codex has not reported its context usage yet: send it a message first.');
    const [{ rateLimits }, configReply] = await Promise.all([
      this.rpc.request('account/rateLimits/read', {}),
      this.rpc.request('config/read', {}).catch(() => undefined),
    ]);
    const cfg = configReply?.config;
    const configured = cfg ? {
      modelContextWindow: typeof cfg.model_context_window === 'number' ? cfg.model_context_window : null,
      autoCompactTokenLimit: typeof cfg.model_auto_compact_token_limit === 'number' ? cfg.model_auto_compact_token_limit : null,
    } : undefined;
    return contextReport(this.model, this.usage, rateLimits, configured, readCodexCatalogWindow(this.model));
  }

  // ---- what the server says ---------------------------------------------------------

  onRequest(id: string | number, method: string, params: Json): void {
    const key = String(id);
    const request = requestFrom(key, method, params, this.running.get(params.itemId), this.cwd);
    this.requests.set(key, { id, method, params, shown: !!request, answered: false });
    this.report(request ? { type: 'request', request } : { type: 'menu', what: params.message ?? method });
  }

  onNotification(method: string, params: Json): void {
    if (method === 'serverRequest/resolved') return this.resolved(String(params.requestId));
    if (params.threadId !== this.thread) return this.fromSubagent(method, params);
    switch (method) {
      case 'turn/started': return this.turnStarted(params.turn.id);
      case 'turn/completed': return this.turnCompleted(params.turn);
      case 'item/started': return this.itemStarted(params.item);
      case 'item/completed': return this.itemCompleted(params.item, params.turnId);
      case 'item/commandExecution/terminalInteraction': return this.commands.awaited(params.itemId);
      case 'thread/tokenUsage/updated':
        // Sent once per step, when its tool calls have returned.
        this.usage = params.tokenUsage;
        return this.commands.stepEnded();
      case 'warning': return this.report({ type: 'warning', text: params.message });
    }
  }

  private resolved(key: string): void {
    const request = this.requests.get(key);
    if (!request) return;
    this.requests.delete(key);
    this.report(request.shown ? { type: 'request-closed', id: key, by: request.answered ? 'relay' : 'terminal' } : { type: 'menu', what: null });
  }

  private turnStarted(turn: string): void {
    this.turn = turn;
    this.report({ type: 'turn-start', turn });
    if (this.compaction) this.report({ type: 'input-read', input: this.compaction, turn });
  }

  /** The turn is over: an input that was handed over to it and not seen since never entered the conversation. */
  private settle({ id, status, error }: Json): void {
    if (this.handedOver?.turn !== id) return;
    const { input } = this.handedOver!;
    this.handedOver = undefined;
    // If the turn failed, trying again would fail again.
    if (status === 'failed') this.report({ type: 'input-rejected', input, reason: error?.message ?? 'The turn failed.' });
    else this.report({ type: 'input-returned', input });
  }

  private turnCompleted(completed: Json): void {
    this.lastTurn = completed;
    this.settle(completed);
    const { id: turn, status, error } = completed;
    const outcome = status === 'completed' ? 'answered' : status === 'interrupted' ? 'interrupted' : 'error';
    this.report({ type: 'turn-end', turn, outcome, point: turn, ...(outcome === 'error' && { error: error?.message ?? String(status) }) });
    this.turn = undefined;
    this.compaction = undefined;
    this.running.clear();
    this.commands.take();
    for (const wake of this.wakeAtTurnEnd.splice(0)) wake();
  }

  private itemStarted(item: Json): void {
    this.running.set(item.id, item);
    this.commands.started(item);
    if (item.type === 'contextCompaction') return this.report({ type: 'compacting' });
    const step = stepFrom(item, this.cwd);
    if (step) this.report({ type: 'tool', step, id: item.id });
  }

  private itemCompleted(item: Json, turn: string): void {
    this.running.delete(item.id);
    this.commands.completed(item.id);
    if (stepFrom(item, this.cwd)) this.report({ type: 'tool-ended', id: item.id });
    switch (item.type) {
      case 'userMessage':
        if (!this.own.has(item.clientId)) return this.report({ type: 'terminal-input', text: textOf(item) });
        this.seen.add(item.clientId);
        if (this.handedOver?.input === item.clientId) this.handedOver = undefined;
        return this.report({ type: 'input-read', input: item.clientId, turn });
      case 'agentMessage':
      case 'plan':
        if (item.text.trim()) this.report({ type: 'text', text: item.text });
        return;
      case 'contextCompaction':
        // Codex does not say whether it or a person at the terminal started it.
        return this.report({ type: 'compacted' });
      case 'subAgentActivity': {
        const about = { type: 'subagent', id: item.agentThreadId, label: subagentLabel(item) } as const;
        if (item.kind === 'started') this.report({ ...about, state: 'started' });
        else if (item.kind !== 'interacted') this.report({ ...about, state: 'ended', steps: this.subagentSteps.get(item.agentThreadId) ?? [] });
      }
    }
  }

  private fromSubagent(method: string, { threadId, item }: Json): void {
    if (method === 'item/completed') this.running.delete(item.id);
    if (method !== 'item/started') return;
    this.running.set(item.id, item);
    const step = stepFrom(item, this.cwd);
    if (step) this.subagentSteps.set(threadId, [...(this.subagentSteps.get(threadId) ?? []), step]);
  }
}

if (import.meta.main) {
  const [dir, lock] = process.argv.slice(2) as [string, string];
  process.chdir(dir);
  const { command, name, cwd, open, note } = JSON.parse(readFileSync('host.json', 'utf8')) as HostConfig;
  const log = openSync(join(dir, 'server.log'), 'a', 0o600);
  const server = keep(dir, lock, command, ['ignore', log, log]);
  const report = reporter(dir);
  console.log(`Codex runs here for ${name}. Its terminal is the next window of this tmux session (Ctrl-b n).`);
  let host: CodexHost | undefined;
  const rpc = await connect(SOCKET, {
    onNotification: (method, params) => host?.onNotification(method, params),
    onRequest: (id, method, params) => host?.onRequest(id, method, params),
    // Most likely it is ending already. If not, nobody could use this agent any more.
    onLost: () => server.kill('SIGTERM'),
  });
  try {
    const { thread, model } = await rpc.request(open.method, open.params);
    host = new CodexHost(rpc, report, { thread: thread.id, model, cwd });
    // Naming a thread also saves it, so that it can be resumed before its first message.
    await rpc.request('thread/name/set', { threadId: thread.id, name });
    if (note) await rpc.request('thread/inject_items', noteItem(thread.id, note));
    report({ type: 'ready', session: thread.id });
    await serve(dir, host);
  } catch (error) {
    report({ type: 'warning', text: `Codex could not open the session: ${(error as Error).message}` });
    server.kill('SIGTERM');
  }
}
