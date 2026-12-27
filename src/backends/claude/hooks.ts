// Hooks in the settings file, for what an organization's guard keeps from the
// mod: questions, permission prompts, plans, compactions, what still runs when
// a turn ends, and a final answer that the mod was not allowed to pass on.
//
//   node hooks.ts   (the event comes on stdin, the run directory from RELAY_RUN_DIR)
import { stat } from 'node:fs/promises';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Answer, Request } from '../../core/backend.ts';
import { append, follow, read } from '../../host/journal.ts';
import { eventsFile } from '../../host/keeper.ts';
import { commandsFile, type Json } from '../journal-session.ts';
import { stepOf } from '../steps.ts';

const ALLOW = { id: 'allow', label: 'Allow' };
const DENY = { id: 'deny', label: 'Deny' };
const PLAN_CHOICES = [
  { id: 'auto', label: 'Approve, use auto mode' },
  { id: 'acceptEdits', label: 'Approve, accept edits' },
  { id: 'deny', label: 'Keep planning' },
];

function requestFrom({ tool_name: tool, tool_input: input, cwd }: Json, id: string): Request {
  switch (tool) {
    case 'AskUserQuestion':
      return { id, type: 'question', questions: (input.questions as Json[]).map((q, i) => ({
        id: String(i), text: q.question, multiple: q.multiSelect === true, freeText: true,
        options: (q.options as Json[]).map(({ label, description }) => ({ id: label, label, description })),
      })) };
    case 'ExitPlanMode':
      return { id, type: 'plan', plan: String(input?.plan ?? ''), choices: PLAN_CHOICES };
    default: {
      const { summary, detail } = stepOf(tool, input, cwd ?? '', Infinity);
      return { id, type: 'approval', title: summary, ...(detail && { detail }), choices: [ALLOW, DENY] };
    }
  }
}

function decisionFrom(answer: Answer, { tool_name: tool, tool_input: input }: Json): Json {
  switch (answer.type) {
    case 'dismiss':
      return { behavior: 'deny', message: 'Nobody is available to answer. Decide yourself, or do without, and say so.' };
    case 'answers': {
      const answers = Object.fromEntries((input.questions as Json[]).map((q, i) => {
        const { options = [], text = '' } = answer.answers[i] ?? {};
        return [q.question, [...options, ...(text ? [text] : [])].join(', ')];
      }));
      return { behavior: 'allow', updatedInput: { ...input, answers } };
    }
    case 'choice':
      if (answer.choice === 'deny') return { behavior: 'deny', message: 'The user said no.' };
      if (tool !== 'ExitPlanMode') return { behavior: 'allow' };
      return { behavior: 'allow', updatedInput: input, updatedPermissions: [{ type: 'setMode', mode: answer.choice, destination: 'session' }] };
  }
}

/** Wait for an answer from the relay. The terminal shows its own dialog meanwhile, and Claude Code does not end this process when that is answered. */
async function askRelay(dir: string, event: Json): Promise<Json | undefined> {
  const events = eventsFile(dir);
  const commands = commandsFile(dir);
  const [from, answersFrom] = [(await read(events)).end, (await read(commands)).end];
  const request = requestFrom(event, String(event.tool_use_id ?? process.pid));
  append(events, { type: 'request', request });
  const done = new AbortController();
  const answered = (async () => {
    for await (const { record } of follow(commands, answersFrom, done.signal)) {
      if (record.type === 'answer' && record.request === request.id) return decisionFrom(record.answer as Answer, event);
    }
  })();
  const closed = (async () => {
    for await (const { record } of follow(events, from, done.signal)) if (record.type === 'state' && record.status !== 'waiting') return;
  })();
  const decision = await Promise.race([answered, closed]);
  done.abort();
  append(events, { type: 'request-closed', id: request.id, by: decision ? 'relay' : 'terminal' });
  return decision as Json | undefined;
}

/** How much of the journal is searched for the end of the turn. */
const TAIL = 1 << 20;
/** The mod's report may still be on its way. */
const REPORT_MS = 1000;

/** The last thing that the mod reported the agent to have said in this turn. */
async function lastSaid(file: string): Promise<string | undefined> {
  const size = await stat(file).then((s) => s.size, () => 0);
  const records: Json[] = (await read(file, Math.max(0, size - TAIL))).entries.map((e) => e.record);
  return records.slice(records.findLastIndex((r) => r.type === 'turn-start') + 1).findLast((r) => r.type === 'said' && !r.agent)?.text;
}

/**
 * The guard refuses everything a mod sends that names certain files, such as Claude's settings, even if the
 * agent only talks about them. So the final answer is added here if it did not arrive.
 */
async function completeAnswer(file: string, answer: string): Promise<void> {
  const same = (said = ''): boolean => said.trim().endsWith(answer) || (!!said.trim() && answer.endsWith(said.trim()));
  for (const end = Date.now() + REPORT_MS; !same(await lastSaid(file)); await sleep(100)) {
    if (Date.now() >= end) return append(file, { type: 'said', text: answer });
  }
}

const FINISHED = new Set(['completed', 'failed', 'killed', 'stopped']);

if (import.meta.main) {
  const dir = process.env.RELAY_RUN_DIR!;
  const event = JSON.parse(await text(process.stdin)) as Json;
  if (event.hook_event_name === 'Stop') {
    const answer = String(event.last_assistant_message ?? '').trim();
    if (answer) await completeAnswer(eventsFile(dir), answer);
    const running = ((event.background_tasks ?? []) as Json[]).filter((task) => !FINISHED.has(task.status)).length;
    append(eventsFile(dir), { type: 'background', count: running + (event.session_crons?.length ?? 0) });
  } else if (event.hook_event_name === 'PreCompact') {
    // A subagent's compaction does not concern the thread. One that fails or is cancelled has no end of its own.
    if (!event.agent_id) append(eventsFile(dir), { type: 'compacting' });
  } else if (event.hook_event_name === 'PostCompact') {
    if (!event.agent_id) append(eventsFile(dir), { type: 'compacted', auto: event.trigger === 'auto' });
  } else if (event.hook_event_name === 'PermissionRequest') {
    const decision = await askRelay(dir, event);
    if (decision) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
  }
  process.exit(0);
}
