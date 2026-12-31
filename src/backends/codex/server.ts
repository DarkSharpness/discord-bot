// Connections to `codex app-server`: to the agent's own, or to a short-lived one.
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { ConnectionLost, finish, overStdio, Rpc, type Handlers } from '../rpc.ts';

const RETRY_MS = 50;

async function initialized(rpc: Rpc, experimentalApi = false): Promise<Rpc> {
  await rpc.request('initialize', { clientInfo: { name: 'discord-agent-relay', title: null, version: '1' }, capabilities: experimentalApi ? { experimentalApi } : null });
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
    ws.on('close', () => rpc.fail(new ConnectionLost('The connection to codex app-server was closed.')));
    return initialized(rpc);
  }
}

/**
 * End commands that run in a thread. Only the experimental part of the protocol
 * can do this, so it gets a connection of its own: the other one stays as it is.
 * Returns those that could not be ended.
 */
export async function endCommands(socket: string, threadId: string, processIds: string[]): Promise<string[]> {
  const ws = new WebSocket(`ws+unix:${socket}:/`, { perMessageDeflate: false });
  const rpc = new Rpc((message) => ws.send(message));
  ws.on('message', (data) => rpc.receive(data.toString()));
  ws.on('error', () => {}); // told by 'close'
  ws.on('close', () => rpc.fail(new ConnectionLost('The connection to codex app-server was closed.')));
  try {
    await new Promise((resolve, reject) => ws.once('open', resolve).once('close', reject));
    await initialized(rpc, true);
    const ended = await Promise.all(processIds.map((processId) =>
      rpc.request('thread/backgroundTerminals/terminate', { threadId, processId }).then(({ terminated }) => terminated === true, () => false)));
    return processIds.filter((_, n) => !ended[n]);
  } catch {
    return processIds;
  } finally {
    ws.close();
  }
}

/** Run `use` with a server of its own that has ended afterwards: until then it holds the lock of the threads it opened. */
export async function withServer<T>(binary: string, cwd: string, handlers: Handlers, use: (rpc: Rpc) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const child = spawn(binary, ['app-server'], { cwd, stdio: ['pipe', 'pipe', 'ignore'], signal });
  try {
    return await use(await initialized(overStdio(child, handlers)));
  } finally {
    await finish(child);
  }
}
