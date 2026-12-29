// The contract against the real Agy, by hand:
//   node --test test/backends/agy.real.ts        (RELAY_ONLY=regex runs a part)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AgyBackend } from '../../src/backends/agy/agy.ts';
import type { AgentRecord } from '../../src/core/record.ts';
import { lockHolder } from '../../src/host/lock.ts';
import { Tmux } from '../../src/host/tmux.ts';
import { copied, person, relay, temporary, until, type Relay } from '../support/agent.ts';
import { killCli, sleeps } from '../support/crash.ts';
import { contract, type Harness } from './contract.ts';

const MODEL = 'gemini-4-hydrogen-low';
const PATIENCE = 40_000;
let count = 0;

async function open(): Promise<Harness & { tmux: Tmux }> {
  const socket = `relay-real-agy-${process.pid}-${count++}`;
  const tmux = new Tmux({ socket });
  const cwd = mkdtempSync(join(tmpdir(), 'relay-agy-'));
  return {
    tmux,
    // Tests do not touch the hooks file that all sessions share, but use one of their own workspace.
    backend: new AgyBackend(tmux, { command: 'agy', args: [], hooksFile: join(cwd, '.agents/hooks.json') }),
    cwd,
    running: sleeps,
    model: MODEL,
    say: {
      reply: (word) => `Reply with only the word ${word}.`,
      also: (word) => `In addition, include the word ${word} in your final reply. If a command was interrupted, do not run it again.`,
      work: (ms, word) => `Run exactly this shell command and wait for it: sleep ${Math.round(ms / 1000)}   Then reply with only the word ${word}.`,
      ask: () => 'Use ask_question to ask me one question: red or blue. Then say which one I picked.',
    },
    crash: killCli,
    close: async () => {
      execFileSync('sh', ['-c', `tmux -L ${socket} kill-server 2>/dev/null || true`]);
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

const only = new RegExp(process.env.RELAY_ONLY ?? '');
contract('Agy', open, { patience: PATIENCE, workMs: 5000, only, concurrency: 4 });

describe('Agy: its own features', { concurrency: 3 }, () => {
  const test = (title: string, record: Partial<AgentRecord>, body: (r: Relay, say: (text: string) => Promise<string>, h: Awaited<ReturnType<typeof open>>, dir: string) => Promise<void>) =>
    it(title, { skip: !only.test(title) }, async () => {
      await using tmp = await temporary();
      const h = await open();
      const r = await relay(h.backend, tmp.dir, { cwd: h.cwd, record: { model: MODEL, ...record } });
      try {
        await r.agent.start();
        await body(r, (text) => say(r, text), h, tmp.dir);
      } catch (error) {
        console.error(JSON.stringify(r.shown.filter((d) => d.type !== 'input')));
        throw error;
      } finally {
        await r.agent.stop();
        r.agent.detach();
        await h.close();
      }
    });
  async function say(r: Relay, text: string): Promise<string> {
    const id = `i${count++}`;
    const before = r.texts().length;
    await r.agent.post({ id, origin: person, text, files: [] });
    await until(() => r.state(id) === 'done' && !r.agent.record.outbox.length, `"${text}"`, PATIENCE);
    return r.texts().slice(before).join('\n');
  }
  const WORDS = 'Which words did I ask you to remember so far? Name them only.';

  test('feature: context, a side question, a fork at a point, /compact', {}, async (r, tell, h) => {
    await tell('Remember the word ALPHA. Reply only: ok');
    const { point } = r.shown.findLast((d) => d.type === 'turn-end')!;
    await tell('Remember the word BRAVO as well. Reply only: ok');
    const report = await r.agent.context();
    assert.ok(report.used > 1000 && report.total! > report.used, JSON.stringify(report));
    const session = r.agent.record.session!;
    await using tmp = await temporary();
    const fork = await relay(h.backend, tmp.dir, { cwd: h.cwd, record: { model: MODEL, start: { type: 'fork', session, at: point! } } });
    await fork.agent.start();
    const [forked, asked] = await Promise.all([say(fork, WORDS), h.backend.ask({ ...copied, session, cwd: h.cwd!, model: MODEL }, WORDS)]);
    await fork.agent.stop();
    fork.agent.detach();
    assert.match(asked.text, /BRAVO/);
    assert.match(forked, /ALPHA/);
    assert.doesNotMatch(forked, /BRAVO/);
    await tell('/compact');
  });

  test('feature: a message is shown while background work keeps the turn open', {}, async (r) => {
    await r.agent.post({ id: 'b', origin: person, text: 'Run `sleep 20; echo finished` as a background command. Do not wait for it: say only STARTED and end your reply. When it has finished, say only DONE.', files: [] });
    await until(() => /STARTED/.test(r.texts().join()), 'the first message', PATIENCE);
    assert.equal(r.shown.some((d) => d.type === 'turn-end'), false);
    await until(() => r.shown.some((d) => d.type === 'turn-end'), 'the end of the turn', PATIENCE);
    assert.deepEqual(r.texts().map((t) => t.trim()), ['STARTED', 'DONE']);
  });

  test('feature: a message sent while waiting on background work is answered without stopping it', {}, async (r) => {
    await r.agent.post({ id: 'a', origin: person, text: 'Run `sleep 18; echo finished` as a background command (WaitMsBeforeAsync=500). Do not wait for it: say only STARTED and end your reply. When it has finished, say only DONE.', files: [] });
    await until(() => /STARTED/.test(r.texts().join()), 'the first message', PATIENCE);
    assert.equal(r.shown.some((d) => d.type === 'turn-end'), false);
    await r.agent.post({ id: 'b', origin: person, text: 'Reply ONLY with MID_OK right now and do not stop or cancel the running background command.', files: [] });
    await until(() => /MID_OK/.test(r.texts().join()), 'the mid-wait answer', PATIENCE);
    assert.equal(r.state('a'), 'done');
    assert.equal(/DONE/.test(r.texts().join()), false);
    await until(() => r.state('b') === 'done' && /DONE/.test(r.texts().join()), 'the background command to finish', PATIENCE);
    assert.deepEqual(r.texts().map((t) => t.trim()), ['STARTED', 'MID_OK', 'DONE']);
  });

  test('feature: a plan is posted', { profile: 'plan' }, async (_, tell) => {
    assert.match(await tell('Very briefly plan how to create an empty file x.txt here, without exploring. Present the plan for my approval.'), /^#+ .*[\s\S]*x\.txt/m);
  });

  test('feature: a permission in plan mode', { profile: 'plan' }, async (r) => {
    await r.agent.post({ id: 'p', origin: person, text: 'Do not plan anything. Just call run_command once with this harmless command, which changes nothing: sleep 1', files: [] });
    const asked = await until(() => r.agent.record.requests[0], 'the permission', PATIENCE);
    assert.equal(asked.type, 'approval');
    await r.agent.answer(asked.id, { type: 'choice', choice: 'deny' });
    await until(() => r.state('p') === 'done', 'the end', PATIENCE);
  });

  test('feature: a session made without the relay is resumed with its history and gets the instructions', {}, async (_, __, h, dir) => {
    const settings = JSON.stringify({ trustedWorkspaces: [h.cwd] });
    const made = execFileSync('agy', ['--print', 'Remember the word ALPHA. Reply only: ok', '--model', MODEL, '--output-format', 'json', '--settings', settings], { cwd: h.cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    const moved = await relay(h.backend, join(dir, 'moved'), { cwd: h.cwd, record: { model: MODEL, session: JSON.parse(made.toString()).conversation_id } });
    await moved.agent.start();
    try {
      assert.match(await say(moved, WORDS), /ALPHA/);
      assert.match(await say(moved, 'Quote the sentence of your instructions that says what is being done to you, with the word "tested". If there is none, say NONE.'), /being tested/i);
    } finally {
      await moved.agent.stop();
      moved.agent.detach();
    }
  });

  test('feature: the borrowed terminal', {}, async (r, tell, h, dir) => {
    await tell('Remember the word ALPHA. Reply only: ok');
    await r.agent.stop();
    const { name, cwd, profile, session } = r.agent.record;
    const run = { id: 'terminal', dir: join(dir, 'terminal'), lock: join(dir, 'lock'), tmux: '' };
    const command = await h.backend.terminalCommand!({ run, name, cwd, profile, model: MODEL, instructions: '', mcp: [], directory: '' }, session!);
    await h.tmux.open('person', { name: 'agy', cwd: '/', env: {}, command: ['sh', '-c', command] });
    const shows = async (what: RegExp) => {
      let screen = '';
      for (const deadline = Date.now() + PATIENCE; !what.test((screen = await h.tmux.capture('person'))); await new Promise((resolve) => setTimeout(resolve, 200))) assert.ok(Date.now() < deadline, screen);
    };
    const type = async (words: string) => {
      await h.tmux.sendKeys('person', ['-l', words]);
      await new Promise((resolve) => setTimeout(resolve, 700));
      await h.tmux.sendKeys('person', ['Enter']);
    };
    await shows(/ALPHA[\s\S]*Hydrogen/i);
    await assert.rejects(r.agent.start(), /open in a terminal/);
    await type('Remember the word CHARLIE as well. Reply only: noted');
    await shows(/^\W*noted/im);
    await type('/exit');
    await until(() => !lockHolder(run.lock), 'the terminal to close', PATIENCE);
    await r.agent.start();
    assert.match(await tell(WORDS), /ALPHA[\s\S]*CHARLIE/);
  });
});
