// Built-in optional MCP server (stdio): read same-server public Discord agent
// sessions via the relay's file IPC (RELAY_OUTBOX + RELAY_REPLIES).
// Never holds a Discord token or reads other sessions directly; all guild and
// public-channel permission checks are enforced in the relay process.
// Self-gated by RELAY_READER_ENABLED=1 so global-config CLIs (agy) only expose
// these tools to sessions that opted in.
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import type { ControlEntry, ControlReply } from './server.ts';

const { RELAY_OUTBOX = '', RELAY_REPLIES = '', RELAY_READER_ENABLED = '' } = process.env;
const ENABLED = RELAY_READER_ENABLED === '1' && Boolean(RELAY_OUTBOX);
const REPLY_TIMEOUT_MS = 30_000;
export const MAX_READER_CHARS = 24_000;

export interface ReadableMessage {
  id: string;
  createdTimestamp: number;
  author: string;
  content: string;
  attachments?: string[];
}

/** Parse comma-separated MCP names from `/new mcps:` and validate against known config keys. */
export function parseMcpSelection(raw: string | undefined, known: readonly string[]): { selected: string[]; unknown: string[] } {
  if (!raw?.trim()) return { selected: [], unknown: [] };
  const knownLower = new Map(known.map((k) => [k.toLowerCase(), k]));
  const selected: string[] = [];
  const unknown: string[] = [];
  for (const part of raw.split(',')) {
    const cleaned = part.trim().replace(/\s+[—–-]\s.*$/, '').trim();
    if (!cleaned) continue;
    const hit = knownLower.get(cleaned.toLowerCase());
    if (hit) {
      if (!selected.includes(hit)) selected.push(hit);
    } else if (!unknown.includes(cleaned)) {
      unknown.push(cleaned);
    }
  }
  return { selected, unknown };
}

/** True for folded tool-activity stubs that carry no conversational content. */
function isActivityStub(content: string): boolean {
  return /^-#\s*(?:⏳|🛠️|🔧)/.test(content.trim());
}

/** Format chronological Discord messages within `maxChars`, dropping oldest if needed. */
export function formatReadableMessages(
  messages: readonly ReadableMessage[],
  maxChars = MAX_READER_CHARS,
): { body: string; shown: number; skipped: number; oldestId?: string } {
  const ordered = [...messages].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const lines: { id: string; text: string }[] = [];
  for (const m of ordered) {
    const content = m.content.trim();
    const files = m.attachments?.length ? ` [attachments: ${m.attachments.join(', ')}]` : '';
    if (!content && !files) continue;
    if (!files && isActivityStub(content)) continue;
    const ts = new Date(m.createdTimestamp).toISOString().slice(0, 16).replace('T', ' ');
    lines.push({ id: m.id, text: `[${m.id}] [${ts}Z] ${m.author}: ${content}${files}` });
  }
  if (!lines.length) return { body: '(no visible messages)', shown: 0, skipped: 0 };
  const kept: { id: string; text: string }[] = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const add = line.text.length + (kept.length ? 1 : 0);
    if (kept.length > 0 && total + add > maxChars) break;
    kept.push(line);
    total += add;
  }
  kept.reverse();
  const skipped = lines.length - kept.length;
  const body = kept.map((l) => l.text).join('\n').slice(0, maxChars);
  return { body, shown: kept.length, skipped, oldestId: kept[0]?.id };
}

export const READER_MCP_TOOLS = [
  {
    name: 'list_readable_sessions',
    description:
      'List same-server public Discord agent sessions you can read, with each session\'s name, id, kind, model, status, cwd, native session_id, and local transcript path (when available).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'read_session',
    description:
      'Read visible Discord thread messages from a same-server public agent session, along with metadata (native session_id, local transcript path, cwd, kind, model) so you can inspect the full local session log if needed.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Target agent name or UUID id, as list_readable_sessions shows it' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Number of recent Discord messages to fetch (default 20, max 50)' },
        before: { type: 'string', description: 'Optional Discord message ID cursor to page backwards into older messages' },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
];

async function control(entry: ControlEntry): Promise<string> {
  if (!ENABLED) throw new Error('discord-reader MCP is not enabled for this session.');
  appendFileSync(RELAY_OUTBOX, JSON.stringify(entry) + '\n', { mode: 0o600 });
  const file = join(RELAY_REPLIES, `${entry.id}.json`);
  for (const deadline = Date.now() + REPLY_TIMEOUT_MS; Date.now() < deadline; await sleep(200)) {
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
  throw new Error('The relay did not answer in time.');
}

async function call(name: string, args: Record<string, unknown>): Promise<string> {
  if (!ENABLED) throw new Error('discord-reader MCP is not enabled for this session.');
  if (name === 'list_readable_sessions') {
    return control({ type: 'list-readable', id: randomUUID(), at: Date.now() });
  }
  if (name === 'read_session') {
    const target = typeof args.target === 'string' ? args.target.replace(/^@/, '').trim() : '';
    if (!target) throw new Error('target is required');
    const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.trunc(args.limit) : undefined;
    const before = typeof args.before === 'string' && args.before.trim() ? args.before.trim() : undefined;
    return control({ type: 'read-session', id: randomUUID(), target, limit: rawLimit, before, at: Date.now() });
  }
  throw new Error(`Unknown tool ${name}`);
}

type Request = { jsonrpc: '2.0'; id?: number | string; method: string; params?: any };

function respond(id: Request['id'], body: { result: unknown } | { error: { code: number; message: string } }): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n');
}

async function handle(req: Request): Promise<void> {
  if (req.id === undefined) return;
  switch (req.method) {
    case 'initialize':
      return respond(req.id, {
        result: {
          protocolVersion: req.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'discord-reader', version: '1.0.0' },
        },
      });
    case 'ping':
      return respond(req.id, { result: {} });
    case 'tools/list':
      return respond(req.id, { result: { tools: ENABLED ? READER_MCP_TOOLS : [] } });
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
