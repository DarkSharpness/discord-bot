// Stands in for the `codex` binary: the part of the app-server protocol that the
// relay uses, and a line-based "TUI". Threads are files in a directory, written
// when a message enters the conversation, as the real one does.
//
//   node codex.ts <state directory> app-server [--listen unix://PATH]
//   node codex.ts <state directory> --remote unix://PATH … resume THREAD
//
// Prompts: "reply WORD", "sleep MS WORD", "ask", "allow", "lose" (accepts steers
// but never reads them), "fail", "both" (one command in the background, then one it
// waits for), "injected" (what was injected), "hang up" (closes all connections, but goes on). Anything else is answered with "ok".
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { WebSocket, WebSocketServer } from 'ws';

type Json = Record<string, any>;
type Send = (message: Json) => void;

const [state, ...args] = process.argv.slice(2) as [string, ...string[]];

class Thread {
  readonly id: string;
  model: string;
  effort: string | undefined;
  turns: Json[] = [];
  /** Items injected into this thread since it was opened. */
  injected: string[] = [];
  active: { turn: Json; words: string[]; steered: Json[]; timer?: NodeJS.Timeout; request?: Json } | undefined;
  private readonly tell: Send;
  private readonly ask: Send;

  constructor(id: string, model: string, effort: string | undefined, tell: Send, ask: Send) {
    this.id = id;
    this.model = model;
    this.effort = effort;
    this.tell = tell;
    this.ask = ask;
  }

  get file(): string {
    return join(state, `${this.id}.json`);
  }

  save(): void {
    writeFileSync(this.file, JSON.stringify(this.turns));
  }

  private event(method: string, params: Json): void {
    this.tell({ method, params: { threadId: this.id, turnId: this.active?.turn.id, ...params } });
  }

  private item(item: Json, done = true): void {
    this.event('item/started', { item });
    if (done) this.complete(item);
  }

  private complete(item: Json): void {
    this.active!.turn.items.push(item);
    this.save();
    this.event('item/completed', { item });
  }

  start(params: Json): Json {
    if (params.effort) this.effort = String(params.effort);
    if (params.model) this.model = String(params.model);
    const turn: Json = { id: randomUUID(), status: 'inProgress', items: [], error: null };
    this.turns.push(turn);
    this.active = { turn, words: [], steered: [] };
    // The reply comes first.
    setImmediate(() => {
      this.event('turn/started', { turn: { ...turn, items: [] } });
      this.read(params);
    });
    return { turn: { ...turn, items: [] } };
  }

  private read(params: Json): void {
    const text = params.input[0].text as string;
    this.item({ type: 'userMessage', id: randomUUID(), clientId: params.clientUserMessageId ?? null, content: params.input });
    const words = text.split(' ');
    this.active!.words = words;
    const later = (ms: number, then: () => void) => void (this.active!.timer = setTimeout(then, ms));
    switch (words[0]) {
      case 'sleep':
      case 'lose':
        this.item({ type: 'commandExecution', id: 'cmd', processId: 'cmd', command: `/bin/sh -lc 'sleep ${words[1]}'`, commandActions: [{ type: 'unknown', command: `sleep ${words[1]}` }] }, false);
        return later(Number(words[1]), () => this.say(words[2]!));
      case 'both':
        for (const id of ['server', 'test']) {
          this.item({ type: 'commandExecution', id, processId: id, command: id, commandActions: [{ type: 'unknown', command: id }] }, false);
          if (id === 'server') this.event('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: 50 }, modelContextWindow: 1000 } });
        }
        return;
      case 'ask':
        return this.request('item/tool/requestUserInput', { itemId: 'q', questions: [{ id: 'color', question: 'Which color?', isOther: true, options: [{ label: 'red', description: '' }, { label: 'blue', description: '' }] }] });
      case 'allow':
        return this.request('item/commandExecution/requestApproval', { itemId: 'c', command: 'rm x', commandActions: [], reason: 'outside the sandbox' });
      case 'fail':
        return later(0, () => this.end('failed', { message: 'usage limit' }));
      case 'injected':
        return later(0, () => this.say(JSON.stringify(this.injected)));
      case 'settings':
        return later(0, () => this.say(JSON.stringify({ model: this.model, effort: this.effort ?? null })));
      default:
        return later(0, () => this.say(words[0] === 'reply' ? words[1]! : 'ok'));
    }
  }

  private request(method: string, params: Json): void {
    this.active!.request = { id: this.turns.length, method };
    this.ask({ id: this.turns.length, method, params: { threadId: this.id, turnId: this.active!.turn.id, ...params } });
  }

  answered(id: number, result: Json): void {
    if (this.active?.request?.id !== id) return;
    delete this.active.request;
    this.event('serverRequest/resolved', { requestId: id });
    this.say(result.decision ?? result.answers.color.answers.join());
  }

  private say(text: string): void {
    this.item({ type: 'agentMessage', id: randomUUID(), text });
    this.event('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: 50 }, modelContextWindow: 1000 } });
    const next = this.active!.words[0] !== 'lose' && this.active!.steered.shift();
    if (next) this.read(next);
    else this.end('completed');
  }

  end(status: string, error: Json | null = null): void {
    const { active } = this;
    if (!active) return;
    clearTimeout(active.timer);
    if (active.request) this.event('serverRequest/resolved', { requestId: active.request.id });
    Object.assign(active.turn, { status, error });
    this.save();
    this.event('turn/completed', { turn: active.turn });
    this.active = undefined;
  }

  compact(): void {
    const turn: Json = { id: randomUUID(), status: 'inProgress', items: [], error: null };
    this.turns.push(turn);
    this.active = { turn, words: [], steered: [] };
    this.event('turn/started', { turn });
    this.item({ type: 'contextCompaction', id: 'compact' });
    this.end('completed');
  }
}

const terminated = new Set<string>();
const threads = new Map<string, Thread>();
const clients = new Set<Send>();
const all: Send = (message) => clients.forEach((send) => send(message));

function open(id: string, params: Json, turns: Json[] = []): Json {
  const model = String(params.model ?? 'stand-in');
  const effort = params.config?.model_reasoning_effort as string | undefined;
  const thread = new Thread(id, model, effort, all, all);
  thread.turns = turns;
  threads.set(id, thread);
  return { thread: { id }, model };
}

function saved(id: string): Json[] {
  const file = join(state, `${id}.json`);
  if (!existsSync(file)) throw new Error(`no rollout found for thread id ${id}`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

function call(method: string, params: Json): Json {
  const thread = threads.get(params.threadId);
  switch (method) {
    case 'initialize': return {};
    case 'thread/backgroundTerminals/terminate': return { terminated: !terminated.has(params.processId) && !!terminated.add(params.processId) };
    case 'thread/start': return open(randomUUID(), params);
    case 'thread/resume': return thread ? { thread: { id: thread.id }, model: thread.model } : open(params.threadId, params, saved(params.threadId));
    case 'thread/fork': {
      const turns = saved(params.threadId);
      const last = params.lastTurnId ? turns.findIndex((t) => t.id === params.lastTurnId) + 1 : turns.length;
      return open(randomUUID(), params, turns.slice(0, last));
    }
    case 'thread/inject_items':
      thread!.injected.push(...params.items.map(({ role, content }: Json) => `${role}: ${content[0].text}`));
      return {};
    case 'thread/name/set': thread!.save(); return {};
    case 'thread/turns/list': return { data: saved(params.threadId).reverse() };
    case 'thread/compact/start': setImmediate(() => thread!.compact()); return {};
    case 'turn/start':
      if (!thread!.active) return thread!.start(params);
      thread!.active.steered.push(params);
      return { turn: thread!.active.turn };
    case 'turn/steer':
      if (thread!.active?.turn.id !== params.expectedTurnId) throw new Error('no active turn to steer');
      thread!.active!.steered.push(params);
      return { turnId: params.expectedTurnId };
    case 'turn/interrupt': thread!.end('interrupted'); return {};
    case 'account/rateLimits/read': return { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: null }, secondary: null } };
    case 'model/list': return { data: [{ model: 'stand-in', displayName: 'Stand-in', description: 'none', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'high' }] }] };
    default: throw new Error(`unknown method ${method}`);
  }
}

function receive(send: Send, message: string): void {
  const { id, method, params, result } = JSON.parse(message) as Json;
  if (method === undefined) return threads.forEach((t) => t.answered(id, result));
  if (id === undefined) return;
  try {
    send({ id, result: call(method, params) });
  } catch (error) {
    send({ id, error: { code: -32600, message: (error as Error).message } });
  }
}

const listen = args.indexOf('--listen');
const remote = args.indexOf('--remote');
if (remote >= 0) {
  const ws = new WebSocket(`ws+unix:${args[remote + 1]!.slice('unix://'.length)}:/`);
  const threadId = args.at(-1);
  ws.on('open', () => createInterface({ input: process.stdin }).on('line', (text) =>
    ws.send(JSON.stringify(text === '/compact' ? { id: 1, method: 'thread/compact/start', params: { threadId } } : { id: 1, method: 'turn/start', params: { threadId, clientUserMessageId: randomUUID(), input: [{ type: 'text', text }] } }))));
  ws.on('close', () => process.exit(1));
} else if (listen >= 0) {
  const http = createServer();
  const server = new WebSocketServer({ server: http }).on('connection', (ws) => {
    const send: Send = (message) => ws.send(JSON.stringify(message));
    clients.add(send);
    ws.on('message', (data) => {
      const { method, params } = JSON.parse(data.toString()) as Json;
      if (method === 'turn/start' && params.input[0].text === 'hang up') return server.clients.forEach((client) => client.terminate());
      receive(send, data.toString());
    });
    ws.on('close', () => clients.delete(send));
  });
  http.listen(args[listen + 1]!.slice('unix://'.length));
} else {
  const send: Send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  clients.add(send);
  createInterface({ input: process.stdin }).on('line', (line) => receive(send, line)).on('close', () => process.exit(0));
}
