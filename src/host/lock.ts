// Exclusive kernel locks (flock). The kernel releases one when its holder ends,
// however that happens.
import { readFileSync, readlinkSync, readdirSync, realpathSync, statSync } from 'node:fs';

/** Exit code of the launch command when the lock is taken. */
export const LOCK_TAKEN = 75;

/** Command that runs `argv` holding `lock`, or fails at once if someone else has it. */
export function locked(lock: string, argv: string[]): string[] {
  return ['flock', '--nonblock', '--no-fork', '--conflict-exit-code', String(LOCK_TAKEN), lock, ...argv];
}

/**
 * Pid that holds `lock`. Only looks: taking the lock to test it could get in the way of a launch.
 * The kernel hands out its table in pieces, so a lock that is held can be missing while others on the
 * machine come and go. Before anything is ended because a lock is free, ask `holds`.
 */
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

/** Whether `pid`, a process that was started with `lock`, still has it. A dying process closes its files just before the lock is free. */
export function holds(pid: number, lock: string): boolean {
  return descriptorOf(pid, lock) !== undefined || lockHolder(lock) === pid;
}

/** The descriptor through which this process holds `lock`. */
export function lockDescriptor(lock: string): number {
  const fd = descriptorOf('self', lock);
  if (fd === undefined) throw new Error(`This process does not hold ${lock}.`);
  return fd;
}

function descriptorOf(pid: number | 'self', lock: string): number | undefined {
  let target: string;
  let descriptors: string[];
  try {
    target = realpathSync(lock);
    descriptors = readdirSync(`/proc/${pid}/fd`);
  } catch {
    return undefined; // the process has ended
  }
  for (const fd of descriptors) {
    try {
      if (readlinkSync(`/proc/${pid}/fd/${fd}`) === target) return Number(fd);
    } catch {
      // closed meanwhile, such as the descriptor used for this listing
    }
  }
  return undefined;
}
