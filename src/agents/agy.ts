// Antigravity CLI (`agy`), tested with agy 1.5.32.
//
// agy takes no per-session hooks or MCP servers, so the relay registers both
// once, globally (~/.gemini/config/hooks.json and mcp_config.json, entries
// named "discord-relay"), and each agent finds its own files through the
// environment of its tmux session, which agy passes on to hooks and MCP
// servers. Outside the relay (no RELAY_* variables) the hook exits at once
// without reading anything, and the MCP server offers no tools.
//
// - Hooks: PreInvocation with invocationNum 0 starts a turn, Stop with
//   fullyIdle ends it; both carry the conversation id and transcript path.
// - Transcript: brain/<conversation>/.system_generated/logs/transcript_full.jsonl,
//   one step per line (USER_INPUT, PLANNER_RESPONSE with text and tool calls,
//   GENERIC tool results).
// - Permissions: run with --dangerously-skip-permissions (mode "bypass"); the
//   other modes are agy's own (--mode auto | accept-edits | plan).
// - The workspace is trusted for the session only (--settings, never saved),
//   so no trust dialog blocks the start. Messages typed while it works wait
//   for the turn to end (agy's "queue"); "send-immediately" would interrupt.

import { execFile } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentAdapter, ContextRequest, HookSignal, LaunchRequest, LaunchSpec, ModelChoice, TranscriptItem } from './types.ts';
import { readTail } from './codex.ts';

type Json = Record<string, any>;

const RELAY = 'discord-relay';
const geminiConfig = () => join(homedir(), '.gemini', 'config');
const agyHome = () => join(homedir(), '.gemini', 'antigravity-cli');

/** The transcript of conversation `id`. */
export const transcriptOf = (id: string) => join(agyHome(), 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');

/** Read a JSON file (missing or empty: {}), change it, write it back atomically if it changed. */
function updateJson(file: string, change: (o: Json) => void): void {
  let before = '';
  try {
    before = readFileSync(file, 'utf8');
  } catch {}
  const o: Json = before.trim() ? JSON.parse(before) : {};
  change(o);
  const after = `${JSON.stringify(o, null, 2)}\n`;
  if (after === before) return;
  mkdirSync(geminiConfig(), { recursive: true });
  writeFileSync(`${file}.relay-tmp`, after, { mode: 0o600 });
  renameSync(`${file}.relay-tmp`, file);
}

const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Register the relay's hooks and MCP server with agy, once, globally (kept
 * current on every launch, e.g. when node moves). Every other entry is left
 * as it is.
 */
export function registerGlobally(hook: string[], mcp: { command: string; args: string[] }): void {
  // A plain `sh -c`: for agy sessions not run by the relay, it ends before node starts or stdin is read.
  const command = `[ -z "$RELAY_HOOK_EVENTS" ] || exec ${hook.map(sh).join(' ')} "$RELAY_HOOK_EVENTS"`;
  const handler = [{ type: 'command', command, timeout: 10 }];
  updateJson(join(geminiConfig(), 'hooks.json'), (o) => {
    o[RELAY] = { SessionStart: handler, PreInvocation: handler, Stop: handler };
  });
  updateJson(join(geminiConfig(), 'mcp_config.json'), (o) => {
    o.mcpServers ??= {};
    o.mcpServers[RELAY] = { command: mcp.command, args: mcp.args, disabled: false };
  });
}

/** "<USER_REQUEST>\ntext\n</USER_REQUEST>\n<ADDITIONAL_METADATA>…" → "text". */
function userRequest(content: string): string {
  const m = content.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/);
  return (m ? m[1]! : content).trim();
}

/** The main argument of an agy tool call, for activity lines. */
function toolArg(args: Json): string | undefined {
  for (const key of ['CommandLine', 'AbsolutePath', 'TargetFile', 'FilePath', 'Path', 'SearchPath', 'DirectoryPath', 'Query', 'SearchQuery', 'Url', 'Pattern', 'Message', 'Prompt', 'command', 'path', 'file_path', 'query', 'url', 'message', 'task', 'name']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key];
  }
  const first = Object.entries(args).find(([k, v]) => k !== 'toolSummary' && typeof v === 'string' && v.trim());
  return first?.[1] as string | undefined;
}

/**
 * agy calls MCP tools through `call_mcp_tool {ServerName, ToolName, Arguments}`:
 * name them as Claude does (`mcp__server__tool`), the relay's own as `mcp__relay__…`.
 */
function mcpCall(call: Json): Json {
  const a = call.args;
  if (call.name !== 'call_mcp_tool' || typeof a?.ToolName !== 'string') return call;
  const server = a.ServerName === RELAY ? 'relay' : String(a.ServerName ?? 'mcp');
  return { name: `mcp__${server}__${a.ToolName}`, args: a.Arguments && typeof a.Arguments === 'object' ? a.Arguments : {} };
}

const clip = (s: string, n = 120) => {
  const line = s.split('\n').find((l) => l.trim())?.trim() ?? '';
  return line.length > n || s.trim().includes('\n') ? `${line.slice(0, n - 1)}…` : line;
};

let modelCache: { at: number; models: ModelChoice[] } | undefined;

export const agy: AgentAdapter = {
  kind: 'agy',
  modes: ['bypass', 'auto', 'accept-edits', 'plan'],
  systemPrompt: false,
  attentionHook: false,
  noFork: true,

  launch({ record, resume, fork, hookArgv, events, mcp, stateDir }: LaunchRequest): LaunchSpec {
    if (fork) throw new Error('agy agents cannot be forked yet.');
    registerGlobally(hookArgv, mcp);
    const argv: string[] = [];
    if (resume) argv.push('--conversation', resume);
    if (record.mode && record.mode !== 'bypass') argv.push('--mode', record.mode);
    else argv.push('--dangerously-skip-permissions');
    if (record.model) argv.push('--model', record.model);
    argv.push('--settings', JSON.stringify({ trustedWorkspaces: [record.cwd], queuedMessages: 'queue' }));
    return {
      argv,
      sessionId: resume,
      transcript: resume ? transcriptOf(resume) : undefined,
      // Read by the global hook and MCP entries (agy passes its environment on).
      env: { RELAY_HOOK_EVENTS: events, ...mcp.env, RELAY_STATE: stateDir },
    };
  },

  parseHook(payload): HookSignal[] | null {
    const p = payload as Json;
    const signals: HookSignal[] = [];
    if (typeof p?.conversationId === 'string' && typeof p.transcriptPath === 'string') {
      signals.push({ type: 'session', sessionId: p.conversationId, transcript: p.transcriptPath, source: 'startup' });
    }
    if (p?.hookEventName === 'PreInvocation' && p.invocationNum === 0) signals.push({ type: 'turn-start' });
    if (p?.hookEventName === 'Stop' && p.fullyIdle !== false) signals.push({ type: 'turn-end' });
    return signals.length ? signals : null;
  },

  parseTranscript(record): TranscriptItem[] {
    const o = record as Json;
    if (!o || o.status !== 'DONE') return [];
    if (o.type === 'USER_INPUT' && typeof o.content === 'string') {
      const text = userRequest(o.content);
      return text ? [{ type: 'prompt', text }] : [];
    }
    if (o.type !== 'PLANNER_RESPONSE') return [];
    const items: TranscriptItem[] = [];
    if (typeof o.content === 'string' && o.content.trim()) items.push({ type: 'text', text: o.content.trim() });
    for (const raw of (o.tool_calls ?? []) as Json[]) {
      const call = mcpCall(raw);
      const args: Json = call.args && typeof call.args === 'object' ? call.args : {};
      const arg = toolArg(args);
      const description = typeof args.toolSummary === 'string' ? args.toolSummary.trim() : '';
      items.push({
        type: 'tool',
        summary: arg ? `${call.name} · ${clip(arg)}` : String(call.name),
        detail: arg?.trim().slice(0, 1500),
        ...(description && { description }),
      });
    }
    return items;
  },

  async models(): Promise<ModelChoice[]> {
    if (modelCache && Date.now() - modelCache.at < 3_600_000) return modelCache.models;
    const { stdout } = await promisify(execFile)('agy', ['models'], { timeout: 30_000 }).catch(() => ({ stdout: '' }));
    const models = stdout
      .split('\n')
      .map((l) => l.split('\t'))
      .filter((p) => p.length >= 2 && /^[\w.-]+$/.test(p[0]!))
      .map(([value, label]) => ({ value: value!, label: `${label} — ${value}` }));
    if (models.length) modelCache = { at: Date.now(), models };
    return models;
  },

  /** Context in use, from the latest model step (agy does not say how large the window is). */
  async context({ transcript }: ContextRequest): Promise<string> {
    if (!transcript) throw new Error('The session has no transcript yet: send it a message first.');
    let last: Json | undefined;
    for (const line of (await readTail(transcript, 4 << 20)).split('\n').reverse()) {
      try {
        const o = JSON.parse(line);
        if (o.type === 'PLANNER_RESPONSE' && Number.isFinite(o.input_tokens)) {
          last = o;
          break;
        }
      } catch {}
    }
    if (!last) throw new Error('agy has not reported token usage for this session yet.');
    const used = Number(last.input_tokens) + Number(last.cache_read_tokens ?? 0) + Number(last.output_tokens ?? 0);
    return [
      '## Context Usage',
      '',
      `**Model:** ${last.model ?? 'agy'}`,
      `**Tokens in context:** ${used.toLocaleString('en-US')} (${Number(last.cache_read_tokens ?? 0).toLocaleString('en-US')} from cache)`,
      '',
      '-# agy does not report the size of its context window.',
    ].join('\n');
  },
};
