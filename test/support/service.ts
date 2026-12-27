import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { FakeBackend, FakeMachine, type FakeProcess } from '../../src/backends/fake/fake.ts';
import { loadDefaults, type Config } from '../../src/config.ts';
import type { Agent } from '../../src/core/agent.ts';
import { Service } from '../../src/discord/service.ts';
import { noSettings, type ServerSettings } from '../../src/discord/settings.ts';
import type { AgentThread } from '../../src/discord/thread.ts';
import type { BuildInfo } from '../../src/host/build.ts';
import type { Tmux } from '../../src/host/tmux.ts';
import type { ReadUsageOptions, UsageResult } from '../../src/host/usage.ts';
import { until } from './agent.ts';
import { FakeClient, FakeGuild, FakeChannel, interaction, type Asked, type FakeMessage, type FakeThread } from './discord.ts';

/** A relay with an in-memory Discord and a fake CLI. `owner` owns it, `ann` and `bob` are members. */
export class Desk {
  readonly machine: FakeMachine;
  readonly client: FakeClient;
  readonly guild: FakeGuild;
  readonly general: FakeChannel;
  readonly config: Config;
  readonly settings: ServerSettings;
  readonly service: Service;
  readonly log: string[] = [];
  readonly keys: string[][] = [];
  readonly build: BuildInfo = { pid: 4242, rev: 'abc1234', dirty: false, startedAt: Date.UTC(2026, 11, 27, 12, 0, 0) };
  readUsage: (options: ReadUsageOptions) => Promise<UsageResult> = async () => ({ ok: false, error: 'not stubbed' });

  private constructor(config: Config, before?: Desk) {
    this.config = config;
    this.machine = before?.machine ?? new FakeMachine();
    this.client = before?.client ?? new FakeClient();
    this.guild = before?.guild ?? new FakeGuild(this.client, 'Home');
    this.general = before?.general ?? new FakeChannel(this.guild, 'general');
    this.settings = before?.settings ?? { data: noSettings(), save: async () => {} };
    this.service = new Service({
      client: this.client.real,
      config,
      settings: this.settings,
      backends: new Map([['fake', new FakeBackend(this.machine)]]),
      tmux: { capture: async () => 'the screen', sendKeys: async (_: string, keys: string[]) => void this.keys.push(keys) } as unknown as Tmux,
      build: this.build,
      readUsage: (options) => this.readUsage(options),
      log: (message) => { this.log.push(message); if (process.env.RELAY_TEST_LOG) console.error(message); },
    });
  }

  static async open(dir: string, before?: Desk): Promise<Desk> {
    const work = join(dir, 'work');
    await mkdir(work, { recursive: true });
    const config: Config = before?.config ?? {
      ...(await loadDefaults()), dataDir: join(dir, 'data'), token: '', owners: ['owner'], allowedUsers: ['owner', 'ann', 'bob'],
      workspaceRoots: [work], agentIdentities: false, defaultAgent: 'fake', agents: { fake: { command: 'fake', args: [], mode: 'trusted' } },
    };
    const desk = new Desk(config, before);
    await desk.service.load();
    await desk.service.start();
    return desk;
  }

  /** The latest relay process on these files. */
  current: Desk = this;

  /** The relay stops and starts again; the agents and Discord stay. */
  async restarted(dir: string): Promise<Desk> {
    this.service.stop();
    await Promise.all(this.service.threads.all.map((t) => t.agent.saved()));
    return (this.current = await Desk.open(dir, this));
  }

  async close(): Promise<void> {
    if (this.current !== this) return this.current.close();
    const { service } = this;
    await Promise.all(service.threads.all.map((t) => t.agent.stop()));
    service.stop();
    await Promise.all(service.threads.all.flatMap((t) => [t.agent.saved(), t.save()]));
  }

  get work(): string {
    return this.config.workspaceRoots[0]!;
  }

  async use(where: FakeChannel | FakeThread, user: string, command: string, options: Record<string, string | boolean | number> = {}, subcommand?: string): Promise<Asked> {
    const asked = interaction(where, user, { command, options, subcommand });
    await this.service.onInteraction(asked.interaction);
    return asked;
  }

  async press(on: FakeMessage, user: string, label: string, o: { pick?: string[]; written?: string } = {}): Promise<Asked> {
    const asked = interaction(on.channel, user, { button: on.controls[label] ?? label, on, ...o });
    await this.service.onInteraction(asked.interaction);
    return asked;
  }

  async complete(where: FakeChannel | FakeThread, user: string, command: string, focused: string, options: Record<string, string> = {}, subcommand?: string): Promise<string[]> {
    const asked = interaction(where, user, { command, focused, options, subcommand });
    await this.service.onInteraction(asked.interaction);
    return asked.payloads.map((choice) => choice.value);
  }

  /** /new in a channel. */
  async agent(name: string, o: { user?: string; channel?: FakeChannel; options?: Record<string, string> } = {}): Promise<{ agent: Agent; thread: AgentThread; room: FakeThread }> {
    const asked = await this.use(o.channel ?? this.general, o.user ?? 'ann', 'new', { dir: this.work, name, ...o.options });
    const thread = this.service.threads.all.find((t) => t.agent.record.name === name);
    if (!thread) throw new Error(`not started: ${asked.replies.join()}`);
    await until(() => thread.agent.status !== 'starting', 'the start');
    return { thread, agent: thread.agent, room: this.client.channels.cache.get(thread.id) as FakeThread };
  }

  say(room: FakeThread, user: string, text: string, reply?: FakeMessage): FakeMessage {
    const message = room.from(user, text, reply);
    void this.service.onMessage(message);
    return message as unknown as FakeMessage;
  }

  processOf(agent: Agent): FakeProcess {
    return this.machine.openedBy(agent.record.session!)!;
  }
}

export const shows = (room: FakeThread, what: RegExp) => until(() => room.find(what), () => `${what} in: ${room.text}`);
