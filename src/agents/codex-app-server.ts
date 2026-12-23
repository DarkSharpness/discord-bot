// Short-lived Codex app-server for thread/fork at a specific turn.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

type Json = Record<string, any>;

export interface AppServer {
  request<T = Json>(method: string, params: Json): Promise<T>;
}

/** Run `fn` against a fresh app-server, then shut it down (closing stdin) and wait for it to exit. */
export async function withAppServer<T>(binary: string, cwd: string, timeoutMs: number, fn: (server: AppServer) => Promise<T>): Promise<T> {
  const child = spawn(binary, ['app-server'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)));
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let failed: Error | null = null;
  const fail = (error: Error) => {
    failed ??= error;
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  };
  child.once('error', fail);
  child.once('exit', (code) => fail(new Error(`codex app-server exited (${code}): ${stderr.trim().slice(-500)}`)));
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message: Json;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    // Responses only; notifications (no id, or a method) are not needed here.
    if (typeof message.id !== 'number' || message.method) return;
    const p = pending.get(message.id);
    if (!p) return;
    pending.delete(message.id);
    if (message.error) p.reject(new Error(String(message.error.message ?? JSON.stringify(message.error))));
    else p.resolve(message.result);
  });

  let next = 1;
  const send = (o: Json) => child.stdin.write(`${JSON.stringify(o)}\n`);
  const server: AppServer = {
    request: (method, params) =>
      new Promise((resolve, reject) => {
        if (failed) return reject(failed);
        const id = next++;
        pending.set(id, { resolve, reject });
        send({ id, method, params });
      }),
  };
  const timer = setTimeout(() => {
    fail(new Error(`codex app-server timed out after ${Math.round(timeoutMs / 1000)}s`));
    child.kill('SIGTERM');
  }, timeoutMs);
  try {
    await server.request('initialize', { clientInfo: { name: 'discord-agent-relay', version: '1' } });
    send({ method: 'initialized' });
    return await fn(server);
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    // Wait for the server to exit before resuming the fork.
    const killer = setTimeout(() => child.kill('SIGTERM'), 5000);
    await exited;
    clearTimeout(killer);
  }
}
