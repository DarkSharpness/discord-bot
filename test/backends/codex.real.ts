// The contract against the real Codex, by hand:
//   node --test test/backends/codex.real.ts        (RELAY_ONLY=regex runs a part)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { it } from 'node:test';
import { CodexBackend } from '../../src/backends/codex/codex.ts';
import { Tmux } from '../../src/host/tmux.ts';
import { copied, person, relay, temporary, until } from '../support/agent.ts';
import { killCli, sleeps } from '../support/crash.ts';
import { contract, type Harness } from './contract.ts';

const CHEAP = ['-c', 'model="gpt-6-luna"', '-c', 'model_reasoning_effort="low"'];
const PATIENCE = 40_000;
let count = 0;

async function open(): Promise<Harness> {
  const socket = `relay-real-codex-${process.pid}-${count++}`;
  const tmux = new Tmux({ socket });
  return {
    backend: new CodexBackend(tmux, { command: 'codex', args: CHEAP }),
    cwd: process.cwd(),
    running: sleeps,
    say: {
      reply: (word) => `Reply with only the word ${word}.`,
      also: (word) => `In addition, include the word ${word} in your final reply. If a command was interrupted, do not run it again.`,
      work: (ms, word) => `Run exactly this shell command in the foreground: sleep ${Math.round(ms / 1000)}   Then reply with only the word ${word}.`,
      ask: () => assert.fail('Codex asks blocking questions in Plan mode only'),
    },
    crash: killCli,
    type: async (agent, text) => {
      const screen = () => tmux.capture(agent.ref!.tmux);
      for (const deadline = Date.now() + PATIENCE; !(await screen()).includes('› '); ) assert.ok(Date.now() < deadline, await screen());
      await tmux.sendKeys(agent.ref!.tmux, ['-l', text]);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await tmux.sendKeys(agent.ref!.tmux, ['Enter']);
    },
    close: async () => void execFileSync('sh', ['-c', `tmux -L ${socket} kill-server 2>/dev/null || true`]),
  };
}

const only = new RegExp(process.env.RELAY_ONLY ?? '^(?!a question)');
contract('Codex', open, { patience: PATIENCE, workMs: 5000, only, concurrency: 4 });

it('a session made without the relay: resumed, forked at a point, asked, compacted', { skip: !only.test('own features') }, async () => {
  const created = execFileSync('codex', ['exec', ...CHEAP, '--json', '-s', 'read-only', 'Remember the word ALPHA. Reply only: ok'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'] });
  const session = JSON.parse(created.toString().split('\n').find((line) => line.includes('thread.started'))!).thread_id as string;
  const h = await open();
  await using tmp = await temporary();
  await using other = await temporary();
  const r = await relay(h.backend, tmp.dir, { cwd: h.cwd, record: { session } });
  const send = async (to: typeof r, text: string) => {
    const id = `i${count++}`;
    await to.agent.post({ id, origin: person, text, files: [] });
    await until(() => to.state(id) === 'done' && !to.agent.record.outbox.length, 'the answer', PATIENCE);
    return to.texts().at(-1) ?? '';
  };
  try {
    await r.agent.start();
    assert.match(await send(r, 'Which word did I ask you to remember? Reply with only that word.'), /ALPHA/);
    const { point } = r.shown.findLast((d) => d.type === 'turn-end')!;
    await send(r, 'Remember the word BRAVO as well. Reply only: ok');
    const report = await r.agent.context();
    assert.ok(report.used > 1000 && report.total! > report.used && report.limits.length, JSON.stringify(report));
    const fork = await relay(h.backend, other.dir, { cwd: h.cwd, record: { start: { type: 'fork', session, at: point! } } });
    await fork.agent.start();
    const both = 'Which words did I ask you to remember so far? Name them only.';
    const [forked, asked] = await Promise.all([send(fork, both), h.backend.ask({ ...copied, session, cwd: h.cwd!, model: 'gpt-6-luna' }, both)]);
    await fork.agent.stop();
    fork.agent.detach();
    assert.match(forked, /ALPHA/);
    assert.doesNotMatch(forked, /BRAVO/);
    assert.match(asked.text, /BRAVO/);
    await send(r, '/compact');
    assert.ok(r.shown.some((d) => d.type === 'compacted'));
  } finally {
    await r.agent.stop();
    r.agent.detach();
    await h.close();
  }
});
