// The relay with an in-memory Discord and real CLIs, by hand:
//   node --test test/discord/service.real.ts        (RELAY_ONLY=regex runs a part)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createBackends, INHERITED_IDENTITY } from '../../src/backends/index.ts';
import { AgyBackend } from '../../src/backends/agy/agy.ts';
import { loadDefaults, type Config } from '../../src/config.ts';
import { Service } from '../../src/discord/service.ts';
import { noSettings } from '../../src/discord/settings.ts';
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
      const service = new Service({ client: client.real, config, settings: { data: noSettings(), save: async () => {} }, backends, tmux, log: (m) => void log.push(m) });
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
        await use(room, 'stop');
        const stopped = await shows(room, /⏹️ \*\*tester\*\* stopped/);
        assert.equal('Terminal command' in stopped.controls, name === 'agy');
        assert.ok(!agent.record.inputs.some((i) => i.state.type !== 'done'), JSON.stringify(agent.record.inputs));
        // Closed and brought back, it still knows the conversation.
        await use(room, 'close');
        assert.equal(service.threads.all.length, 0);
        assert.match(await use(room, 'resume'), /Resumed \*\*tester\*\*/);
        const back = service.threads.all[0]!.agent;
        await back.post({ id: 'again', origin: { type: 'person', user: 'owner' }, text: 'Which name did I tell you to call watch_agent with? Reply with only that name in capitals.', files: [] });
        await shows(room, /NOBODY/);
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
