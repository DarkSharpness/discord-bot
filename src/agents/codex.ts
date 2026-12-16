// Codex CLI adapter, tested with codex-cli 0.178.
//
// Codex hooks live in a global hooks.json, so the relay does not inject them.
// Instead it discovers the rollout file after launch, takes turn boundaries
// from the rollout itself, and watches the screen for approval prompts.
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { run } from './process.ts';
import { summarizeTool } from './tools.ts';
import type { AgentAdapter, AskRequest, LaunchRequest, LaunchSpec, ModelChoice, SessionSummary, TranscriptItem } from './types.ts';

type Json = Record<string, any>;

const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), '.codex');
const sessionsRoot = () => join(codexHome(), 'sessions');

/** User-role messages Codex injects itself. */
const SYNTHETIC_PROMPT = /^\s*(?:<environment_context>|<permissions instructions>|<turn_aborted>|<user_instructions>|# AGENTS\.md)/;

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
    if (model) argv.push('-m', model);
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
      '-c', `developer_instructions=${toml(instructions)}`,
    );
    argv.push('-C', record.cwd);
    if (record.model) argv.push('-m', record.model);
    if (record.mode === 'bypass') argv.push('--dangerously-bypass-approvals-and-sandbox');
    else if (record.mode) argv.push('-a', record.mode);
    return { argv };
  },

  parseHook: () => null,

  parseTranscript(record): TranscriptItem[] {
    const o = record as Json;
    const p = o?.payload as Json | undefined;
    if (!p) return [];
    if (o.type === 'event_msg') {
      if (p.type === 'task_started') return [{ type: 'turn-start' }];
      if (p.type === 'task_complete' || p.type === 'turn_aborted') return [{ type: 'turn-end' }];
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
      return [{ type: 'tool', summary: summarizeTool(p.name, args, '') }];
    }
    if (p.type === 'custom_tool_call') return [{ type: 'tool', summary: p.name === 'exec' ? summarizeExec(String(p.input ?? '')) : summarizeTool(p.name, p.input, '') }];
    return [];
  },

  async discover(record, claimed) {
    // Rollouts live in sessions/YYYY/MM/DD/; check the launch day and today.
    const days = new Set([new Date(record.launchedAt), new Date()].map((d) => d.toISOString().slice(0, 10).replaceAll('-', '/')));
    const candidates: { file: string; id: string; started: number }[] = [];
    for (const day of days) {
      const dir = join(sessionsRoot(), day);
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        const file = join(dir, name);
        if (!name.endsWith('.jsonl') || claimed.has(file)) continue;
        if ((await stat(file)).mtimeMs < record.launchedAt - 2000) continue;
        const meta = await firstRecord(file);
        const m = meta?.payload;
        // Skip subagents and `codex exec` runs (e.g. an /ask fork in the same directory).
        if (meta?.type !== 'session_meta' || m?.cwd !== record.cwd || m?.source?.subagent || m?.source === 'exec') continue;
        candidates.push({ file, id: m.id, started: Date.parse(m.timestamp) });
      }
    }
    // A resumed session keeps its old rollout; a new one starts after launch.
    const match =
      (record.sessionId && candidates.find((c) => c.id === record.sessionId)) ||
      candidates.filter((c) => c.started >= record.launchedAt - 5000).sort((a, b) => a.started - b.started)[0];
    return match ? { sessionId: match.id, transcript: match.file } : null;
  },

  /** Models from the CLI's own cache of the server's model list, as shown in its picker. */
  async models(): Promise<ModelChoice[]> {
    const cache = await readFile(join(codexHome(), 'models_cache.json'), 'utf8').then(JSON.parse, () => null);
    return ((cache?.models ?? []) as Json[])
      .filter((m) => m.visibility === 'list' && typeof m.slug === 'string')
      .map((m) => ({ value: m.slug, label: `${m.slug} — ${m.description ?? m.display_name ?? ''}`.trim() }));
  },

  async listSessions(cwd): Promise<SessionSummary[]> {
    const out: SessionSummary[] = [];
    // Walk the most recent day directories until we have enough sessions.
    const years = (await readdir(sessionsRoot()).catch(() => [] as string[])).sort().reverse();
    for (const y of years) {
      for (const m of (await readdir(join(sessionsRoot(), y)).catch(() => [] as string[])).sort().reverse()) {
        for (const d of (await readdir(join(sessionsRoot(), y, m)).catch(() => [] as string[])).sort().reverse()) {
          const dir = join(sessionsRoot(), y, m, d);
          for (const name of (await readdir(dir)).filter((n) => n.endsWith('.jsonl'))) {
            const meta = (await firstRecord(join(dir, name)))?.payload;
            if (meta?.cwd !== cwd || meta?.source?.subagent) continue;
            const mtime = (await stat(join(dir, name))).mtimeMs;
            out.push({ id: meta.id, mtime, label: `${new Date(mtime).toISOString().slice(0, 16).replace('T', ' ')} ${meta.id}` });
          }
          if (out.length >= 25) return out.sort((a, b) => b.mtime - a.mtime);
        }
      }
    }
    return out.sort((a, b) => b.mtime - a.mtime);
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

async function firstRecord(file: string): Promise<Json | undefined> {
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) return undefined;
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const line = buffer.subarray(0, bytesRead).toString('utf8').split('\n')[0];
    return line ? JSON.parse(line) : undefined;
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}
