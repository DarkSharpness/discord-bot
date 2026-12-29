// Runs one agent's `agy acp` and speaks with it.
//
//   flock … node host.ts <run directory> <lock>
import { openSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import type { Answer, ContextReport } from '../../core/backend.ts';
import { append } from '../../host/journal.ts';
import { eventsFile, keep } from '../../host/keeper.ts';
import { reporter, serve, type HostedCli, type Report } from '../hosted.ts';
import type { Json } from '../journal-session.ts';
import { overStdio, type Rpc } from '../rpc.ts';
import { offer, take, takePaused, type Message } from './offer.ts';
import { documentFrom, INITIALIZE, mcpToolOf, outcomeOf, replyFrom, requestFrom, stepFrom } from './protocol.ts';

export interface HostConfig {
  command: string[];
  name: string;
  cwd: string;
  /** The call that opens the session: session/new, session/resume or session/fork. */
  open: { method: string; params: Json };
  /** Set again after every start, because Agy forgets them. */
  options: { model?: string; thought_level?: string };
  mode: string;
  /** All configured MCP server names, to match eager `mcp_<server>_<tool>` calls without prefix collisions. */
  servers?: string[];
  /** MCP servers whose tools never need a permission prompt. */
  approved: string[];
}

interface OpenPrompt {
  input: string;
  done?: { stopReason: string; error?: string };
}

const PAUSE_POLL_MS = 500;

class AgyHost implements HostedCli {
  private readonly rpc: Rpc;
  private readonly report: Report;
  private readonly dir: string;
  private readonly session: string;
  private readonly config: HostConfig;
  /** The input whose prompt is open. Agy answers it when the whole turn is over. */
  private prompt: string | undefined;
  /** Open prompts in wire order: [0] is the active turn, [1] (if any) is waking a paused turn. */
  private readonly open: OpenPrompt[] = [];
  /** True once the root loop stopped with fullyIdle=false while background work keeps the prompt open. */
  private waiting = false;
  /** Latest activity or prompt send timestamp; older pause notices are ignored. */
  private lastActivityAt = 0;
  private pausePoll: NodeJS.Timeout | undefined;
  private readonly watcher: FSWatcher;
  /** Whether anything happened since it was sent: then the model has read it. */
  private active = false;
  /** Messages for the running turn, in order, that nobody has taken yet. The first `offered` of them lie in the file. */
  private readonly held: Message[] = [];
  private offered = 0;
  /** Taken by the hook. Agy repeats each message that it has put into the conversation. */
  private taken: Message[] = [];
  /** The message that is being streamed. */
  private message = { id: '', text: '' };
  private usage: { used: number; size?: number } | undefined;
  private readonly requests = new Map<string, { id: string | number; method: string; params: Json }>();
  private readonly toolCalls = new Set<string>();

  /** Whether Agy was told to end. */
  private readonly stopping: () => boolean;

  constructor(rpc: Rpc, report: Report, dir: string, session: string, config: HostConfig, stopping: () => boolean) {
    this.stopping = stopping;
    this.dir = dir;
    this.rpc = rpc;
    this.report = report;
    this.session = session;
    this.config = config;
    this.watcher = watch(dir, () => this.checkPaused());
    this.watcher.on('error', () => {});
    this.watcher.unref();
  }

  private get handingOver(): boolean {
    return this.open.length > 1;
  }

  async submit(input: string, text: string): Promise<void> {
    const turn: OpenPrompt = { input };
    this.open.push(turn);
    this.beginTurn(input);
    takePaused(this.dir, this.session);
    await new Promise<void>((resolve) => {
      this.rpc.request('session/prompt', { sessionId: this.session, prompt: [{ type: 'text', text }] }).then(
        ({ stopReason }) => { this.finishTurn(turn, { stopReason: String(stopReason) }); resolve(); },
        (e: Error) => { this.finishTurn(turn, { stopReason: 'error', error: e.message }); resolve(); },
      );
    });
  }

  /**
   * Wake a turn whose root loop has stopped to wait for background work. Sending a new
   * `session/prompt` ends the old prompt cleanly without killing background tasks or subagents.
   */
  private handover(turn: OpenPrompt, text: string): void {
    this.markActive();
    takePaused(this.dir, this.session);
    this.rpc.request('session/prompt', { sessionId: this.session, prompt: [{ type: 'text', text }] }).then(
      ({ stopReason }) => this.finishTurn(turn, { stopReason: String(stopReason) }),
      (e: Error) => this.finishTurn(turn, { stopReason: 'error', error: e.message }),
    );
  }

  private beginTurn(input: string): void {
    // One turn per input, so the input names it.
    this.prompt = input;
    this.active = false;
    this.waiting = false;
    this.lastActivityAt = Date.now();
    this.report({ type: 'turn-start', turn: input });
    this.change();
    this.syncPausePoll();
  }

  private finishTurn(turn: OpenPrompt, result: { stopReason: string; error?: string }): void {
    if (this.open[0] !== turn) {
      const at = this.open.indexOf(turn);
      if (at < 0) return;
      if (result.error !== undefined) {
        this.open.splice(at, 1);
        if (!this.stopping()) this.report({ type: 'input-rejected', input: turn.input, reason: result.error });
        this.change();
        this.syncPausePoll();
      } else {
        turn.done = result;
      }
      return;
    }
    this.open.shift();
    this.flush();
    for (const id of [...this.requests.keys()]) this.close(id, 'gone');
    // Agy answers an open prompt with an error when it is told to end. That is no refusal.
    const cutOff = result.error !== undefined && this.stopping();
    if (!result.error) this.begun();
    else if (!this.active && !cutOff) this.report({ type: 'input-rejected', input: turn.input, reason: result.error });
    const outcome = cutOff ? 'interrupted' : outcomeOf(result.stopReason);
    this.report({ type: 'turn-end', turn: turn.input, outcome, ...(this.message.id && { point: this.message.id }), ...(outcome === 'error' && { error: result.error ?? result.stopReason }) });
    this.prompt = undefined;
    this.waiting = false;
    this.change(() => {
      // Agy repeats a message before it reports the end of the turn, or drops it.
      this.held.unshift(...this.taken);
      this.taken = [];
    });
    const next = this.open[0];
    if (next) {
      this.beginTurn(next.input);
      if (next.done) this.finishTurn(next, next.done);
      return;
    }
    this.syncPausePoll();
    this.goOn();
  }

  /** What still waits when a turn has ended begins the next one. */
  private goOn(): void {
    const next = this.held[0];
    if (!next || this.stopping()) return;
    this.change(() => this.held.shift());
    this.markTaken(next.input);
    void this.submit(next.input, next.text);
  }

  private markTaken(id: string): void {
    append(eventsFile(this.dir), { type: 'taken', id, at: Date.now() });
  }

  // ---- messages for the running turn -----------------------------------------------

  hold(input: string, text: string): boolean {
    if (!this.prompt) return false;
    this.change(() => this.held.push({ input, text }));
    this.checkPaused();
    this.drainIfWaiting();
    this.syncPausePoll();
    return true;
  }

  recall(input: string): boolean {
    const recalled = this.change(() => {
      const at = this.held.findIndex((m) => m.input === input);
      return at >= 0 && !!this.held.splice(at, 1);
    });
    this.syncPausePoll();
    return recalled;
  }

  /** Change what is held while the hook cannot take it. */
  private change<T>(change?: () => T): T {
    const offered = this.held.slice(0, this.offered);
    if (offered.length && !take(this.dir, this.session).length) this.taken.push(...this.held.splice(0, offered.length));
    const result = change?.() as T;
    // Agy knows a slash command only as a prompt of its own, and nothing overtakes it.
    const command = this.held.findIndex(({ text }) => text.startsWith('/'));
    this.offered = !this.prompt || this.handingOver ? 0 : command < 0 ? this.held.length : command;
    if (this.offered) offer(this.dir, this.session, this.held.slice(0, this.offered));
    return result;
  }

  /** Pick up a Stop(fullyIdle=false) notice written by the hook while background work keeps the prompt open. */
  private checkPaused(): void {
    if (!this.prompt || this.handingOver) return;
    const at = takePaused(this.dir, this.session);
    if (at === undefined || at < this.lastActivityAt) return;
    this.waiting = true;
    this.flush();
    this.drainIfWaiting();
    this.syncPausePoll();
  }

  /** While the root loop is paused on background work, hand the next non-slash message straight to ACP. */
  private drainIfWaiting(): void {
    if (!this.prompt || !this.waiting || this.handingOver || this.requests.size || this.stopping()) return;
    let turn: OpenPrompt | undefined;
    const next = this.change(() => {
      const first = this.held[0];
      if (!first || first.text.startsWith('/')) return undefined;
      turn = { input: first.input };
      this.open.push(turn);
      return this.held.shift();
    });
    if (!next || !turn) return;
    this.waiting = false;
    this.markTaken(next.input);
    this.handover(turn, next.text);
  }

  private markActive(): void {
    this.waiting = false;
    this.lastActivityAt = Date.now();
    this.syncPausePoll();
  }

  private syncPausePoll(): void {
    const need = !!this.prompt && !this.waiting && !this.handingOver && this.held.length > 0 && !this.held[0]!.text.startsWith('/');
    if (need && !this.pausePoll) {
      this.pausePoll = setInterval(() => this.checkPaused(), PAUSE_POLL_MS);
      this.pausePoll.unref();
    } else if (!need && this.pausePoll) {
      clearInterval(this.pausePoll);
      this.pausePoll = undefined;
    }
  }

  /** Agy repeats a message that the hook has handed over: it is in the conversation now. */
  private entered(text: string): void {
    this.markActive();
    this.change();
    const at = this.taken.findIndex((m) => m.text.trim() === text.trim());
    if (at < 0 || !this.prompt) return;
    this.begun();
    this.report({ type: 'input-read', input: this.taken.splice(at, 1)[0]!.input, turn: this.prompt });
  }

  /** The model has read the prompt. */
  private begun(): void {
    if (this.active || !this.prompt) return;
    this.active = true;
    this.report({ type: 'input-read', input: this.prompt, turn: this.prompt });
  }

  // ---- control ---------------------------------------------------------------------

  async interrupt(turn: string, first?: string): Promise<void> {
    if (this.handingOver || turn !== this.prompt) return;
    if (first && !this.change(() => {
      const at = this.held.findIndex((m) => m.input === first);
      return at >= 0 && this.held.unshift(...this.held.splice(at, 1));
    })) return;
    this.rpc.notify('session/cancel', { sessionId: this.session });
    for (const [id, request] of [...this.requests]) {
      this.rpc.reply(request.id, replyFrom(request.method, request.params, undefined));
      this.close(id, 'gone');
    }
  }

  async answer(id: string, answer: Answer): Promise<void> {
    const request = this.requests.get(id);
    if (!request) return;
    this.rpc.reply(request.id, replyFrom(request.method, request.params, answer));
    this.close(id, 'relay');
    this.checkPaused();
    this.drainIfWaiting();
  }

  private close(id: string, by: 'relay' | 'gone'): void {
    this.requests.delete(id);
    this.report({ type: 'request-closed', id, by });
  }

  async setModel(model: string): Promise<void> {
    await this.setOption('model', model);
    // Another model may begin with an effort of its own.
    const { thought_level: effort } = this.config.options;
    if (effort) await this.setOption('thought_level', effort).catch(() => {}); // it may not have this one
  }

  setEffort(effort: string): Promise<void> {
    return this.setOption('thought_level', effort);
  }

  private async setOption(configId: 'model' | 'thought_level', value: string): Promise<void> {
    await this.rpc.request('session/set_config_option', { sessionId: this.session, configId, value });
    this.config.options[configId] = value;
  }

  async context(): Promise<ContextReport> {
    const { used, size } = this.usage ?? { used: 0 };
    return { model: this.config.options.model, used, ...(size && { total: size }), categories: [], limits: [] };
  }

  onRequest(id: string | number, method: string, params: Json): void {
    this.flush();
    const { name, args } = params.toolCall ?? {};
    const servers = this.config.servers ?? this.config.approved;
    const mcp = mcpToolOf(name, args, servers);
    if (mcp && this.config.approved.includes(mcp.server)) {
      const allow = (params.options as Json[]).find((o) => o.kind === 'allow_once');
      if (allow) return this.rpc.reply(id, { outcome: { outcome: 'selected', optionId: allow.optionId } });
    }
    const key = String(id);
    const request = requestFrom(key, method, params, this.config.cwd, servers);
    if (!request) return this.rpc.reply(id, replyFrom(method, params, undefined));
    this.requests.set(key, { id, method, params });
    this.report({ type: 'request', request });
  }

  onNotification(_method: string, { sessionId, update }: Json): void {
    if (sessionId !== this.session || !update) return;
    switch (update.sessionUpdate) {
      case 'user_message_chunk': return this.entered(update.content?.text ?? '');
      case 'agent_message_chunk':
        this.markActive();
        this.begun();
        if (update.messageId !== this.message.id) {
          this.flush();
          this.message = { id: update.messageId ?? '', text: '' };
        }
        this.message.text += update.content?.text ?? '';
        return;
      case 'agent_thought_chunk':
        this.markActive();
        return this.begun();
      case 'tool_call': return this.toolCalled(update);
      case 'tool_call_update':
        this.markActive();
        if (update.status === 'completed' || update.status === 'failed') this.report({ type: 'tool-ended', id: update.toolCallId });
        return;
      case 'usage_update':
        this.usage = { used: update.used, size: update.size };
        // Follows every answer. While background work keeps the prompt open, nothing else may come for a long time.
        this.flush();
    }
  }

  private toolCalled(call: Json): void {
    this.markActive();
    this.begun();
    this.flush();
    if (this.toolCalls.has(call.toolCallId) || call.name === 'ask_question') return; // a question is shown as a request
    this.toolCalls.add(call.toolCallId);
    this.report({ type: 'tool', step: stepFrom(call, this.config.cwd, this.config.servers ?? this.config.approved), id: call.toolCallId });
    const document = documentFrom(call);
    if (document) this.report({ type: 'text', text: document });
  }

  /** The streamed message is complete. */
  private flush(): void {
    const text = this.message.text.trim();
    this.message.text = '';
    if (text) this.report({ type: 'text', text });
  }
}

if (import.meta.main) {
  const [dir, lock] = process.argv.slice(2) as [string, string];
  const config = JSON.parse(readFileSync(join(dir, 'host.json'), 'utf8')) as HostConfig;
  const agy = keep(dir, lock, config.command, ['pipe', 'pipe', openSync(join(dir, 'agy.log'), 'a', 0o600)]);
  const report = reporter(dir);
  console.log(`Agy runs here for ${config.name}. To use its own terminal, stop the agent first with /stop.`);
  let host: AgyHost | undefined;
  const rpc = overStdio(agy, {
    // Queue behind any RPC response settled earlier in the same stdout chunk so turn-end precedes the next turn's updates.
    onNotification: (method, params) => queueMicrotask(() => host?.onNotification(method, params)),
    onRequest: (id, method, params) => queueMicrotask(() => host?.onRequest(id, method, params)),
  });
  try {
    await rpc.request('initialize', INITIALIZE);
    const opened = await rpc.request(config.open.method, config.open.params);
    const { sessionId = config.open.params.sessionId } = opened;
    for (const [configId, value] of Object.entries(config.options)) await rpc.request('session/set_config_option', { sessionId, configId, value });
    if (!config.options.model) {
      const active = (opened.configOptions as Json[] | undefined)?.find((o) => o.id === 'model')?.currentValue
        ?? (typeof opened.models?.currentModelId === 'string' ? opened.models.currentModelId : undefined);
      if (typeof active === 'string' && active) config.options.model = active;
    }
    await rpc.request('session/set_mode', { sessionId, modeId: config.mode });
    host = new AgyHost(rpc, report, dir, sessionId, config, () => agy.killed);
    report({ type: 'ready', session: sessionId });
    await serve(dir, host);
  } catch (error) {
    report({ type: 'warning', text: `Agy could not open the session: ${(error as Error).message}` });
    agy.kill('SIGTERM');
  }
}
