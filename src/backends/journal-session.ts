// A session that is reached through two append-only files in its run directory:
//   commands.jsonl  the relay writes, the CLI's side reads
//   events.jsonl    the CLI's side writes, the relay reads
// Neither side needs the other to be alive, so a relay restart loses nothing.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Answer, ContextReport, Cursor, Event, Lookup, RunRef, Session, TurnId, When } from '../core/backend.ts';
import { promptText } from '../core/envelope.ts';
import { UserError } from '../core/errors.ts';
import type { Input, InputId } from '../core/input.ts';
import { append, follow } from '../host/journal.ts';
import { eventsFile } from '../host/keeper.ts';
import { followRun, keeperOf, stopRun } from '../host/run.ts';
import type { Tmux } from '../host/tmux.ts';

export type Json = Record<string, any>;

/** Every command has an id. A `submit` has the id of its input. */
export type Command = { id: string } & (
  | { type: 'submit'; text: string; asUser: boolean; steer: boolean }
  | { type: 'recall'; input: InputId }
  | { type: 'interrupt'; turn: TurnId; first?: InputId }
  | { type: 'answer'; request: string; answer: Answer }
  | { type: 'model'; model: string }
  | { type: 'effort'; effort: string }
  | { type: 'context' }
);
type NewCommand = Command extends infer C ? (C extends Command ? Omit<C, 'id'> & { id?: string } : never) : never;

export const commandsFile = (dir: string) => join(dir, 'commands.jsonl');

const CONTEXT_MS = 30_000;
const RECALL_MS = 5000;
const CHANGE_MS = 10_000;

export abstract class JournalSession implements Session {
  protected readonly tmux: Tmux;
  protected readonly run: RunRef;

  constructor(tmux: Tmux, run: RunRef) {
    this.tmux = tmux;
    this.run = run;
  }

  /** Turns the records of one event stream into events, in order. */
  protected abstract translator(): (record: Json) => Event | undefined | Promise<Event | undefined>;

  /** The process is gone. It had taken this input, but not reported that it was read. */
  protected abstract lookupInHistory(input: InputId): Promise<Lookup>;

  protected contextReport(record: Json): ContextReport {
    return record.report as ContextReport;
  }

  private send(command: NewCommand): string {
    const id = command.id ?? randomUUID();
    append(commandsFile(this.run.dir), { ...command, id });
    return id;
  }

  async submit(input: Input, when: When): Promise<void> {
    this.send({ type: 'submit', id: input.id, text: promptText(input), asUser: input.origin.type === 'person', steer: when === 'steer' });
  }

  async interrupt(turn: TurnId, first?: InputId): Promise<void> {
    this.send({ type: 'interrupt', turn, ...(first && { first }) });
  }

  async answer(request: string, answer: Answer): Promise<boolean> {
    this.send({ type: 'answer', request, answer });
    return true;
  }

  stop(): Promise<void> {
    return stopRun(this.tmux, this.run);
  }

  /** Send a command and wait for the record that answers it. */
  protected async ask(command: NewCommand, ms: number): Promise<Json | undefined> {
    const { end } = await this.records();
    const id = this.send(command);
    for await (const { record } of follow(eventsFile(this.run.dir), end, AbortSignal.timeout(ms))) {
      if (record.id === id && record.type !== 'taken') return record;
    }
    return undefined;
  }

  /** For CLIs whose side can hold an input back. If no answer comes, an event may still tell that it worked. */
  protected async takeBack(input: InputId): Promise<boolean> {
    return (await this.ask({ type: 'recall', input }, RECALL_MS))?.type === 'input-recalled';
  }

  setModel(model: string): Promise<boolean> {
    return this.change({ type: 'model', model });
  }

  setEffort(effort: string): Promise<boolean> {
    return this.change({ type: 'effort', effort });
  }

  /** A process that was started before the relay knew this command does not answer it. */
  private async change(command: NewCommand): Promise<boolean> {
    const answer = await this.ask(command, CHANGE_MS);
    if (answer?.type === 'failed') throw new UserError(String(answer.reason));
    return answer?.type === command.type;
  }

  async context(): Promise<ContextReport> {
    const answer = await this.ask({ type: 'context' }, CONTEXT_MS);
    if (answer?.type === 'context') return this.contextReport(answer);
    throw new UserError(answer ? String(answer.reason) : 'The CLI did not report its context usage.');
  }

  async lookup(input: InputId): Promise<Lookup> {
    if (!(await this.commands()).some((c) => c.type === 'submit' && c.id === input)) return { type: 'absent' };
    const { records } = await this.records();
    const receipt = records.find((e) => e.type === 'input-read' && e.input === input);
    if (receipt) return { type: 'read', turn: String(receipt.turn) };
    if (await keeperOf(this.run)) return { type: 'pending' };
    return records.some((e) => e.type === 'taken' && e.id === input) ? this.lookupInHistory(input) : { type: 'absent' };
  }

  async *events(after: Cursor | undefined, signal: AbortSignal): AsyncGenerator<{ cursor: Cursor; event: Event }> {
    const translate = this.translator();
    for await (const { record, end } of followRun(this.tmux, this.run, Number(after ?? 0), signal)) {
      const event = await translate(record);
      if (event) yield { cursor: String(end), event };
    }
  }

  /** Everything the relay has asked for so far. */
  protected async commands(): Promise<Json[]> {
    return (await readAll(commandsFile(this.run.dir))).records;
  }

  /** Everything reported so far. */
  protected records(): Promise<{ records: Json[]; end: number }> {
    return readAll(eventsFile(this.run.dir));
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
