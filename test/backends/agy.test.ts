// The Agy backend against a stand-in for the `agy` binary.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe, it } from 'node:test';
import { AgyBackend, registerHooks } from '../../src/backends/agy/agy.ts';
import type { AgentRecord } from '../../src/core/record.ts';
import { append, read } from '../../src/host/journal.ts';
import { lockHolder } from '../../src/host/lock.ts';
import { Tmux } from '../../src/host/tmux.ts';
import { person, relay, temporary, until, type Relay } from '../support/agent.ts';
import { standIn } from '../support/binary.ts';
import { killCli } from '../support/crash.ts';
import { contract, type Harness } from './contract.ts';

let count = 0;

async function open(): Promise<Harness> {
  const socket = `relay-agy-${process.pid}-${count++}`;
  const { command, remove } = standIn('agy');
  return {
    backend: new AgyBackend(new Tmux({ socket }), { command, args: [], hooksFile: null }),
    say: { reply: (word) => `reply ${word}`, also: (word) => `reply ${word}`, work: (ms, word) => `sleep ${ms} ${word}`, ask: () => 'ask' },
    crash: killCli,
    close: async () => {
      execFileSync('sh', ['-c', `tmux -L ${socket} kill-server 2>/dev/null || true`]);
      remove();
    },
  };
}

contract('Agy stand-in', open, { patience: 10_000, workMs: 1000, concurrency: 4 });

describe('Agy: its own features', { concurrency: 4 }, () => {
  type Say = (text: string) => Promise<string[]>;
  const test = (title: string, record: Partial<AgentRecord>, body: (r: Relay, say: Say, h: Harness, dir: string) => Promise<void>) => it(title, async () => {
    await using tmp = await temporary();
    const h = await open();
    const r = await relay(h.backend, tmp.dir, { record });
    /** Send a message, wait until it is done, and return what the agent said meanwhile. */
    const say: Say = async (words) => {
      const id = `i${count++}`;
      const before = r.texts().length;
      await r.agent.post({ id, origin: person, text: words, files: [] });
      await until(() => r.state(id) === 'done' && !r.agent.record.outbox.length, `"${words}"`, 10_000);
      return r.texts().slice(before);
    };
    try {
      await r.agent.start();
      await body(r, say, h, tmp.dir);
    } finally {
      await r.agent.stop();
      r.agent.detach();
      await h.close();
    }
  });
  const request = (r: Relay) => until(() => r.agent.record.requests[0], 'the request');

  test('model, effort and mode are set again after every start', { model: 'm', effort: 'high', profile: 'plan' }, async (r, say) => {
    const expected = { model: 'm', thought_level: 'high', mode: 'plan', flags: [] };
    const { instructions, ...first } = JSON.parse((await say('settings'))[0]!);
    assert.match(instructions, /tested/);
    assert.deepEqual(first, expected);
    await r.agent.restart();
    assert.deepEqual(JSON.parse((await say('settings'))[0]!), expected);
  });

  test('a trusted agent needs no permissions', {}, async (_, say) => {
    assert.deepEqual(JSON.parse((await say('settings'))[0]!).flags, ['--dangerously-skip-permissions']);
  });

  test('single, multiple and free answers', {}, async (r) => {
    await r.agent.post({ id: 'q', origin: person, text: 'ask', files: [] });
    const asked = await request(r);
    assert.ok(asked.type === 'question');
    assert.deepEqual(asked.questions.map((q) => [q.id, q.multiple, q.freeText, q.options.map((o) => o.label)]), [['q1', false, true, ['red', 'blue']], ['q2', true, false, ['apple', 'pear']]]);
    await r.agent.answer(asked.id, { type: 'answers', answers: { q1: { options: [], text: 'green' }, q2: { options: ['1', '2'] } } });
    await until(() => r.texts().length, 'the answer');
    assert.deepEqual(r.texts(), ['green 1,2']);
  });

  test('a permission is asked for, except for the relay\'s own tools', { profile: 'plan' }, async (r, say, h) => {
    await r.agent.post({ id: 'p', origin: person, text: 'allow', files: [] });
    const asked = await request(r);
    assert.ok(asked.type === 'approval');
    assert.equal(asked.title, 'run_command · rm x');
    await r.agent.answer(asked.id, { type: 'choice', choice: 'deny' });
    await until(() => r.texts().includes('deny'), 'the answer');
    await r.agent.stop();
    const run = { ...r.agent.ref ?? { id: 'mcp', dir: join(r.agent.record.cwd, 'mcp'), lock: join(r.agent.record.cwd, 'lock'), tmux: 'mcp' } };
    const mcp = [{ name: 'relay', command: 'x', args: [], env: {}, autoApprove: true }];
    const session = await h.backend.launch({ run, start: { type: 'resume', session: r.agent.record.session! }, name: 'x', cwd: '/', profile: 'plan', instructions: '', mcp, directory: '' });
    await session.submit({ id: 'm', origin: person, text: 'mcp relay', files: [], at: 0, state: { type: 'queued' } }, 'new-turn');
    for await (const { event } of session.events(undefined, new AbortController().signal)) {
      assert.notEqual(event.type, 'request');
      if (event.type === 'text') assert.equal(event.text, 'allow');
      if (event.type === 'turn-end') break;
    }
    await session.stop();
  });

  test('a plan is posted; what background work brings later, too', {}, async (r, say) => {
    assert.deepEqual(await say('plan'), ['# The plan', 'Please review it.']);
    assert.deepEqual(await say('wake'), ['started']);
    await until(() => r.texts().at(-1) === 'finished', 'the late message');
    assert.equal(r.agent.status, 'idle');
  });

  test('a refused prompt failed; it is not sent again', {}, async (r) => {
    await r.agent.post({ id: 'f', origin: person, text: 'fail', files: [] });
    await until(() => r.state('f') === 'failed', 'the failure');
    assert.deepEqual(r.agent.record.inputs[0]!.state, { type: 'failed', reason: 'not signed in' });
  });

  test('stopping during a turn is no refusal, whatever Agy answers then', {}, async (r) => {
    for (const [text, state] of [['think', 'unknown'], ['sleep 60000 A', 'interrupted']] as const) {
      await r.agent.post({ id: text, origin: person, text, files: [] });
      await until(() => (state === 'unknown' ? r.agent.record.run?.turn : r.shown.some((d) => d.type === 'tool')), 'the turn');
      await r.agent.stop();
      assert.equal(r.state(text), state);
      await r.agent.resolve(text, 'drop');
      await r.agent.start();
    }
  });

  test('context, a side question and a fork at a point', {}, async (r, say, h) => {
    await say('reply A');
    const { point } = r.shown.find((d) => d.type === 'turn-end')!;
    assert.equal(point, 'step-1');
    assert.deepEqual(await r.agent.context(), { used: 50, total: 1000, categories: [], limits: [] });
    const session = r.agent.record.session!;
    const { text: answer, session: copy } = await h.backend.ask({ session, cwd: '/' }, 'history');
    assert.equal(answer, 'reply A|history');
    assert.notEqual(copy, session);
    await using tmp = await temporary();
    const fork = await relay(h.backend, tmp.dir, { record: { start: { type: 'fork', session, at: point! } } });
    await fork.agent.start();
    await fork.agent.post({ id: 's', origin: person, text: 'settings', files: [] });
    await until(() => fork.texts().length, 'the fork');
    assert.equal(JSON.parse(fork.texts()[0]!).at, 'step-1');
    await fork.agent.stop();
    fork.agent.detach();
  });

  test('the terminal is borrowed: nobody else has the session meanwhile, and the agent remembers it', {}, async (r, say, h, dir) => {
    await say('reply A');
    await r.agent.stop();
    const { name, cwd, profile, session } = r.agent.record;
    const run = { id: 'terminal', dir: join(dir, 'terminal'), lock: join(dir, 'lock'), tmux: '' };
    const command = await h.backend.terminalCommand!({ run, name, cwd, profile, instructions: '', mcp: [], directory: '' }, session!);
    const terminal = spawn('sh', ['-c', command], { stdio: ['pipe', 'pipe', 'inherit'] });
    await until(() => lockHolder(run.lock), 'the terminal');
    await assert.rejects(r.agent.start(), /open in a terminal/);
    assert.match(await text(spawn('sh', ['-c', command], { stdio: ['ignore', 'pipe', 'inherit'] }).stdout), /open elsewhere/);
    terminal.stdin.end('typed there\nquit\n');
    await until(() => !lockHolder(run.lock), 'the terminal to close');
    await r.agent.start();
    assert.deepEqual(await say('history'), ['reply A|typed there|history']);
  });
});

describe('Agy hooks', () => {
  const hook = (dir: string, event: object) => {
    const child = spawn(process.execPath, [resolve(import.meta.dirname, '../../src/backends/agy/hook.ts')], { env: { ...process.env, RELAY_RUN_DIR: dir }, stdio: ['pipe', 'pipe', 'inherit'] });
    child.stdin.end(JSON.stringify({ rootConversationId: 'main', ...event }));
    return text(child.stdout);
  };

  it('reports subagents, but not the agent itself', async () => {
    await using tmp = await temporary();
    await hook(tmp.dir, { hookEventName: 'SessionStart', conversationId: 'main' });
    await hook(tmp.dir, { hookEventName: 'SessionStart', conversationId: 'child' });
    await hook(tmp.dir, { hookEventName: 'Stop', conversationId: 'child', fullyIdle: false });
    await hook(tmp.dir, { hookEventName: 'Stop', conversationId: 'child', fullyIdle: true });
    assert.deepEqual((await read(join(tmp.dir, 'events.jsonl'))).entries.map((e) => [e.record.id, e.record.state]), [['child', 'started'], ['child', 'ended']]);
  });

  it('lets native messages reach own subagents and the agents of the server only', async () => {
    await using tmp = await temporary();
    const directory = join(tmp.dir, 'directory.json');
    writeFileSync(directory, JSON.stringify({ agents: [{ name: 'friend', sessionId: 'friend-id' }] }));
    writeFileSync(join(tmp.dir, 'host.json'), JSON.stringify({ directory }));
    append(join(tmp.dir, 'events.jsonl'), { type: 'subagent', id: 'child', label: 'x', state: 'started' });
    const to = (Recipient: string) => hook(tmp.dir, { hookEventName: 'PreToolUse', conversationId: 'main', toolCall: { name: 'send_message', args: { Recipient } } });
    const [child, friend, stranger] = await Promise.all([to('child'), to('friend-id'), to('stranger')]);
    assert.deepEqual([child, friend], ['', '']);
    assert.equal(JSON.parse(stranger).decision, 'deny');
    writeFileSync(directory, '{');
    assert.equal(JSON.parse(await to('friend-id')).decision, 'deny');
  });

  it('are added to the shared file once, next to the others', async () => {
    await using tmp = await temporary();
    const file = join(tmp.dir, 'config', 'hooks.json');
    mkdirSync(join(tmp.dir, 'config'));
    writeFileSync(file, '{"mine": {"Stop": []}}');
    registerHooks(file);
    const once = readFileSync(file, 'utf8');
    registerHooks(file);
    assert.equal(readFileSync(file, 'utf8'), once);
    const hooks = JSON.parse(once);
    assert.deepEqual(Object.keys(hooks), ['mine', 'discord-relay-agents']);
    // Outside the relay it ends without starting node.
    execFileSync('/bin/sh', ['-c', hooks['discord-relay-agents'].Stop[0].command], { env: { PATH: '/nowhere' }, input: '' , stdio: ['pipe', 'pipe', 'pipe'] });
  });
});
