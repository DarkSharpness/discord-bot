// Exclusive kernel locks (flock). The kernel releases one when its holder ends,
// however that happens.
import { readFileSync, readlinkSync, readdirSync, realpathSync, statSync } from 'node:fs';

/** Exit code of the launch command when the lock is taken. */
export const LOCK_TAKEN = 75;

/** Command that runs `argv` holding `lock`, or fails at once if someone else has it. */
export function locked(lock: string, argv: string[]): string[] {
  return ['flock', '--nonblock', '--no-fork', '--conflict-exit-code', String(LOCK_TAKEN), lock, ...argv];
}

/** Pid that holds `lock`. Only looks: taking the lock to test it could get in the way of a launch. */
export function lockHolder(lock: string): number | undefined {
  let inode: number;
  try {
    inode = statSync(lock).ino;
  } catch {
    return undefined;
  }
  // 253: FLOCK  ADVISORY  WRITE 1114892 00:50:19547304 0 EOF
  for (const line of readFileSync('/proc/locks', 'utf8').split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields[1] === 'FLOCK' && fields[3] === 'WRITE' && Number(fields[5]?.split(':')[2]) === inode) return Number(fields[4]);
  }
  return undefined;
}

/** The descriptor through which this process holds `lock`. */
export function lockDescriptor(lock: string): number {
  const target = realpathSync(lock);
  for (const fd of readdirSync('/proc/self/fd')) {
    try {
      if (readlinkSync(`/proc/self/fd/${fd}`) === target) return Number(fd);
    } catch {
      // the descriptor used for this listing
    }
  }
  throw new Error(`This process does not hold ${lock}.`);
}
