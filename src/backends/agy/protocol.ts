// What the messages of `agy acp` mean to the relay.
import type { Answer, Outcome, Request, Step } from '../../core/backend.ts';
import type { Json } from '../journal-session.ts';
import { stepOf } from '../steps.ts';

export const ACP = ['acp', '--process-per-session'];
export const INITIALIZE = { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } };

/** The main arguments of Agy's own tools, by the names that steps.ts knows. */
const ARGUMENTS: [string, string][] = [
  ['CommandLine', 'command'],
  ['AbsolutePath', 'path'], ['TargetFile', 'path'], ['FilePath', 'path'], ['SearchPath', 'path'], ['DirectoryPath', 'path'],
  ['Pattern', 'pattern'], ['Url', 'url'], ['Query', 'query'],
  ['Role', 'prompt'], ['Prompt', 'prompt'], ['Message', 'prompt'],
];

/** Recognise an MCP tool call in either lazy (`call_mcp_tool`) or eager (`mcp_<server>_<tool>`) form. */
export function mcpToolOf(name: string | undefined, args: Json | undefined, servers: readonly string[] = []): { server: string; tool: string; args: unknown } | undefined {
  if (name === 'call_mcp_tool' && typeof args?.ServerName === 'string' && typeof args?.ToolName === 'string') {
    return { server: args.ServerName, tool: args.ToolName, args: args.Arguments };
  }
  if (!name?.startsWith('mcp_')) return undefined;
  // Longest configured server name first so e.g. `relay_extra` wins over `relay`.
  for (const server of [...servers].sort((a, b) => b.length - a.length)) {
    const prefix = `mcp_${server}_`;
    if (name.startsWith(prefix) && name.length > prefix.length) return { server, tool: name.slice(prefix.length), args };
  }
  return undefined;
}

export function stepFrom({ name, args = {} }: Json, cwd: string, servers: readonly string[] = [], max?: number): Step {
  const mcp = mcpToolOf(name, args, servers);
  if (mcp) return stepOf(`${mcp.server}.${mcp.tool}`, mcp.args, cwd, max);
  const known: Json = { ...args };
  for (const [theirs, ours] of ARGUMENTS) if (typeof args[theirs] === 'string') known[ours] ??= args[theirs];
  return stepOf(name, { ...known, description: args.toolSummary }, cwd, max);
}

/** A plan or another document that the agent wrote for the user to read. */
export function documentFrom({ args }: Json): string | undefined {
  return args?.ArtifactMetadata?.UserFacing && typeof args.Content === 'string' ? args.Content : undefined;
}

const OTHER = '_other';

/** A request the relay can show and answer. */
export function requestFrom(id: string, method: string, params: Json, cwd: string, servers: readonly string[] = []): Request | undefined {
  if (method === 'session/request_permission') {
    const { summary, detail } = stepFrom(params.toolCall, cwd, servers, Infinity);
    return { id, type: 'approval', title: summary, ...(detail && { detail }), choices: (params.options as Json[]).map((o) => ({ id: o.optionId, label: o.name })) };
  }
  if (method !== 'elicitation/create' || params.mode !== 'form') return undefined;
  const fields = params.requestedSchema.properties as Json;
  return { id, type: 'question', questions: Object.entries(fields).filter(([name]) => !name.endsWith(OTHER)).map(([name, field]) => {
    const options = (field.oneOf ?? field.items?.anyOf ?? []) as Json[];
    return {
      id: name, text: field.title ?? name, multiple: field.type === 'array', freeText: !options.length || name + OTHER in fields,
      options: options.map((o) => ({ id: o.const, label: o.title })),
    };
  }) };
}

export function replyFrom(method: string, params: Json, answer: Answer | undefined): Json {
  if (method === 'session/request_permission') {
    return { outcome: answer?.type === 'choice' ? { outcome: 'selected', optionId: answer.choice } : { outcome: 'cancelled' } };
  }
  if (answer?.type !== 'answers') return { action: 'decline' };
  const fields = params.requestedSchema?.properties as Json;
  const content: Json = {};
  for (const [name, { options, text }] of Object.entries(answer.answers)) {
    if (fields[name]?.type === 'array') content[name] = options;
    else if (options.length) content[name] = options[0];
    if (text) content[name + OTHER in fields ? name + OTHER : name] = text;
  }
  return { action: 'accept', content };
}

export function outcomeOf(stopReason: string): Outcome {
  return stopReason === 'end_turn' ? 'answered' : stopReason === 'cancelled' ? 'interrupted' : 'error';
}

const AGY_EFFORT_SUFFIX = /-(none|low|medium|high|xhigh|max)$/;

/** Parse `AGY_CLI_AUTO_COMPACT_OVERRIDE` (`700000`, `800K`, `0.5M`, `80%`) the way Agy CLI 1.5.15+ does. */
function parseAutoCompactOverride(raw: string | undefined, rawSize: number): number | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const pct = /^(\d+(?:\.\d+)?)%$/.exec(value);
  let tokens: number;
  if (pct) {
    tokens = Math.round(rawSize * (Number(pct[1]) / 100));
  } else {
    const num = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(value);
    if (!num) return undefined;
    const unit = num[2]?.toLowerCase();
    tokens = Math.round(Number(num[1]) * (unit === 'm' ? 1e6 : unit === 'k' ? 1e3 : 1));
  }
  return tokens > 0 && tokens <= rawSize ? tokens : undefined;
}

/**
 * Agy ACP's `usage_update.size` reports the raw model window (1,048,576) rather than its auto-compaction
 * ceiling. Match Agy CLI's `/context` ceiling: `AGY_CLI_AUTO_COMPACT_OVERRIDE` if valid, otherwise the
 * model family's server default (512k for Gemini 4 / Helium / Orchestrator, 128k for Gemini 3.x).
 */
export function autoCompactLimit(model: string | undefined, rawSize: number, override = process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE): number {
  if (rawSize <= 0) return rawSize;
  const overridden = parseAutoCompactOverride(override, rawSize);
  if (overridden) return overridden;
  const base = model?.trim().toLowerCase().replace(AGY_EFFORT_SUFFIX, '');
  if (!base) return rawSize;
  if (base.startsWith('gemini-4-') || base === 'gemini-helium' || base === 'gemini-pro-orchestrator') {
    return Math.min(512_000, rawSize);
  }
  if (base.startsWith('gemini-3.')) {
    return Math.min(128_000, rawSize);
  }
  return rawSize;
}
