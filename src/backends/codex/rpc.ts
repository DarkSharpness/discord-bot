// JSON-RPC with `codex app-server`, over its Unix socket or its stdio.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { WebSocket } from 'ws';
import type { Json } from '../journal-session.ts';

export interface Handlers {
  onNotification?(method: string, params: Json): void;
  /** The server asks something; answer with `reply`. */
  onRequest?(id: string | number, method: string, params: Json): void;
}

export class Rpc {
  private readonly write: (message: string) => void;
  private readonly handlers: Handlers;
  private readonly waiting = new Map<number, { resolve(result: any): void; reject(error: Error): void }>();
  private last = 0;
  private broken: Error | undefined;

  constructor(write: (message: string) => void, handlers: Handlers = {}) {
    this.write = write;
    this.handlers = handlers;
  }

  async initialize(): Promise<void> {
    await this.request('initialize', { clientInfo: { name: 'discord-agent-relay', title: null, version: '1' }, capabilities: null });
    this.send({ method: 'initialized' });
  }

  request(method: string, params: Json): Promise<Json> {
    return new Promise((resolve, reject) => {
      if (this.broken) return reject(this.broken);
      const id = ++this.last;
      this.waiting.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  reply(id: string | number, result: Json): void {
    this.send({ id, result });
  }

  receive(message: string): void {
    const { id, method, params, result, error } = JSON.parse(message) as Json;
    if (method !== undefined) {
      if (id === undefined) this.handlers.onNotification?.(method, params ?? {});
      else this.handlers.onRequest?.(id, method, params ?? {});
      return;
    }
    const waiting = this.waiting.get(id);
    this.waiting.delete(id);
    if (error) waiting?.reject(new Error(error.message ?? JSON.stringify(error)));
    else waiting?.resolve(result ?? {});
  }

  /** The connection is gone. */
  fail(error: Error): void {
    this.broken ??= error;
    for (const { reject } of this.waiting.values()) reject(this.broken);
    this.waiting.clear();
  }

  private send(message: Json): void {
    this.write(JSON.stringify(message));
  }
}

const RETRY_MS = 50;

/** Connect to a server that is starting: it is ready when it accepts the connection. */
export async function connect(socket: string, handlers: Handlers): Promise<Rpc> {
  for (;;) {
    const ws = new WebSocket(`ws+unix:${socket}:/`, { perMessageDeflate: false });
    const open = await new Promise<boolean>((resolve) => ws.once('open', () => resolve(true)).once('error', () => resolve(false)));
    if (!open) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      continue;
    }
    const rpc = new Rpc((message) => ws.send(message), handlers);
    ws.on('message', (data) => rpc.receive(data.toString()));
    ws.on('error', () => {});
    ws.on('close', () => rpc.fail(new Error('The connection to codex app-server was closed.')));
    await rpc.initialize();
    return rpc;
  }
}

/** Run `use` with a server of its own that ends afterwards. */
export async function withServer<T>(binary: string, cwd: string, handlers: Handlers, use: (rpc: Rpc) => Promise<T>): Promise<T> {
  const child = spawn(binary, ['app-server'], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  const rpc = new Rpc((message) => child.stdin.write(`${message}\n`), handlers);
  const gone = new Promise<void>((resolve) => child.once('close', () => resolve()));
  child.once('error', (error) => rpc.fail(error));
  child.once('exit', (code) => rpc.fail(new Error(`codex app-server ended (${code}).`)));
  child.stdin.on('error', () => {}); // told by 'exit'
  createInterface({ input: child.stdout }).on('line', (line) => rpc.receive(line));
  try {
    await rpc.initialize();
    return await use(rpc);
  } finally {
    child.stdin.end();
    // It holds the lock of the threads it opened until it has ended.
    await gone;
  }
}
