// Runtime build identity of the running relay process (git commit + dirty state).
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface BuildInfo {
  pid: number;
  /** Short commit SHA, prefixed with `dirty@` when the working tree had uncommitted changes at startup. */
  rev: string;
  /** Full 40-char commit SHA when running from a git checkout. */
  full?: string;
  dirty: boolean;
  startedAt: number;
}

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const RUNNING_FILE = 'running.json';
const GIT_TIMEOUT_MS = 2000;

function git(dir: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS }).trim();
  } catch {
    return undefined;
  }
}

/** Snapshot the git revision currently on disk when this process starts. */
export function readBuild(repoDir = REPO_ROOT, now = Date.now()): BuildInfo {
  const short = git(repoDir, ['rev-parse', '--short', 'HEAD']);
  const full = git(repoDir, ['rev-parse', 'HEAD']);
  const status = short ? git(repoDir, ['status', '--porcelain']) : undefined;
  const dirty = !!status;
  return {
    pid: process.pid,
    rev: short ? `${dirty ? 'dirty@' : ''}${short}` : 'unknown',
    ...(full && { full }),
    dirty,
    startedAt: now,
  };
}

/** Atomically record the running relay's build info in `<dataDir>/running.json`. */
export async function writeRunning(dataDir: string, build: BuildInfo): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, RUNNING_FILE);
  const tmp = `${file}.${build.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(build, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

/** Remove `<dataDir>/running.json` on clean exit, only if it still belongs to `pid`. */
export async function clearRunning(dataDir: string, pid = process.pid): Promise<void> {
  const file = join(dataDir, RUNNING_FILE);
  const raw = await readFile(file, 'utf8').catch(() => undefined);
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as Partial<BuildInfo>;
    if (parsed.pid !== pid) return;
  } catch {
    return;
  }
  await rm(file, { force: true });
}
