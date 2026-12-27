// The CLI's side of a JournalSession, for CLIs that a host process of ours
// drives: it carries out the relay's commands in the order they were given.
import type { Answer, ContextReport, Event } from '../core/backend.ts';
import { append, follow } from '../host/journal.ts';
import { eventsFile } from '../host/keeper.ts';
import { commandsFile, type Command } from './journal-session.ts';
import { ConnectionLost } from './rpc.ts';

export interface HostedCli {
  /** Hand over an input. Rejects if the CLI refused it; what becomes of it is reported as events. */
  submit(input: string, text: string): Promise<void>;
  /** Keep an input for the running turn until the agent can read it. False if it should be submitted. */
  hold?(input: string, text: string): boolean;
  /** Give back an input that is held. False if it is not. */
  recall?(input: string): boolean;
  interrupt(turn: string, first?: string): Promise<void>;
  answer(request: string, answer: Answer): Promise<void>;
  /** From the next turn on. */
  setModel(model: string): Promise<void>;
  setEffort(effort: string): Promise<void>;
  context(): Promise<ContextReport>;
}

export type Report = (event: Event) => void;

export const reporter = (dir: string): Report => (event) => append(eventsFile(dir), event);

export async function serve(dir: string, cli: HostedCli): Promise<void> {
  const record = (o: object) => append(eventsFile(dir), o);
  const failed = (o: object) => (error: Error) => record({ ...o, reason: error.message });
  for await (const entry of follow(commandsFile(dir), 0, new AbortController().signal)) {
    const c = entry.record as Command;
    switch (c.type) {
      case 'submit':
        if (cli.hold?.(c.id, c.text)) break;
        record({ type: 'taken', id: c.id, at: Date.now() });
        void cli.submit(c.id, c.text).catch((error: Error) => {
          // Nobody refused it. When the process has ended, the relay looks up what became of it.
          if (!(error instanceof ConnectionLost)) failed({ type: 'input-rejected', input: c.id })(error);
        });
        break;
      case 'recall':
        if (cli.recall?.(c.input)) record({ type: 'input-recalled', id: c.id, input: c.input });
        else record({ type: 'failed', id: c.id, reason: 'The agent has it already.' });
        break;
      case 'interrupt':
        void cli.interrupt(c.turn, c.first).catch(failed({ type: 'failed', id: c.id }));
        break;
      case 'answer':
        void cli.answer(c.request, c.answer).catch(failed({ type: 'failed', id: c.id }));
        break;
      case 'effort':
        void cli.setEffort(c.effort).then(() => record({ type: 'effort', id: c.id }), failed({ type: 'failed', id: c.id }));
        break;
      case 'model':
        void cli.setModel(c.model).then(() => record({ type: 'model', id: c.id }), failed({ type: 'failed', id: c.id }));
        break;
      case 'context':
        void cli.context().then((report) => record({ type: 'context', id: c.id, report }), failed({ type: 'failed', id: c.id }));
        break;
    }
  }
}
