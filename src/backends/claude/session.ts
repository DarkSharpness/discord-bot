// A running Claude Code session, seen through the two journals of its run.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Answer, ContextReport, Cursor, Event, Lookup, Outcome, RunRef, Session, Step, When } from '../../core/backend.ts';
import { promptText } from '../../core/envelope.ts';
import { UserError } from '../../core/errors.ts';
import type { Input, InputId } from '../../core/input.ts';
import { append, follow, read } from '../../host/journal.ts';
import { eventsFile } from '../../host/keeper.ts';
import { followRun, keeperOf, stopRun } from '../../host/run.ts';
import type { Tmux } from '../../host/tmux.ts';
import { stepOf } from '../steps.ts';

type Json = Record<string, any>;

export const PLUGIN = 'discord-relay';
const CONTEXT_MS = 30_000;

const OUTCOMES: Record<string, Outcome> = { answer: 'answered', aborted: 'interrupted' };
/** What Claude Code waits for when no request says so. */
const MENUS = new Set(['dialog open', 'goal proposal', 'sandbox request', 'worker request']);
/** Prompts that Claude Code writes itself. */
const OWN_ORIGINS = new Set(['plugin', 'task-notification', 'engine']);

export class ClaudeSession implements Session {
  private readonly tmux: Tmux;
  private readonly run: RunRef;
  private readonly cwd: string;

  constructor(tmux: Tmux, run: RunRef, cwd: string) {
    this.tmux = tmux;
    this.run = run;
    this.cwd = cwd;
  }

  private get commands(): string {
    return join(this.run.dir, 'commands.jsonl');
  }

  /** Every command has an id: the mod carries it out once, even if it is loaded again. */
  private send(command: { type: string; id?: string; [field: string]: unknown }): string {
    const id = command.id ?? randomUUID();
    append(this.commands, { ...command, id });
    return id;
  }

  async submit(input: Input, when: When): Promise<void> {
    this.send({ type: 'submit', id: input.id, text: promptText(input), asUser: input.origin.type === 'person', steer: when === 'steer' });
  }

  async interrupt(): Promise<void> {
    this.send({ type: 'interrupt' });
  }

  async answer(request: string, answer: Answer): Promise<boolean> {
    this.send({ type: 'answer', request, answer });
    return true;
  }

  stop(): Promise<void> {
    return stopRun(this.tmux, this.run);
  }

  async context(): Promise<ContextReport> {
    const { end } = await readAll(eventsFile(this.run.dir));
    const id = this.send({ type: 'context' });
    for await (const { record } of follow(eventsFile(this.run.dir), end, AbortSignal.timeout(CONTEXT_MS))) {
      if (record.type === 'context' && record.id === id) return contextReport(record.usage as Json, record.model as string);
      if (record.type === 'failed' && record.id === id) throw new UserError(String(record.reason));
    }
    throw new UserError('Claude Code did not report its context usage.');
  }

  async lookup(input: InputId): Promise<Lookup> {
    const commands = await readAll(this.commands);
    if (!commands.records.some((c) => c.type === 'submit' && c.id === input)) return { type: 'absent' };
    const { records } = await readAll(eventsFile(this.run.dir));
    const receipt = records.find((e) => e.type === 'input-read' && e.input === input);
    if (receipt) return { type: 'read', turn: String(receipt.turn) };
    if (await keeperOf(this.run)) return { type: 'pending' };
    const taken = records.find((e) => e.type === 'taken' && e.id === input);
    if (!taken) return { type: 'absent' };
    // Taken, but the process ended before it could report more. Inputs go one at
    // a time, so a later prompt of ours in the history can only be this one.
    const transcript = records.findLast((e) => e.type === 'ready')?.transcript as string | undefined;
    if (!transcript) return { type: 'unknown' };
    const history = await readFile(transcript, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''; // nothing was ever said
      throw error;
    });
    const row = history.split('\n').filter((line) => line.includes(PLUGIN)).map(parse).find((r) => isOurs(r) && Date.parse(r.timestamp) >= taken.at);
    return row ? { type: 'read', turn: row.uuid } : { type: 'absent' };
  }

  async *events(after: Cursor | undefined, signal: AbortSignal): AsyncGenerator<{ cursor: Cursor; event: Event }> {
    let background: number | undefined;
    for await (const { record, end } of followRun(this.tmux, this.run, Number(after ?? 0), signal)) {
      if (record.type === 'background') background = record.count as number;
      const event = await this.translate(record, background);
      if (event) yield { cursor: String(end), event };
    }
  }

  private async translate(r: Json, background: number | undefined): Promise<Event | undefined> {
    switch (r.type) {
      case 'ready':
        return { type: 'ready', session: r.session };
      case 'said':
        return r.agent ? undefined : { type: 'text', text: r.text };
      case 'called':
        // Questions are shown as requests.
        return r.agent || r.tool === 'AskUserQuestion' ? undefined : { type: 'tool', step: this.step(r) };
      case 'prompt':
        return OWN_ORIGINS.has(r.origin?.kind) ? undefined : { type: 'terminal-input', text: r.text, ...(r.origin?.kind === 'peer' && { from: String(r.origin.name ?? 'another session') }) };
      case 'turn-complete': {
        const outcome = OUTCOMES[r.reason] ?? 'error';
        return { type: 'turn-end', turn: r.turn, outcome, ...(background !== undefined && { background }), ...(r.point && { point: r.point }), ...(outcome === 'error' && { error: r.answer || r.reason }) };
      }
      case 'state':
        return { type: 'menu', what: r.status === 'waiting' && MENUS.has(r.waitingFor) ? r.waitingFor : null };
      case 'subagent':
        return { type: 'subagent', id: r.id, label: r.label, state: r.state, ...(r.state === 'ended' && { steps: await this.stepsOf(r.id) }) };
      // The mod and the hooks report these as the relay wants them.
      case 'input-read': case 'input-rejected': case 'turn-start': case 'turn-end': case 'text': case 'request': case 'request-closed':
      case 'compacting': case 'compacted': case 'warning': case 'detached': case 'exited':
        return r as Event;
      default:
        return undefined;
    }
  }

  private step(r: Json): Step {
    return stepOf(r.tool, r.input, this.cwd);
  }

  private async stepsOf(agent: string): Promise<Step[]> {
    const { records } = await readAll(eventsFile(this.run.dir));
    return records.filter((r) => r.type === 'called' && r.agent === agent).map((r) => this.step(r));
  }
}

async function readAll(file: string): Promise<{ records: Json[]; end: number }> {
  const records: Json[] = [];
  let end = 0;
  for await (const entry of follow(file, 0, new AbortController().signal, () => true)) {
    records.push(entry.record);
    end = entry.end;
  }
  return { records, end };
}

function parse(line: string): Json {
  try {
    return JSON.parse(line) as Json;
  } catch {
    return {}; // the last line of a killed process may be cut short
  }
}

/** A prompt of the relay's: one that began a turn, or one that was read during it. */
function isOurs(row: Json): boolean {
  const origin = row.origin ?? row.attachment?.origin;
  return origin?.kind === 'plugin' && origin.name === PLUGIN;
}

const WINDOWS: Record<string, string> = { five_hour: '5-hour', seven_day: '7-day' };

function contextReport({ context, rateLimits }: Json, model: string): ContextReport {
  const breakdown = context.breakdown as Json | undefined;
  return {
    model,
    used: context.tokens ?? breakdown?.totalTokens ?? 0,
    total: breakdown?.rawMaxTokens ?? context.window,
    categories: ((breakdown?.categories ?? []) as Json[]).map(({ name, tokens }) => ({ name, tokens })),
    limits: ((rateLimits ?? []) as Json[]).map(({ kind, percentUsed, resetsAt }) =>
      `${WINDOWS[kind] ?? kind} limit: ${percentUsed}% used${resetsAt ? `, resets <t:${Math.round(Date.parse(resetsAt) / 1000)}:R>` : ''}`),
  };
}
