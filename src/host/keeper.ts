// The process that has a session open: it holds the session's lock, runs the CLI
// as its child and reports the child's end.
//
//   flock … node keeper.ts <run directory> <lock> <command…>
//
// - The CLI does not inherit the lock, so commands it leaves behind cannot keep it.
// - If the keeper dies, the kernel kills the CLI: the lock is never free while
//   the CLI is still writing.
import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { append } from './journal.ts';
import { lockDescriptor } from './lock.ts';

/** How long the CLI may take to end after a polite signal. */
const GRACE_MS = 10_000;

export const eventsFile = (dir: string) => join(dir, 'events.jsonl');
export const pidFile = (dir: string) => join(dir, 'pid');

/** Run `argv` as the CLI of this run. The keeper ends when the CLI does. */
export function keep(dir: string, lock: string, argv: string[], stdio: StdioOptions): ChildProcess {
  const close = `exec ${lockDescriptor(lock)}>&-; exec "$@"`;
  const child = spawn('setpriv', ['--pdeathsig', 'KILL', 'sh', '-c', close, 'sh', ...argv], { stdio });
  const terminate = () => {
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), GRACE_MS).unref();
  };
  process.on('SIGTERM', terminate);
  process.on('SIGHUP', terminate);
  process.on('SIGINT', () => {}); // Ctrl-C in the terminal is for the CLI
  child.on('error', (error) => {
    append(eventsFile(dir), { type: 'exited', code: null, error: error.message });
    process.exit(1);
  });
  child.on('exit', (code) => {
    append(eventsFile(dir), { type: 'exited', code });
    process.exit(code ?? 1);
  });
  writeFileSync(pidFile(dir), String(process.pid), { mode: 0o600 });
  append(eventsFile(dir), { type: 'started', pid: process.pid });
  return child;
}

if (import.meta.main) {
  const [dir, lock, ...argv] = process.argv.slice(2);
  keep(dir!, lock!, argv, 'inherit');
}
