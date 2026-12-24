// Runs one agent's `agy acp` and speaks with it.
//
//   flock … node host.ts <run directory> <lock>
import { openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Answer, ContextReport } from '../../core/backend.ts';
import { keep } from '../../host/keeper.ts';
import { reporter, serve, type HostedCli, type Report } from '../hosted.ts';
import type { Json } from '../journal-session.ts';
import { overStdio, type Rpc } from '../rpc.ts';
import { offer, take, type Message } from './offer.ts';
import { documentFrom, INITIALIZE, outcomeOf, replyFrom, requestFrom, stepFrom } from './protocol.ts';

export interface HostConfig {
  command: string[];
  name: string;
  cwd: string;
  /** The call that opens the session: session/new, session/resume or session/fork. */
  open: { method: string; params: Json };
  /** Set again after every start, because Agy forgets them. */
  options: { model?: string; thought_level?: string };
  mode: string;
  /** MCP servers whose tools never need a permission prompt. */
  approved: string[];
}

class AgyHost implements HostedCli {
  private readonly rpc: Rpc;
  private readonly report: Report;
  private readonly dir: string;
  private readonly session: string;
  private readonly config: HostConfig;
  /** The input whose prompt is open. Agy answers it when the whole turn is over. */
  private prompt: string | undefined;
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
  }

  async submit(input: string, text: string): Promise<void> {
    // One turn per input, so the input names it.
    this.prompt = input;
    this.active = false;
    this.report({ type: 'turn-start', turn: input });
    this.change();
    let stopReason = 'error';
    let error: string | undefined;
    try {
      ({ stopReason } = await this.rpc.request('session/prompt', { sessionId: this.session, prompt: [{ type: 'text', text }] }));
    } catch (e) {
      error = (e as Error).message;
    }
    this.flush();
    for (const id of [...this.requests.keys()]) this.close(id, 'gone');
    // Agy answers an open prompt with an error when it is told to end. That is no refusal.
    const cutOff = error !== undefined && this.stopping();
    if (!error) this.begun();
    else if (!this.active && !cutOff) this.report({ type: 'input-rejected', input, reason: error });
    const outcome = cutOff ? 'interrupted' : outcomeOf(stopReason);
    this.report({ type: 'turn-end', turn: input, outcome, ...(this.message.id && { point: this.message.id }), ...(outcome === 'error' && { error: error ?? stopReason }) });
    this.prompt = undefined;
    this.goOn();
  }

  /** What still waits when a turn has ended begins the next one. */
  private goOn(): void {
    this.change(() => {
      // Agy repeats a message before it reports the end of the turn, or drops it.
      this.held.unshift(...this.taken);
      this.taken = [];
    });
    const next = this.held[0];
    if (!next || this.stopping()) return;
    this.change(() => this.held.shift());
    this.report({ type: 'input-taken', input: next.input });
    void this.submit(next.input, next.text);
  }

  // ---- messages for the running turn -----------------------------------------------

  hold(input: string, text: string): boolean {
    if (!this.prompt) return false;
    this.change(() => this.held.push({ input, text }));
    return true;
  }

  recall(input: string): boolean {
    return this.change(() => {
      const at = this.held.findIndex((m) => m.input === input);
      return at >= 0 && !!this.held.splice(at, 1);
    });
  }

  /** Change what is held while the hook cannot take it. */
  private change<T>(change?: () => T): T {
    const offered = this.held.slice(0, this.offered);
    if (offered.length && !take(this.dir, this.session).length) this.taken.push(...this.held.splice(0, offered.length));
    const result = change?.() as T;
    // Agy knows a slash command only as a prompt of its own, and nothing overtakes it.
    const command = this.held.findIndex(({ text }) => text.startsWith('/'));
    this.offered = !this.prompt ? 0 : command < 0 ? this.held.length : command;
    if (this.offered) offer(this.dir, this.session, this.held.slice(0, this.offered));
    return result;
  }

  /** Agy repeats a message that the hook has handed over: it is in the conversation now. */
  private entered(text: string): void {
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
    if (first && !this.change(() => {
      const at = this.held.findIndex((m) => m.input === first);
      return at >= 0 && this.held.unshift(...this.held.splice(at, 1));
    })) return;
    if (turn !== this.prompt) return;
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
  }

  private close(id: string, by: 'relay' | 'gone'): void {
    this.requests.delete(id);
    this.report({ type: 'request-closed', id, by });
  }

  async context(): Promise<ContextReport> {
    const { used, size } = this.usage ?? { used: 0 };
    return { model: this.config.options.model, used, ...(size && { total: size }), categories: [], limits: [] };
  }

  onRequest(id: string | number, method: string, params: Json): void {
    this.flush();
    const { name, args } = params.toolCall ?? {};
    if (name === 'call_mcp_tool' && this.config.approved.includes(args?.ServerName)) {
      const allow = (params.options as Json[]).find((o) => o.kind === 'allow_once');
      if (allow) return this.rpc.reply(id, { outcome: { outcome: 'selected', optionId: allow.optionId } });
    }
    const key = String(id);
    const request = requestFrom(key, method, params, this.config.cwd);
    if (!request) return this.rpc.reply(id, replyFrom(method, params, undefined));
    this.requests.set(key, { id, method, params });
    this.report({ type: 'request', request });
  }

  onNotification(_method: string, { sessionId, update }: Json): void {
    if (sessionId !== this.session || !update) return;
    switch (update.sessionUpdate) {
      case 'user_message_chunk': return this.entered(update.content?.text ?? '');
      case 'agent_message_chunk':
        this.begun();
        if (update.messageId !== this.message.id) {
          this.flush();
          this.message = { id: update.messageId ?? '', text: '' };
        }
        this.message.text += update.content?.text ?? '';
        return;
      case 'agent_thought_chunk': return this.begun();
      case 'tool_call': return this.toolCalled(update);
      case 'tool_call_update':
        if (update.status === 'completed' || update.status === 'failed') this.report({ type: 'tool-ended', id: update.toolCallId });
        return;
      case 'usage_update':
        this.usage = { used: update.used, size: update.size };
        // Follows every answer, also one that background work woke the agent up for: no prompt is open then.
        if (!this.prompt) this.flush();
    }
  }

  private toolCalled(call: Json): void {
    this.begun();
    this.flush();
    if (this.toolCalls.has(call.toolCallId) || call.name === 'ask_question') return; // a question is shown as a request
    this.toolCalls.add(call.toolCallId);
    this.report({ type: 'tool', step: stepFrom(call, this.config.cwd), id: call.toolCallId });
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
  console.log(`Agy runs here for ${config.name}. To use its own terminal, stop the agent first with /kill.`);
  let host: AgyHost | undefined;
  const rpc = overStdio(agy, {
    onNotification: (method, params) => host?.onNotification(method, params),
    onRequest: (id, method, params) => host?.onRequest(id, method, params),
  });
  try {
    await rpc.request('initialize', INITIALIZE);
    const { sessionId = config.open.params.sessionId } = await rpc.request(config.open.method, config.open.params);
    for (const [configId, value] of Object.entries(config.options)) await rpc.request('session/set_config_option', { sessionId, configId, value });
    await rpc.request('session/set_mode', { sessionId, modeId: config.mode });
    host = new AgyHost(rpc, report, dir, sessionId, config, () => agy.killed);
    report({ type: 'ready', session: sessionId });
    await serve(dir, host);
  } catch (error) {
    report({ type: 'warning', text: `Agy could not open the session: ${(error as Error).message}` });
    agy.kill('SIGTERM');
  }
}
