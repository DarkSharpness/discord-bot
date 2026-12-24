// The relay for threads whose agents use the backends/ layer. It gets Discord's
// events from its caller and owns everything else about these agents.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Client, Interaction, Message, MessageReaction, PartialMessage, PartialMessageReaction } from 'discord.js';
import type { Config } from '../config.ts';
import type { Agent } from '../core/agent.ts';
import type { Backend, LaunchSpec, McpServer, Profile, RunRef } from '../core/backend.ts';
import { UserError } from '../core/errors.ts';
import { Fleet } from '../core/fleet.ts';
import type { Input } from '../core/input.ts';
import type { AgentRecord, Display } from '../core/record.ts';
import type { RoomRecord } from '../store.ts';
import { lockHolder } from '../host/lock.ts';
import type { Tmux } from '../host/tmux.ts';
import { ToolCalls } from '../tools/calls.ts';
import { TOOL_SETS } from '../tools/index.ts';
import { agentInstructions, SUBAGENT_INSTRUCTIONS } from '../tools/instructions.ts';
import { notify, Supervisor } from '../tools/notices.ts';
import { Access } from './access.ts';
import { FORK_HERE } from './commands.ts';
import { autocomplete } from './commands/autocomplete.ts';
import type { Context } from './commands/context.ts';
import { forkHere } from './commands/create.ts';
import { COMMANDS, component } from './commands/index.ts';
import { listAgents } from './commands/look.ts';
import { convert, isToStart, revert, saveOld, unmarkToStart, wasMoved } from './move.ts';
import { Folders } from './folders.ts';
import { forAgent, stripBotMention } from './routing.ts';
import type { ServerSettings } from './settings.ts';
import type { AgentThread } from './thread.ts';
import { Threads, type Neighbours } from './threads.ts';
import { DiscordToolHost } from './tool-host.ts';
import { discreet, PRIVATE } from './ui.ts';

const TOOL_SERVER = join(import.meta.dirname, '../tools/server.ts');
const DIRECTORY_MS = 10_000;
const REMINDER_MS = 30_000;
/** How often to look for agents that have been silent. */
const SILENCE_MS = 5000;
const MAX_ATTACHMENT_BYTES = 25 << 20;

export interface ServiceOptions {
  client: Client;
  config: Config;
  settings: ServerSettings;
  backends: ReadonlyMap<string, Backend>;
  tmux: Tmux;
  neighbours: Neighbours;
  log(message: string): void;
}

export class Service {
  private readonly o: ServiceOptions;
  private readonly c: Context;
  private readonly host: DiscordToolHost;
  private readonly calls: ToolCalls;
  private supervisor: Supervisor | undefined;
  private stopped = false;
  private directoryTimer: NodeJS.Timeout | undefined;
  private reminderTimer: NodeJS.Timeout | undefined;
  private silenceTimer: NodeJS.Timeout | undefined;
  /** What the directory files say now. */
  private readonly directories = new Map<string, string>();

  constructor(options: ServiceOptions) {
    this.o = options;
    const { client, config, settings, backends, tmux, neighbours, log } = options;
    const fleet = new Fleet({
      // Not `agents`, where the old code keeps its files under the same ids.
      dir: join(config.dataDir, 'fleet'),
      backends, lockHolder, log,
      launchContext: (record, run) => this.launchContext(record, run),
      mayStillPost: (agent, input) => this.mayStillPost(agent, input),
      show: (agent, item) => this.show(agent, item),
    });
    const access = new Access(client, config);
    const folders = new Folders(config, (user) => access.isOwner(user));
    const threads = new Threads({ client, config, fleet, access, folders, neighbours, log });
    this.c = { client, config, fleet, threads, access, folders, settings, tmux };
    this.host = new DiscordToolHost({ client, config, fleet, threads, access, folders, settings, neighbours });
    this.calls = new ToolCalls(this.host, log);
  }

  get threads(): Threads {
    return this.c.threads;
  }

  /** One line per agent of a server that this person may see. */
  list(guild: string | null, user: string): Promise<string[]> {
    return listAgents(this.c, guild, user);
  }

  /** Take over an agent of the old code. Its process must be gone. Repeating it does no harm. */
  async moveHere(old: RoomRecord, profile?: Profile): Promise<void> {
    const { agent, thread } = convert(old, profile);
    await saveOld(this.c.fleet.dirOf(agent.id), old);
    await this.startMoved(await this.c.threads.adopt(agent, thread));
  }

  private async startMoved(thread: AgentThread): Promise<void> {
    const { agent } = thread;
    await agent.start().catch((error: Error) => thread.notice(`⚠️ **${agent.record.name}** did not start: ${discreet(error.message)}\nUse /restart to try again.`));
  }

  /** Start the agents that were moved while the relay was not running, one after the other. */
  private async startMarked(): Promise<void> {
    for (const thread of this.c.threads.all) {
      const { record } = thread.agent;
      const dir = this.c.fleet.dirOf(record.id);
      if (this.stopped || !isToStart(dir)) continue;
      try {
        if (!record.run) await this.startMoved(thread);
        await unmarkToStart(dir);
      } catch (error) {
        this.o.log(`${record.name} could not be started: ${(error as Error).message}`);
      }
    }
  }

  get count(): number {
    return this.c.threads.all.length;
  }

  /** Whether an agent of the old code lives here now, and may have to go back. */
  get hasMoved(): boolean {
    return this.c.fleet.all.some((agent) => wasMoved(this.c.fleet.dirOf(agent.record.id)));
  }

  /** Give an agent back to the old code, which gets the returned record. `store` keeps it before it is forgotten here. */
  async moveBack(channel: string, store: (old: RoomRecord) => Promise<void>): Promise<void> {
    const thread = this.c.threads.in(channel);
    if (!thread) throw new UserError('There is no moved agent in this thread.');
    const { agent } = thread;
    if (agent.record.run?.turn || this.c.fleet.subagentsOf(agent.record.id).some((s) => s.record.run)) throw new UserError(`${agent.record.name} is not idle. Wait until its turn is over.`);
    const dir = this.c.fleet.dirOf(agent.record.id);
    await revert(thread, dir); // fails before anything is stopped
    await agent.stop();
    await store(await revert(thread, dir));
    await this.c.threads.release(thread);
  }

  /** Read what is stored. Until `start`, nothing is done with it. */
  async load(): Promise<void> {
    await this.c.fleet.load();
    await this.c.threads.load();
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
    for (const thread of this.c.threads.all) void thread.tidy();
    void this.startMarked();
    this.silenceTimer = setInterval(() => this.lookAtSilence(Date.now()), SILENCE_MS).unref();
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
    this.stopped = true;
    clearInterval(this.directoryTimer);
    clearInterval(this.reminderTimer);
    clearInterval(this.silenceTimer);
    this.supervisor?.stop();
    this.calls.stop();
    this.c.fleet.detach();
    for (const thread of this.c.threads.all) thread.detach();
  }

  // ---- for the agents --------------------------------------------------------------

  private launchContext(record: AgentRecord, run: RunRef): Pick<LaunchSpec, 'instructions' | 'mcp' | 'directory'> {
    const directory = this.directoryFile(record.id);
    if (record.owner) return { instructions: SUBAGENT_INSTRUCTIONS, mcp: [], directory };
    if (record.run) this.calls.follow(this.c.fleet.get(record.id)!, run.dir);
    this.writeDirectories();
    const own = (name: string): McpServer => ({ name, command: process.execPath, args: [TOOL_SERVER, run.dir, name], env: {}, autoApprove: true });
    const optional = record.mcps.flatMap((name): McpServer[] => {
      const { builtin, command, args = [], env = {}, autoApprove = false } = this.o.config.mcps[name] ?? {};
      if (builtin && builtin in TOOL_SETS) return [own(builtin)];
      if (command) return [{ name, command, args, env, autoApprove }];
      this.o.log(`${record.name}: MCP server "${name}" is not configured`);
      return [];
    });
    return { instructions: agentInstructions(record.name), mcp: [own('relay'), ...optional], directory };
  }

  private async mayStillPost(agent: Agent, { origin, text }: Input): Promise<boolean> {
    const thread = this.c.threads.of(agent.record.id);
    if (!thread) return true; // a subagent, which only its owner can write to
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

  /** A message in the thread of one of these agents. */
  async onMessage(m: Message<true>): Promise<void> {
    const thread = this.c.threads.in(m.channelId);
    if (!thread || m.author.bot || m.webhookId || !this.c.access.isAllowed(m.author.id, m.guildId)) return;
    const me = this.o.client.user!.id;
    const role = m.guild.members.me?.roles.botRole?.id;
    const { mentioned, text } = stripBotMention(m.content, me, role ? [role] : []);
    const addressed = mentioned || m.mentions.users.has(me) || (!!m.reference?.messageId && thread.record.posted.includes(m.reference.messageId));
    if (!forAgent({ addressed, listening: !!thread.record.listen, requireMention: this.o.config.requireMention, text })) return;
    const answer = (content: string) => m.reply({ content, allowedMentions: { repliedUser: false } });
    const denial = this.c.access.denial(thread, m.author.id, text);
    if (denial) return void (await answer(denial));
    await thread.inOrder(async () => {
      const { files, missing } = await this.download(m, thread);
      if (missing.length) await answer(`⚠️ Not passed on, because it is too large or could not be downloaded: ${missing.join(', ')}`);
      if (!text && !files.length) return;
      await thread.agent.post({ id: m.id, ref: m.id, origin: { type: 'person', user: m.author.id }, text: text || 'See the attached files.', files });
    });
  }

  /** Kept where the old code keeps its attachments: conversations mention the paths, so they outlive a move and /close. */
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
    if (input && (input.origin.type !== 'person' || input.origin.user === user)) await (name === '⏩' ? thread.agent.hurry(input.id) : thread.agent.recall(input.id));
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
