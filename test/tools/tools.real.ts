// Real CLIs use the relay's tools, by hand:
//   node --test test/tools/tools.real.ts        (RELAY_ONLY=regex runs a part)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { AgyBackend } from '../../src/backends/agy/agy.ts';
import { ClaudeBackend, INHERITED_IDENTITY } from '../../src/backends/claude/claude.ts';
import { CodexBackend } from '../../src/backends/codex/codex.ts';
import type { Agent } from '../../src/core/agent.ts';
import type { Backend } from '../../src/core/backend.ts';
import { Tmux } from '../../src/host/tmux.ts';
import { person, temporary, until } from '../support/agent.ts';
import { World } from '../support/fleet.ts';

const PATIENCE = 50_000;
const SERVER = resolve(import.meta.dirname, '../../src/tools/server.ts');
const only = new RegExp(process.env.RELAY_ONLY ?? '');

const CLIS: Record<string, { model: string; open(tmux: Tmux): Backend }> = {
  claude: { model: 'haiku', open: (tmux) => new ClaudeBackend(tmux, { command: 'claude', args: ['--strict-mcp-config'] }) },
  codex: { model: 'gpt-6-luna', open: (tmux) => new CodexBackend(tmux, { command: 'codex', args: ['-c', 'model_reasoning_effort="low"'] }) },
  agy: { model: 'gemini-4-hydrogen-low', open: (tmux) => new AgyBackend(tmux, { command: 'agy', args: [], hooksFile: null }) },
};

interface Setting {
  world: World;
  agent: Agent;
  name: string;
  model: string;
  /** Resolves when the turn that answers this is over. */
  say(text: string): Promise<void>;
}

function test(title: string, body: (s: Setting) => Promise<void>): void {
  describe(title, { concurrency: 3 }, () => {
    for (const [name, { model, open }] of Object.entries(CLIS)) {
      it(name, { skip: !only.test(name) }, async () => {
        await using tmp = await temporary();
        const socket = `relay-tools-${name}-${process.pid}-${title.length}`;
        const world = new World(tmp.dir, { [name]: open(new Tmux({ socket, drop: INHERITED_IDENTITY })) }, (run) => [process.execPath, SERVER, run, 'relay']);
        const agent = await world.agent('tester', { backend: name, model, cwd: process.cwd() });
        const say = async (text: string) => {
          const id = `p${agent.record.inputs.length}`;
          await agent.post({ id, origin: person, text, files: [] });
          await until(() => agent.record.inputs.find((i) => i.id === id)!.state.type === 'done', `"${text}"`, PATIENCE);
        };
        try {
          await body({ world, agent, name, model, say });
        } catch (error) {
          console.error(name, JSON.stringify([...world.shown.values()], null, 1).slice(0, 4000), world.log);
          throw error;
        } finally {
          await Promise.all(world.fleet.all.map((a) => a.stop()));
          world.close();
          execFileSync('sh', ['-c', `tmux -L ${socket} kill-server 2>/dev/null || true`]);
        }
      });
    }
  });
}

describe('relay tools', { concurrency: 2 }, () => {
  test('messages and subagents', async ({ world, agent, name, model, say }) => {
    const peer = await world.agent('peer');
    await say('Call list_agents of the relay, then use its send_message to send the agent "peer" exactly the word PING. Then say done.');
    assert.deepEqual(peer.record.inputs.map((i) => i.text), ['PING']);
    await say(`I explicitly ask you to use the relay's spawn_subagent with agent "${name}", model "${model}" and the task "Reply with only the word PONG". Then end your turn. When its answer arrives, tell me the answer.`);
    const answer = await until(() => agent.record.inputs.find((i) => i.origin.type === 'subagent'), 'the answer of the subagent', PATIENCE);
    assert.match(answer.text, /PONG/);
    await until(() => answer.state.type === 'done', 'the agent to read it', PATIENCE);
    const [subagent] = world.fleet.subagentsOf(agent.record.id);
    await until(() => subagent!.status === 'stopped', 'the end of its process', PATIENCE);
  });

  // Nobody names the tools here: their descriptions have to be enough.
  test('todos', async ({ agent, say }) => {
    const todos = () => agent.record.todos?.map(({ text, status }) => `${status} ${text}`) ?? [];
    await say('What is 17 + 25? By the way, the function parseFoo should be renamed some day, but we do that later, not now.');
    assert.equal(todos().length, 1, todos().join());
    assert.match(todos()[0]!, /^pending .*parseFoo/);
    await say('In one sentence each and without changing anything: name two things that make a README better.');
    assert.equal(todos().length, 1, todos().join());
    await say('What is still left to do from what we put off?');
    assert.match(agent.record.said!, /parseFoo/);
    await say('We do not want that rename any more.');
    assert.equal(todos().length, 1, todos().join());
    assert.match(todos()[0]!, /^dropped .*parseFoo/);
  });
});
