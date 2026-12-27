// A running Claude Code session, seen through the two journals of its run.
import { readFile } from 'node:fs/promises';
import type { ContextReport, Event, Lookup, Outcome, RunRef, Step } from '../../core/backend.ts';
import type { InputId } from '../../core/input.ts';
import type { Tmux } from '../../host/tmux.ts';
import { JournalSession, type Json } from '../journal-session.ts';
import { stepOf } from '../steps.ts';

export const PLUGIN = 'discord-relay';

const OUTCOMES: Record<string, Outcome> = { answer: 'answered', aborted: 'interrupted' };
/** What Claude Code waits for when no request says so. */
const MENUS = new Set(['dialog open', 'goal proposal', 'sandbox request', 'worker request']);
/** Prompts that Claude Code writes itself. */
const OWN_ORIGINS = new Set(['plugin', 'task-notification', 'engine']);

export class ClaudeSession extends JournalSession {
  private readonly cwd: string;
  readonly startupWarning?: string;

  constructor(tmux: Tmux, run: RunRef, cwd: string, warning?: string) {
    super(tmux, run);
    this.cwd = cwd;
    this.startupWarning = warning;
  }

  recall(input: InputId): Promise<boolean> {
    return this.takeBack(input);
  }

  protected override contextReport({ usage, model }: Json): ContextReport {
    return contextReport(usage, model);
  }

  protected async lookupInHistory(input: InputId): Promise<Lookup> {
    // Taken, but the process ended before it could report more. Claude reads them in the order in which
    // they were taken, so the first later prompt of ours in the history is the first in doubt, and so on.
    const { records } = await this.records();
    const settled = new Set(records.flatMap((e) => (e.type === 'input-read' || e.type === 'input-rejected' ? [e.input] : [])));
    const inputs = new Set((await this.commands()).flatMap((c) => (c.type === 'submit' ? [c.id] : [])));
    const taken = records.filter((e) => e.type === 'taken' && inputs.has(e.id));
    const since = taken.slice(taken.findIndex((e) => !settled.has(e.id)))
      // A slash command is no prompt; its turn has its own id.
      .filter((e) => !records.some((r) => r.input === e.id && (r.type === 'input-rejected' || (r.type === 'input-read' && r.turn === e.id))));
    const transcript = records.findLast((e) => e.type === 'ready')?.transcript as string | undefined;
    if (!transcript) return { type: 'unknown' };
    const history = await readFile(transcript, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''; // nothing was ever said
      throw error;
    });
    const rows = history.split('\n').filter((line) => line.includes(PLUGIN)).map(parse).filter((r) => isOurs(r) && Date.parse(r.timestamp) >= Number(since[0]!.at));
    const row = rows[since.findIndex((e) => e.id === input)];
    return row ? { type: 'read', turn: row.uuid } : { type: 'absent' };
  }

  protected translator(): (record: Json) => Promise<Event | undefined> {
    let background: number | undefined;
    return async (record) => {
      if (record.type === 'background') background = record.count;
      return this.translate(record, background);
    };
  }

  private async translate(r: Json, background: number | undefined): Promise<Event | undefined> {
    switch (r.type) {
      case 'ready':
        return { type: 'ready', session: r.session };
      // Of an input or of another command, which has no input.
      case 'taken':
        return { type: 'input-taken', input: r.id };
      case 'said':
        return r.agent ? undefined : { type: 'text', text: r.text };
      case 'called':
        // Questions are shown as requests.
        return r.agent || r.tool === 'AskUserQuestion' ? undefined : { type: 'tool', step: this.step(r) };
      case 'prompt':
        if (OWN_ORIGINS.has(r.origin?.kind) || (r.origin?.kind === 'peer' && (await this.isFromSubagent(r.text)))) return undefined;
        return { type: 'terminal-input', text: r.text, ...(r.origin?.kind === 'peer' && { from: String(r.origin.name ?? 'another session') }) };
      case 'turn-complete': {
        const outcome = OUTCOMES[r.reason] ?? 'error';
        return { type: 'turn-end', turn: r.turn, outcome, ...(background !== undefined && { background }), ...(r.point && { point: r.point }), ...(outcome === 'error' && { error: r.answer || r.reason }) };
      }
      case 'state':
        return { type: 'menu', what: r.status === 'waiting' && MENUS.has(r.waitingFor) ? r.waitingFor : null };
      case 'subagent':
        return { type: 'subagent', id: r.id, label: r.label, state: r.state, ...(r.state === 'ended' && { steps: await this.stepsOf(r.id) }) };
      // The mod and the hooks report these as the relay wants them.
      case 'input-read': case 'input-recalled': case 'input-rejected': case 'tool-ended': case 'turn-start': case 'turn-end': case 'text': case 'request': case 'request-closed':
      case 'compacting': case 'compacted': case 'warning': case 'still-running': case 'detached': case 'exited':
        return r as Event;
      default:
        return undefined;
    }
  }

  /** What its own subagent tells it, such as its report. The thread shows when the subagent starts and ends. */
  private async isFromSubagent(text: string): Promise<boolean> {
    const from = /^<agent-message from="([^"]+)"/.exec(text)?.[1];
    return !!from && (await this.records()).records.some((r) => r.type === 'subagent' && r.id === from);
  }

  private step(r: Json): Step {
    return stepOf(r.tool, r.input, this.cwd);
  }

  private async stepsOf(agent: string): Promise<Step[]> {
    const { records } = await this.records();
    return records.filter((r) => r.type === 'called' && r.agent === agent).map((r) => this.step(r));
  }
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
