// What codex app-server's messages mean to the relay.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { Answer, Choice, ContextReport, Request, Step } from '../../core/backend.ts';
import type { Json } from '../journal-session.ts';
import { stepOf } from '../steps.ts';

/** The tool call an item stands for, if it is one. */
export function stepFrom(item: Json, cwd: string, max?: number): Step | undefined {
  switch (item.type) {
    case 'commandExecution': return stepOf('Shell', { command: commandLine(item) }, cwd, max);
    case 'fileChange': return stepOf('Edit', (item.changes as Json[]).map(({ path }) => stepOf('', { path }, cwd).detail).join(', '), cwd, max);
    case 'mcpToolCall': return stepOf(`${item.server}.${item.tool}`, item.arguments, cwd, max);
    case 'dynamicToolCall': return stepOf(item.tool, item.arguments, cwd, max);
    case 'webSearch': return stepOf('WebSearch', { query: item.query }, cwd, max);
    case 'imageView': return stepOf('ViewImage', { path: item.path }, cwd, max);
    default: return undefined;
  }
}

/** The command without the shell that runs it, as far as Codex could take it apart. */
function commandLine({ command, commandActions }: Json): string {
  return commandActions?.length === 1 ? commandActions[0].command : String(command ?? '');
}

export const subagentLabel = ({ agentPath }: Json): string => basename(String(agentPath));

export const textOf = (message: Json): string => (message.content as Json[]).map((part) => part.text ?? `[${part.type}]`).join('\n');

const APPROVE: Choice[] = [
  { id: 'accept', label: 'Allow' },
  { id: 'acceptForSession', label: 'Allow for this session' },
  { id: 'decline', label: 'Deny' },
];

/** A request the relay can show and answer; undefined for one that only the TUI understands. */
export function requestFrom(id: string, method: string, params: Json, item: Json | undefined, cwd: string): Request | undefined {
  const approval = (step: Step): Request => {
    const detail = [params.reason, step.detail].filter(Boolean).join('\n');
    return { id, type: 'approval', title: step.summary, ...(detail && { detail }), choices: APPROVE };
  };
  switch (method) {
    case 'item/commandExecution/requestApproval': return approval(stepOf('Shell', { command: commandLine(params) }, cwd, Infinity));
    case 'item/fileChange/requestApproval': return approval((item && stepFrom(item, cwd, Infinity)) ?? { summary: 'Edit' });
    case 'item/permissions/requestApproval': return approval({ summary: 'More permissions', detail: JSON.stringify(params.permissions) });
    case 'item/tool/requestUserInput':
      return { id, type: 'question', questions: (params.questions as Json[]).map((q) => ({
        id: q.id, text: q.question, multiple: false, freeText: q.isOther || !q.options?.length,
        options: ((q.options ?? []) as Json[]).map(({ label, description }) => ({ id: label, label, description })),
      })) };
    default: return undefined;
  }
}

const NOBODY = 'Nobody is available to answer. Decide yourself and say what you decided.';

export function replyFrom(method: string, params: Json, answer: Answer): Json {
  if (method === 'item/tool/requestUserInput') {
    const given = answer.type === 'answers' ? answer.answers : {};
    return { answers: Object.fromEntries((params.questions as Json[]).map(({ id }) => {
      const { options = [], text = '' } = given[id] ?? {};
      const answers = [...options, ...(text ? [text] : [])];
      return [id, { answers: answers.length ? answers : [NOBODY] }];
    })) };
  }
  const decision = answer.type === 'choice' ? answer.choice : 'decline';
  if (method !== 'item/permissions/requestApproval') return { decision };
  const { network, fileSystem } = params.permissions;
  return {
    permissions: decision === 'decline' ? {} : { ...(network && { network }), ...(fileSystem && { fileSystem }) },
    scope: decision === 'acceptForSession' ? 'session' : 'turn',
  };
}

export function formatLimits(limits: Json): string[] {
  const out = [limits?.primary, limits?.secondary].filter(Boolean).map(({ usedPercent, windowDurationMins: minutes, resetsAt }) =>
    `${span(minutes)} limit: ${usedPercent}% used${resetsAt ? `, resets <t:${resetsAt}:R>` : ''}`);
  if (limits?.credits?.hasCredits && !limits.credits.unlimited && Number(limits.credits.balance) > 0) {
    out.push(`credits: $${limits.credits.balance}`);
  }
  return out;
}

export interface CodexWindowConfig {
  modelContextWindow?: number | null;
  autoCompactTokenLimit?: number | null;
}

export interface CodexModelWindow {
  contextWindow?: number;
  effectivePercent?: number;
}

const codexHomeDir = () => process.env.CODEX_HOME || join(homedir(), '.codex');

/** Read top-level numeric context keys from `~/.codex/config.toml`, ignoring section tables. */
export function readCodexLocalConfig(home = codexHomeDir()): CodexWindowConfig | undefined {
  try {
    const text = readFileSync(join(home, 'config.toml'), 'utf8');
    const cfg: CodexWindowConfig = {};
    for (const raw of text.split('\n')) {
      const line = raw.replace(/#.*$/, '').trim();
      if (!line) continue;
      if (line.startsWith('[')) break;
      const match = /^(model_context_window|model_auto_compact_token_limit)\s*=\s*(\d+)$/.exec(line);
      if (!match) continue;
      if (match[1] === 'model_context_window') cfg.modelContextWindow = Number(match[2]);
      else cfg.autoCompactTokenLimit = Number(match[2]);
    }
    return cfg.modelContextWindow !== undefined || cfg.autoCompactTokenLimit !== undefined ? cfg : undefined;
  } catch {
    return undefined;
  }
}

/** Look up a model's default window and effective percentage from `~/.codex/models_cache.json`. */
export function readCodexCatalogWindow(model: string | undefined, home = codexHomeDir()): CodexModelWindow | undefined {
  if (!model) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(join(home, 'models_cache.json'), 'utf8')) as { models?: Json[] };
    const entry = parsed.models?.find((m) => m.slug === model || m.id === model);
    if (!entry) return undefined;
    return {
      ...(typeof entry.context_window === 'number' && { contextWindow: entry.context_window }),
      ...(typeof entry.effective_context_window_percent === 'number' && { effectivePercent: entry.effective_context_window_percent }),
    };
  } catch {
    return undefined;
  }
}

/**
 * Resolve Codex's raw context window and autocompact buffer.
 * `thread/tokenUsage/updated` reports `modelContextWindow` already scaled by `effective_context_window_percent`
 * (typically 95%), while `config/read` and `models_cache.json` provide the unscaled window and any explicit
 * `model_auto_compact_token_limit`. Codex compacts at 90% of the unscaled window, or earlier if that limit is
 * lower [S 0.180.0, ModelInfo::auto_compact_token_limit]. When `requireMatch` is true (host-file fallback for pre-restart hosts),
 * only accept `configured` if scaling reproduces `effectiveWindow`.
 */
export function resolveCodexWindow(
  effectiveWindow: number | undefined,
  configured?: CodexWindowConfig,
  catalog?: CodexModelWindow,
  requireMatch = false,
): { total?: number; buffer?: number } {
  if (!effectiveWindow || effectiveWindow <= 0) return {};
  const pct = catalog?.effectivePercent && catalog.effectivePercent > 0 && catalog.effectivePercent <= 100 ? catalog.effectivePercent : 95;
  const matchesEffective = (raw: number) => Math.round((raw * pct) / 100) === effectiveWindow;

  let rawWindow: number | undefined;
  let configMatched = !requireMatch;
  if (configured?.modelContextWindow && configured.modelContextWindow >= effectiveWindow) {
    if (!requireMatch || matchesEffective(configured.modelContextWindow)) {
      rawWindow = configured.modelContextWindow;
      configMatched = true;
    }
  }
  if (!rawWindow && catalog?.contextWindow && catalog.contextWindow > effectiveWindow && matchesEffective(catalog.contextWindow)) {
    rawWindow = catalog.contextWindow;
    configMatched = true;
  }
  const total = rawWindow ?? effectiveWindow;
  const compactLimit = Math.min(
    effectiveWindow,
    ...(rawWindow ? [Math.floor((rawWindow * 9) / 10)] : []),
    ...(configMatched && configured?.autoCompactTokenLimit ? [configured.autoCompactTokenLimit] : []),
  );
  const buffer = total > compactLimit ? total - compactLimit : 0;
  return { total, ...(buffer > 0 && { buffer }) };
}

export function contextReport(
  model: string | undefined,
  usage: Json,
  limits: Json,
  configured?: CodexWindowConfig,
  catalog?: CodexModelWindow,
): ContextReport {
  const { total, buffer } = resolveCodexWindow(usage.modelContextWindow, configured, catalog);
  return {
    model,
    used: usage.last.totalTokens,
    ...(total && { total }),
    categories: buffer ? [{ name: 'Autocompact buffer', tokens: buffer }] : [],
    limits: formatLimits(limits),
  };
}

function span(minutes: number | null): string {
  if (!minutes) return 'Usage';
  return minutes >= 1440 ? `${Math.round(minutes / 1440)}-day` : `${Math.round(minutes / 60)}-hour`;
}

/**
 * Parameters of `thread/inject_items`: instructions at the end of the conversation, without a turn. A fork keeps
 * those of its original, at the start, until it compacts.
 */
export const noteItem = (threadId: string, text: string): Json => ({
  threadId, items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] }],
});
