// tmux keeps processes alive and lets a person attach. The relay's logic never
// types into it or reads it; capture and sendKeys serve /screen and /keys only.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export interface Window {
  name: string;
  cwd: string;
  command: string[];
  env: Record<string, string>;
}

export class Tmux {
  private readonly socket: string[];
  /** Variables that must not reach the processes, although the tmux server has them. */
  private readonly drop: RegExp | undefined;
  private readonly size: { width: number; height: number };

  constructor(o: { socket?: string; drop?: RegExp; size?: { width: number; height: number } } = {}) {
    this.socket = o.socket ? ['-L', o.socket] : [];
    this.drop = o.drop;
    this.size = o.size ?? { width: 160, height: 45 };
  }

  private async run(...args: string[]): Promise<string> {
    try {
      const { stdout } = await exec('tmux', [...this.socket, ...args], { maxBuffer: 8 << 20, timeout: 10_000 });
      return stdout;
    } catch (error) {
      // The message of execFile repeats the arguments, which may hold secrets.
      const { code, stderr } = error as { code?: unknown; stderr?: string };
      throw new Error(`tmux ${args[0]} failed (${code}): ${stderr?.trim() ?? ''}`);
    }
  }

  async open(session: string, window: Window): Promise<void> {
    const { width, height } = this.size;
    await this.run('new-session', '-d', '-s', session, '-n', window.name, '-x', String(width), '-y', String(height), ...(await this.command(window)));
  }

  /** The new window becomes the one that is shown. */
  async addWindow(session: string, window: Window): Promise<void> {
    await this.run('new-window', '-t', `=${session}:`, '-n', window.name, ...(await this.command(window)));
  }

  private async command({ cwd, env, command }: Window): Promise<string[]> {
    const global = await this.run('show-environment', '-g').catch(() => '');
    const names = [...global.split('\n').map((line) => line.replace(/^-/, '').split('=')[0]!), ...Object.keys(process.env)];
    const unset = [...new Set(names)].filter((name) => this.drop?.test(name) && !(name in env)).sort();
    const variables = Object.entries(env).flatMap(([name, value]) => ['-e', `${name}=${value}`]);
    return ['-c', cwd, ...variables, '--', 'env', ...unset.flatMap((name) => ['-u', name]), ...command];
  }

  async has(session: string): Promise<boolean> {
    // A timeout or a permission failure is not evidence that a run ended.
    try {
      await this.run('has-session', '-t', `=${session}`);
      return true;
    } catch (error) {
      if (/can't find session:|no server running on|error connecting to .*\(No such file or directory\)/.test((error as Error).message)) return false;
      throw error;
    }
  }

  /** The first process of each of its windows. */
  async leaders(session: string): Promise<number[]> {
    const out = await this.run('list-panes', '-s', '-t', `=${session}`, '-F', '#{pane_pid}').catch(() => '');
    return out.split('\n').filter(Boolean).map(Number);
  }

  async kill(session: string): Promise<void> {
    await this.run('kill-session', '-t', `=${session}`).catch(() => {});
  }

  async rename(from: string, to: string): Promise<void> {
    await this.run('rename-session', '-t', `=${from}`, to);
  }

  /** The visible screen of a session's current window. */
  async capture(session: string): Promise<string> {
    return (await this.run('capture-pane', '-p', '-t', `=${session}:`)).replace(/\s+$/, '');
  }

  /** Press keys by their tmux names (`Enter`, `C-c`, `1`). */
  async sendKeys(session: string, keys: string[]): Promise<void> {
    await this.run('send-keys', '-t', `=${session}:`, ...keys);
  }
}
