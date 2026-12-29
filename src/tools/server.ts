// The MCP server that each agent's CLI starts. It offers the relay's tools and
// passes every call on to the relay (see calls.ts).
//
//   node server.ts <run directory> <tool set>
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { append, follow } from '../host/journal.ts';
import { callsFile, repliesFile } from './calls.ts';
import { MAIN_AGENT_ONLY, TOOL_SETS } from './index.ts';

const REPLY_MS = Number(process.env.RELAY_REPLY_MS ?? 120_000);
const [dir, set] = process.argv.slice(2) as [string, string];

interface SubagentMetaSpec {
  parentKey?: string;
  idKey?: string;
  rootKey?: string;
}

const SUBAGENT_REFUSAL =
  'Relay tools belong to the main agent of this thread, not to its native subagents. Put your answer in your final reply to the agent that started you instead.';

function parseEnvJson<T>(raw: string | undefined): T | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : undefined;
  } catch {
    return undefined;
  }
}

function isSubagentCall(meta: unknown, spec: SubagentMetaSpec | undefined): boolean {
  if (!spec || !meta || typeof meta !== 'object') return false;
  const record = meta as Record<string, unknown>;
  const str = (key: string | undefined) => (key && typeof record[key] === 'string' && record[key] ? (record[key] as string) : undefined);
  if (str(spec.parentKey)) return true;
  const id = str(spec.idKey);
  const root = str(spec.rootKey);
  return !!id && !!root && id !== root;
}

const toolMeta = parseEnvJson<Record<string, unknown>>(process.env.RELAY_TOOL_META);
const subagentMeta = parseEnvJson<SubagentMetaSpec>(process.env.RELAY_SUBAGENT_META);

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

const list = TOOL_SETS[set]!.map(({ name, description, properties, required = [] }) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  ...(toolMeta && { _meta: toolMeta }),
}));

async function handle(method: string, params: Record<string, any>): Promise<object> {
  switch (method) {
    case 'initialize': return { protocolVersion: params.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: set, version: '2.0.0' } };
    case 'server/discover':
    case 'ping': return {};
    case 'tools/list': return { tools: list };
    case 'tools/call': {
      if (MAIN_AGENT_ONLY.has(set) && isSubagentCall(params._meta, subagentMeta)) {
        return { content: [{ type: 'text', text: SUBAGENT_REFUSAL }], isError: true };
      }
      if (!TOOL_SETS[set]!.some((t) => t.name === params.name)) {
        return { content: [{ type: 'text', text: `Unknown tool ${params.name}.` }], isError: true };
      }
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
