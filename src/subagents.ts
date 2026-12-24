// Private subagents on any agent CLI and model, started by an agent through the
// relay MCP server (spawn_subagent).
//
// A subagent is a native CLI session that no process holds open: each message
// to it is one headless run ("round") that resumes the session. It belongs to
// one conversation. A fork does not inherit it.
//
// Each one owns <dataDir>/subagents/<key>/: subagent.json (its record) and, per
// round, r<n>/ with prompt, out.jsonl (the CLI's event stream), err.log and,
// once it is over, exit (the exit code). A run is detached and enforces its own
// time limit, so it survives a relay restart: the next relay picks it up here.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelArgs } from './agents/codex.ts';
import { summarizeTool, toolDetail } from './backends/steps.ts';
import { UserError } from './agent-session.ts';
import type { Step } from './format/activity.ts';

type Json = Record<string, any>;

export const SUBAGENT_KINDS = ['claude', 'codex', 'agy'] as const;
export type SubagentKind = (typeof SUBAGENT_KINDS)[number];
export const SUBAGENT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export interface Subagent {
  /** Directory name, unique in the relay; also part of button ids. */
  key: string;
  /** What its agent calls it, unique within that agent: <model>-<number>. */
  id: string;
  /** Agent id of the agent it belongs to. */
  owner: string;
  kind: SubagentKind;
  title: string;
  dir: string;
  model?: string;
  effort?: string;
  /** Permission mode of its CLI. */
  mode?: string;
  /** The owner's directory file: whom native messages may reach. */
  directoryFile?: string;
  /** Native session, once known. */
  sessionId?: string;
  createdAt: number;
  /** The current or latest run, from 1. */
  round: number;
  status: 'running' | 'done' | 'failed' | 'timeout' | 'stopped';
  startedAt: number;
  endedAt?: number;
  minutes: number;
  /** Leader of the run's process group. */
  pid?: number;
  /** Processes of an ended round may still exist; nothing new starts until they are gone. */
  reaping?: boolean;
  /** Why the run could not even start. */
  failure?: string;
  /** Messages waiting for the next round. */
  queue: string[];
  /** The owner was given the outcome of this round. */
  reported: boolean;
  /** Its agent no longer remembers it. */
  dropped?: boolean;
}

export interface RunOutput {
  steps: Step[];
  sessionId?: string;
  /** The final answer, once there is one. */
  result?: string;
  /** Why the CLI says it failed. */
  error?: string;
}

export interface SubagentRequest {
  owner: string;
  id: string;
  kind: string;
  task: string;
  dir: string;
  model?: string;
  effort?: string;
  mode?: string;
  directoryFile?: string;
}

const POLL_MS = 2000;
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const KILL_AFTER_MS = 5000;
const MAX_PROMPT_BYTES = 100_000; // agy takes the prompt as one argument (Linux limit: 128 KiB, and a preamble comes on top)
const GUARD_SCRIPT = fileURLToPath(new URL('./hooks/guard.ts', import.meta.url));

/** `codex exec` ends with the turn, dropping subagents that still run. */
const CODEX_NOTE = 'If you start subagents of your own, wait for their results before your final message: anything still running when you finish is lost.';
const PREAMBLE = [
  'You are a subagent working for another agent, whose messages you receive here. Nobody can answer questions while you work: make reasonable assumptions and state them.',
  'You share the file system with that agent and may be working in the same directory: change only what the task calls for.',
  'Your final message is the only thing it receives: make it complete and self-contained, with file:line references where they help.',
];

const first = (kind: SubagentKind, task: string) => [...PREAMBLE, ...(kind === 'codex' ? [CODEX_NOTE] : []), '', 'The task:', '', task].join('\n');

const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** The CLI's own command line. The prompt comes on stdin, except for agy. `resume`: continue the session. */
export function runCommand(sub: Pick<Subagent, 'kind' | 'model' | 'effort' | 'mode' | 'sessionId' | 'directoryFile'>, command: string, prompt: string, resume: boolean, args: readonly string[] = []): string[] {
  const { kind, model, effort, mode, sessionId } = sub;
  if (kind === 'claude') {
    // Like every agent of the relay: no native messages to sessions outside its server.
    const guard = [process.execPath, GUARD_SCRIPT, sub.directoryFile ?? ''].map(sh).join(' ');
    const settings = { hooks: { PreToolUse: [{ matcher: 'SendMessage', hooks: [{ type: 'command', command: guard, timeout: 10 }] }] } };
    return [
      command, '-p', '--output-format', 'stream-json', '--verbose', '--settings', JSON.stringify(settings),
      ...(sessionId ? [resume ? '--resume' : '--session-id', sessionId] : []),
      ...(mode ? ['--permission-mode', mode] : []),
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
      ...args,
    ];
  }
  if (kind === 'codex') {
    return [
      command, ...args, ...(mode === 'read-only' ? ['-a', 'never'] : []), 'exec',
      ...(mode === 'read-only' ? ['--sandbox', 'read-only'] : []),
      ...(resume ? ['resume'] : []), '--json', '--skip-git-repo-check',
      ...(mode === 'bypass' ? ['--dangerously-bypass-approvals-and-sandbox'] : []),
      ...modelArgs(model),
      ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
      ...(resume ? [sessionId!] : []),
      '-',
    ];
  }
  return [
    command, '--output-format', 'stream-json', '--no-server',
    ...(mode === 'bypass' ? ['--dangerously-skip-permissions'] : mode ? ['--mode', mode] : []),
    ...(resume ? ['--conversation', sessionId!] : []),
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
    ...args,
    '--print', prompt,
  ];
}

/** Steps and answer from a CLI's event stream (also while it is still being written). */
export function parseRunOutput(kind: SubagentKind, text: string, dir: string): RunOutput {
  const out: RunOutput = { steps: [] };
  const step = (name: string, input: unknown, description?: unknown) =>
    out.steps.push({
      summary: summarizeTool(name, input, dir),
      detail: toolDetail(input, dir),
      ...(typeof description === 'string' && description && { description }),
    });
  for (const line of text.split('\n')) {
    let e: Json;
    try {
      e = JSON.parse(line) as Json;
    } catch {
      continue; // blank, or not finished yet
    }
    if (!e || typeof e !== 'object') continue;
    const session = e.session_id ?? e.thread_id ?? e.conversation_id ?? e.result?.conversation_id;
    if (typeof session === 'string' && !out.sessionId) out.sessionId = session;
    if (kind === 'claude') {
      if (e.type === 'assistant') {
        for (const c of e.message?.content ?? []) if (c?.type === 'tool_use') step(String(c.name), c.input, c.name === 'Bash' ? c.input?.description : undefined);
      } else if (e.type === 'result') {
        const answer = typeof e.result === 'string' ? e.result.trim() : '';
        if (e.is_error || e.subtype !== 'success') out.error = answer || (e.errors ?? []).join('; ') || String(e.subtype ?? 'error');
        else {
          // Background work can wake it again: the last answer counts.
          out.result = answer;
          delete out.error;
        }
      }
    } else if (kind === 'codex') {
      const item = e.item as Json | undefined;
      if (e.type === 'item.started' && item?.type === 'command_execution') step('exec_command', { command: item.command });
      else if (e.type === 'item.completed' && item?.type === 'web_search') step('web_search', { query: item.query });
      else if (e.type === 'item.completed' && item?.type === 'agent_message' && item.phase !== 'commentary') out.result = String(item.text ?? '').trim();
      else if (e.type === 'turn.failed') out.error = String(e.error?.message ?? 'turn failed');
      else if (e.type === 'error') out.error = String(e.message ?? 'error');
      else if (e.type === 'turn.completed') delete out.error; // earlier errors were retried
    } else if (e.event === 'step_update') {
      const s = e.step_update as Json;
      if (s?.step_type === 'tool' && s.state === 'ACTIVE') step(String(s.tool_name), agyInput(s.tool_info?.parameters));
    } else if (e.event === 'result') {
      const r = e.result as Json;
      if (r?.status === 'SUCCESS') out.result = String(r.response ?? '').trim();
      else out.error = String(r?.error ?? r?.response ?? r?.status ?? 'error');
    }
  }
  return out;
}

/** agy names arguments in its own way: map the main one to what toolDetail reads. */
function agyInput(p: Json | undefined): Json {
  return { command: p?.CommandLine, path: p?.Path ?? p?.AbsolutePath ?? p?.DirectoryPath ?? p?.SearchPath, query: p?.Query ?? p?.query, url: p?.Url };
}

// $1: round directory, $2: seconds, rest: the command. `exit` appears atomically once it is over.
const RUNNER = 'd=$1; t=$2; shift 2; timeout --foreground -k 10 "$t" "$@" <"$d/prompt" >"$d/out.jsonl" 2>"$d/err.log"; echo $? >"$d/exit.tmp"; mv "$d/exit.tmp" "$d/exit"';

export interface SubagentManagerOptions {
  dataDir: string;
  /** Executable of a CLI, from the relay's config. */
  command(kind: SubagentKind): string;
  /** Extra arguments of every launch, from the relay's config. */
  args?(kind: SubagentKind): readonly string[];
  canRun?(sub: Subagent): boolean;
  limits(): { running: number; minutes: number };
  /** A round started that nobody is waiting on: a queued message was sent. */
  resumed(sub: Subagent): void;
  /** Hand the outcome of a round to the owner. A throw is retried on the next poll. */
  finished(sub: Subagent, output: RunOutput): Promise<void>;
  log(message: string): void;
}

export class SubagentManager {
  /** By key. */
  readonly all = new Map<string, Subagent>();
  private readonly o: SubagentManagerOptions;
  private timer: NodeJS.Timeout | undefined;
  private polling = false;
  /** Between the start of a round and its process. */
  private readonly launching = new Set<Subagent>();
  private saving: Promise<void> = Promise.resolve();

  constructor(o: SubagentManagerOptions) {
    this.o = o;
  }

  private path(key: string, file = ''): string {
    return join(this.o.dataDir, 'subagents', key, file);
  }

  private round(sub: Subagent, file = '', round = sub.round): string {
    return this.path(sub.key, join(`r${round}`, file));
  }

  /** Read the subagents of earlier relay runs and delete those nobody can use any more. */
  async load(): Promise<void> {
    for (const key of await readdir(join(this.o.dataDir, 'subagents')).catch(() => [] as string[])) {
      if (!/^s[0-9a-f]{8}$/.test(key)) continue;
      const sub = await readFile(this.path(key, 'subagent.json'), 'utf8').then((t) => JSON.parse(t) as Subagent, () => null);
      if (!sub) continue;
      if (sub.status !== 'running' && !sub.reaping && (sub.dropped || Date.now() - (sub.endedAt ?? sub.startedAt) > KEEP_MS)) {
        await rm(this.path(key), { recursive: true, force: true });
        continue;
      }
      this.all.set(key, sub);
    }
  }

  watch(): void {
    this.timer ??= setInterval(() => void this.poll(), POLL_MS);
  }

  stopWatching(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Atomic and one at a time. */
  private save(sub: Subagent): Promise<void> {
    const write = async () => {
      const file = this.path(sub.key, 'subagent.json');
      await writeFile(`${file}.tmp`, JSON.stringify(sub, null, 1), { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    };
    const done = this.saving.catch(() => {}).then(write);
    this.saving = done;
    return done;
  }

  /** The subagents an agent can still use, newest first. */
  of(owner: string): Subagent[] {
    return [...this.all.values()].filter((s) => s.owner === owner && !s.dropped).sort((a, b) => b.createdAt - a.createdAt);
  }

  find(owner: string, id: string): Subagent | undefined {
    return this.of(owner).find((s) => s.id.toLowerCase() === id.trim().toLowerCase());
  }

  /** Whether another round may start now. */
  private get full(): boolean {
    return [...this.all.values()].filter((s) => s.status === 'running').length >= this.o.limits().running;
  }

  async spawn(r: SubagentRequest): Promise<Subagent> {
    const kind = SUBAGENT_KINDS.find((k) => k === r.kind);
    if (!kind) throw new UserError(`agent must be one of: ${SUBAGENT_KINDS.join(', ')}`);
    if (r.effort && !(SUBAGENT_EFFORTS as readonly string[]).includes(r.effort)) throw new UserError(`effort must be one of: ${SUBAGENT_EFFORTS.join(', ')}`);
    if (r.model?.startsWith('-')) throw new UserError('Invalid model name.');
    checkLength(r.task);
    const dir = await realpath(r.dir).catch(() => '');
    if (!dir || !(await stat(dir)).isDirectory()) throw new UserError(`Not a directory: ${r.dir}`);
    if (!onPath(this.o.command(kind))) throw new UserError(`${kind} is not installed.`);
    const { running: limit } = this.o.limits();
    if (limit <= 0) throw new UserError('spawn_subagent is turned off (maxSubagents).');
    if (this.full) throw new UserError(`${limit} subagents are already running (the limit). Wait for one to finish, or stop_agent one of yours.`);
    const now = Date.now();
    const sub: Subagent = {
      key: `s${randomBytes(4).toString('hex')}`,
      id: r.id,
      owner: r.owner,
      kind,
      title: titleOf(r.task),
      dir,
      ...(r.model && { model: r.model }),
      ...(r.effort && { effort: r.effort }),
      ...(r.mode && { mode: r.mode }),
      ...(r.directoryFile && { directoryFile: r.directoryFile }),
      ...(kind === 'claude' && { sessionId: randomUUID() }), // the others choose their own
      createdAt: now,
      round: 0,
      status: 'done',
      startedAt: now,
      minutes: 0,
      queue: [],
      reported: true,
    };
    try {
      await this.run(sub, first(kind, r.task));
    } catch (error) {
      this.all.delete(sub.key);
      await rm(this.path(sub.key), { recursive: true, force: true });
      throw error;
    }
    return sub;
  }

  /** Give a subagent more to do: now, or after its current round. Returns whether it started. */
  async message(sub: Subagent, text: string): Promise<boolean> {
    if (sub.dropped) throw new UserError(`${sub.id} no longer exists.`);
    if (sub.status !== 'running') await this.learnSession(sub);
    this.checkMode(sub);
    if (!sub.sessionId && sub.status !== 'running') throw new UserError(`${sub.id} never got as far as a conversation, so it cannot be continued.`);
    checkLength([...sub.queue, text].join('\n\n'));
    sub.queue.push(text);
    await this.save(sub);
    return this.next(sub);
  }

  /** Start the next round if there is something to say, the last outcome was handed over, and there is room. */
  private async next(sub: Subagent): Promise<boolean> {
    if (!sub.queue.length || sub.dropped || sub.status === 'running' || !sub.reported || this.launching.has(sub)) return false;
    // Two processes must not write one session.
    if (sub.reaping && !this.reap(sub)) return false;
    if (this.full) return false;
    const text = sub.queue.splice(0).join('\n\n');
    try {
      await this.run(sub, sub.kind === 'codex' ? `${text}\n\n(${CODEX_NOTE})` : text);
      return true;
    } catch (error) {
      Object.assign(sub, { status: 'failed', failure: (error as Error).message, endedAt: Date.now(), reported: false });
      await this.save(sub);
      return false; // the next poll reports it
    }
  }

  private checkMode(sub: Subagent): void {
    if (sub.dropped || this.o.canRun?.(sub) === false) throw new UserError('Subagent permissions are incompatible with this session. Start a new subagent.');
  }

  private async run(sub: Subagent, prompt: string): Promise<void> {
    this.checkMode(sub);
    const { minutes } = this.o.limits();
    const resume = sub.round > 0;
    const round = ++sub.round;
    const startedAt = Date.now();
    // Known and running from here on, so that a stop at any later point is seen.
    Object.assign(sub, { status: 'running', reported: false, startedAt, endedAt: undefined, minutes, pid: undefined, failure: undefined });
    this.all.set(sub.key, sub);
    this.launching.add(sub);
    const stopped = () => sub.status !== 'running' || sub.round !== round;
    try {
      await mkdir(this.round(sub), { recursive: true, mode: 0o700 });
      await writeFile(this.round(sub, 'prompt'), prompt, { mode: 0o600 });
      await this.save(sub); // first, so that a crash cannot leave a run without a record
      if (stopped()) return;
      this.checkMode(sub);
      const argv = runCommand(sub, this.o.command(sub.kind), prompt, resume, this.o.args?.(sub.kind));
      const child = spawn('sh', ['-c', RUNNER, RUNNER_NAME, this.round(sub), String(Math.round(minutes * 60)), ...argv], {
        cwd: sub.dir,
        detached: true,
        stdio: 'ignore',
        env: {
          ...subagentEnvironment(process.env),
          [MARK]: roundId(sub),
          // Turns on the relay's global agy hooks, which keep native messages inside its server.
          ...(sub.kind === 'agy' && sub.directoryFile && { RELAY_HOOK_EVENTS: '/dev/null', RELAY_DIRECTORY: sub.directoryFile, RELAY_STATE: this.path(sub.key) }),
        },
      });
      await new Promise<void>((resolve, reject) => child.once('spawn', resolve).once('error', reject));
      child.unref();
      sub.pid = child.pid;
      if (stopped()) sub.reaping = true; // the stop may have looked before the process was there
      // It runs: not being able to note its pid must not look like a failed start (it is found by its path).
      await this.save(sub).catch((error: Error) => this.o.log(`subagent ${sub.key}: ${error.message}`));
    } finally {
      this.launching.delete(sub);
    }
  }

  /** The session of a round that ended before its end was seen here. */
  private async learnSession(sub: Subagent): Promise<void> {
    sub.sessionId ??= await this.output(sub).then((o) => o.sessionId, () => undefined);
  }

  /** End what an ended round left behind, first politely. Returns true once nothing is left. */
  private reap(sub: Subagent): boolean {
    if (this.launching.has(sub)) return false;
    const pids = processesOf(mark(sub));
    const signal = Date.now() - (sub.endedAt ?? 0) > KILL_AFTER_MS ? 'SIGKILL' : 'SIGTERM';
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
      } catch {
        // gone
      }
    }
    sub.reaping = pids.length > 0;
    return !sub.reaping;
  }

  async output(sub: Subagent, round = sub.round): Promise<RunOutput> {
    const text = await readFile(this.round(sub, 'out.jsonl', round), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''; // not started writing
      throw error; // the poll tries again
    });
    const out = parseRunOutput(sub.kind, text, sub.dir);
    if (round === sub.round && sub.status !== 'running' && sub.status !== 'done' && !out.error) {
      out.error = sub.failure ?? ((await readFile(this.round(sub, 'err.log'), 'utf8').catch(() => '')).trim().slice(-1500) || undefined);
    }
    return out;
  }

  /**
   * End the current round and forget queued messages; the conversation is kept.
   * `silent`: the owner need not be told. Returns false if nothing was running.
   */
  async stop(sub: Subagent, silent = false): Promise<boolean> {
    const running = this.end(sub, silent);
    if (running) await this.learnSession(sub);
    await this.save(sub);
    return running;
  }

  /** Synchronous, so that nothing can start or be reported in between. */
  private end(sub: Subagent, silent: boolean): boolean {
    sub.queue = [];
    // Finished but not polled yet: its result must still be delivered.
    const running = sub.status === 'running' && !existsSync(this.round(sub, 'exit'));
    if (running) {
      Object.assign(sub, { status: 'stopped', endedAt: Date.now(), reaping: true, ...(silent && { reported: true }) });
      this.reap(sub);
    }
    return running;
  }

  /** The owner's process ended: so does the work under way. It can be continued later. */
  async stopAll(owner: string): Promise<void> {
    for (const sub of this.of(owner)) if (sub.status === 'running' || sub.queue.length) await this.stop(sub);
  }

  /** Disable the entire set synchronously before persisting any individual change. */
  drop(owner: string): { saved: Promise<unknown> } {
    const subs = this.of(owner);
    for (const sub of subs) {
      sub.dropped = true;
      this.end(sub, true);
      sub.reported = true;
      if (sub.status === 'running') Object.assign(sub, { status: 'done', endedAt: Date.now() });
    }
    return { saved: Promise.all(subs.map(sub => this.save(sub))) };
  }

  /** Whether the run's process still exists (and the pid was not reused). */
  private alive(sub: Subagent): boolean {
    if (this.launching.has(sub)) return true;
    const isRunner = (pid: number | string) => {
      try {
        const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
        return argv.includes(RUNNER_NAME) && argv.includes(this.round(sub));
      } catch {
        return false;
      }
    };
    if (sub.pid) return isRunner(sub.pid);
    // The relay ended before it could note the pid.
    sub.pid = processIds().find(isRunner);
    return Boolean(sub.pid);
  }

  /** Notice finished rounds, report them, and start what was waiting. */
  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const sub of [...this.all.values()]) {
        try {
          if (sub.reaping && this.reap(sub)) await this.save(sub);
          if ((sub.status === 'running' || sub.queue.length) && this.o.canRun?.(sub) === false) await this.stop(sub);
          if (!sub.reported) await this.report(sub);
          if (sub.queue.length && (await this.next(sub))) this.o.resumed(sub);
        } catch (error) {
          this.o.log(`subagent ${sub.key}: ${(error as Error).message}`);
        }
      }
    } finally {
      this.polling = false;
    }
  }

  private async report(sub: Subagent): Promise<void> {
    if (sub.status === 'running') {
      const alive = this.alive(sub); // before looking for `exit`, which is written last
      const code = await readFile(this.round(sub, 'exit'), 'utf8').then((t) => Number(t.trim()), () => null);
      if (code === null && alive) return;
      const { result, error, sessionId } = await this.output(sub);
      if (sub.status !== 'running') return; // stopped meanwhile: the next poll reports it
      sub.sessionId ??= sessionId;
      sub.status = code === 124 || code === 137 ? 'timeout' : code === 0 && result && !error ? 'done' : 'failed';
      sub.endedAt = Date.now();
      if (sub.status !== 'done') {
        sub.reaping = true; // the CLI may have left something behind
        this.reap(sub);
      }
      await this.save(sub);
    }
    const output = await this.output(sub);
    sub.sessionId ??= output.sessionId; // stopped before its session was known here
    if (!sub.sessionId) sub.queue = [];
    if (sub.reported) return; // dropped meanwhile
    await this.o.finished(sub, output);
    sub.reported = true;
    await this.save(sub);
  }
}

const MARK = 'RELAY_SUBAGENT';
const RUNNER_NAME = 'relay-subagent';

/** One round of one subagent, unique in the relay. */
export const roundId = (sub: Subagent, round = sub.round) => `${sub.key}r${round}`;
const mark = (sub: Subagent) => `${MARK}=${roundId(sub)}`;
const processIds = () => readdirSync('/proc').filter((p) => /^\d+$/.test(p)).map(Number);

/** Every process of a run, also those that left its process group: they inherited its mark. */
function processesOf(entry: string): number[] {
  return processIds().filter((pid) => {
    try {
      return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(entry);
    } catch {
      return false; // gone, or another user's
    }
  });
}

/** The relay's environment without its own variables and without credentials other than the CLIs' own. */
export function subagentEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = (k: string) =>
    !/^(DISCORD_|RELAY_|TMUX|SSH_AUTH_SOCK)/.test(k) &&
    (!/TOKEN|SECRET|PASSWORD|CREDENTIAL|_KEY/i.test(k) || /^(ANTHROPIC|CLAUDE|OPENAI|CODEX|GEMINI|GOOGLE)_/.test(k));
  return Object.fromEntries(Object.entries(env).filter(([k]) => keep(k)));
}

function onPath(command: string): boolean {
  if (command.includes('/')) return existsSync(command);
  return (process.env.PATH ?? '').split(delimiter).some((d) => d && existsSync(join(d, command)));
}

function checkLength(text: string): void {
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_PROMPT_BYTES) throw new UserError(`Too long (${bytes} bytes, limit ${MAX_PROMPT_BYTES}). Point to files instead.`);
}

/** For people: the first line of the task, without anything Discord would format. */
const titleOf = (task: string) =>
  task.trim().split('\n')[0]!.replace(/[`*_~|<>@\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'task';

/** The recognizable part of a subagent's id: its model, or its CLI when that is not known. */
export function subagentLabel(kind: string, model?: string): string {
  const name = (model ?? '').toLowerCase().replace(/^claude-/, '').replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '');
  return name || kind;
}

export function subagentDuration(sub: Subagent): string {
  const s = Math.max(1, Math.round(((sub.endedAt ?? Date.now()) - sub.startedAt) / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

/** What the owner is told when a round is over. It may have compacted its context since, so this says which task it was. */
export function subagentReport(sub: Subagent, output: RunOutput): string {
  const head = `Subagent ${sub.id} ("${sub.title}"), round ${sub.round}: ${sub.status}, ${subagentDuration(sub)}, ${output.steps.length} step(s).`;
  if (sub.status === 'done') return `${head}\n\n${output.result}`;
  return [
    head,
    ...(sub.status === 'timeout' ? [`Stopped at its ${sub.minutes} min limit.`] : []),
    ...(output.error ? [`Error: ${output.error}`] : []),
    ...(output.result ? [`Last answer before it ended:\n\n${output.result}`] : []),
    ...(sub.sessionId ? ['Its conversation is kept: send_message to its id continues it.'] : []),
  ].join('\n');
}
