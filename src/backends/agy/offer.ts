// Messages that wait for the running turn lie in one file of the run's directory.
// The hook takes them from there before the next call of the model, the host
// takes them back to change them. Renaming the file decides who has got them.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Message {
  input: string;
  text: string;
}

interface Offer {
  /** Only this session may take it: subagents and an `agy` that the agent starts itself run the same hook. */
  session: string;
  messages: Message[];
}

interface Paused {
  session: string;
  at: number;
}

/** The hook's command looks for this file before it starts node. */
export const OFFER = 'offer.json';

const pausedFile = (dir: string, session: string) => join(dir, `paused.${session.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);

export function offer(dir: string, session: string, messages: readonly Message[]): void {
  const file = join(dir, OFFER);
  writeFileSync(`${file}.new`, JSON.stringify({ session, messages }), { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

/** Take what is offered to this session; nothing if somebody else was faster. */
export function take(dir: string, session: string): Message[] {
  const file = join(dir, OFFER);
  const mine = `${file}.${process.pid}`;
  try {
    if ((JSON.parse(readFileSync(file, 'utf8')) as Offer).session !== session) return [];
    renameSync(file, mine);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return (JSON.parse(readFileSync(mine, 'utf8')) as Offer).messages;
}

/** Record that this session's loop stopped while background work still keeps its ACP prompt open. */
export function markPaused(dir: string, session: string, at = Date.now()): void {
  const file = pausedFile(dir, session);
  const tmp = `${file}.${process.pid}.new`;
  writeFileSync(tmp, JSON.stringify({ session, at } satisfies Paused), { mode: 0o600 });
  renameSync(tmp, file);
}

/** Consume this session's pause notice, returning its timestamp if one was waiting. */
export function takePaused(dir: string, session: string): number | undefined {
  const file = pausedFile(dir, session);
  const mine = `${file}.${process.pid}`;
  try {
    renameSync(file, mine);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const data = JSON.parse(readFileSync(mine, 'utf8')) as Partial<Paused>;
    return data.session === session && typeof data.at === 'number' ? data.at : undefined;
  } finally {
    rmSync(mine, { force: true });
  }
}
