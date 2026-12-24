import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { runToEnd as run } from '../host/process.ts';
import { summarizeTool, toolDetail } from '../backends/steps.ts';
import type { AgentAdapter, AskRequest, ContextRequest, DiscoveredSubagent, HookSignal, LaunchRequest, LaunchSpec, ModelChoice, TranscriptItem } from './types.ts';

type Json = Record<string, any>;

/** Claude Code stores transcripts under ~/.claude/projects/<cwd with non-alphanumerics as '-'>. */
export const projectDir = (cwd: string) => join(homedir(), '.claude/projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));

/** Prompts Claude records for slash commands, hooks and other machinery rather than the user. */
const SYNTHETIC_PROMPT =
  /^\s*<(task-notification|command-name|command-message|command-args|local-command-caveat|local-command-stdout|local-command-stderr|bash-input|bash-stdout|bash-stderr|system-reminder|user-memory-input)[\s>]/i;

/**
 * Claude Code (2.1.35x) wraps pasted text as `<pasted_content id="6ca0">\n…\n</pasted_content id="6ca0">`
 * in its queue and prompt records; the relay pastes everything it types, so unwrap it to match.
 */
export function unwrapPasted(text: string): string {
  return text.replace(/<pasted_content(?: id="[^"]*")?>\n?/g, '').replace(/\n?<\/pasted_content(?: id="[^"]*")?>/g, '');
}

/** Aliases that always point at the latest model of each family. */
const MODEL_ALIASES: [string, string][] = [
  ['fable', 'latest Fable'],
  ['opus', 'latest Opus'],
  ['sonnet', 'latest Sonnet'],
  ['haiku', 'latest Haiku (fast, cheap)'],
];

/** Notification types that mean "blocked until someone answers". */
const ATTENTION = new Set(['permission_prompt', 'elicitation_dialog']);

/** What a side question (/ask) may use: look, never change. */
export const READ_ONLY_TOOLS = [
  'Read',
  'Grep',
  'Glob',
  'WebFetch',
  'WebSearch',
  ...['git log', 'git diff', 'git show', 'git status', 'git blame', 'ls', 'cat', 'head', 'tail', 'wc', 'rg'].map((c) => `Bash(${c}:*)`),
];

export const claude: AgentAdapter = {
  kind: 'claude',
  modes: ['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'],
  systemPrompt: true,
  attentionHook: true,
  inputQueue: true,

  async ask({ binary, cwd, sessionId, question, model, timeoutMs }: AskRequest): Promise<{ text: string; sessionId: string }> {
    const fork = randomUUID();
    const argv = ['-p', '--resume', sessionId, '--fork-session', '--session-id', fork, '--output-format', 'json'];
    if (model) argv.push('--model', model);
    // Read-only: dontAsk refuses every tool not listed, without prompting.
    argv.push('--permission-mode', 'dontAsk', '--allowedTools', READ_ONLY_TOOLS.join(','));
    const { stdout, stderr, code } = await run(binary, argv, { cwd, input: question, timeoutMs });
    let out: { result?: string; is_error?: boolean; session_id?: string } = {};
    try {
      out = JSON.parse(stdout);
    } catch {
      throw new Error((stderr || stdout).trim().slice(0, 500) || `claude exited with ${code}`);
    }
    if (out.is_error || typeof out.result !== 'string') throw new Error((out.result || stderr || 'no answer').slice(0, 500));
    return { text: out.result, sessionId: out.session_id ?? fork };
  },

  /**
   * Fork at a point: --resume-session-at only works in print mode, so the copy
   * is made with one short marker turn, then resumed interactively.
   */
  async forkAt({ binary, cwd, sessionId, at, model, timeoutMs }): Promise<string> {
    const fork = randomUUID();
    const argv = ['-p', '--resume', sessionId, '--fork-session', '--session-id', fork, '--resume-session-at', at, '--output-format', 'json'];
    if (model) argv.push('--model', model);
    argv.push('--permission-mode', 'dontAsk');
    const marker = '[relay] This conversation was forked here from an earlier point. Anything that came after this point in the original conversation is not part of this one. Reply only: ok';
    const { stdout, stderr, code } = await run(binary, argv, { cwd, input: marker, timeoutMs });
    try {
      const out = JSON.parse(stdout) as { is_error?: boolean; result?: string; session_id?: string };
      if (!out.is_error) return out.session_id ?? fork;
      throw new Error(out.result || 'fork failed');
    } catch (error) {
      throw new Error((stderr || (error as Error).message || `claude exited with ${code}`).trim().slice(0, 500));
    }
  },

  checkpoint(record) {
    const o = record as { type?: string; uuid?: string; isSidechain?: boolean };
    return o?.type === 'assistant' && o.uuid && !o.isSidechain ? o.uuid : undefined;
  },

  detectModel(record) {
    const o = record as Json;
    return o?.type === 'assistant' && !o.isSidechain && typeof o.message?.model === 'string' && o.message.model ? o.message.model : undefined;
  },

  /** /context on a throwaway fork (not saved): it reports without calling the model. */
  async context({ binary, cwd, sessionId, model, stateDir, instructions, timeoutMs }: ContextRequest): Promise<string> {
    const argv = ['-p', '--resume', sessionId, '--fork-session', '--no-session-persistence', '--output-format', 'json'];
    argv.push('--mcp-config', join(stateDir, 'claude-mcp.json'), '--append-system-prompt', instructions);
    if (model) argv.push('--model', model);
    // The account's usage limits come from /usage (no model call either); best effort.
    const usage = run(binary, ['-p', '--output-format', 'json', '--no-session-persistence'], { cwd, input: '/usage', timeoutMs }).then(
      ({ stdout }) => usageLimits(String(JSON.parse(stdout).result ?? '')),
      () => [] as string[],
    );
    const { stdout, stderr, code } = await run(binary, argv, { cwd, input: '/context', timeoutMs });
    let report: string;
    try {
      const out = JSON.parse(stdout) as { result?: string; is_error?: boolean };
      if (out.is_error || typeof out.result !== 'string') throw new Error(out.result || 'no report');
      report = out.result;
    } catch (error) {
      throw new Error((stderr || (error as Error).message || `claude exited with ${code}`).trim().slice(0, 500));
    }
    const limits = await usage.catch(() => []);
    return limits.length ? `${report}\n\n### Rate limits\n\n${limits.map((l) => `- ${l}`).join('\n')}\n` : report;
  },

  launch({ record, resume, fork, hookCommand, guardCommand, stateDir, instructions, mcp, extraMcps }: LaunchRequest): LaunchSpec {
    const hook = [{ hooks: [{ type: 'command', command: hookCommand, timeout: 10 }] }];
    const guard = [{ matcher: 'SendMessage', hooks: [{ type: 'command', command: guardCommand, timeout: 10 }] }];
    const settings = { hooks: { SessionStart: hook, UserPromptSubmit: hook, Stop: hook, Notification: hook, SubagentStart: hook, SubagentStop: hook, PreCompact: hook, PreToolUse: guard } };
    const settingsFile = join(stateDir, 'claude-settings.json');
    const mcpFile = join(stateDir, 'claude-mcp.json');
    const allMcps = [mcp, ...(extraMcps ?? [])];
    const mcpConfig = {
      mcpServers: Object.fromEntries(allMcps.map((m) => [m.name, { type: 'stdio', command: m.command, args: m.args, env: m.env }])),
    };
    const allowedTools = [
      ...mcp.tools.map((t) => `mcp__${mcp.name}__${t}`),
      ...(extraMcps ?? []).flatMap((m) =>
        m.tools.length && m.autoApprove !== false
          ? m.tools.map((t) => `mcp__${m.name}__${t}`)
          : m.autoApprove
            ? [`mcp__${m.name}`]
            : [],
      ),
    ];
    // A fork gets its own id, chosen here so the relay knows it from the start.
    const sessionId = resume && !fork ? undefined : randomUUID();
    const argv = [
      '--settings', settingsFile,
      '--mcp-config', mcpFile,
      // The relay's own tools (and auto-approved optional MCPs) never need a permission prompt.
      '--allowedTools', allowedTools.join(','),
      '--append-system-prompt', instructions,
      '--name', record.handle,
    ];
    if (record.model) argv.push('--model', record.model);
    if (record.mode) argv.push('--permission-mode', record.mode);
    if (resume) argv.push('--resume', resume);
    if (resume && fork) argv.push('--fork-session');
    if (sessionId) argv.push('--session-id', sessionId);
    const files = [
      { path: settingsFile, content: JSON.stringify(settings, null, 2) },
      { path: mcpFile, content: JSON.stringify(mcpConfig, null, 2) },
    ];
    return { argv, files, sessionId };
  },

  parseHook(payload): HookSignal | null {
    const p = payload as Json;
    switch (p?.hook_event_name) {
      case 'SessionStart':
        return { type: 'session', sessionId: p.session_id, transcript: p.transcript_path, source: p.source ?? '' };
      case 'UserPromptSubmit':
        return { type: 'turn-start' };
      case 'Stop':
        return {
          type: 'turn-end',
          ...(Array.isArray(p.background_tasks) && {
            background: p.background_tasks.filter((t: any) => !/^(completed|failed|killed|stopped)$/.test(t?.status)).length,
          }),
          ...(Array.isArray(p.session_crons) && { timers: p.session_crons.length }),
        };
      case 'SubagentStart':
        return typeof p.agent_id === 'string'
          ? { type: 'subagent-start', id: p.agent_id, label: typeof p.agent_type === 'string' ? p.agent_type : undefined, transcript: typeof p.agent_transcript_path === 'string' ? p.agent_transcript_path : undefined }
          : null;
      case 'PreCompact':
        return { type: 'compacting', auto: p.trigger === 'auto' };
      case 'SubagentStop':
        // Claude Code's own helpers (compaction, prompt suggestions) stop with an empty type and never start.
        return typeof p.agent_id === 'string' && p.agent_type !== ''
          ? { type: 'subagent-end', id: p.agent_id, label: typeof p.agent_type === 'string' ? p.agent_type : undefined, transcript: typeof p.agent_transcript_path === 'string' ? p.agent_transcript_path : undefined }
          : null;
      case 'Notification':
        return ATTENTION.has(p.notification_type) ? { type: 'attention', message: p.message ?? 'Claude needs your input' } : null;
      default:
        return null;
    }
  },

  parseTranscript(record): TranscriptItem[] {
    const o = record as Json;
    if (o?.type === 'queue-operation' && ['enqueue', 'dequeue', 'remove', 'popAll'].includes(o.operation)) {
      return [{ type: 'queue', op: o.operation, text: typeof o.content === 'string' ? unwrapPasted(o.content) : '' }];
    }
    if (o?.type === 'system' && o.subtype === 'compact_boundary' && !o.isSidechain) {
      const { trigger, preTokens, durationMs } = o.compactMetadata ?? {};
      return [{
        type: 'compacted',
        auto: trigger === 'auto',
        ...(Number.isFinite(preTokens) && { tokens: preTokens }),
        ...(Number.isFinite(durationMs) && { ms: durationMs }),
      }];
    }
    if ((o?.type !== 'user' && o?.type !== 'assistant') || o.isSidechain || o.isCompactSummary) return [];
    // A native cross-session message from another Claude (SendMessage) is a meta record marked as from a peer.
    if (o.isMeta && o.origin?.kind === 'peer') return [{ type: 'received', from: String(o.origin.name ?? 'another session'), text: String(o.origin.body ?? '') }];
    if (o.isMeta) return [];
    const content = o.message?.content;
    const cwd = o.cwd ?? '';

    if (o.type === 'user') {
      if (o.isVisibleInTranscriptOnly) return [];
      if (Array.isArray(content) && content.some((b: Json) => b.type === 'tool_result')) {
        return content
          .filter((b: Json) => b.type === 'tool_result')
          .map((b: Json) => ({
            type: 'tool-result' as const,
            id: String(b.tool_use_id),
            error: b.is_error === true,
            text: typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((c: Json) => c.text ?? '').join('\n') : '',
          }));
      }
      const raw = typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b: Json) => b.type === 'text').map((b: Json) => b.text).join('\n') : '';
      const text = unwrapPasted(raw);
      if (!text.trim() || SYNTHETIC_PROMPT.test(text)) return [];
      return [{ type: 'prompt', text: text.trim() }];
    }

    if (!Array.isArray(content)) return [];
    if (o.isApiErrorMessage) {
      const text = content.filter((b: Json) => b.type === 'text').map((b: Json) => b.text).join('\n');
      return [{ type: 'error', text: text || 'API error' }];
    }
    const items: TranscriptItem[] = [];
    for (const block of content as Json[]) {
      if (block.type === 'text' && block.text?.trim() && block.text.trim() !== 'No response requested.') {
        items.push({ type: 'text', text: block.text.trim() });
      } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
        // Shown like a reply, as the Claude app does. Most thinking is hidden (empty, signature only); the
        // visible kind is short notes to the user, sometimes the only answer to a message sent mid-turn.
        items.push({ type: 'text', text: block.thinking.trim() });
      } else if (block.type === 'tool_use') {
        if (block.name === 'AskUserQuestion') items.push({ type: 'question' });
        else if (block.name === 'SendMessage') {
          const input = block.input ?? {};
          items.push({ type: 'sent', id: String(block.id), to: String(input.to ?? input.recipient ?? '?'), text: String(input.message ?? input.content ?? '') });
        }
        else {
          const description = typeof block.input?.description === 'string' ? block.input.description.trim() : '';
          items.push({ type: 'tool', summary: summarizeTool(block.name, block.input, cwd), detail: toolDetail(block.input, cwd), ...(description && { description }) });
        }
      }
    }
    // Main and side transcripts carry the same native completion marker.
    // Stop hooks alone can arrive after the next prompt is already on disk.
    if (o.message?.stop_reason === 'end_turn' && !items.some(i => i.type === 'tool')) {
      items.push({ type: 'turn-end' });
    }
    return items;
  },

  parseSubagentTranscript(record): TranscriptItem[] {
    const o = record as Json;
    return o ? claude.parseTranscript({ ...o, isSidechain: false }) : [];
  },

  async discoverSubagents(record): Promise<DiscoveredSubagent[]> {
    if (!record.transcript || !record.sessionId) return [];
    const dir = join(dirname(record.transcript), record.sessionId, 'subagents');
    const names = await readdir(dir).catch(() => [] as string[]);
    const found: DiscoveredSubagent[] = [];
    for (const name of names) {
      const m = name.match(/^agent-(.+)\.jsonl$/);
      if (!m) continue;
      const id = m[1]!;
      const transcript = join(dir, name);
      const st = await stat(transcript).catch(() => null);
      if (!st) continue;
      let label: string | undefined;
      try {
        const meta = JSON.parse(await readFile(join(dir, `agent-${id}.meta.json`), 'utf8')) as Json;
        label = [meta.agentType, meta.description].filter((x) => typeof x === 'string' && x.trim()).join(' · ') || undefined;
      } catch {}
      found.push({ id, label, transcript, startedAt: st.birthtimeMs || st.ctimeMs });
    }
    return found;
  },

  async models(): Promise<ModelChoice[]> {
    const settings = await readFile(join(homedir(), '.claude/settings.json'), 'utf8').then(JSON.parse, () => ({}));
    const current = typeof settings.model === 'string' ? settings.model : undefined;
    return MODEL_ALIASES.map(([value, label]) => ({ value, label: `${value} — ${label}${value === current ? ' (your default)' : ''}` }));
  },
};


const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "Dec 16, 9:50am (America/Los_Angeles)" → epoch seconds, or null. */
export function parseReset(text: string, now = Date.now()): number | null {
  const m = text.match(/([A-Z][a-z]{2})\w*\s+(\d{1,2}),?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i);
  if (!m) return null;
  const month = MONTHS.indexOf(m[1]!.toLowerCase());
  if (month < 0) return null;
  const hour = (Number(m[3]) % 12) + (m[5]!.toLowerCase() === 'pm' ? 12 : 0);
  let year = new Date(now).getUTCFullYear();
  const at = (y: number) => {
    // Wall-clock time in the named zone → UTC, via that zone's offset at that moment.
    const guess = Date.UTC(y, month, Number(m[2]), hour, Number(m[4] ?? 0));
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: m[6]!, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(new Date(guess));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const shown = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
    return guess - (shown - guess);
  };
  try {
    let t = at(year);
    if (t < now - 86_400_000 * 180) t = at(++year); // across new year
    return Math.round(t / 1000);
  } catch {
    return null; // unknown time zone
  }
}

/**
 * The limit lines of Claude Code's /usage, e.g. "Current session: 13% used ·
 * … · resets Dec 16, 9:50am (America/Los_Angeles)" → "5-hour limit: 13% used,
 * resets <t:…:R>".
 */
export function usageLimits(report: string, now = Date.now()): string[] {
  const out: string[] = [];
  for (const line of report.split('\n')) {
    const m = line.match(/^\s*Current (session|week)(?:\s*\(([^)]+)\))?:\s*(\d+(?:\.\d+)?)% used(.*)$/i);
    if (!m) continue;
    const which = m[1]!.toLowerCase() === 'session' ? '5-hour' : m[2] && !/^all models$/i.test(m[2]) ? `7-day (${m[2]})` : '7-day';
    const reset = m[4]!.match(/resets\s+(.+)$/i)?.[1];
    const at = reset ? parseReset(reset, now) : null;
    out.push(`${which} limit: ${m[3]}% used${at ? `, resets <t:${at}:R>` : reset ? `, resets ${reset}` : ''}`);
  }
  return out;
}
