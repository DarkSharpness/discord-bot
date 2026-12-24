// A run of tool calls between two pieces of agent text, shown the way the
// Claude app folds them: one line, the steps behind an "expand" button.
// Shared by every agent kind: Claude adds the description it writes for a
// Bash call; Codex has none, so its line names the latest step.

import { isAbsolute, relative } from 'node:path';

/** One tool call: `summary` is "Name · detail" (see summarizeTool). */
export interface Step {
  summary: string;
  /** The main argument in full, for the expanded view. */
  detail?: string;
  /** What the agent said the step does (Claude's Bash `description`), if anything. */
  description?: string;
}

type Kind = 'command' | 'read' | 'edit' | 'search' | 'web' | 'agent' | 'message' | 'plan' | 'other';

const KINDS: [RegExp, Kind][] = [
  [/^(Bash|BashOutput|KillShell|exec_command|write_stdin|shell|local_shell|unified_exec|exec|run_command|command_status|send_command_input)$/i, 'command'],
  [/^(Read|NotebookRead|view_image|ViewImage|read_file|LS|view_file|view_file_outline|view_code_item)$/i, 'read'],
  [/^(Edit|MultiEdit|Write|NotebookEdit|apply_patch|write_file|write_to_file|replace_file_content|multi_replace_file_content)$/i, 'edit'],
  [/^(Grep|Glob|find|search_files|grep_files|list_dir|grep_search|find_by_name|codebase_search)$/i, 'search'],
  [/^(WebFetch|WebSearch|web_search|web\.run|web_fetch|search_query|search_web|read_url_content|browser_\w+)$/i, 'web'],
  [/^(Agent|Task|spawn_agent|spawn_subagent|wait_agent|TaskOutput|invoke_subagent|define_subagent)$/i, 'agent'],
  [/(SendMessage|send_message)$/i, 'message'],
  [/^(TodoWrite|update_plan|TaskCreate|TaskUpdate)$/i, 'plan'],
];

/** The first tool that a step names: "mcp__github__get_issue" and "github.get_issue" are the same; the relay's own go without a server. */
function toolName(step: Step): string {
  const name = step.summary.split(' · ')[0]!.split(',')[0]!.trim();
  return name.replace(/^mcp__(.+?)__/, '$1.').replace(/^(discord-)?relay\./, '');
}

/** The kind of tool a step ran; for a Codex `exec` naming several tools, the first. */
export function stepKind(step: Step): Kind {
  const name = toolName(step);
  return KINDS.find(([re]) => re.test(name))?.[1] ?? 'other';
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const PHRASE: Record<Exclude<Kind, 'other'>, (n: number) => string> = {
  command: (n) => plural(n, 'command'),
  read: (n) => `read ${plural(n, 'file')}`,
  edit: (n) => plural(n, 'edit'),
  search: (n) => plural(n, 'search', 'searches'),
  web: (n) => plural(n, 'web lookup'),
  agent: (n) => plural(n, 'subagent'),
  message: (n) => plural(n, 'message'),
  plan: (n) => plural(n, 'plan update'),
};

/** More tools without a kind than this are not named. */
const MAX_NAMED = 3;

/** "3 commands, read 2 files, `list_agents`, 1 edit": steps counted by kind, else by tool, in order of first use. */
export function countSteps(steps: readonly Step[]): string {
  const counts = new Map<string, { n: number; phrase(n: number): string }>();
  let more = 0;
  for (const step of steps) {
    const kind = stepKind(step);
    const name = toolName(step);
    const key = kind === 'other' ? `tool ${name}` : kind;
    const known = counts.get(key);
    if (known) known.n++;
    else if (kind !== 'other') counts.set(key, { n: 1, phrase: PHRASE[kind] });
    else if ([...counts.keys()].filter((k) => k.startsWith('tool ')).length < MAX_NAMED) counts.set(key, { n: 1, phrase: (n) => `\`${tick(name)}\`${n > 1 ? ` ×${n}` : ''}` });
    else more++;
  }
  return [...[...counts.values()].map(({ n, phrase }) => phrase(n)), ...(more ? [plural(more, 'other tool')] : [])].join(', ');
}

const tick = (s: string) => s.replaceAll('`', 'ˋ');

/** A step as one line: its description, else the tool and its main argument. */
export function stepLabel(step: Step): string {
  if (step.description) return tick(step.description);
  const [names, ...rest] = step.summary.split(' · ');
  const name = names!.includes(',') ? names! : toolName(step);
  const detail = rest.join(' · ');
  return detail ? `${name} \`${tick(detail)}\`` : name;
}

/**
 * The folded line. While the run goes on: the latest step and the count so
 * far. Once it is over: steps counted by kind, then the last description
 * given, if any.
 */
export function activityLine(steps: readonly Step[], done: boolean): string {
  const last = steps.at(-1);
  if (!last) return '';
  if (!done) return `-# 🔧 ${stepLabel(last)}${steps.length > 1 ? ` · ${steps.length} steps` : ''}`;
  const described = steps.findLast((s) => s.description)?.description;
  return `-# 🔧 ${countSteps(steps)}${described ? ` — ${tick(described)}` : ''}`;
}

const KIND_ICON: Record<Kind, string> = {
  command: '💻',
  read: '📖',
  edit: '✏️',
  search: '🔎',
  web: '🌐',
  agent: '🤖',
  message: '📨',
  plan: '📋',
  other: '🔧',
};

/** Shorten an absolute path relative to `cwd` (if inside it) or to its last 3 segments. */
export function shortenPath(value: string, cwd?: string): string {
  if (!isAbsolute(value) || /\s/.test(value)) return value;
  let out = value;
  if (cwd) {
    const rel = relative(cwd, value);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) out = rel;
  }
  const parts = out.split('/').filter(Boolean);
  if (out === value && parts.length > 3) return `…/${parts.slice(-3).join('/')}`;
  if (out.length > 70 && parts.length > 3) return `…/${parts.slice(-3).join('/')}`;
  return out;
}

const clipLine = (s: string, n: number) => {
  const line = s.split('\n').find((l) => l.trim())?.trim() ?? '';
  const cut = line.length > n || s.trim().includes('\n');
  return cut ? `${line.slice(0, n - 1).trimEnd()}…` : line;
};

/** Level 1 (compact summary): one line per step, using model description or shortened arg. */
export function activitySummary(steps: readonly Step[], cwd?: string): string[] {
  return steps.map((step, i) => {
    const icon = KIND_ICON[stepKind(step)];
    const [name, ...rest] = step.summary.split(' · ');
    if (step.description) return `${i + 1}. ${icon} **${name}** — ${tick(clipLine(step.description, 100))}`;
    const rawArg = (step.detail && isAbsolute(step.detail) && !/\s/.test(step.detail) ? step.detail : rest.join(' · ')).trim();
    if (!rawArg) return `${i + 1}. ${icon} **${name}**`;
    const short = clipLine(shortenPath(rawArg, cwd), 80);
    return `${i + 1}. ${icon} **${name}** \`${tick(short)}\``;
  });
}

/** The expanded view: every step, one per line, with its full detail. */
export function activityDetails(steps: readonly Step[]): string[] {
  return steps.map((step) => {
    const [name, ...rest] = step.summary.split(' · ');
    const detail = step.detail ?? rest.join(' · ');
    const block = !detail ? '' : detail.includes('\n') ? `\n\`\`\`\n${detail.replaceAll('```', 'ˋˋˋ')}\n\`\`\`` : `\n\`${tick(detail)}\``;
    return `🔧 **${name}**${step.description ? ` — ${step.description}` : ''}${block}`;
  });
}

function numberedDetails(steps: readonly Step[]): string[] {
  return steps.map((step, i) => {
    const icon = KIND_ICON[stepKind(step)];
    const [name, ...rest] = step.summary.split(' · ');
    const detail = step.detail ?? rest.join(' · ');
    const block = !detail ? '' : detail.includes('\n') ? `\n\`\`\`\n${detail.replaceAll('```', 'ˋˋˋ')}\n\`\`\`` : `\n\`${tick(detail)}\``;
    return `${i + 1}. ${icon} **${name}**${step.description ? ` — ${step.description}` : ''}${block}`;
  });
}

function trimPiece(piece: string, max: number): string {
  if (piece.length <= max) return piece;
  const cut = piece.slice(0, max - 5);
  const fences = (cut.match(/```/g) ?? []).length;
  return fences % 2 === 1 ? `${cut}…\n\`\`\`` : `${cut}…`;
}

export interface ActivityPage {
  content: string;
  page: number;
  totalPages: number;
}

/** Paginate steps into Discord-sized pages for either Level 1 (summary) or Level 2 (details). */
export function paginateActivity(
  steps: readonly Step[],
  mode: 'summary' | 'details',
  page = 0,
  cwd?: string,
  maxChars = 1780,
  sourceUrl?: string,
): ActivityPage {
  const entries = mode === 'summary' ? activitySummary(steps, cwd) : numberedDetails(steps);
  const pages: { text: string; start: number; end: number }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const piece = trimPiece(entries[i]!, maxChars);
    const cur = pages.at(-1);
    if (cur && cur.text.length + piece.length + 1 <= maxChars) {
      cur.text += `\n${piece}`;
      cur.end = i + 1;
    } else {
      pages.push({ text: piece, start: i + 1, end: i + 1 });
    }
  }
  const totalPages = Math.max(1, pages.length);
  const clamped = Math.min(Math.max(0, page), totalPages - 1);
  const current = pages[clamped];
  const label = mode === 'summary' ? 'Summary' : 'Details';
  const count = `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`;
  const range =
    totalPages > 1 && current
      ? `Steps ${current.start}–${current.end} / ${steps.length} · ${label} (Page ${clamped + 1}/${totalPages})`
      : `${count} · ${label}`;
  const back = sourceUrl ? ` · [↩ Back to message](${sourceUrl})` : '';
  return { content: `**${range}**${back}\n${current?.text ?? ''}`, page: clamped, totalPages };
}
