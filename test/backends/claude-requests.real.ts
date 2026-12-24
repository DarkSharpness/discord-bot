// What only Claude Code has, by hand: permission prompts and plans answered from
// outside, slash commands, a fork at a point, and the context report.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ClaudeBackend, INHERITED_IDENTITY } from '../../src/backends/claude/claude.ts';
import type { AgentRecord } from '../../src/core/record.ts';
import { Tmux } from '../../src/host/tmux.ts';
import { person, relay, temporary, until, type Relay } from '../support/agent.ts';

const PATIENCE = 45_000;
let count = 0;

function test(title: string, mode: string, record: Partial<AgentRecord>, body: (r: Relay, dir: string, send: (text: string) => Promise<string>, tmux: Tmux) => Promise<void>): void {
  it(title, async () => {
    await using tmp = await temporary();
    const socket = `relay-requests-${process.pid}-${count++}`;
    const tmux = new Tmux({ socket, drop: INHERITED_IDENTITY });
    const backend = new ClaudeBackend(tmux, { command: 'claude', args: ['--model', 'haiku', '--strict-mcp-config', ...(mode ? ['--permission-mode', mode] : [])] });
    const r = await relay(backend, tmp.dir, { cwd: process.cwd(), record });
    const send = async (text: string) => {
      const id = `i${count++}`;
      await r.agent.post({ id, origin: person, text, files: [] });
      return id;
    };
    try {
      await r.agent.start();
      await body(r, tmp.dir, send, tmux);
    } finally {
      await r.agent.stop();
      r.agent.detach();
      execFileSync('sh', ['-c', `tmux -L ${socket} kill-server 2>/dev/null || true`]);
    }
  });
}

describe('Claude Code: its own features', { concurrency: 6 }, () => {
  const request = (r: Relay) => until(() => r.agent.record.requests[0], 'the request', PATIENCE);
  const done = (r: Relay, id: string) => until(() => r.state(id) === 'done', 'the input to be done', PATIENCE);

  test('a permission prompt is allowed from outside', 'default', {}, async (r, dir, send) => {
    const file = join(dir, 'made.txt');
    const id = await send(`Use Bash to run exactly: touch ${file}`);
    const asked = await request(r);
    assert.equal(asked.type, 'approval');
    assert.equal(existsSync(file), false);
    await r.agent.answer(asked.id, { type: 'choice', choice: 'allow' });
    await done(r, id);
    assert.equal(existsSync(file), true);
  });

  test('a permission prompt answered in the terminal closes outside', 'default', {}, async (r, dir, send, tmux) => {
    const file = join(dir, 'made.txt');
    const id = await send(`Use Bash to run exactly: touch ${file}   If that is refused, just say so.`);
    await request(r);
    await tmux.sendKeys(r.agent.ref!.tmux, ['Enter']);
    await done(r, id);
    assert.equal(existsSync(file), true);
    assert.ok(r.shown.some((d) => d.type === 'request-closed' && d.by === 'terminal'));
  });

  test('a plan is approved from outside', '', { profile: 'plan' }, async (r, dir, send) => {
    const file = join(dir, 'x.txt');
    await send(`Plan very briefly, without exploring, asking or subagents, how to create an empty file ${file}. Then call ExitPlanMode at once.`);
    const asked = await request(r);
    assert.equal(asked.type, 'plan');
    assert.match(asked.type === 'plan' ? asked.plan : '', /x\.txt/);
    await r.agent.answer(asked.id, { type: 'choice', choice: 'auto' });
    await until(() => existsSync(file), 'the planned file', PATIENCE);
  });

  test('slash commands, the context report and a fork at a point', '', {}, async (r, _dir, send) => {
    await done(r, await send('Remember the word ALPHA. Reply only: ok'));
    const { point } = await until(() => r.shown.findLast((d) => d.type === 'turn-end'), 'the end of the turn', PATIENCE);
    await done(r, await send('Remember the word BRAVO as well. Reply only: ok'));
    await done(r, await send('/context'));
    const report = await r.agent.context();
    assert.ok(report.used > 1000 && report.total! > report.used, JSON.stringify(report));
    assert.ok(report.categories.length > 2);
    await done(r, await send('/compact'));
    assert.deepEqual(r.shown.filter((d) => /^compact/.test(d.type)), [{ type: 'compacting' }, { type: 'compacted', auto: false }]);

    await using tmp = await temporary();
    const fork = await relay(r.agent.backend, tmp.dir, { cwd: process.cwd(), record: { start: { type: 'fork', session: r.agent.record.session!, at: point! } } });
    try {
      await fork.agent.start();
      await fork.agent.post({ id: 'f', origin: person, text: 'Which words did I ask you to remember? Name them only.', files: [] });
      await done(fork, 'f');
      assert.match(fork.texts().join(), /ALPHA/);
      assert.doesNotMatch(fork.texts().join(), /BRAVO/);
    } finally {
      await fork.agent.stop();
      fork.agent.detach();
    }
  });

  it('a session made without the relay resumes with its history', async () => {
    await using tmp = await temporary();
    const socket = `relay-requests-${process.pid}-${count++}`;
    const tmux = new Tmux({ socket, drop: INHERITED_IDENTITY });
    const session = randomUUID();
    execFileSync('claude', ['-p', '--model', 'haiku', '--strict-mcp-config', '--session-id', session, 'Remember the word ECHO. Reply only: ok'], { cwd: process.cwd(), stdio: 'pipe' });
    const backend = new ClaudeBackend(tmux, { command: 'claude', args: ['--model', 'haiku', '--strict-mcp-config'] });
    const r = await relay(backend, tmp.dir, { cwd: process.cwd(), record: { session } });
    try {
      await r.agent.start();
      await r.agent.post({ id: 'e', origin: person, text: 'Which word did I ask you to remember? Reply with only that word.', files: [] });
      await done(r, 'e');
      assert.match(r.texts().join(), /ECHO/);
      assert.equal(r.agent.record.session, session);
    } finally {
      await r.agent.stop();
      r.agent.detach();
      execFileSync('sh', ['-c', `tmux -L ${socket} kill-server 2>/dev/null || true`]);
    }
  });

  test('a question is answered in free text', '', {}, async (r, _dir, send) => {
    const id = await send('Use AskUserQuestion to ask me one question: red or blue. Then repeat my answer word for word.');
    const asked = await request(r);
    await r.agent.answer(asked.id, { type: 'answers', answers: { 0: { options: [], text: 'neither, take GREEN' } } });
    await done(r, id);
    assert.match(r.texts().join(), /GREEN/);
  });
});
