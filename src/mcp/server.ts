// MCP server (stdio) started by each agent CLI. It gives the agent two tools,
// list_agents and send_message, and talks to the relay only through files:
//   RELAY_DIRECTORY  JSON written by the relay: the agents of this server
//   RELAY_OUTBOX     JSONL this server appends outgoing messages to
//   RELAY_AGENT_ID   the calling agent's id (to leave itself out)
// The relay delivers outgoing messages, so they survive a relay restart.
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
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

export interface OutboxEntry {
  id: string;
  to: string;
  toId: string;
  message: string;
  summary?: string;
  at: number;
}

const { RELAY_DIRECTORY = '', RELAY_OUTBOX = '', RELAY_AGENT_ID = '' } = process.env;

const TOOLS = [
  {
    name: 'list_agents',
    description: 'List the other agents you can message (same Discord server): name, kind, status and working directory.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'send_message',
    description:
      'Send a message to another agent. Delivery is asynchronous: it waits in their inbox until they finish their current turn, ' +
      'and this call returns at once. A reply, if they send one, arrives later as a new message from them. ' +
      'Write a self-contained message: they do not see your conversation. Same arguments as the native SendMessage.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Agent name, as list_agents shows it' },
        message: { type: 'string', description: 'The message' },
        summary: { type: 'string', description: 'A few words describing it (optional)' },
      },
      required: ['to', 'message'],
      additionalProperties: false,
    },
  },
];

function others(): DirectoryEntry[] {
  try {
    const agents = (JSON.parse(readFileSync(RELAY_DIRECTORY, 'utf8')).agents ?? []) as DirectoryEntry[];
    return agents.filter((a) => a.id !== RELAY_AGENT_ID);
  } catch {
    return [];
  }
}

function call(name: string, args: Record<string, unknown>): string {
  if (name === 'list_agents') {
    const agents = others();
    if (!agents.length) return 'No other agents in this server.';
    return agents.map((a) => `${a.name} · ${a.kind} · ${a.status}${a.queued ? ` (${a.queued} queued)` : ''} · ${a.cwd}`).join('\n');
  }
  if (name === 'send_message') {
    const to = String(args.to ?? '').replace(/^@/, '').trim();
    const message = String(args.message ?? '').trim();
    if (!message) throw new Error('message is empty');
    const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim() : undefined;
    const target = others().find((a) => a.name.toLowerCase() === to.toLowerCase());
    if (!target) throw new Error(`No agent named "${to}". Known: ${others().map((a) => a.name).join(', ') || '(none)'}`);
    const entry: OutboxEntry = { id: randomUUID(), to: target.name, toId: target.id, message, summary, at: Date.now() };
    appendFileSync(RELAY_OUTBOX, JSON.stringify(entry) + '\n', { mode: 0o600 });
    const when = target.status === 'idle' ? 'it will be delivered right away' : `${target.name} is ${target.status}; it is queued until they are free`;
    return `Sent to ${target.name}: ${when}. Any reply arrives later as a new message.`;
  }
  throw new Error(`Unknown tool ${name}`);
}

type Request = { jsonrpc: '2.0'; id?: number | string; method: string; params?: any };

function respond(id: Request['id'], body: { result: unknown } | { error: { code: number; message: string } }): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n');
}

function handle(req: Request): void {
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
      return respond(req.id, { result: { tools: TOOLS } });
    case 'tools/call':
      try {
        const text = call(req.params?.name, req.params?.arguments ?? {});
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
    try {
      handle(JSON.parse(line) as Request);
    } catch {
      respond(null as never, { error: { code: -32700, message: 'Parse error' } });
    }
  });
}
