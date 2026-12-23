import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { isInheritedIdentity, unsetPrefix } from './env.ts';

const exec = promisify(execFile);

async function tmux(...args: string[]): Promise<string> {
  const { stdout } = await exec('tmux', args, { maxBuffer: 8 * 1024 * 1024, timeout: 10_000 });
  return stdout;
}

export interface NewSessionOptions {
  name: string;
  cwd: string;
  command: string[];
  env: Record<string, string>;
  width: number;
  height: number;
}

/** Start a detached session that runs `command` directly (no shell quoting involved). */
export async function newSession(o: NewSessionOptions): Promise<void> {
  const env = Object.entries(o.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  // The tmux server hands its global environment to every session; if a Claude
  // session started the server, that includes its identity. Drop it.
  const global = (await tmux('show-environment', '-g').catch(() => ''))
    .split('\n')
    .map((l) => l.replace(/^-/, '').split('=')[0]!)
    .filter(isInheritedIdentity);
  const command = [...unsetPrefix(global, Object.keys(o.env)), ...o.command];
  // execFile includes argv (including MCP env and config) and stderr in errors.
  try {
    await tmux('new-session', '-d', '-s', o.name, '-c', o.cwd, '-x', String(o.width), '-y', String(o.height), ...env, '--', ...command);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason = typeof code === 'number' ? 'exit ' + code : code === 'ENOENT' ? 'tmux not found' : 'launch failed';
    throw new Error(`Could not start tmux session (${reason}). Check tmux and the working directory.`);
  }
}

export async function hasSession(name: string): Promise<boolean> {
  try {
    await tmux('has-session', '-t', `=${name}`);
    return true;
  } catch {
    return false;
  }
}

export async function renameSession(from: string, to: string): Promise<void> {
  await tmux('rename-session', '-t', `=${from}`, to);
}

export async function killSession(name: string): Promise<void> {
  await tmux('kill-session', '-t', `=${name}`).catch(() => {});
}

/** Target the active pane of a session; `=` forces an exact session-name match. */
const pane = (session: string) => `=${session}:`;

/** Visible screen as plain text, trailing blank lines removed. */
export async function capture(session: string): Promise<string> {
  const text = await tmux('capture-pane', '-p', '-t', pane(session));
  return text.replace(/\s+$/, '');
}

/** Send tmux key names (`Enter`, `Escape`, `C-c`, `1`, ...). */
export async function sendKeys(session: string, ...keys: string[]): Promise<void> {
  await tmux('send-keys', '-t', pane(session), ...keys);
}

/** The terminal might already contain or have submitted the paste. */
export class UncertainPaste extends Error {
  constructor() {
    super('Terminal delivery is uncertain. Check /screen before resending.');
  }
}

/** Paste text as one bracketed paste, then optionally press Enter. */
export async function paste(session: string, text: string, submit = true): Promise<void> {
  const buffer = `relay-${randomUUID()}`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn('tmux', ['load-buffer', '-b', buffer, '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim() || `tmux exited ${code}`))));
    child.stdin.end(text);
  });
  try {
    await tmux('paste-buffer', '-p', '-d', '-b', buffer, '-t', pane(session));
    if (!submit) return;
    await new Promise((r) => setTimeout(r, Math.min(1500, 200 + text.length / 50)));
    await sendKeys(session, 'Enter');
  } catch {
    throw new UncertainPaste();
  }
}
