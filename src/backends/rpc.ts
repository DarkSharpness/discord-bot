// JSON-RPC with a CLI that offers a protocol of its own.
import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Json } from './journal-session.ts';

export interface Handlers {
  onNotification?(method: string, params: Json): void;
  /** The server asks something; answer with `reply`. */
  onRequest?(id: string | number, method: string, params: Json): void;
  onLost?(): void;
}

/** The CLI can no longer be reached. That is no answer: it may have read what it was sent. */
export class ConnectionLost extends Error {}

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

  request(method: string, params: Json): Promise<Json> {
    return new Promise((resolve, reject) => {
      if (this.broken) return reject(this.broken);
      const id = ++this.last;
      this.waiting.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: Json = {}): void {
    this.send({ method, params });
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
    this.handlers.onLost?.();
  }

  private send(message: Json): void {
    this.write(JSON.stringify({ jsonrpc: '2.0', ...message }));
  }
}

/** Speak with a child over its stdin and stdout, one message per line. */
export function overStdio(child: ChildProcess, handlers: Handlers): Rpc {
  const rpc = new Rpc((message) => child.stdin!.write(`${message}\n`), handlers);
  child.stdin!.on('error', () => {}); // told by 'exit'
  child.once('error', (error) => rpc.fail(error));
  child.once('exit', (code) => rpc.fail(new Error(`${child.spawnfile} ended (${code}).`)));
  createInterface({ input: child.stdout! }).on('line', (line) => rpc.receive(line));
  return rpc;
}

/** Use a child for something short: it is told to end afterwards, and has ended when this resolves. */
export async function finish(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise<void>((resolve) => child.once('close', () => resolve()));
  child.stdin!.end();
  await gone;
}
