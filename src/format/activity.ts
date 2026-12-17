// A run of tool calls between two pieces of agent text, shown the way the
// Claude app folds them: one line, the steps behind an "expand" button.
// Shared by every agent kind: Claude adds the description it writes for a
// Bash call; Codex has none, so its line names the latest step.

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
  [/^(Read|NotebookRead|view_image|read_file|LS|view_file|view_file_outline|view_code_item)$/i, 'read'],
  [/^(Edit|MultiEdit|Write|NotebookEdit|apply_patch|write_file|write_to_file|replace_file_content|multi_replace_file_content)$/i, 'edit'],
  [/^(Grep|Glob|find|search_files|grep_files|list_dir|grep_search|find_by_name|codebase_search)$/i, 'search'],
  [/^(WebFetch|WebSearch|web_search|web\.run|web_fetch|search_query|search_web|read_url_content|browser_\w+)$/i, 'web'],
  [/^(Agent|Task|spawn_agent|wait_agent|TaskOutput)$/i, 'agent'],
  [/(SendMessage|send_message)$/i, 'message'],
  [/^(TodoWrite|update_plan|TaskCreate|TaskUpdate)$/i, 'plan'],
];

/** The kind of tool a step ran; for a Codex `exec` naming several tools, the first. */
export function stepKind(step: Step): Kind {
  const name = step.summary.split(' · ')[0]!.split(',')[0]!.trim();
  return KINDS.find(([re]) => re.test(name))?.[1] ?? 'other';
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const PHRASE: Record<Kind, (n: number) => string> = {
  command: (n) => plural(n, 'command'),
  read: (n) => `read ${plural(n, 'file')}`,
  edit: (n) => plural(n, 'edit'),
  search: (n) => plural(n, 'search', 'searches'),
  web: (n) => plural(n, 'web lookup'),
  agent: (n) => plural(n, 'subagent'),
  message: (n) => plural(n, 'message'),
  plan: (n) => plural(n, 'plan update'),
  other: (n) => plural(n, 'other tool'),
};

/** "3 commands, read 2 files, 1 edit": steps counted by kind, in order of first use. */
export function countSteps(steps: readonly Step[]): string {
  const counts = new Map<Kind, number>();
  for (const step of steps) counts.set(stepKind(step), (counts.get(stepKind(step)) ?? 0) + 1);
  return [...counts].map(([kind, n]) => PHRASE[kind](n)).join(', ');
}

const tick = (s: string) => s.replaceAll('`', 'ˋ');

/** A step as one line: its description, else the tool and its main argument. */
export function stepLabel(step: Step): string {
  if (step.description) return tick(step.description);
  const [name, ...rest] = step.summary.split(' · ');
  const detail = rest.join(' · ');
  return detail ? `${name} \`${tick(detail)}\`` : name!;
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

/** The expanded view: every step, one per line, with its full detail. */
export function activityDetails(steps: readonly Step[]): string[] {
  return steps.map((step) => {
    const [name, ...rest] = step.summary.split(' · ');
    const detail = step.detail ?? rest.join(' · ');
    const block = !detail ? '' : detail.includes('\n') ? `\n\`\`\`\n${detail.replaceAll('```', 'ˋˋˋ')}\n\`\`\`` : `\n\`${tick(detail)}\``;
    return `🔧 **${name}**${step.description ? ` — ${step.description}` : ''}${block}`;
  });
}
