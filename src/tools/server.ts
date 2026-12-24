// The MCP server that each agent's CLI starts. It offers the relay's tools and
// passes every call on to the relay (see calls.ts).
//
//   node server.ts <run directory> <tool set>
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { append, follow } from '../host/journal.ts';
import { callsFile, repliesFile } from './calls.ts';
import { TOOL_SETS } from './index.ts';

const REPLY_MS = Number(process.env.RELAY_REPLY_MS ?? 120_000);
const [dir, set] = process.argv.slice(2) as [string, string];

const waiting = new Map<string, (reply: { ok: boolean; text: string }) => void>();

async function receive(): Promise<void> {
  for await (const { record } of follow(repliesFile(dir), 0, new AbortController().signal)) {
    waiting.get(String(record.id))?.({ ok: record.ok === true, text: String(record.text) });
  }
}

function call(tool: string, args: unknown): Promise<{ ok: boolean; text: string }> {
  const id = randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => settle({
      ok: false,
      text: 'The relay did not answer in time, so it is not known whether this happened. It may still happen. Check with list_agents, or ask the user to look at the Discord thread, before you try again.',
    }), REPLY_MS);
    const settle = (reply: { ok: boolean; text: string }) => {
      clearTimeout(timer);
      waiting.delete(id);
      resolve(reply);
    };
    waiting.set(id, settle);
    append(callsFile(dir), { id, tool, args });
  });
}

const list = TOOL_SETS[set]!.map(({ name, description, properties, required = [] }) => ({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } }));

async function handle(method: string, params: Record<string, any>): Promise<object> {
  switch (method) {
    case 'initialize': return { protocolVersion: params.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: set, version: '2.0.0' } };
    case 'ping': return {};
    case 'tools/list': return { tools: list };
    case 'tools/call': {
      const { ok, text } = await call(params.name, params.arguments ?? {});
      return { content: [{ type: 'text', text }], ...(!ok && { isError: true }) };
    }
    default: throw new Error(`Method not found: ${method}`);
  }
}

void receive();
createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  const { id, method, params = {} } = JSON.parse(line);
  if (id === undefined) return; // a notification
  const send = (body: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
  await handle(method, params).then((result) => send({ result }), (error: Error) => send({ error: { code: -32601, message: error.message } }));
}).on('close', () => process.exit(0));
