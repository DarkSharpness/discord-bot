// Agy: `agy acp` in tmux behind a host of ours. It has no way into a running TUI,
// so a person borrows the session while the agent is stopped.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Backend, Caps, LaunchSpec, LocalSession, Lookup, Model, Profile, RunRef, Session, SessionId, SessionRef } from '../../core/backend.ts';
import type { InputId } from '../../core/input.ts';
import { locked, LOCK_TAKEN } from '../../host/lock.ts';
import { runToEnd, untestedVersion } from '../../host/process.ts';
import { startRun } from '../../host/run.ts';
import type { Tmux } from '../../host/tmux.ts';
import { HostedSession } from '../hosted-session.ts';
import type { Json } from '../journal-session.ts';
import { finish, overStdio } from '../rpc.ts';
import type { HostConfig } from './host.ts';
import { OFFER } from './offer.ts';
import { ACP, INITIALIZE, replyFrom } from './protocol.ts';
import { localAgySessions } from './registry.ts';

const TESTED = ['1.6.4'];
const HOST = fileURLToPath(new URL('./host.ts', import.meta.url));
const HOOK = fileURLToPath(new URL('./hook.ts', import.meta.url));
const KEEPER = fileURLToPath(new URL('../../host/keeper.ts', import.meta.url));
const ASK_MS = 10 * 60_000;

/** `plan` is a mode of the session, `trusted` a flag of the process. */
const MODES: Record<Profile, string> = { plan: 'plan', trusted: 'default' };
const FLAGS: Record<Profile, string[]> = { plan: [], trusted: ['--dangerously-skip-permissions'] };

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

class AgySession extends HostedSession {
  recall(input: InputId): Promise<boolean> {
    return this.takeBack(input);
  }

  /** Its history has no ids of ours, so nothing proves what became of this one. */
  protected async lookupInHistory(): Promise<Lookup> {
    return { type: 'unknown' };
  }
}

export interface AgyOptions {
  command: string;
  args: string[];
  /** Agy reads hooks only from a file shared by all its sessions; null: do not register any. */
  hooksFile?: string | null;
}

export class AgyBackend implements Backend {
  readonly name = 'agy';
  readonly caps: Caps = { remoteApproval: true, terminal: 'borrowed' };
  private readonly tmux: Tmux;
  private readonly binary: string;
  private readonly args: string[];
  private readonly hooksFile: string | null;

  constructor(tmux: Tmux, { command, args, hooksFile = join(homedir(), '.gemini/config/hooks.json') }: AgyOptions) {
    this.tmux = tmux;
    this.binary = command;
    this.args = args;
    this.hooksFile = hooksFile;
  }

  async launch(spec: LaunchSpec): Promise<Session> {
    const { run, cwd, name, profile, model, effort, mcp, directory } = spec;
    const chosen = splitAgyModel(model, effort);
    if (this.hooksFile) registerHooks(this.hooksFile);
    await mkdir(run.dir, { recursive: true, mode: 0o700 });
    const config: HostConfig & { directory: string } = {
      command: [this.binary, ...ACP, ...FLAGS[profile], ...this.args],
      name, cwd, directory,
      open: openCall(spec),
      options: { ...(chosen.model && { model: chosen.model }), ...(chosen.effort && { thought_level: chosen.effort }) },
      mode: MODES[profile],
      servers: mcp.map((m) => m.name),
      approved: mcp.filter((m) => m.autoApprove).map((m) => m.name),
    };
    const { dir, lock } = run;
    await writeFile(join(dir, 'host.json'), JSON.stringify(config, null, 2), { mode: 0o600 });
    await startRun(this.tmux, run, { name: 'agy', cwd, env: { RELAY_RUN_DIR: dir }, command: locked(lock, [process.execPath, HOST, dir, lock]) });
    return new AgySession(this.tmux, run);
  }

  async reattach(run: RunRef): Promise<Session> {
    return new AgySession(this.tmux, run);
  }

  async ask({ session, cwd, model, effort }: SessionRef, question: string): Promise<{ text: string; session: SessionId }> {
    const chosen = splitAgyModel(model, effort);
    let text = '';
    const child = spawn(this.binary, ACP, { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
    const rpc = overStdio(child, {
      onNotification: (_, { update }) => { if (update?.sessionUpdate === 'agent_message_chunk') text += update.content?.text ?? ''; },
      // Nobody is there, and a side question must not change anything.
      onRequest: (id, method, params) => rpc.reply(id, replyFrom(method, params, undefined)),
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), ASK_MS);
    try {
      await rpc.request('initialize', INITIALIZE);
      const { sessionId } = await rpc.request('session/fork', { sessionId: session, cwd, mcpServers: [] });
      if (chosen.model) await rpc.request('session/set_config_option', { sessionId, configId: 'model', value: chosen.model });
      if (chosen.effort) await rpc.request('session/set_config_option', { sessionId, configId: 'thought_level', value: chosen.effort });
      await rpc.request('session/set_mode', { sessionId, modeId: MODES.plan });
      await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: question }] });
      if (!text.trim()) throw new Error('Agy gave no answer.');
      return { text: text.trim(), session: sessionId };
    } finally {
      clearTimeout(timer);
      await finish(child);
    }
  }

  localSessions(): LocalSession[] {
    return localAgySessions(15).map(({ sessionId: session }) => ({ session, name: `agy-${session.slice(0, 8)}` }));
  }

  async models(): Promise<Model[]> {
    const { stdout } = await runToEnd(this.binary, ['models'], { cwd: '/', input: '', timeoutMs: 30_000 });
    return parseAgyModels(stdout);
  }

  untestedVersion(): Promise<string | undefined> {
    return untestedVersion(this.binary, TESTED);
  }

  async terminalCommand({ run: { dir, lock }, cwd, model, effort, profile }: Omit<LaunchSpec, 'start'>, session: SessionId): Promise<string> {
    const chosen = splitAgyModel(model, effort);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const agy = [
      this.binary, '--no-server', '--conversation', session,
      ...(profile === 'plan' ? ['--mode', MODES.plan] : FLAGS[profile]),
      ...(chosen.model ? ['--model', chosen.model] : []), ...(chosen.effort ? ['--effort', chosen.effort] : []),
      '--settings', JSON.stringify({ trustedWorkspaces: [cwd] }),
    ];
    const script = join(dir, 'terminal.sh');
    await writeFile(script, [
      '#!/bin/sh',
      "# Opens the agent's session in Agy's own terminal. The lock keeps the relay out until it is closed.",
      `cd ${quote(cwd)} || exit 1`,
      locked(lock, [process.execPath, KEEPER, dir, lock, ...agy]).map(quote).join(' '),
      'code=$?',
      `[ $code = ${LOCK_TAKEN} ] && echo 'The session is open elsewhere. Stop the agent with /kill first.'`,
      'exit $code',
      '',
    ].join('\n'), { mode: 0o700 });
    return `sh ${quote(script)}`;
  }
}

/** Agy 1.5.26+ loads MCP tools eagerly with `antigravity/alwaysLoad`, and 1.5.27+ tags subagent calls in `_meta`. */
const AGY_MCP_ENV: Record<string, string> = {
  RELAY_TOOL_META: JSON.stringify({ 'antigravity/alwaysLoad': true }),
  RELAY_SUBAGENT_META: JSON.stringify({
    parentKey: 'antigravity.google/parent_conversation_id',
    idKey: 'antigravity.google/conversation_id',
    rootKey: 'antigravity.google/root_conversation_id',
  }),
};

function openCall({ start, cwd, instructions, mcp }: LaunchSpec): HostConfig['open'] {
  const params = {
    cwd,
    mcpServers: mcp.map(({ name, command, args, env, autoApprove }) => ({
      name, command, args,
      env: Object.entries(autoApprove ? { ...AGY_MCP_ENV, ...env } : env).map(([name, value]) => ({ name, value })),
    })),
  };
  const antigravity = { systemPrompt: { append: instructions } };
  switch (start.type) {
    case 'new': return { method: 'session/new', params: { ...params, _meta: { antigravity } } };
    // Without a replay of the history.
    case 'resume': return { method: 'session/resume', params: { ...params, sessionId: start.session, _meta: { antigravity } } };
    case 'fork': return { method: 'session/fork', params: { ...params, sessionId: start.session, _meta: { antigravity, ...(start.at && { jetbrains: { air: { fork: { messageId: start.at } } } }) } } };
  }
}

const AGY_EFFORT_ORDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const AGY_EFFORT_SUFFIX = /-(none|low|medium|high|xhigh|max)$/;
const AGY_EFFORT_LABEL = /\s*\((None|Low|Medium|High|Extra High|Max)\)$/i;

/** Split legacy `family-effort` names (e.g. `gemini-4-neon-xhigh`) into base model + effort. */
export function splitAgyModel(model: string | undefined, effort: string | undefined): { model?: string; effort?: string } {
  const clean = model?.trim();
  if (!clean) return { ...(effort && { effort }) };
  const match = AGY_EFFORT_SUFFIX.exec(clean);
  if (!match || match.index === 0) return { model: clean, ...(effort && { effort }) };
  return { model: clean.slice(0, match.index), effort: effort ?? match[1]! };
}

/** Collapse `agy models` rows (`family-effort`) into one base model entry per family with its supported efforts. */
export function parseAgyModels(stdout: string): Model[] {
  const families = new Map<string, { label: string; efforts: Set<string> }>();
  for (const line of stdout.split('\n')) {
    const columns = line.split('\t');
    if (columns.length < 2) continue;
    const value = columns[0]!.trim();
    const rawLabel = columns[1]!.trim();
    if (!value) continue;
    const match = AGY_EFFORT_SUFFIX.exec(value);
    const hasEffort = !!match && match.index > 0;
    const family = hasEffort ? value.slice(0, match.index) : value;
    const baseLabel = (hasEffort ? rawLabel.replace(AGY_EFFORT_LABEL, '').trim() : rawLabel) || family;
    const entry = families.get(family) ?? families.set(family, { label: baseLabel, efforts: new Set() }).get(family)!;
    if (hasEffort) entry.efforts.add(match[1]!);
  }
  return [...families.entries()].map(([value, { label, efforts }]) => {
    const ordered = AGY_EFFORT_ORDER.filter((e) => efforts.has(e));
    return { value, label: `${label} — ${value}`, ...(ordered.length && { efforts: ordered }) };
  });
}

const HOOKS_NAME = 'discord-relay-agents';

/** Add our entry to the shared file. In an Agy that the relay did not start, it ends at once. */
export function registerHooks(file: string): void {
  let before = '';
  try {
    before = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const hooks = (before.trim() ? JSON.parse(before) : {}) as Json;
  const runIf = (condition: string) => ({ type: 'command', command: `${condition} || exec ${quote(process.execPath)} ${quote(HOOK)}`, timeout: 10 });
  const run = runIf('[ -z "$RELAY_RUN_DIR" ]');
  // Before every call of the model, so node starts only if a message waits.
  const beforeModel = runIf(`[ ! -e "$RELAY_RUN_DIR/${OFFER}" ]`);
  hooks[HOOKS_NAME] = { SessionStart: [run], Stop: [run], PreInvocation: [beforeModel], PreToolUse: [{ matcher: 'send_message', hooks: [run] }] };
  const after = `${JSON.stringify(hooks, null, 2)}\n`;
  if (after === before) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.relay-new`, after, { mode: 0o600 });
  renameSync(`${file}.relay-new`, file);
}
