// Start, find and stop the process of one run.
import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { RunRef } from '../core/backend.ts';
import { LaunchUncertain, UserError } from '../core/errors.ts';
import { follow, type Entry } from './journal.ts';
import { eventsFile, pidFile } from './keeper.ts';
import { holds, locked, lockHolder } from './lock.ts';
import type { Tmux, Window } from './tmux.ts';

const KEEPER = fileURLToPath(new URL('./keeper.ts', import.meta.url));
/** Longer than the keeper waits for its CLI. */
const STOP_MS = 15_000;
const START_MS = 15_000;
const POLL_MS = 100;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Command line that runs `argv` under a keeper. */
export const kept = (run: RunRef, argv: string[]): string[] => locked(run.lock, [process.execPath, KEEPER, run.dir, run.lock, ...argv]);

/** Start a run in its own tmux session. `window.command` must take the lock (see `kept`). */
export async function startRun(tmux: Tmux, run: RunRef, window: Window): Promise<void> {
  await mkdir(run.dir, { recursive: true, mode: 0o700 });
  // Even a failed new-session client may have started the keeper. Only the pid
  // in this fresh run directory proves that the keeper made it past flock.
  let openError: Error | undefined;
  try {
    await tmux.open(run.tmux, window);
  } catch (error) {
    openError = error as Error;
  }
  try {
    for (const deadline = Date.now() + START_MS; Date.now() < deadline; await sleep(POLL_MS)) {
      if (await pidOf(run)) return;
      if (await tmux.has(run.tmux)) continue;
      if (await pidOf(run)) return; // started and ended already: read the journal
      if (lockHolder(run.lock)) throw new UserError('Another process has this session open.');
      throw new UserError('The process ended before it could open the session.', { cause: openError });
    }
  } catch (error) {
    if (error instanceof UserError) throw error;
    if (await pidOf(run).catch(() => undefined)) return;
    throw new LaunchUncertain('Could not verify the launched process.', { cause: error });
  }
  throw new LaunchUncertain('Timed out waiting for the launched process to identify itself.');
}

async function pidOf(run: RunRef): Promise<number | undefined> {
  try {
    const pid = Number(await readFile(pidFile(run.dir), 'utf8'));
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Pid of the run's keeper, if it is still alive. */
export async function keeperOf(run: RunRef): Promise<number | undefined> {
  const pid = await pidOf(run);
  return pid !== undefined && holds(pid, run.lock) ? pid : undefined;
}

/** Ask the run to end and wait until it has. */
export async function stopRun(tmux: Tmux, run: RunRef): Promise<void> {
  if (!(await pidOf(run))) {
    if (await tmux.has(run.tmux)) throw new UserError('Cannot verify the process in this terminal. Check it before stopping it.');
    if (!(await pidOf(run))) return;
  }
  const signal = async (name: NodeJS.Signals) => {
    const pid = await keeperOf(run);
    if (pid) process.kill(pid, name);
  };
  await signal('SIGTERM');
  for (const deadline = Date.now() + STOP_MS; await keeperOf(run); await sleep(POLL_MS)) {
    if (Date.now() > deadline) await signal('SIGKILL');
  }
  await tmux.kill(run.tmux);
}

/**
 * The records of a run's event journal, always ended by an 'exited' record,
 * even if the keeper was killed before it could write one. That record comes
 * once the lock is free: only then is the run over for everyone who asks.
 */
export async function* followRun(tmux: Tmux, run: RunRef, offset: number, signal: AbortSignal): AsyncGenerator<Entry> {
  const finished = async () => ((await pidOf(run)) === undefined ? !(await tmux.has(run.tmux)) : !(await keeperOf(run)));
  await mkdir(run.dir, { recursive: true, mode: 0o700 });
  for await (const entry of follow(eventsFile(run.dir), offset, signal, finished)) {
    const last = entry.record.type === 'exited';
    while (last && (await keeperOf(run))) await sleep(POLL_MS);
    if (last) await tmux.kill(run.tmux); // other windows may be left
    yield entry;
    offset = entry.end;
    if (last) return;
  }
  if (signal.aborted) return;
  if (await pidOf(run)) await tmux.kill(run.tmux);
  yield { record: { type: 'exited', code: null }, end: offset };
}
