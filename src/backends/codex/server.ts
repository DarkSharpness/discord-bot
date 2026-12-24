// Connections to `codex app-server`: to the agent's own, or to a short-lived one.
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { finish, overStdio, Rpc, type Handlers } from '../rpc.ts';

const RETRY_MS = 50;

async function initialized(rpc: Rpc): Promise<Rpc> {
  await rpc.request('initialize', { clientInfo: { name: 'discord-agent-relay', title: null, version: '1' }, capabilities: null });
  rpc.notify('initialized');
  return rpc;
}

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
    return initialized(rpc);
  }
}

/** Run `use` with a server of its own that has ended afterwards: until then it holds the lock of the threads it opened. */
export async function withServer<T>(binary: string, cwd: string, handlers: Handlers, use: (rpc: Rpc) => Promise<T>): Promise<T> {
  const child = spawn(binary, ['app-server'], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    return await use(await initialized(overStdio(child, handlers)));
  } finally {
    await finish(child);
  }
}
