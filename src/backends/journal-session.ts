// A session that is reached through two append-only files in its run directory:
//   commands.jsonl  the relay writes, the CLI's side reads
//   events.jsonl    the CLI's side writes, the relay reads
// Neither side needs the other to be alive, so a relay restart loses nothing.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Answer, ContextReport, Cursor, Event, Lookup, RunRef, Session, When } from '../core/backend.ts';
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
  | { type: 'interrupt' }
  | { type: 'answer'; request: string; answer: Answer }
  | { type: 'context' }
);
type NewCommand = Command extends infer C ? (C extends Command ? Omit<C, 'id'> & { id?: string } : never) : never;

export const commandsFile = (dir: string) => join(dir, 'commands.jsonl');

const CONTEXT_MS = 30_000;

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
  protected abstract lookupInHistory(input: InputId, takenAt: number): Promise<Lookup>;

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
      if (record.id !== id) continue;
      if (record.type === 'context') return this.contextReport(record);
      if (record.type === 'failed') throw new UserError(String(record.reason));
    }
    throw new UserError('The CLI did not report its context usage.');
  }

  async lookup(input: InputId): Promise<Lookup> {
    const commands = await readAll(commandsFile(this.run.dir));
    if (!commands.records.some((c) => c.type === 'submit' && c.id === input)) return { type: 'absent' };
    const { records } = await this.records();
    const receipt = records.find((e) => e.type === 'input-read' && e.input === input);
    if (receipt) return { type: 'read', turn: String(receipt.turn) };
    if (await keeperOf(this.run)) return { type: 'pending' };
    const taken = records.find((e) => e.type === 'taken' && e.id === input);
    return taken ? this.lookupInHistory(input, Number(taken.at)) : { type: 'absent' };
  }

  async *events(after: Cursor | undefined, signal: AbortSignal): AsyncGenerator<{ cursor: Cursor; event: Event }> {
    const translate = this.translator();
    for await (const { record, end } of followRun(this.tmux, this.run, Number(after ?? 0), signal)) {
      const event = await translate(record);
      if (event) yield { cursor: String(end), event };
    }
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
