// What codex app-server's messages mean to the relay.
import { basename } from 'node:path';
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

export function contextReport(model: string | undefined, usage: Json, limits: Json): ContextReport {
  return {
    model,
    used: usage.last.totalTokens,
    ...(usage.modelContextWindow && { total: usage.modelContextWindow }),
    categories: [], // Codex reports no breakdown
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
