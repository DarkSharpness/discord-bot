// Antigravity CLI (`agy`), tested with agy 1.5.32.
//
// agy takes no per-session hooks or MCP servers, so the relay registers both
// once, globally (~/.gemini/config/hooks.json and mcp_config.json, entries
// named "discord-relay"), and each agent finds its own files through the
// environment of its tmux session, which agy passes on to hooks and MCP
// servers. Outside the relay (no RELAY_* variables) the hook exits at once
// without reading anything, and the MCP server offers no tools.
//
// - Hooks: PreInvocation with invocationNum 0 starts a turn, Stop ends it;
//   both carry the conversation id and transcript path. Subagent hooks
//   (conversationId !== rootConversationId) track the child independently.
// - Transcript: brain/<conversation>/.system_generated/logs/transcript_full.jsonl,
//   one step per line (USER_INPUT, PLANNER_RESPONSE with text and tool calls,
//   GENERIC tool results).
// - Permissions: run with --dangerously-skip-permissions (mode "bypass"); the
//   other modes are agy's own (--mode auto | accept-edits | plan).
// - The workspace is trusted for the session only (--settings, never saved),
//   so no trust dialog blocks the start. Messages typed while it works wait
//   for the turn to end (agy's "queue"); "send-immediately" would interrupt.

import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { AgentAdapter, AskRequest, ContextRequest, HookSignal, LaunchRequest, LaunchSpec, ModelChoice, TranscriptItem } from './types.ts';
import { reverseLines } from '../jsonl.ts';
import * as tmux from '../tmux.ts';
import { parseTokens } from '../format/context.ts';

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
const AGY_GUARD_SCRIPT = fileURLToPath(new URL('../hooks/agy-guard.ts', import.meta.url));
const MCP_PROXY_SCRIPT = fileURLToPath(new URL('../mcp/proxy.ts', import.meta.url));

/**
 * Register the relay's hooks and MCP servers with agy, once, globally (kept
 * current on every launch, e.g. when node moves). Every other entry is left
 * as it is. Optional MCPs are env-gated so sessions that did not opt in see no tools.
 */
export function registerGlobally(
  hook: string[],
  mcp: { command: string; args: string[] },
  extraMcps: readonly { name: string; command: string; args: string[]; envGate?: string; selfGated?: boolean }[] = [],
): void {
  // A plain `sh -c`: for agy sessions not run by the relay, it ends before node starts or stdin is read.
  const command = `[ -z "$RELAY_HOOK_EVENTS" ] || exec ${hook.map(sh).join(' ')} "$RELAY_HOOK_EVENTS"`;
  const guardCommand = `[ -z "$RELAY_HOOK_EVENTS" ] || exec ${sh(hook[0] ?? process.execPath)} ${sh(AGY_GUARD_SCRIPT)}`;
  const handler = [{ type: 'command', command, timeout: 10 }];
  const preToolUse = [{ matcher: 'send_message', hooks: [{ type: 'command', command: guardCommand, timeout: 10 }] }];
  updateJson(join(geminiConfig(), 'hooks.json'), (o) => {
    o[RELAY] = { SessionStart: handler, PreInvocation: handler, Stop: handler, PreToolUse: preToolUse };
  });
  updateJson(join(geminiConfig(), 'mcp_config.json'), (o) => {
    o.mcpServers ??= {};
    o.mcpServers[RELAY] = { command: mcp.command, args: mcp.args, disabled: false };
    for (const extra of extraMcps) {
      if (extra.selfGated) {
        o.mcpServers[extra.name] = { command: extra.command, args: extra.args, disabled: false };
      } else {
        const gate = extra.envGate ?? `RELAY_MCP_${extra.name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
        o.mcpServers[extra.name] = {
          command: hook[0] ?? process.execPath,
          args: [MCP_PROXY_SCRIPT, gate, extra.command, ...extra.args],
          disabled: false,
        };
      }
    }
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

const thresholds = new Map<string, { at: number; tokens: number }>();

/**
 * The model's auto-compact threshold ("Auto-compact at 512.0k tokens"), as
 * agy's TUI /context shows it: agy reports it nowhere else (it differs by
 * model and comes from the server). Read from a throwaway TUI in an empty
 * directory, with no conversation (nothing is sent, nothing saved); cached
 * per model for a day.
 */
async function compactThreshold(binary: string, model: string | undefined): Promise<number | undefined> {
  const key = model ?? '';
  const hit = thresholds.get(key);
  if (hit && Date.now() - hit.at < 86_400_000) return hit.tokens;
  const dir = await mkdtemp(join(tmpdir(), 'relay-agy-'));
  const name = `relay-probe-${randomUUID().slice(0, 8)}`;
  const screen = async (re: RegExp, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) {
      const text = await tmux.capture(name).catch(() => '');
      const m = text.match(re);
      if (m) return m;
    }
    return null;
  };
  try {
    const settings = JSON.stringify({ trustedWorkspaces: [dir] });
    await tmux.newSession({ name, cwd: dir, command: [binary, '--dangerously-skip-permissions', ...(model ? ['--model', model] : []), '--settings', settings], env: {}, width: 160, height: 45 });
    if (!(await screen(/\? for shortcuts/, 30_000))) return undefined;
    await tmux.paste(name, '/context');
    const m = await screen(/Auto-compact at ([\d.,]+[kKmM]?) tokens/, 15_000);
    const tokens = m ? parseTokens(m[1]!) : NaN;
    if (!Number.isFinite(tokens) || tokens <= 0) return undefined;
    thresholds.set(key, { at: Date.now(), tokens });
    return tokens;
  } finally {
    await tmux.killSession(name);
    await rm(dir, { recursive: true, force: true });
  }
}

interface AcpClient {
  request(method: string, params: Json): Promise<Json>;
  /** Reset collected agent_message_chunk text and return what was collected so far. */
  takeText(): string;
}

/** Run a short-lived `agy acp` session over JSON-RPC, cleaning up on exit or timeout. */
async function withAcp<T>(binary: string, cwd: string, timeoutMs: number, fn: (acp: AcpClient) => Promise<T>): Promise<T> {
  const child = spawn(binary, ['acp'], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  let text = '';
  let next = 0;
  let closed = false;
  const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  const failAll = (reason: string) => {
    if (closed) return;
    closed = true;
    const err = new Error(reason);
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  child.on('error', (err) => failAll(err.message));
  child.on('exit', (code, signal) => failAll(`agy acp exited (${signal ?? code ?? 'unknown'})`));
  createInterface({ input: child.stdout }).on('line', (line) => {
    let m: Json;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk') text += m.params.update.content?.text ?? '';
    else if (m.method === 'session/request_permission' && m.id != null) {
      // Side sessions are unattended. Never grant additional tool permissions.
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'cancelled' } } }) + '\n');
    } else if (typeof m.id === 'number' && !m.method) {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.error) p.reject(new Error(String(m.error.message ?? 'acp error')));
      else p.resolve(m.result);
    }
  });
  const request = (method: string, params: Json) =>
    new Promise<Json>((resolve, reject) => {
      if (closed) return reject(new Error('agy acp is closed'));
      const id = ++next;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const timer = setTimeout(() => {
    failAll(`agy acp timed out after ${Math.round(timeoutMs / 1000)}s`);
    child.kill('SIGTERM');
  }, timeoutMs);
  try {
    await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    return await fn({
      request,
      takeText: () => {
        const out = text;
        text = '';
        return out;
      },
    });
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    setTimeout(() => child.kill('SIGTERM'), 3000).unref();
  }
}

/** `/usage` through a short-lived `agy acp`: resume the session (no history replay), ask, close. */
function acpUsage(binary: string, cwd: string, sessionId: string, timeoutMs = 60_000): Promise<string> {
  return withAcp(binary, cwd, timeoutMs, async (acp) => {
    await acp.request('session/resume', { sessionId, cwd, mcpServers: [] });
    await acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '/usage' }] });
    return acp.takeText();
  });
}

export const agy: AgentAdapter = {
  kind: 'agy',
  modes: ['bypass', 'auto', 'accept-edits', 'plan'],
  // Relay instructions are injected as a SYSTEM_MESSAGE step by the PreInvocation hook.
  systemPrompt: true,
  attentionHook: false,

  /**
   * Agy 1.6+ renders a static skeleton banner (`? for shortcuts` alone, without
   * `(Agent Platform)` or a model indicator) while still connecting to the
   * language server. Only treat the TUI as ready once the bottom status bar
   * shows a non-loading model/status indicator, or the top banner confirms
   * `(Agent Platform)` alongside the `? for shortcuts` footer.
   */
  isReady(screen: string): boolean {
    const lines = screen.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
    if (!lines.length) return false;
    const footer = lines.at(-1)!;
    const m = footer.match(/^\s*\?\s+for\s+shortcuts(?:[ \t]+(.+))?$/);
    if (!m) return false;
    const right = m[1]?.trim() ?? '';
    if (right) {
      if (/\b(?:connecting|loading|initializing|starting)\b|…|\.{3}$/i.test(right)) return false;
      return true;
    }
    const header = lines.slice(0, 8).join('\n');
    return /Antigravity CLI\b/.test(header) && /\(Agent Platform\)/.test(header);
  },

  launch({ record, resume, fork, hookArgv, events, mcp, extraMcps, stateDir, instructions }: LaunchRequest): LaunchSpec {
    if (fork) throw new Error('agy forks must be created through adapter.fork() before launch.');
    registerGlobally(hookArgv, mcp, extraMcps);
    const argv: string[] = [];
    if (resume) argv.push('--conversation', resume);
    if (record.mode && record.mode !== 'bypass') argv.push('--mode', record.mode);
    else argv.push('--dangerously-skip-permissions');
    if (record.model) argv.push('--model', record.model);
    argv.push('--settings', JSON.stringify({ trustedWorkspaces: [record.cwd], queuedMessages: 'queue' }));
    const extraEnv = Object.assign({}, ...(extraMcps ?? []).map((m) => m.env));
    return {
      argv,
      files: [{ path: join(stateDir, 'instructions.txt'), content: instructions }],
      sessionId: resume,
      transcript: resume ? transcriptOf(resume) : undefined,
      // Read by the global hook and MCP entries (agy passes its environment on).
      env: { RELAY_HOOK_EVENTS: events, ...mcp.env, ...extraEnv, RELAY_STATE: stateDir },
    };
  },

  parseHook(payload): HookSignal[] | null {
    const p = payload as Json;
    // Subagents inherit RELAY_HOOK_EVENTS and write to the same events file: surface their
    // lifecycle as subagent signals so they never hijack the main conversation's state.
    if (typeof p?.rootConversationId === 'string' && p.rootConversationId && typeof p?.conversationId === 'string' && p.conversationId !== p.rootConversationId) {
      const transcript = typeof p.transcriptPath === 'string' ? p.transcriptPath : undefined;
      const child = { id: p.conversationId, transcript };
      // PreInvocation also fires on background wakeups and every model call.
      if (p.hookEventName === 'SessionStart') return [{ type: 'subagent-start', ...child }];
      if (p.hookEventName === 'PreInvocation') return [{ type: 'subagent-active', ...child }];
      if (p.hookEventName === 'Stop') return [{ type: p.fullyIdle === false ? 'subagent-waiting' : 'subagent-end', ...child }];
      return null;
    }
    const signals: HookSignal[] = [];
    if (typeof p?.conversationId === 'string' && typeof p.transcriptPath === 'string') {
      signals.push({ type: 'session', sessionId: p.conversationId, transcript: p.transcriptPath, source: 'startup' });
    }
    const input = typeof p?.lastUserInput === 'string' ? { input: p.lastUserInput } : {};
    if (p?.hookEventName === 'PreInvocation' && p.invocationNum === 0) {
      signals.push({ type: 'turn-start', ...input,
        ...(Number.isSafeInteger(p.initialNumSteps) && p.initialNumSteps > 0 && { step: p.initialNumSteps - 1 }) });
    }
    // Treat every main-conversation Stop as turn-end: fullyIdle is false whenever background tasks,
    // subagents, or timers are still active, even though the agent's current turn has finished.
    if (p?.hookEventName === 'Stop') signals.push({ type: 'turn-end', ...input });
    return signals.length ? signals : null;
  },

  detectModel(record) {
    const o = record as Json;
    if (o?.rootConversationId && o.conversationId && o.conversationId !== o.rootConversationId) return undefined;
    const m = o?.type === 'PLANNER_RESPONSE' ? o.model : o?.modelName;
    return typeof m === 'string' && m && m !== 'auto' ? m : undefined;
  },

  parseTranscript(record): TranscriptItem[] {
    const o = record as Json;
    if (!o || o.status !== 'DONE') return [];
    if (o.type === 'USER_INPUT' && typeof o.content === 'string') {
      const text = userRequest(o.content);
      return text ? [{ type: 'prompt', text, ...(Number.isSafeInteger(o.step_index) && { step: o.step_index }) }] : [];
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

  async fork({ binary, cwd, sessionId, timeoutMs }): Promise<string> {
    return withAcp(binary, cwd, timeoutMs, async (acp) => {
      const res = await acp.request('session/fork', { sessionId, cwd, mcpServers: [] });
      if (typeof res?.sessionId !== 'string' || !res.sessionId) throw new Error('agy acp session/fork did not return a sessionId.');
      return res.sessionId;
    });
  },

  async ask({ binary, cwd, sessionId, question, timeoutMs }: AskRequest): Promise<{ text: string; sessionId: string }> {
    return withAcp(binary, cwd, timeoutMs, async (acp) => {
      const res = await acp.request('session/fork', { sessionId, cwd, mcpServers: [] });
      const forkedId = typeof res?.sessionId === 'string' ? res.sessionId : '';
      if (!forkedId) throw new Error('agy acp session/fork did not return a sessionId.');
      // Plan mode is a CLI policy, not an OS sandbox. Never fall back to the
      // inherited mode if the server rejects the switch.
      await acp.request('session/set_mode', { sessionId: forkedId, modeId: 'plan' });
      await acp.request('session/prompt', { sessionId: forkedId, prompt: [{ type: 'text', text: question }] });
      const text = acp.takeText().trim();
      if (!text) throw new Error('agy returned an empty answer.');
      return { text, sessionId: forkedId };
    });
  },

  /**
   * Used tokens from agy's own `/usage` over ACP (falling back to the latest
   * transcript step), against the model's auto-compact threshold (or context
   * window). Shown as a total bar without category estimation, like Codex.
   */
  async context({ binary, cwd, sessionId, transcript, model: configuredModel }: ContextRequest): Promise<string> {
    if (!transcript) throw new Error('The session has no transcript yet: send it a message first.');
    const usage = await acpUsage(binary, cwd, sessionId).catch(() => '');
    const m = usage.match(/Context:\s*([\d,]+)\s*\/\s*([\d,]+)\s*tokens/i);
    let used: number | undefined;
    let window: number | undefined;
    let transcriptModel = '';
    let cached = 0;
    if (m) {
      used = Number(m[1]!.replaceAll(',', ''));
      window = Number(m[2]!.replaceAll(',', ''));
    }
    for await (const line of reverseLines(transcript, () => {
      throw new Error('An oversized transcript record prevents verification of context usage.');
    })) {
      if (!line.includes('PLANNER_RESPONSE')) continue;
      try {
        const o = JSON.parse(line);
        if (o.type === 'PLANNER_RESPONSE' && (o.model || Number.isFinite(o.input_tokens))) {
          if (!transcriptModel && o.model) transcriptModel = String(o.model);
          if (used === undefined && Number.isFinite(o.input_tokens)) {
            used = Number(o.input_tokens) + Number(o.cache_read_tokens ?? 0) + Number(o.output_tokens ?? 0);
            cached = Number(o.cache_read_tokens ?? 0);
          }
          if (transcriptModel && used !== undefined) break;
        }
      } catch {}
    }
    if (used === undefined) throw new Error('agy has not reported token usage for this session yet.');
    const model = transcriptModel || configuredModel || '';
    const threshold = await compactThreshold(binary, model || undefined).catch(() => undefined);
    const total = threshold ?? window;
    if (total) {
      const denom = Math.max(total, used);
      return [
        '## Context Usage',
        '',
        `**Model:** ${model || 'agy'}`,
        `**Tokens:** ${used} / ${denom}`,
        '',
        '### Estimated usage by category',
        '',
        '| Category | Tokens |',
        '|---|---|',
        `| Context used | ${used} |`,
        `| Free space | ${denom - used} |`,
      ].join('\n');
    }
    return [
      '## Context Usage',
      '',
      `**Model:** ${model || 'agy'}`,
      `**Tokens in context:** ${used.toLocaleString('en-US')} (${cached.toLocaleString('en-US')} from cache)`,
      '',
      '-# agy does not report the size of its context window.',
    ].join('\n');
  },
};
