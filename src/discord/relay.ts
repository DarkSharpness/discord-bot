// The process as Discord sees it: the connection, the commands of each server and
// the configuration. What concerns agents is up to the Service.
import { unwatchFile, watchFile } from 'node:fs';
import { join } from 'node:path';
import { Client, Events, GatewayIntentBits, Partials, type Guild, type Interaction, type Message } from 'discord.js';
import { createBackends, INHERITED_IDENTITY } from '../backends/index.ts';
import { HOT_SETTINGS, loadConfig, type Config } from '../config.ts';
import { clearRunning, readBuild, writeRunning, type BuildInfo } from '../host/build.ts';
import { Tmux } from '../host/tmux.ts';
import { Access } from './access.ts';
import { commandDefinitions } from './commands.ts';
import { Service } from './service.ts';
import { loadSettings } from './settings.ts';

const HINT_MS = 30_000;
const CONFIG_MS = 2000;

const log = (message: string) => console.log(new Date().toISOString(), message);
/** For what Discord's events set off: nobody waits for it. */
const failed = (what: string) => (error: Error) => log(`${what}: ${error.stack}`);

export class Relay {
  private readonly client = new Client({
    // A post is never repeated after an unclear error. Rate limits are handled apart from this.
    rest: { retries: 0 },
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMessageReactions],
    // Messages from before a restart are not in the cache, but may be deleted or reacted to.
    partials: [Partials.Message, Partials.Reaction, Partials.User],
    allowedMentions: { parse: [] },
  });
  private readonly config: Config;
  private readonly build: BuildInfo;
  private readonly access: Access;
  private readonly service: Service;
  private readonly kinds: string[];
  /** When a channel was last told that no agent is there. */
  private readonly hinted = new Map<string, number>();

  private constructor(config: Config, settings: Awaited<ReturnType<typeof loadSettings>>) {
    this.config = config;
    this.build = readBuild();
    this.access = new Access(this.client, config);
    const tmux = new Tmux({ drop: INHERITED_IDENTITY, size: config.terminal });
    const backends = createBackends(tmux, config.agents);
    this.kinds = [...backends.keys()];
    this.service = new Service({ client: this.client, config, settings, tmux, backends, build: this.build, log });
  }

  static async open(config: Config): Promise<Relay> {
    return new Relay(config, await loadSettings(join(config.dataDir, 'state.json')));
  }

  async start(): Promise<void> {
    const { client, service } = this;
    await service.load();
    client.once(Events.ClientReady, async ({ user, guilds }) => {
      await service.start();
      await writeRunning(this.config.dataDir, this.build).catch((error: Error) => log(`Could not write running.json: ${error.message}`));
      log(`Logged in as ${user.tag} (${this.build.rev}); ${service.threads.all.length} agents restored`);
      for (const guild of guilds.cache.values()) await this.registerCommands(guild);
    });
    client.on(Events.GuildCreate, (guild) => void this.registerCommands(guild));
    client.on(Events.MessageCreate, (m) => void this.onMessage(m).catch(failed('message')));
    client.on(Events.MessageDelete, (m) => void service.onDelete(m).catch(failed('recall')));
    client.on(Events.MessageReactionAdd, (reaction, user) => { if (!user.bot) void service.onReaction(reaction, user.id).catch(failed('reaction')); });
    client.on(Events.InteractionCreate, (i) => void this.onInteraction(i).catch(failed('interaction')));
    this.watchConfig();
    await client.login(this.config.token);
  }

  /** Disconnect. The agents go on. */
  async stop(): Promise<void> {
    unwatchFile(this.configFile);
    this.service.stop();
    await clearRunning(this.config.dataDir, this.build.pid).catch(() => {});
    await this.client.destroy();
  }

  private async registerCommands(guild: Guild): Promise<void> {
    if (!this.access.serves(guild.id)) return;
    await guild.commands.set(commandDefinitions(this.kinds)).catch((error: Error) => log(`Could not register commands in ${guild.name}: ${error.message}`));
  }

  private async onMessage(m: Message): Promise<void> {
    if (m.author.bot || m.webhookId || !m.inGuild() || !this.access.serves(m.guildId) || !this.access.isAllowed(m.author.id, m.guildId)) return;
    if (this.service.threads.in(m.channelId)) return this.service.onMessage(m);
    if (this.service.mentions(m).mentioned) await this.hint(m);
  }

  /** The bot was mentioned where no agent lives: say how to start one. */
  private async hint(m: Message<true>): Promise<void> {
    if (Date.now() - (this.hinted.get(m.channelId) ?? 0) < HINT_MS) return;
    this.hinted.set(m.channelId, Date.now());
    const command = `\`/new dir:${this.config.workspaceRoots[0] ?? '/path/to/project'}/…\``;
    const closed = this.service.closedIn(m.channelId);
    const content = closed
      ? `**${closed}** was closed. \`/resume\` brings it back with its conversation.`
      : m.channel.isThread()
      ? `There is no agent in this thread. Run ${command} here to start one in it.`
      : `There is no agent in this channel. Run ${command} to start one; it opens a thread, and you talk to the agent by mentioning me there.`;
    await m.reply({ content: `${content}\n-# New here? \`/help\` explains everything.`, allowedMentions: { repliedUser: false } });
  }

  private async onInteraction(i: Interaction): Promise<void> {
    if (this.access.serves(i.guildId)) await this.service.onInteraction(i);
  }

  private get configFile(): string {
    return join(this.config.dataDir, 'config.json');
  }

  /** Changes of HOT_SETTINGS apply at once, others after a restart. */
  private watchConfig(): void {
    watchFile(this.configFile, { interval: CONFIG_MS }, async (now, before) => {
      if (now.mtimeMs === before.mtimeMs) return;
      try {
        const fresh = await loadConfig(this.config.dataDir);
        const changed = HOT_SETTINGS.filter((key) => JSON.stringify(fresh[key]) !== JSON.stringify(this.config[key]));
        Object.assign(this.config, Object.fromEntries(changed.map((key) => [key, fresh[key]])));
        if (changed.length) log(`config reloaded: ${changed.join(', ')}`);
      } catch (error) {
        log(`config.json not reloaded (${(error as Error).message}); keeping the current settings`);
      }
    });
  }
}
