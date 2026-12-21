// MCP server (stdio) started by each agent CLI. It gives the agent the relay
// tools and talks to the relay only through files:
//   RELAY_DIRECTORY  JSON written by the relay: the agents of this server
//   RELAY_OUTBOX     JSONL this server appends requests to (messages, spawn, stop)
//   RELAY_REPLIES    directory where the relay answers spawn/stop requests (<id>.json)
//   RELAY_AGENT_ID   the calling agent's id (to leave itself out)
// The relay delivers outgoing messages, so they survive a relay restart.
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createInterface } from 'node:readline';

export interface DirectoryEntry {
  id: string;
  name: string;
  /** Claude session id, for the native SendMessage guard. */
  sessionId?: string;
  kind: string;
  cwd: string;
  status: 'idle' | 'working' | 'stopped';
  queued: number;
}

/** A send_message (written without `type` by older versions). */
export interface OutboxEntry {
  type?: 'message';
  id: string;
  to: string;
  toId: string;
  message: string;
  summary?: string;
  at: number;
}

/** spawn_agent / stop_agent: the relay acts, then answers in RELAY_REPLIES/<id>.json. */
export type ControlEntry =
  | { type: 'spawn'; id: string; name: string; dir: string; task: string; agent?: string; model?: string; at: number }
  | { type: 'stop'; id: string; target?: string; at: number };

export interface ControlReply {
  ok: boolean;
  text: string;
}

const { RELAY_DIRECTORY = '', RELAY_OUTBOX = '', RELAY_REPLIES = '', RELAY_AGENT_ID = '' } = process.env;
const REPLY_TIMEOUT_MS = 120_000;

const TOOLS = [
  {
    name: 'list_agents',
    description: 'Show your own current name & id, and list the other agents you can message (same Discord server, plus any cross-server agents allowed by the owner): name, id, kind, status and working directory.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'send_message',
    description:
      'Send a message to another agent. Delivery is asynchronous: it is typed into their session right away, and a busy agent ' +
      'reads it at its next step; this call returns at once. A reply, if they send one, arrives later as a new message from them. ' +
      'Write a self-contained message: they do not see your conversation. Same arguments as the native SendMessage.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Target agent name or UUID id, as list_agents shows it' },
        message: { type: 'string', description: 'The message' },
        summary: { type: 'string', description: 'A few words describing it (optional)' },
      },
      required: ['to', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'spawn_agent',
    description:
      'Start a new peer agent with its own Discord thread, which the user can follow and talk to; it keeps running until stopped. ' +
      'Only call this when the user explicitly asked for a new agent in this turn (the relay refuses it otherwise). ' +
      'For helpers you direct yourself, use your own subagents instead. ' +
      'The task becomes its first message, from you; it can answer with send_message.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Unique name: letters, digits, - and _ (max 32)' },
        dir: { type: 'string', description: 'Absolute working directory (created if under the workspace root)' },
        task: { type: 'string', description: 'Self-contained first message: what it should do' },
        agent: { type: 'string', enum: ['claude', 'codex', 'agy'], description: 'Which CLI to run (optional; defaults to your own kind)' },
        model: { type: 'string', description: 'Model (optional)' },
      },
      required: ['name', 'dir', 'task'],
      additionalProperties: false,
    },
  },
  {
    name: 'stop_agent',
    description:
      'Stop an agent process; its thread and conversation stay and a human can /restart it. ' +
      'Without `name`, stops you once this turn ends (when your work is finished). With `name`, stops an agent you spawned.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'An agent you spawned (omit to stop yourself)' } },
      additionalProperties: false,
    },
  },
];

function allEntries(): DirectoryEntry[] {
  try {
    const dir = JSON.parse(readFileSync(RELAY_DIRECTORY, 'utf8')) as { agents?: DirectoryEntry[]; remoteAgents?: DirectoryEntry[] };
    return [...(dir.agents ?? []), ...(dir.remoteAgents ?? [])];
  } catch {
    return [];
  }
}

function selfEntry(): DirectoryEntry | undefined {
  return allEntries().find((a) => a.id === RELAY_AGENT_ID);
}

function others(): DirectoryEntry[] {
  return allEntries().filter((a) => a.id !== RELAY_AGENT_ID);
}

/** Append a spawn/stop request and wait for the relay's answer. */
async function control(entry: ControlEntry): Promise<string> {
  appendFileSync(RELAY_OUTBOX, JSON.stringify(entry) + '\n', { mode: 0o600 });
  const file = join(RELAY_REPLIES, `${entry.id}.json`);
  for (const deadline = Date.now() + REPLY_TIMEOUT_MS; Date.now() < deadline; await sleep(300)) {
    let reply: ControlReply;
    try {
      reply = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    rmSync(file, { force: true });
    if (!reply.ok) throw new Error(reply.text);
    return reply.text;
  }
  throw new Error('The relay did not answer in time; check the Discord thread before retrying.');
}

async function call(name: string, args: Record<string, unknown>): Promise<string> {
  if (name === 'spawn_agent') {
    const str = (k: string) => (typeof args[k] === 'string' ? (args[k] as string).trim() : '');
    if (!str('name') || !str('dir') || !str('task')) throw new Error('name, dir and task are required');
    return control({
      type: 'spawn',
      id: randomUUID(),
      name: str('name'),
      dir: str('dir'),
      task: str('task'),
      agent: str('agent') || undefined,
      model: str('model') || undefined,
      at: Date.now(),
    });
  }
  if (name === 'stop_agent') {
    const target = typeof args.name === 'string' && args.name.trim() ? args.name.replace(/^@/, '').trim() : undefined;
    return control({ type: 'stop', id: randomUUID(), target, at: Date.now() });
  }
  if (name === 'list_agents') {
    const me = selfEntry();
    const selfLine = me ? `You are: ${me.name} [id: ${me.id}] (${me.kind} · ${me.cwd})` : RELAY_AGENT_ID ? `You are: [id: ${RELAY_AGENT_ID}]` : '';
    const agents = others();
    const body = agents.length
      ? agents.map((a) => `${a.name} [id: ${a.id}] · ${a.kind} · ${a.status}${a.queued ? ` (${a.queued} queued)` : ''} · ${a.cwd}`).join('\n')
      : 'No other agents in this server.';
    return selfLine ? `${selfLine}\n\nOther agents:\n${body}` : body;
  }
  if (name === 'send_message') {
    const to = String(args.to ?? '').replace(/^@/, '').trim();
    const message = String(args.message ?? '').trim();
    if (!message) throw new Error('message is empty');
    const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim() : undefined;
    const me = selfEntry();
    if (to.toLowerCase() === RELAY_AGENT_ID.toLowerCase() || (me && to.toLowerCase() === me.name.toLowerCase())) {
      throw new Error(`Cannot send_message to yourself (${me ? `"${me.name}", id ${me.id}` : RELAY_AGENT_ID}).`);
    }
    const target = others().find((a) => a.id.toLowerCase() === to.toLowerCase() || a.name.toLowerCase() === to.toLowerCase());
    if (!target) throw new Error(`No agent named or with id "${to}". Known: ${others().map((a) => `${a.name} [${a.id}]`).join(', ') || '(none)'}`);
    const entry: OutboxEntry = { id: randomUUID(), to: target.name, toId: target.id, message, summary, at: Date.now() };
    appendFileSync(RELAY_OUTBOX, JSON.stringify(entry) + '\n', { mode: 0o600 });
    const when = target.status === 'idle' ? 'it will be delivered right away' : `${target.name} is ${target.status}; it is queued until they are free`;
    return `Sent to ${target.name} [${target.id}]: ${when}. Any reply arrives later as a new message.`;
  }
  throw new Error(`Unknown tool ${name}`);
}

type Request = { jsonrpc: '2.0'; id?: number | string; method: string; params?: any };

function respond(id: Request['id'], body: { result: unknown } | { error: { code: number; message: string } }): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n');
}

async function handle(req: Request): Promise<void> {
  if (req.id === undefined) return; // notification
  switch (req.method) {
    case 'initialize':
      return respond(req.id, {
        result: {
          protocolVersion: req.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'relay', version: '1.0.0' },
        },
      });
    case 'ping':
      return respond(req.id, { result: {} });
    case 'tools/list':
      // Registered globally for agy: in a session the relay did not start, there is nothing to offer.
      return respond(req.id, { result: { tools: RELAY_OUTBOX ? TOOLS : [] } });
    case 'tools/call':
      try {
        const text = await call(req.params?.name, req.params?.arguments ?? {});
        return respond(req.id, { result: { content: [{ type: 'text', text }] } });
      } catch (error) {
        return respond(req.id, { result: { content: [{ type: 'text', text: (error as Error).message }], isError: true } });
      }
    default:
      return respond(req.id, { error: { code: -32601, message: `Method not found: ${req.method}` } });
  }
}

if (import.meta.main) {
  createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) return;
    let req: Request;
    try {
      req = JSON.parse(line) as Request;
    } catch {
      return respond(null as never, { error: { code: -32700, message: 'Parse error' } });
    }
    void handle(req);
  });
}
