// Claude Code: its native TUI in tmux, with the relay's mod loaded into it.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AskSpec, Backend, Caps, LaunchSpec, LocalSession, Model, Profile, RunRef, Session, SessionId } from '../../core/backend.ts';
import { untestedVersion } from '../../host/process.ts';
import { kept, startRun } from '../../host/run.ts';
import type { Tmux } from '../../host/tmux.ts';
import { askCopy, copyUpTo } from './headless.ts';
import { noteOutput, onPrompt, quote, sayOnce } from './note.ts';
import { localSessions } from './registry.ts';
import { ClaudeSession } from './session.ts';

const TESTED = ['2.1.358'];
const MOD = fileURLToPath(new URL('./mod', import.meta.url));
const HOOKS = fileURLToPath(new URL('./hooks.ts', import.meta.url));
const GUARD = fileURLToPath(new URL('./guard.ts', import.meta.url));
/** Hooks that wait for a person may wait this long, in seconds. */
const DAY = 24 * 60 * 60;

/** What a Claude Code session hands to its children. An agent that inherits it takes itself for that session's child. */
export const INHERITED_IDENTITY = /^(CLAUDECODE|CLAUDE_CODE_\w+|CLAUDE_PID|CLAUDE_JOB_DIR|CLAUDE_EFFORT|AI_AGENT)$/;

const MODES: Record<Profile, string> = { plan: 'plan', trusted: 'auto' };

const command = (...argv: string[]) => argv.map(quote).join(' ');

export class ClaudeBackend implements Backend {
  readonly name = 'claude';
  readonly caps: Caps = { remoteApproval: true, terminal: 'shared' };
  private readonly tmux: Tmux;
  private readonly binary: string;
  private readonly args: string[];

  constructor(tmux: Tmux, { command, args }: { command: string; args: string[] }) {
    this.tmux = tmux;
    this.binary = command;
    this.args = args;
  }

  async launch(spec: LaunchSpec): Promise<Session> {
    const { run, cwd } = spec;
    await mkdir(run.dir, { recursive: true, mode: 0o700 });
    // A copy of its own: an update of the relay must not change a mod that is loaded.
    await cp(MOD, join(run.dir, 'mod'), { recursive: true });
    const settings = await this.write(run, 'settings.json', { hooks: { ...hooks(spec.directory), ...(spec.note && (await this.noteOnce(run, spec.note))) } });
    const mcp = await this.write(run, 'mcp.json', { mcpServers: Object.fromEntries(spec.mcp.map(({ name, command, args, env }) => [name, { type: 'stdio', command, args, env }])) });
    await this.write(run, 'run.json', { cwd });
    // In a file: tmux refuses a command line above about 16 kB.
    const instructions = join(run.dir, 'instructions.md');
    await writeFile(instructions, spec.instructions, { mode: 0o600 });
    const allowed = spec.mcp.filter((m) => m.autoApprove).map((m) => `mcp__${m.name}`);
    // Claude Code deletes old conversations.
    const lost = spec.start.type === 'resume' && !(await isSaved(spec.start.session)) && !(await isUnusedCopy(spec.start));
    const argv = [
      this.binary,
      '--plugin-dir', join(run.dir, 'mod'),
      '--settings', settings,
      '--mcp-config', mcp,
      ...(allowed.length ? ['--allowedTools', allowed.join(',')] : []),
      '--append-system-prompt-file', instructions,
      '--name', spec.name,
      '--permission-mode', MODES[spec.profile],
      ...(spec.model ? ['--model', spec.model] : []),
      ...(spec.effort ? ['--effort', spec.effort] : []),
      ...(await this.sessionArguments(spec)),
      ...this.args,
    ];
    await startRun(this.tmux, run, { name: 'claude', cwd, env: { RELAY_RUN_DIR: run.dir }, command: kept(run, argv) });
    return new ClaudeSession(this.tmux, run, cwd, lost ? 'Claude has no saved conversation for this agent, so it starts with an empty one.' : undefined);
  }

  private async sessionArguments({ start, cwd, model }: LaunchSpec): Promise<string[]> {
    switch (start.type) {
      case 'new': return ['--session-id', randomUUID()];
      // A session is saved with its first message; until then its id is still free.
      case 'resume':
        if (await isSaved(start.session)) return ['--resume', start.session];
        if (await isUnusedCopy(start)) return ['--resume', start.copyOf!, '--fork-session', '--session-id', start.session];
        return ['--session-id', start.session];
      case 'fork':
        if (start.at) return ['--resume', await copyUpTo(this.binary, { session: start.session, cwd, model }, start.at)];
        return ['--resume', start.session, '--fork-session', '--session-id', randomUUID()];
    }
  }

  /** The first prompt takes the note with it. */
  private async noteOnce(run: RunRef, note: string): Promise<object> {
    return onPrompt(sayOnce(await this.write(run, 'note.json', noteOutput(note))));
  }

  private async write(run: RunRef, name: string, content: object): Promise<string> {
    const file = join(run.dir, name);
    await writeFile(file, JSON.stringify(content, null, 2), { mode: 0o600 });
    return file;
  }

  async reattach(run: RunRef): Promise<Session> {
    const { cwd } = await readFile(join(run.dir, 'run.json'), 'utf8').then(JSON.parse).catch(() => ({ cwd: '/' }));
    return new ClaudeSession(this.tmux, run, cwd);
  }

  ask(spec: AskSpec, question: string): Promise<{ text: string; session: SessionId }> {
    return askCopy(this.binary, spec, question, MODES[spec.profile]);
  }

  untestedVersion(): Promise<string | undefined> {
    return untestedVersion(this.binary, TESTED);
  }

  localSessions(): LocalSession[] {
    return localSessions().map(({ sessionId: session, name, cwd }) => ({ session, name, cwd }));
  }

  async models(): Promise<Model[]> {
    const settings = await readFile(join(homedir(), '.claude/settings.json'), 'utf8').then(JSON.parse, () => ({}));
    const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
    // Aliases that always point at the latest model of each family.
    return ['fable', 'opus', 'sonnet', 'haiku'].map((value) => ({
      value,
      label: `${value} — latest${value === settings.model ? ' (your default)' : ''}`,
      ...(value !== 'haiku' && { efforts }),
    }));
  }
}

async function isSaved(session: SessionId): Promise<boolean> {
  const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
  const directories = await readdir(projects).catch(() => []);
  return directories.some((directory) => existsSync(join(projects, directory, `${session}.jsonl`)));
}

/** A copy that was stopped before its first message is made again. */
const isUnusedCopy = async ({ copyOf }: { copyOf?: SessionId }): Promise<boolean> => !!copyOf && isSaved(copyOf);

function hooks(directory: string): object {
  const run = (timeout: number, ...argv: string[]) => ({ hooks: [{ type: 'command', command: command(process.execPath, ...argv), timeout }] });
  return {
    PermissionRequest: [run(DAY, HOOKS)],
    Stop: [run(10, HOOKS)],
    PreCompact: [run(10, HOOKS)],
    PostCompact: [run(10, HOOKS)],
    // Native messages may only reach the sessions the relay allows.
    PreToolUse: [{ matcher: 'SendMessage', ...run(10, GUARD, directory) }],
  };
}
