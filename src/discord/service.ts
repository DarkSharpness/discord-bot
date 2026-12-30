// Everything about the agents of the relay. It gets Discord's events from its caller.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Client, Interaction, Message, MessageReaction, PartialMessage, PartialMessageReaction } from 'discord.js';
import type { Config } from '../config.ts';
import type { Agent } from '../core/agent.ts';
import type { Backend, LaunchSpec, McpServer, RunRef } from '../core/backend.ts';
import { UserError } from '../core/errors.ts';
import { Fleet } from '../core/fleet.ts';
import { wasRead, type Input } from '../core/input.ts';
import type { AgentRecord, Display } from '../core/record.ts';
import { pendingTodos } from '../core/todo.ts';
import type { BuildInfo } from '../host/build.ts';
import { lockHolder } from '../host/lock.ts';
import type { Tmux } from '../host/tmux.ts';
import { readUsage, type ReadUsageOptions, type UsageResult } from '../host/usage.ts';
import { ToolCalls } from '../tools/calls.ts';
import { MAIN_AGENT_ONLY, TOOL_SETS } from '../tools/index.ts';
import { agentInstructions, forkNote, subagentInstructions } from '../tools/instructions.ts';
import { notify, Supervisor, tellClosing } from '../tools/notices.ts';
import { Access } from './access.ts';
import { Archive } from './archive.ts';
import { FORK_HERE } from './commands.ts';
import { autocomplete } from './commands/autocomplete.ts';
import type { Context } from './commands/context.ts';
import { forkHere } from './commands/create.ts';
import { COMMANDS, component } from './commands/index.ts';
import { pruneAgentPeers } from './commands/peers.ts';
import { Folders } from './folders.ts';
import { forAgent, stripBotMention } from './routing.ts';
import type { ServerSettings } from './settings.ts';
import { resumeButton, type AgentThread } from './thread.ts';
import { Threads } from './threads.ts';
import { DiscordToolHost } from './tool-host.ts';
import { cutLines, discreet, PRIVATE } from './ui.ts';

const TOOL_SERVER = join(import.meta.dirname, '../tools/server.ts');
const DIRECTORY_MS = 10_000;
const REMINDER_MS = 30_000;
const CLOSE_MS = 30_000;
/** How often to look for agents that have been silent. */
const SILENCE_MS = 5000;
const MAX_ATTACHMENT_BYTES = 25 << 20;

export interface ServiceOptions {
  client: Client;
  config: Config;
  settings: ServerSettings;
  backends: ReadonlyMap<string, Backend>;
  tmux: Tmux;
  build?: BuildInfo;
  readUsage?(options: ReadUsageOptions): Promise<UsageResult>;
  log(message: string): void;
}

export class Service {
  private readonly o: ServiceOptions;
  private readonly c: Context;
  private readonly archive: Archive;
  private readonly host: DiscordToolHost;
  private readonly calls: ToolCalls;
  private supervisor: Supervisor | undefined;
  private directoryTimer: NodeJS.Timeout | undefined;
  private reminderTimer: NodeJS.Timeout | undefined;
  private closeTimer: NodeJS.Timeout | undefined;
  private silenceTimer: NodeJS.Timeout | undefined;
  /** What the directory files say now. */
  private readonly directories = new Map<string, string>();

  constructor(options: ServiceOptions) {
    this.o = options;
    const { client, config, settings, backends, tmux, log } = options;
    const fleet = new Fleet({
      dir: join(config.dataDir, 'fleet'),
      backends, lockHolder, log,
      launchContext: (record, run) => this.launchContext(record, run),
      mayStillPost: (agent, input) => this.mayStillPost(agent, input),
      show: (agent, item) => this.show(agent, item),
      onRemove: (id) => this.calls.unfollow(id),
    });
    const access = new Access(client, config);
    const archive = new Archive(config.dataDir);
    const folders = new Folders(config, (user) => access.isOwner(user));
    const onAutoClose = (thread: AgentThread) => setImmediate(() =>
      void thread.agent.saved().then(() => this.closeStopped(Date.now())).catch((error: Error) => log(`${thread.agent.record.name}: auto-close failed: ${error.message}`)));
    const onClosed = (id: string) => pruneAgentPeers(settings, id);
    const threads = new Threads({ client, config, fleet, access, archive, folders, onAutoClose, onClosed, log });
    this.archive = archive;
    this.c = { client, config, fleet, threads, archive, access, folders, settings, tmux, build: options.build, readUsage: options.readUsage ?? readUsage };
    this.host = new DiscordToolHost({ client, config, fleet, threads, access, archive, folders, settings });
    this.calls = new ToolCalls(this.host, log);
  }

  get threads(): Threads {
    return this.c.threads;
  }

  /** Read what is stored. Until `start`, nothing is done with it. */
  async load(): Promise<void> {
    await this.c.fleet.load();
    await this.c.threads.load();
    await this.archive.load();
  }

  /** Pick up all agents. Needs a client that is logged in. */
  async start(): Promise<void> {
    const { fleet } = this.c;
    this.writeDirectories();
    for (const agent of fleet.all) if (agent.ref) this.calls.follow(agent, agent.ref.dir);
    await fleet.restore();
    this.supervisor = new Supervisor(fleet, () => this.host.limits(), this.o.log);
    this.directoryTimer = setInterval(() => this.writeDirectories(), DIRECTORY_MS).unref();
    this.reminderTimer = setInterval(() => void this.remind(Date.now()), REMINDER_MS).unref();
    this.closeTimer = setInterval(() => void this.closeStopped(Date.now()), CLOSE_MS).unref();
    void this.closeStopped(Date.now());
    for (const thread of this.c.threads.all) void thread.tidy();
    this.silenceTimer = setInterval(() => this.lookAtSilence(Date.now()), SILENCE_MS).unref();
  }

  /** Auto-close cleanly stopped threads past their configured delay. */
  async closeStopped(now: number): Promise<void> {
    for (const thread of this.c.threads.all) {
      if (thread.agent.record.run) {
        if (thread.record.stoppedAt !== undefined) {
          delete thread.record.stoppedAt;
          await thread.save();
        }
        continue;
      }
      const { stoppedAt } = thread.record;
      if (stoppedAt === undefined || thread.agent.record.outbox.length || !thread.canAutoClose()) continue;
      const delay = thread.autoCloseDelayMs();
      if (delay === null || now - stoppedAt < delay) continue;
      try {
        if (delay > 0) {
          const left = pendingTodos(thread.agent).map((t) => `- ${t.text}`);
          await thread.notice(cutLines([`-# 📦 **${thread.agent.record.name}** auto-closed after being stopped. /resume brings it back.`, ...(left.length ? ['Still to do were:', ...left] : [])]), { components: resumeButton() }).catch(() => {});
        }
        await tellClosing(this.c.fleet, thread.agent);
        await this.c.threads.close(thread);
      } catch (error) {
        this.o.log(`${thread.agent.record.name}: auto-close failed: ${(error as Error).message}`);
      }
    }
  }

  /** Say what agents are at that have been silent for long. */
  lookAtSilence(now: number): void {
    for (const thread of this.c.threads.all) thread.lookAtSilence(now);
  }

  /** Remind people of what agents have been waiting for since long before `now`. */
  async remind(now: number): Promise<void> {
    await Promise.all(this.c.threads.all.map((thread) =>
      thread.remind(now).catch((error: Error) => this.o.log(`${thread.agent.record.name}: no reminder: ${error.message}`))));
  }

  /** Leave all agents to themselves; their processes go on. */
  stop(): void {
    clearInterval(this.directoryTimer);
    clearInterval(this.reminderTimer);
    clearInterval(this.closeTimer);
    clearInterval(this.silenceTimer);
    this.supervisor?.stop();
    this.calls.stop();
    this.c.fleet.detach();
    for (const thread of this.c.threads.all) thread.detach();
  }

  // ---- for the agents --------------------------------------------------------------

  private launchContext(record: AgentRecord, run: RunRef): Pick<LaunchSpec, 'instructions' | 'note' | 'mcp' | 'directory'> {
    const directory = this.directoryFile(record.id);
    if (record.run) this.calls.follow(this.c.fleet.get(record.id)!, run.dir);
    this.writeDirectories();
    const own = (name: string, set = name): McpServer => ({ name, command: process.execPath, args: [TOOL_SERVER, run.dir, set], env: {}, autoApprove: true });
    const optional = record.mcps.flatMap((name): McpServer[] => {
      const { builtin, command, args = [], env = {}, autoApprove = false } = this.o.config.mcps[name] ?? {};
      if (builtin && builtin in TOOL_SETS && (!record.owner || !MAIN_AGENT_ONLY.has(builtin))) return [own(builtin)];
      if (command && name !== 'relay') return [{ name, command, args, env, autoApprove }];
      this.o.log(`${record.name}: MCP server "${name}" is not configured`);
      return [];
    });
    if (record.owner) {
      const parentName = this.c.fleet.get(record.owner)?.record.name;
      return { instructions: subagentInstructions(record.name, parentName, record.systemPrompt), mcp: [own('relay', 'relay-subagent'), ...optional], directory };
    }
    const { name, fork, systemPrompt, start, inputs } = record;
    return {
      instructions: agentInstructions(name, fork, systemPrompt),
      ...(fork && start.type === 'fork' && !inputs.some(wasRead) && { note: forkNote(name, fork) }),
      mcp: [own('relay'), ...optional],
      directory,
    };
  }

  private async mayStillPost(agent: Agent, { origin, text }: Input): Promise<boolean> {
    const thread = this.c.threads.of(agent.record.id);
    if (!thread) {
      if (origin.type === 'agent') {
        const sender = this.c.fleet.get(origin.id);
        return !sender || sender.record.owner === agent.record.owner;
      }
      return true;
    }
    if (origin.type === 'person') return !this.c.access.denial(thread, origin.user, text) && this.c.access.canPost(thread, origin.user);
    const sender = origin.type === 'agent' ? this.c.fleet.get(origin.id) : undefined;
    return !sender || this.host.reachableNow(sender).some((r) => r.agent === agent);
  }

  private async show(agent: Agent, item: Display): Promise<void> {
    const { fleet, threads } = this.c;
    await notify(fleet, agent, item);
    const { id, owner } = agent.record;
    if (owner) await threads.of(owner)?.showPrivate(agent, item);
    else await threads.of(id)?.show(item);
  }

  private directoryFile(id: string): string {
    return join(this.c.fleet.dirOf(id), 'directory.json');
  }

  /** For the guards of native messages: which sessions each agent may write to. */
  private writeDirectories(): void {
    const { fleet, threads, access, settings } = this.c;
    for (const agent of fleet.all) {
      const thread = threads.of(agent.record.owner ?? agent.record.id);
      if (!thread) continue;
      const agents = threads.all.filter((t) => access.sees(thread, t)).map(({ agent: { record } }) => ({ name: record.name, sessionId: record.session }));
      const peers = access.scope(thread.id).parentId ? (settings.data.peers[thread.record.guild] ?? []).map(({ sessionId, name, kind }) => ({ sessionId, name, kind })) : [];
      const [file, body] = [this.directoryFile(agent.record.id), JSON.stringify({ agents, peers }, null, 1)];
      if (this.directories.get(file) === body) continue;
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.tmp`, body, { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
      this.directories.set(file, body);
    }
  }

  // ---- events from Discord -----------------------------------------------------------

  /** Whether a message mentions the bot, and what else it says. */
  mentions(m: Message<true>): { mentioned: boolean; text: string } {
    const me = this.o.client.user!.id;
    const role = m.guild.members.me?.roles.botRole?.id;
    const { mentioned, text } = stripBotMention(m.content, me, role ? [role] : []);
    return { mentioned: mentioned || m.mentions.users.has(me), text };
  }

  /** The name of the agent that was closed in this thread. */
  closedIn(channel: string): string | undefined {
    return this.archive.inThread(channel)?.name;
  }

  /** A message in the thread of one of these agents. */
  async onMessage(m: Message<true>): Promise<void> {
    const thread = this.c.threads.in(m.channelId);
    if (!thread || m.author.bot || m.webhookId || !this.c.access.isAllowed(m.author.id, m.guildId)) return;
    await thread.noteHuman();
    const { mentioned, text } = this.mentions(m);
    const addressed = mentioned || (!!m.reference?.messageId && thread.record.posted.includes(m.reference.messageId));
    if (!forAgent({ addressed, listening: !!thread.record.listen, requireMention: this.o.config.requireMention, text })) return;
    const answer = (content: string) => m.reply({ content, allowedMentions: { repliedUser: false } });
    const denial = this.c.access.denial(thread, m.author.id, text);
    if (denial) return void (await answer(denial));
    await thread.inOrder(async () => {
      const { files, missing } = await this.download(m, thread);
      if (missing.length) await answer(`⚠️ Not passed on, because it is too large or could not be downloaded: ${missing.join(', ')}`);
      if (!text && !files.length) return;
      if (m.reference?.messageId && text && !files.length) {
        const taken = await thread.requests.reply(m.reference.messageId, text, m.author.id);
        if (taken) return void (taken === 'buttons' && (await answer('This one is answered with its buttons. Your message was not passed on.')));
      }
      await thread.agent.post({ id: m.id, ref: m.id, origin: { type: 'person', user: m.author.id }, text: text || 'See the attached files.', files });
    });
  }

  /** Not kept with the agent: conversations mention the paths, so the files outlive /close. */
  private async download(m: Message, { id }: AgentThread): Promise<{ files: string[]; missing: string[] }> {
    const dir = join(this.o.config.dataDir, 'inbox', id);
    const [files, missing]: [string[], string[]] = [[], []];
    for (const { name, size, url } of m.attachments.values()) {
      const response = size <= MAX_ATTACHMENT_BYTES ? await fetch(url).catch(() => undefined) : undefined;
      if (!response?.ok) {
        missing.push(name);
        continue;
      }
      const path = join(dir, `${m.id}-${files.length}-${basename(name).replace(/[^\w.-]+/g, '_')}`);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(path, Buffer.from(await response.arrayBuffer()), { mode: 0o600 });
      files.push(path);
    }
    return { files, missing };
  }

  /** A deleted message is taken back, if it was not sent yet. */
  async onDelete(m: Message | PartialMessage): Promise<void> {
    await this.c.threads.in(m.channelId)?.agent.recall(m.id);
  }

  /** ↩️ takes back a waiting message, ⏩ puts it before the running turn: one's own, or one from another agent. */
  async onReaction({ message, emoji }: MessageReaction | PartialMessageReaction, user: string): Promise<void> {
    const thread = this.c.threads.in(message.channelId);
    const name = emoji.name?.replace(/\uFE0F/g, '');
    if (!thread || (name !== '↩' && name !== '⏩') || !this.c.access.isAllowed(user, thread.record.guild)) return;
    const input = thread.agent.record.inputs.find((i) => i.ref === message.id);
    if (input && (input.origin.type !== 'person' || input.origin.user === user)) {
      await thread.noteHuman();
      await (name === '⏩' ? thread.agent.hurry(input.id) : thread.agent.recall(input.id));
    }
  }

  async onInteraction(i: Interaction): Promise<void> {
    try {
      if (i.isAutocomplete()) return await autocomplete(this.c, i);
      if (!this.c.access.isAllowed(i.user.id, i.guildId)) throw new UserError('You are not allowed to control agents here.');
      if (i.isChatInputCommand()) await COMMANDS[i.commandName]?.(this.c, i);
      else if (i.isMessageContextMenuCommand() && i.commandName === FORK_HERE) await forkHere(this.c, i);
      else if (i.isButton() || i.isStringSelectMenu() || i.isModalSubmit()) await component(this.c, i);
    } catch (error) {
      if (!(error instanceof UserError)) this.o.log(`interaction failed: ${(error as Error).stack}`);
      if (!i.isRepliable()) return;
      const { message } = error as Error;
      const reply = { content: `⚠️ ${error instanceof UserError || this.c.access.isOwner(i.user.id) ? message : discreet(message)}`.slice(0, 2000), ...PRIVATE };
      await (i.deferred || i.replied ? i.followUp(reply) : i.reply(reply)).catch(() => {});
    }
  }
}
