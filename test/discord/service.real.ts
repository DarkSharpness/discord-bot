// The new relay with an in-memory Discord and real CLIs, by hand:
//   node --test test/discord/service.real.ts        (RELAY_ONLY=regex runs a part)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createBackends, INHERITED_IDENTITY } from '../../src/backends/index.ts';
import { AgyBackend } from '../../src/backends/agy/agy.ts';
import { loadDefaults, type Config } from '../../src/config.ts';
import { Relay } from '../../src/discord/bot.ts';
import { Service } from '../../src/discord/service.ts';
import { read } from '../../src/host/journal.ts';
import { Tmux } from '../../src/host/tmux.ts';
import { temporary, until } from '../support/agent.ts';
import { FakeChannel, FakeClient, FakeGuild, interaction, type FakeThread } from '../support/discord.ts';

const PATIENCE = 40_000;
const only = new RegExp(process.env.RELAY_ONLY ?? '');
const MODELS: Record<string, string> = { claude: 'haiku', codex: 'gpt-6-luna', agy: 'gemini-4-hydrogen-low' };

async function configIn(dir: string): Promise<Config> {
  const defaults = await loadDefaults();
  defaults.agents.claude!.args = ['--strict-mcp-config'];
  defaults.agents.codex!.args = ['-c', 'model_reasoning_effort="low"'];
  return {
    ...defaults,
    // About as long as in an installation: the path of a Unix socket has a limit.
    dataDir: join(dir, 'a-directory-with-a-rather-long-name', 'data'),
    token: '', owners: ['owner'], allowedUsers: ['owner'], workspaceRoots: [process.cwd()], agentIdentities: false,
  };
}

const shows = (room: FakeThread, what: RegExp) => until(() => room.find(what), () => `${what} in:\n${room.text}`, PATIENCE);

describe('the relay with real CLIs', { concurrency: 3 }, () => {
  for (const [name, model] of Object.entries(MODELS)) {
    it(name, { skip: !only.test(name) }, async () => {
      await using tmp = await temporary();
      const socket = `relay-service-${name}-${process.pid}`;
      const config = await configIn(tmp.dir);
      const client = new FakeClient();
      const general = new FakeChannel(new FakeGuild(client, 'Home'), 'general');
      const tmux = new Tmux({ socket, drop: INHERITED_IDENTITY });
      const backends = createBackends(tmux, config.agents);
      backends.set('agy', new AgyBackend(tmux, { ...config.agents.agy!, hooksFile: null }));
      const log: string[] = [];
      const service = new Service({ client: client.real, config, settings: { data: { peers: {} }, save: async () => {} }, backends, tmux, neighbours: { names: () => [], running: () => 0 }, log: (m) => void log.push(m) });
      await service.load();
      await service.start();
      const use = async (where: FakeChannel | FakeThread, command: string, options = {}) => {
        const asked = interaction(where, 'owner', { command, options });
        await service.onInteraction(asked.interaction);
        return asked.replies.at(-1)!;
      };
      try {
        await use(general, 'new', { dir: process.cwd(), agent: name, model, name: 'tester', prompt: 'Call the relay tool watch_agent once with the name "nobody"; it will refuse. Then reply with only the word DONE.' });
        // No tool of the CLI's own has this name, so the relay's must be used.
        const { agent, id } = service.threads.all[0]!;
        const room = client.channels.cache.get(id) as FakeThread;
        await shows(room, /^\*\*tester\*\*\n\W*DONE/);
        assert.match(readFileSync(join(agent.ref!.dir, 'calls.jsonl'), 'utf8'), /watch_agent/);
        assert.ok(room.find(/🔧/), room.text);
        await until(() => agent.status === 'idle', 'the end of the turn', PATIENCE);
        assert.match(await use(room, 'context'), /🧠 \*\*tester\*\*/);
        await use(room, 'kill');
        const stopped = await shows(room, /⏹️ \*\*tester\*\* stopped/);
        assert.equal(/terminal\.sh/.test(stopped.content), name === 'agy');
        assert.ok(!agent.record.inputs.some((i) => i.state.type !== 'done'), JSON.stringify(agent.record.inputs));
      } catch (error) {
        const { agent } = service.threads.all[0] ?? {};
        console.error(name, log, JSON.stringify(agent?.record, null, 1), agent?.record.run && (await tmux.capture(agent.record.run.tmux).catch(String)));
        if (agent?.ref) for (const file of ['commands.jsonl', 'events.jsonl', 'calls.jsonl']) console.error(file, (await read(join(agent.ref.dir, file))).entries.slice(-20).map((e) => e.record));
        throw error;
      } finally {
        await Promise.all(service.threads.all.map((t) => t.agent.stop()));
        console.log(`session of ${name}: ${service.threads.all[0]?.agent.record.session}`);
        service.stop();
        execFileSync('sh', ['-c', `tmux -L ${socket} kill-server 2>/dev/null || true`]);
      }
    });
  }
});

describe('moving a throwaway agent of the old code', { concurrency: 2 }, () => {
  // The old code uses the tmux server it is started in; its sessions are named relay-veteran-<id>.
  // Not agy: its old adapter registers itself in the user's own configuration.
  for (const name of ['claude', 'codex']) {
    it(`move ${name}`, { skip: !only.test(`move ${name}`) }, async () => {
      await using tmp = await temporary();
      const config = await configIn(tmp.dir);
      const relay = new Relay(config);
      const client = new FakeClient();
      const general = new FakeChannel(new FakeGuild(client, 'Home'), 'general');
      Object.assign(relay.client, { channels: client.channels, guilds: client.guilds, user: client.user });
      const use = async (where: FakeChannel | FakeThread, command: string, options = {}) => {
        const asked = interaction(where, 'owner', { command, options });
        await relay['onInteraction'](asked.interaction);
        return asked.replies.at(-1)!;
      };
      try {
        await use(general, 'new', { dir: process.cwd(), agent: name, model: MODELS[name], name: 'veteran', prompt: 'The code word is PINEAPPLE. Reply with only: noted' });
        const [old] = relay.rooms.values();
        assert.ok(old, 'the old agent did not start');
        const room = client.channels.cache.get(old.id) as FakeThread;
        await shows(room, /^\*\*veteran\*\*\n\W*noted/i);
        await until(() => old.state === 'idle', 'the old agent to be idle', PATIENCE);
        const session = old.record.agent.sessionId;
        config.rewrite = true; // only now: /new would have started a new agent
        assert.match(await use(room, 'move', { confirm: true }), /Moved veteran/);
        const { agent } = relay['rewritten'].threads.in(room.id)!;
        await relay['rewritten'].onMessage(room.from('owner', '<@bot> What is the code word? Reply with only that word.'));
        await shows(room, /PINEAPPLE/);
        assert.equal(agent.record.session, session);
        // And back, which works with the setting off, too.
        config.rewrite = false;
        await until(() => agent.status === 'idle', 'the end of the turn', PATIENCE);
        assert.match(await use(room, 'move', { confirm: true }), /Moved veteran back/);
        const back = relay.rooms.get(room.id)!;
        await relay['onMessage'](room.from('owner', '<@bot> Reply with only the code word again, in lower case.'));
        await shows(room, /pineapple/);
        assert.equal(back.record.agent.sessionId, session);
        console.log(`session of moved ${name}: ${session}`);
      } finally {
        await Promise.all([...relay.rooms.values()].map((r) => r.session.kill()));
        await Promise.all(relay['rewritten'].threads.all.map((t) => t.agent.stop()));
        relay['rewritten'].stop();
      }
    });
  }
});
