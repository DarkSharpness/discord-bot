// Codex: its app-server in tmux with a host of ours, and its TUI attached to it.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type AskSpec, type Backend, type Caps, type ContextReport, type LaunchSpec, type Lookup, type McpServer, type Model, type Profile, type RunRef, type Session, type SessionId } from '../../core/backend.ts';
import type { InputId } from '../../core/input.ts';
import { locked } from '../../host/lock.ts';
import { untestedVersion } from '../../host/process.ts';
import { startRun } from '../../host/run.ts';
import type { Tmux } from '../../host/tmux.ts';
import { HostedSession } from '../hosted-session.ts';
import type { Json } from '../journal-session.ts';
import { SOCKET, type HostConfig } from './host.ts';
import { formatLimits, noteItem, readCodexCatalogWindow, readCodexLocalConfig, resolveCodexWindow } from './protocol.ts';
import { withServer } from './server.ts';

const TESTED = ['0.180.0'];
const HOST = fileURLToPath(new URL('./host.ts', import.meta.url));
const TUI = fileURLToPath(new URL('./tui.ts', import.meta.url));
const ASK_MS = 10 * 60_000;

const SANDBOX: Record<Profile, string> = { plan: 'read-only', trusted: 'danger-full-access' };

class CodexSession extends HostedSession {
  private readonly binary: string;

  readonly startupWarning?: string;

  constructor(tmux: Tmux, run: RunRef, binary: string, warning?: string) {
    super(tmux, run);
    this.binary = binary;
    this.startupWarning = warning;
  }

  protected async lookupInHistory(input: InputId): Promise<Lookup> {
    const { records } = await this.records();
    const threadId = records.find((r) => r.type === 'ready')?.session;
    if (!threadId) return { type: 'absent' };
    // Inputs go one at a time, so this one can only be in the latest turns.
    const { data } = await withServer(this.binary, this.run.dir, {}, (rpc) =>
      rpc.request('thread/turns/list', { threadId, itemsView: 'full', sortDirection: 'desc', limit: 5 }));
    const turn = (data as Json[]).find((t) => (t.items as Json[]).some((i) => i.type === 'userMessage' && i.clientId === input));
    return turn ? { type: 'read', turn: turn.id } : { type: 'absent' };
  }

  protected override contextReport(record: Json): ContextReport {
    const report = super.contextReport(record);
    if (!report.total || report.categories.length) return report;
    const { total, buffer } = resolveCodexWindow(report.total, readCodexLocalConfig(), readCodexCatalogWindow(report.model), true);
    return buffer ? { ...report, total, categories: [{ name: 'Autocompact buffer', tokens: buffer }] } : report;
  }
}

export class CodexBackend implements Backend {
  readonly name = 'codex';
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
    const { run, cwd, name } = spec;
    await mkdir(run.dir, { recursive: true, mode: 0o700 });
    const config: HostConfig = { command: [this.binary, 'app-server', '--listen', `unix://${SOCKET}`, ...this.args], name, cwd, open: openCall(spec), ...(spec.start.type === 'fork' && { note: spec.note }) };
    await writeFile(join(run.dir, 'host.json'), JSON.stringify(config, null, 2), { mode: 0o600 });
    const { dir, lock, tmux } = run;
    await startRun(this.tmux, run, { name: 'server', cwd: dir, env: {}, command: locked(lock, [process.execPath, HOST, dir, lock]) });
    // The remote TUI attaches to an existing thread. Leave project trust alone:
    // Codex also splits dotted paths in -c keys, even inside quotes.
    try {
      await this.tmux.addWindow(tmux, { name: 'codex', cwd: dir, env: {}, command: [process.execPath, TUI, dir, this.binary, '--remote', `unix://${SOCKET}`] });
    } catch {
      // The host owns delivery. Losing its optional terminal must never orphan the host.
      return new CodexSession(this.tmux, run, this.binary, 'The Codex terminal could not be opened. The relay will keep following the server.');
    }
    return this.session(run);
  }

  private session(run: RunRef): Session {
    return new CodexSession(this.tmux, run, this.binary);
  }

  async reattach(run: RunRef): Promise<Session> {
    return this.session(run);
  }

  async ask({ session, cwd, model, effort, profile, note, signal }: AskSpec, question: string): Promise<{ text: string; session: SessionId }> {
    const clean = splitModel(model, effort);
    const answer: string[] = [];
    const { promise: ended, resolve: end, reject: onLost } = Promise.withResolvers<Json>();
    ended.catch(() => {}); // it may be lost before anyone waits for the end
    const onNotification = (method: string, { item, turn }: Json) => {
      if (method === 'item/completed' && item.type === 'agentMessage') answer.push(item.text);
      if (method === 'turn/completed') end(turn);
    };
    return withServer(this.binary, cwd, { onNotification, onLost: () => onLost(new Error('Codex ended before it had answered.')) }, async (rpc) => {
      const { thread } = await rpc.request('thread/fork', {
        threadId: session, cwd, excludeTurns: true, sandbox: SANDBOX[profile], approvalPolicy: 'never',
        ...(clean.model && { model: clean.model }),
        ...(clean.effort && { config: { model_reasoning_effort: clean.effort } }),
      });
      await rpc.request('thread/inject_items', noteItem(thread.id, note));
      await rpc.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: question, text_elements: [] }] });
      const late = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Codex did not answer in time.')), ASK_MS).unref());
      const { status, error } = await Promise.race([ended, late]);
      if (status !== 'completed' || !answer.length) throw new Error(error?.message ?? 'Codex gave no answer.');
      return { text: answer.join('\n\n'), session: thread.id };
    }, signal);
  }

  async models(): Promise<Model[]> {
    const { data } = await withServer(this.binary, '/', {}, (rpc) => rpc.request('model/list', {}));
    return (data as Json[]).filter((m) => !m.hidden).map((m) => ({
      value: m.model,
      label: `${m.displayName} — ${m.description}`,
      efforts: (m.supportedReasoningEfforts as Json[]).map((e) => e.reasoningEffort),
    }));
  }

  async accountLimits(): Promise<string[]> {
    const { rateLimits } = await withServer(this.binary, '/', {}, (rpc) => rpc.request('account/rateLimits/read', {}));
    return formatLimits(rateLimits);
  }

  untestedVersion(): Promise<string | undefined> {
    return untestedVersion(this.binary, TESTED);
  }
}

/** Split legacy "model:effort" names (e.g. from older records) so app-server gets a clean model id. */
export function splitModel(model: string | undefined, effort: string | undefined): { model?: string; effort?: string } {
  const match = model ? /^([^:]+):([a-z0-9_-]+)$/i.exec(model.trim()) : null;
  if (!match) return { ...(model && { model }), ...(effort && { effort }) };
  return { model: match[1]!, effort: effort ?? match[2]! };
}

function openCall({ start, cwd, model, effort, profile, instructions, mcp }: LaunchSpec): HostConfig['open'] {
  const chosen = splitModel(model, effort);
  const params = {
    cwd,
    approvalPolicy: 'never',
    sandbox: SANDBOX[profile],
    developerInstructions: instructions,
    config: { mcp_servers: Object.fromEntries(mcp.map(mcpConfig)), ...(chosen.effort && { model_reasoning_effort: chosen.effort }) },
    ...(chosen.model && { model: chosen.model }),
  };
  switch (start.type) {
    case 'new': return { method: 'thread/start', params };
    case 'resume': return { method: 'thread/resume', params: { ...params, threadId: start.session, excludeTurns: true } };
    case 'fork': return { method: 'thread/fork', params: { ...params, threadId: start.session, excludeTurns: true, ...(start.at && { lastTurnId: start.at }) } };
  }
}

const mcpConfig = ({ name, command, args, env, autoApprove }: McpServer): [string, Json] =>
  [name, { command, args, env, ...(autoApprove && { default_tools_approval_mode: 'approve' }) }];
