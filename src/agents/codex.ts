// Codex CLI adapter, tested with codex-cli 0.178.
//
// Codex hooks live in a global hooks.json, so the relay does not inject them.
// Instead it discovers the rollout file after launch, takes turn boundaries
// from the rollout itself, and watches the screen for approval prompts.
import { randomUUID } from 'node:crypto';
import { readJsonl, reverseLines } from '../jsonl.ts';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { run } from './process.ts';
import { summarizeTool, toolDetail } from './tools.ts';
import { withAppServer } from './codex-app-server.ts';
import type { AgentAdapter, AskRequest, ContextRequest, DiscoveredSubagent, LaunchRequest, LaunchSpec, ModelChoice, TranscriptItem } from './types.ts';

type Json = Record<string, any>;

const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), '.codex');
const sessionsRoot = () => join(codexHome(), 'sessions');

/** User-role messages Codex injects itself. */
const SYNTHETIC_PROMPT = /^\s*(?:<environment_context>|<permissions instructions>|<turn_aborted>|<user_instructions>|# AGENTS\.md)/;

// Match only the canonical outer rollout envelope. Never search tool or user text for a type.
// Keep this allowlist narrower than parseTranscript: unknown or reordered records fail closed.
export function ignoredCodexRecord(prefix: string): boolean {
  const header = /^\s*\{\s*(?:"timestamp"\s*:\s*"[0-9T:.+Z-]+"\s*,\s*)?"type"\s*:\s*"([a-z_]+)"\s*,\s*"payload"\s*:\s*\{\s*/.exec(prefix);
  if (!header) return false;
  if (header[1] === 'compacted') return true;
  const type = /^"type"\s*:\s*"([a-z_]+)"\s*[,}]/.exec(prefix.slice(header[0].length))?.[1];
  if (header[1] === 'response_item') return type === 'function_call_output' || type === 'custom_tool_call_output';
  return header[1] === 'event_msg' && (type === 'exec_command_end' || type === 'user_message' || type === 'agent_message');
}

export const codex: AgentAdapter = {
  kind: 'codex',
  modes: ['untrusted', 'on-request', 'never', 'bypass'],
  // The relay's instructions go in as developer_instructions.
  systemPrompt: true,
  attentionHook: false,

  /**
   * Side question in a fork (`codex exec fork`): the session is not touched.
   * Read-only sandbox, so a side question cannot change files.
   */
  async ask({ binary, cwd, sessionId, question, model, timeoutMs }: AskRequest): Promise<{ text: string; sessionId: string }> {
    const argv = ['exec', '--skip-git-repo-check', '--json', '-s', 'read-only', '-C', cwd];
    argv.push(...modelArgs(model));
    argv.push('fork', sessionId, '-'); // the question comes on stdin
    const { stdout, stderr, code } = await run(binary, argv, { cwd, input: question, timeoutMs });
    let thread = '';
    const texts: string[] = [];
    let failure = '';
    for (const line of stdout.split('\n')) {
      let e: Json;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.type === 'thread.started') thread = e.thread_id;
      else if (e.type === 'item.completed' && e.item?.type === 'agent_message' && e.item.text) texts.push(e.item.text);
      else if (e.type === 'error' || e.type === 'turn.failed') failure = e.message ?? e.error?.message ?? JSON.stringify(e);
    }
    if (!texts.length || !thread) throw new Error((failure || stderr.trim() || `codex exited with ${code}`).slice(0, 500));
    return { text: texts.join('\n\n'), sessionId: thread };
  },

  /**
   * Context usage from the rollout's latest token_count (Codex has no
   * per-category breakdown), plus the account's usage limits, as /status shows them.
   */
  async context({ transcript }: ContextRequest): Promise<string> {
    if (!transcript) throw new Error('The session has no rollout yet: send it a message first.');
    let sampledAt = 0;
    let tokens: Json | undefined;
    let model = '';
    let skipped = false;
    for await (const line of reverseLines(transcript, prefix => { if (!ignoredCodexRecord(prefix)) skipped = true; })) {
      if (!line.includes('token_count') && !line.includes('turn_context')) continue;
      let o: Json;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (!tokens && o?.payload?.type === 'token_count' && Number(o.payload.info?.model_context_window) > 0 &&
          Number.isFinite(o.payload.info?.last_token_usage?.total_tokens)) {
        tokens = o.payload;
        sampledAt = Date.parse(o.timestamp);
      }
      if (!model && o.type === 'turn_context' && o.payload?.model) model = o.payload.model;
      if (tokens && model) break;
    }
    if (skipped) throw new Error('An oversized rollout record prevents verification of the latest context usage.');
    const info = tokens?.info;
    const total = Number(info?.model_context_window);
    const used = Number(info?.last_token_usage?.total_tokens);
    if (!total || !Number.isFinite(used)) throw new Error('Codex has not reported token usage for this session yet.');
    const pct = (n: number) => `${((n / total) * 100).toFixed(1)}%`;
    const lines = [
      '## Context Usage',
      Number.isFinite(sampledAt) && sampledAt > 0 ? `Last Codex sample <t:${Math.floor(sampledAt / 1000)}:R>` : 'Last Codex sample',
      '',
      `**Model:** ${model || 'codex'}`,
      `**Tokens:** ${used} / ${total} (${pct(used)})`,
      '',
      '### Estimated usage by category',
      '',
      '| Category | Tokens | Percentage |',
      '|---|---|---|',
      `| Context used | ${used} | ${pct(used)} |`,
      `| Free space | ${total - used} | ${pct(total - used)} |`,
    ];
    const limits = tokens?.rate_limits;
    const windows = [limits?.primary, limits?.secondary].filter((w: Json | undefined) => w && Number.isFinite(w.used_percent));
    if (windows.length) {
      lines.push('', '### Rate limits', '');
      for (const w of windows as Json[]) {
        const m = Number(w.window_minutes);
        const span = m >= 1440 ? `${Math.round(m / 1440)}-day` : `${Math.round(m / 60)}-hour`;
        lines.push(`- ${span} limit: ${w.used_percent}% used${w.resets_at ? `, resets <t:${w.resets_at}:R>` : ''}`);
      }
    }
    return lines.join('\n');
  },

  /** A finished (or interrupted) turn, by its turn id: what app-server's fork and revert address. */
  checkpoint(record) {
    const o = record as Json;
    const p = o?.payload;
    return o?.type === 'event_msg' && (p?.type === 'task_complete' || p?.type === 'turn_aborted') && typeof p.turn_id === 'string' ? p.turn_id : undefined;
  },

  /** thread/fork through the last turn to keep; only reads the source, so its TUI may keep running. */
  async forkAt({ binary, cwd, sessionId, at, timeoutMs }) {
    const out = await withAppServer(binary, cwd, timeoutMs, (s) => s.request('thread/fork', { threadId: sessionId, lastTurnId: at, excludeTurns: true }));
    const id = out?.thread?.id;
    if (typeof id !== 'string') throw new Error('codex app-server returned no thread id');
    return id;
  },

  /**
   * thread/revert takes out the turn after `at` and everything later. It needs
   * the session's single writer, so the TUI must have exited. The session
   * keeps its id and continues in a new rollout file (the old one stays as is:
   * it is the history base of the new one, and of any forks).
   */
  async revert({ binary, cwd, sessionId, at, timeoutMs }) {
    return withAppServer(binary, cwd, timeoutMs, async (s) => {
      const turns: string[] = [];
      for (let cursor: string | null = null, i = 0; i < 100; i++) {
        const page: Json = await s.request('thread/turns/list', { threadId: sessionId, sortDirection: 'asc', ...(cursor ? { cursor } : {}) });
        turns.push(...((page?.data ?? []) as Json[]).map((t) => String(t.id)));
        cursor = page?.nextCursor ?? null;
        if (!cursor) break;
      }
      const index = turns.indexOf(at);
      if (index < 0) throw new Error('That point is no longer in the conversation.');
      const next = turns[index + 1];
      if (!next) return null;
      // The writer may still be letting go after the TUI exited: retry briefly.
      for (let attempt = 0; ; attempt++) {
        try {
          await s.request('thread/resume', { threadId: sessionId, excludeTurns: true });
          break;
        } catch (error) {
          if (attempt >= 10 || !/active writer/i.test((error as Error).message)) throw error;
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      const out = await s.request('thread/revert', { threadId: sessionId, beforeTurnId: next });
      const transcript = out?.thread?.path;
      if (typeof transcript !== 'string') throw new Error('codex app-server returned no rollout path');
      return { transcript };
    });
  },

  launch({ record, resume, fork, mcp, instructions }: LaunchRequest): LaunchSpec {
    // A fork continues a copy of the session; the copy gets its own id, found by discover().
    const argv = resume ? [fork ? 'fork' : 'resume', resume] : [];
    // Register the relay's MCP server through config overrides (values are TOML).
    const toml = (v: unknown) => JSON.stringify(v);
    const env = `{ ${Object.entries(mcp.env).map(([k, v]) => `${k} = ${toml(v)}`).join(', ')} }`;
    argv.push(
      '-c', `mcp_servers.${mcp.name}.command=${toml(mcp.command)}`,
      '-c', `mcp_servers.${mcp.name}.args=${toml(mcp.args)}`,
      '-c', `mcp_servers.${mcp.name}.env=${env}`,
      // The relay's own tools never need an approval prompt (as --allowedTools for Claude).
      '-c', `mcp_servers.${mcp.name}.default_tools_approval_mode="approve"`,
    );
    const rolloutMarker = !resume || fork ? `Relay launch ID: ${randomUUID()}` : undefined;
    if (rolloutMarker) instructions += '\n' + rolloutMarker;
    argv.push('-c', `developer_instructions=${toml(instructions)}`);
    argv.push('-C', record.cwd);
    argv.push(...modelArgs(record.model));
    if (!record.mode || record.mode === 'bypass') argv.push('--dangerously-bypass-approvals-and-sandbox');
    else argv.push('-a', record.mode);
    return { argv, rolloutMarker };
  },

  parseHook: () => null,

  detectModel(record) {
    const o = record as Json;
    return o?.type === 'turn_context' && typeof o.payload?.model === 'string' && o.payload.model ? o.payload.model : undefined;
  },

  ignoreOversizedTranscript: ignoredCodexRecord,

  parseTranscript(record): TranscriptItem[] {
    const o = record as Json;
    const p = o?.payload as Json | undefined;
    if (!p) return [];
    if (o.type === 'event_msg') {
      const identity = typeof p.turn_id === 'string' ? { id: p.turn_id } : {};
      if (p.type === 'task_started') return [{ type: 'turn-start', ...identity }];
      if (p.type === 'task_complete') return [{ type: 'turn-end', ...identity }];
      if (p.type === 'turn_aborted') return [{ type: 'turn-end', ...identity, aborted: true }];
      return [];
    }
    if (o.type !== 'response_item') return [];
    if (p.type === 'message') {
      const text = (p.content ?? [])
        .filter((c: Json) => ['input_text', 'output_text', 'text'].includes(c.type))
        .map((c: Json) => c.text ?? '')
        .join('\n')
        .trim();
      if (!text) return [];
      if (p.role === 'assistant') return [{ type: 'text', text }];
      if (p.role === 'user' && !SYNTHETIC_PROMPT.test(text)) return [{ type: 'prompt', text }];
      return [];
    }
    if (p.type === 'function_call') {
      let args: unknown = p.arguments;
      try {
        args = JSON.parse(p.arguments);
      } catch {}
      return [{ type: 'tool', summary: summarizeTool(p.name, args, ''), detail: toolDetail(args, '') }];
    }
    if (p.type === 'custom_tool_call') {
      const input = String(p.input ?? '');
      return [{ type: 'tool', summary: p.name === 'exec' ? summarizeExec(input) : summarizeTool(p.name, p.input, ''), detail: input.trim().slice(0, 1500) || undefined }];
    }
    return [];
  },

  async discover(record, claimed) {
    // A pre-upgrade launch without either identity cannot safely be inferred
    // from the directory, even if only one candidate has been flushed so far.
    if (!record.sessionId && !record.rolloutMarker) return null;
    const root = sessionsRoot();
    const match = async (file: string) => {
      if (claimed.has(file)) return null;
      const meta = await firstRecord(file);
      const m = meta?.payload;
      if (meta?.type !== 'session_meta' || !m?.id || m.cwd !== record.cwd || m.source?.subagent || m.source === 'exec') return null;
      if (record.sessionId) {
        if (m.id !== record.sessionId) return null;
      } else {
        if (!(Date.parse(m.timestamp) >= record.launchedAt - 5000)) return null;
        if (!record.rolloutMarker || !(await hasMarker(file, record.rolloutMarker))) return null;
      }
      return { sessionId: String(m.id), transcript: file };
    };
    if (record.sessionId && record.transcript) {
      const known = await match(record.transcript);
      if (known) return known;
    }
    // A resume may leave the original file untouched for days. Only open files
    // named for that native ID and verify their metadata before binding.
    const files: string[] = [];
    if (record.sessionId) {
      for (const name of await readdir(root, { recursive: true }).catch(() => [] as string[])) {
        if (name.endsWith(record.sessionId + '.jsonl')) files.push(join(root, name));
      }
    } else {
      const days = new Set([new Date(record.launchedAt), new Date()].flatMap(d => [
        d.toISOString().slice(0, 10).replaceAll('-', '/'),
        [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('/'),
      ]));
      for (const day of days) {
        const dir = join(root, day);
        for (const name of await readdir(dir).catch(() => [] as string[])) {
          if (!name.endsWith('.jsonl')) continue;
          const file = join(dir, name);
          if (((await stat(file).catch(() => null))?.mtimeMs ?? 0) >= record.launchedAt - 2000) files.push(file);
        }
      }
    }
    let found = null;
    for (const file of files) {
      const candidate = await match(file);
      if (!candidate) continue;
      if (found) return null;
      found = candidate;
    }
    return found;
  },

  async discoverSubagents(record): Promise<DiscoveredSubagent[]> {
    if (!record.sessionId) return [];
    const days = new Set([new Date(record.launchedAt), new Date()].map((d) => d.toISOString().slice(0, 10).replaceAll('-', '/')));
    const found: DiscoveredSubagent[] = [];
    for (const day of days) {
      const dir = join(sessionsRoot(), day);
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        if (!name.endsWith('.jsonl')) continue;
        const transcript = join(dir, name);
        const st = await stat(transcript).catch(() => null);
        if (!st || st.mtimeMs < record.launchedAt - 2000) continue;
        const meta = await firstRecord(transcript);
        const p = meta?.payload;
        const spawn = p?.source?.subagent?.thread_spawn;
        if (meta?.type !== 'session_meta' || spawn?.parent_thread_id !== record.sessionId || typeof p?.id !== 'string') continue;
        const label = [p.agent_role, p.agent_nickname].filter((x) => typeof x === 'string' && x.trim()).join(' · ') || undefined;
        found.push({ id: p.id, label, transcript, startedAt: Date.parse(p.timestamp ?? '') || st.birthtimeMs || st.mtimeMs });
      }
    }
    return found;
  },

  /** Models from the CLI's own cache of the server's model list, as shown in its picker. */
  /**
   * Model and reasoning effort together, as Codex's own /model picker offers
   * them: `gpt-6.3-astra:high`. A bare slug uses the configured effort.
   */
  async models(): Promise<ModelChoice[]> {
    const cache = await readFile(join(codexHome(), 'models_cache.json'), 'utf8').then(JSON.parse, () => null);
    const choices: ModelChoice[] = [];
    for (const m of ((cache?.models ?? []) as Json[]).filter((m) => m.visibility === 'list' && typeof m.slug === 'string')) {
      for (const level of (m.supported_reasoning_levels ?? []) as Json[]) {
        if (typeof level.effort !== 'string') continue;
        const isDefault = level.effort === m.default_reasoning_level ? ' (default)' : '';
        choices.push({ value: `${m.slug}:${level.effort}`, label: `${m.slug} · ${level.effort}${isDefault} — ${level.description ?? ''}`.trim() });
      }
      if (!m.supported_reasoning_levels?.length) choices.push({ value: m.slug, label: `${m.slug} — ${m.description ?? ''}`.trim() });
    }
    return choices;
  },

};

/**
 * Codex runs tools from JavaScript (`exec`), e.g.
 * `await tools.exec_command({cmd: "ls"})`: name the tools it calls and their
 * main argument rather than showing the code.
 */
export function summarizeExec(code: string): string {
  const names = [...new Set([...code.matchAll(/\btools\.([A-Za-z_][\w]*)\s*\(/g)].map((m) => m[1]!))];
  if (!names.length) return summarizeTool('exec', code, '');
  const arg = code.match(/\b(?:cmd|command|file_path|path|pattern|query|url|to)\s*:\s*(["'`])((?:(?!\1)[^\\]|\\.)*)\1/)?.[2];
  return summarizeTool(names.join(', '), arg ?? '', '');
}

const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** `gpt-6.3-astra:high` (or `… high`) → -m gpt-6.3-astra -c model_reasoning_effort="high". */
export function modelArgs(model: string | undefined): string[] {
  if (!model) return [];
  const m = model.trim().match(/^(.+?)[:\s·]+([a-z]+)$/);
  if (m && EFFORTS.includes(m[2]!)) return ['-m', m[1]!, '-c', `model_reasoning_effort="${m[2]}"`];
  return ['-m', model.trim()];
}

async function firstRecord(file: string): Promise<Json | undefined> {
  const batch = await readJsonl(file, 0, 64 << 10);
  if (batch.oversized) throw new Error('Codex rollout metadata exceeds the JSONL record limit.');
  return batch.records[0] as Json | undefined;
}

// Forks may copy a long history before recording the new developer instructions.
async function hasMarker(file: string, marker: string): Promise<boolean> {
  const until = (await stat(file)).size;
  for (let at = 0; at < until;) {
    const batch = await readJsonl(file, at, undefined, until);
    if (batch.offset <= at) break;
    for (const item of batch.records as Json[]) {
      if (item?.type === 'response_item' && item.payload?.role === 'developer' &&
          item.payload.content?.some((part: Json) => part.text?.includes(marker))) return true;
    }
    at = batch.offset;
  }
  return false;
}
