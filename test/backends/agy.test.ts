// The Agy backend against a stand-in for the `agy` binary.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe, it } from 'node:test';
import { AgyBackend, parseAgyModels, registerHooks, splitAgyModel } from '../../src/backends/agy/agy.ts';
import { autoCompactLimit, mcpToolOf, stepFrom } from '../../src/backends/agy/protocol.ts';
import type { AgentRecord } from '../../src/core/record.ts';
import { offer, takePaused } from '../../src/backends/agy/offer.ts';
import { append, read } from '../../src/host/journal.ts';
import { lockHolder } from '../../src/host/lock.ts';
import { Tmux } from '../../src/host/tmux.ts';
import { copied, person, relay, temporary, until, type Relay } from '../support/agent.ts';
import { standIn } from '../support/binary.ts';
import { killCli } from '../support/crash.ts';
import { contract, type Harness as ContractHarness } from './contract.ts';

let count = 0;

interface Harness extends ContractHarness {
  hooks: string;
}

async function open(): Promise<Harness> {
  const socket = `relay-agy-${process.pid}-${count++}`;
  const { command, remove } = standIn('agy');
  const hooks = join(dirname(command), 'hooks.json');
  return {
    backend: new AgyBackend(new Tmux({ socket }), { command, args: [], hooksFile: hooks }),
    say: { reply: (word) => `reply ${word}`, also: (word) => `reply ${word}`, work: (ms, word) => `sleep ${ms} ${word}`, ask: () => 'ask' },
    hooks,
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

  test('model, effort and mode are set again after every start, and effort can change live', { model: 'm', effort: 'high', profile: 'plan' }, async (r, say) => {
    const expected = { model: 'm', thought_level: 'high', mode: 'plan', flags: [] };
    const { instructions, ...first } = JSON.parse((await say('settings'))[0]!);
    assert.match(instructions, /tested/);
    assert.deepEqual(first, expected);
    await assert.rejects(r.agent.configure({ effort: 'ultra' }), /not (offered|supported)/);
    assert.equal(await r.agent.configure({ effort: 'xhigh' }), 'next-turn');
    assert.equal(JSON.parse((await say('settings'))[0]!).thought_level, 'xhigh');
    await r.agent.restart();
    assert.deepEqual(JSON.parse((await say('settings'))[0]!), { ...expected, thought_level: 'xhigh' });
  });

  test('legacy family-effort model names split into base model and thought_level, with explicit effort winning', { model: 'gemini-4-neon-xhigh', profile: 'plan' }, async (r, say, h) => {
    const first = JSON.parse((await say('settings'))[0]!);
    assert.deepEqual({ model: first.model, thought_level: first.thought_level }, { model: 'gemini-4-neon', thought_level: 'xhigh' });
    assert.equal(await r.agent.configure({ effort: 'low' }), 'next-turn');
    await r.agent.restart();
    const after = JSON.parse((await say('settings'))[0]!);
    assert.deepEqual({ model: after.model, thought_level: after.thought_level }, { model: 'gemini-4-neon', thought_level: 'low' });
    const asked = await h.backend.ask({ ...copied, session: r.agent.record.session!, cwd: '/', model: 'gemini-4-neon-xhigh', effort: 'medium' }, 'settings');
    assert.deepEqual({ model: JSON.parse(asked.text).model, thought_level: JSON.parse(asked.text).thought_level }, { model: 'gemini-4-neon', thought_level: 'medium' });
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
    const mcp = [
      { name: 'relay', command: 'x', args: [], env: {}, autoApprove: true },
      { name: 'relay_extra', command: 'y', args: [], env: {}, autoApprove: false },
    ];
    const session = await h.backend.launch({ run, start: { type: 'resume', session: r.agent.record.session! }, name: 'x', cwd: '/', profile: 'plan', instructions: '', mcp, directory: '' });
    // Both lazy (`call_mcp_tool`) and eager (`mcp_relay_*`) calls on auto-approved servers pass without prompting.
    let cursor: string | undefined;
    for (const [id, prompt] of [['m1', 'mcp relay'], ['m2', 'mcp-eager relay']] as const) {
      await session.submit({ id, origin: person, text: prompt, files: [], at: 0, state: { type: 'queued' } }, 'new-turn');
      for await (const { cursor: next, event } of session.events(cursor, new AbortController().signal)) {
        cursor = next;
        assert.notEqual(event.type, 'request');
        if (event.type === 'text') assert.equal(event.text, 'allow');
        if (event.type === 'turn-end' && event.turn === id) break;
      }
    }
    // An unapproved server whose name shares a prefix (`relay_extra`) still asks for permission.
    await session.submit({ id: 'm3', origin: person, text: 'mcp-eager relay_extra', files: [], at: 0, state: { type: 'queued' } }, 'new-turn');
    let prompted = false;
    for await (const { cursor: next, event } of session.events(cursor, new AbortController().signal)) {
      cursor = next;
      if (event.type === 'request' && event.request.type === 'approval') {
        assert.equal(event.request.title, 'relay_extra.do');
        prompted = true;
        await session.answer(event.request.id, { type: 'choice', choice: 'deny' });
      }
      if (event.type === 'turn-end' && event.turn === 'm3') break;
    }
    assert.equal(prompted, true);
    await session.stop();
  });

  test('a plan is posted; what background work brings later, too', {}, async (r, say) => {
    assert.deepEqual(await say('plan'), ['# The plan', 'Please review it.']);
    assert.deepEqual(await say('wake'), ['started']);
    await until(() => r.texts().at(-1) === 'finished', 'the late message');
    assert.equal(r.agent.status, 'idle');
  });

  test('what the agent says is shown at once, though background work keeps the turn open', {}, async (r) => {
    await r.agent.post({ id: 'b', origin: person, text: 'background 60000', files: [] });
    await until(() => r.texts().at(-1) === 'started', 'the message');
    assert.equal(r.agent.status, 'working');
  });

  test('a message sent while waiting on background work is answered at once without stopping it', {}, async (r) => {
    await r.agent.post({ id: 'a', origin: person, text: 'background 1500', files: [] });
    await until(() => r.texts().includes('started'), 'the start');
    await r.agent.post({ id: 'b', origin: person, text: 'reply FIRST', files: [] });
    await until(() => r.texts().includes('FIRST'), 'the first mid-wait answer');
    assert.equal(r.state('a'), 'done');
    assert.equal(r.texts().includes('finished'), false);
    await r.agent.post({ id: 'c', origin: person, text: 'reply SECOND', files: [] });
    await until(() => r.texts().includes('SECOND'), 'the second mid-wait answer');
    assert.equal(r.state('b'), 'done');
    assert.equal(r.texts().includes('finished'), false);
    await until(() => r.state('c') === 'done' && !r.agent.record.outbox.length, 'background work to finish');
    assert.deepEqual(r.texts(), ['started', 'FIRST', 'SECOND', 'finished']);
    const turns = r.shown.filter((d) => d.type === 'turn-start' || d.type === 'turn-end').map((d) => `${d.type}:${d.turn}`);
    assert.deepEqual(turns, ['turn-start:a', 'turn-end:a', 'turn-start:b', 'turn-end:b', 'turn-start:c', 'turn-end:c']);
  });

  test('a pending permission request delays background handover until it is answered', { profile: 'plan' }, async (r) => {
    await r.agent.post({ id: 'a', origin: person, text: 'background-allow 1500', files: [] });
    const asked = await request(r);
    await until(() => r.texts().includes('started'), 'the start');
    await r.agent.post({ id: 'b', origin: person, text: 'reply AFTER_ALLOW', files: [] });
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(r.texts().includes('AFTER_ALLOW'), false);
    assert.equal(r.agent.record.requests.length, 1);
    await r.agent.answer(asked.id, { type: 'choice', choice: 'allow' });
    await until(() => r.texts().includes('AFTER_ALLOW'), 'the answer after permission');
    assert.equal(r.state('a'), 'done');
    assert.equal(r.texts().includes('finished'), false);
    await until(() => r.state('b') === 'done' && !r.agent.record.outbox.length, 'background work to finish');
    assert.deepEqual(r.texts(), ['started', 'AFTER_ALLOW', 'finished']);
  });

  test('a message already waiting when the agent pauses for background work is handed over at once', {}, async (r) => {
    await r.agent.post({ id: 'a', origin: person, text: 'background-busy 200 1200', files: [] });
    await until(() => r.shown.some((d) => d.type === 'tool'), 'the tool');
    await r.agent.post({ id: 'b', origin: person, text: 'reply EARLY', files: [] });
    await until(() => r.texts().includes('EARLY'), 'the early answer');
    assert.equal(r.state('a'), 'done');
    assert.equal(r.texts().includes('finished'), false);
    await until(() => r.state('b') === 'done' && r.texts().includes('finished'), 'background work to finish');
    assert.deepEqual(r.texts(), ['started', 'EARLY', 'finished']);
  });

  test('a slash command waits for background work to end, and nothing overtakes it', {}, async (r) => {
    await r.agent.post({ id: 'a', origin: person, text: 'background 500', files: [] });
    await until(() => r.texts().includes('started'), 'the start');
    await r.agent.post({ id: 'c', origin: person, text: '/compact', files: [] });
    await r.agent.post({ id: 'd', origin: person, text: 'reply AFTER', files: [] });
    await until(() => r.state('d') === 'done' && !r.agent.record.outbox.length, 'the end');
    assert.deepEqual(r.texts(), ['started', 'finished', 'ok', 'AFTER']);
  });

  test('a message handed over from the held queue is recorded as taken for crash lookup', {}, async (r) => {
    await r.agent.post({ id: 'a', origin: person, text: 'background 60000', files: [] });
    await until(() => r.texts().includes('started'), 'the start');
    await r.agent.post({ id: 'b', origin: person, text: 'think', files: [] });
    await until(() => r.shown.some((d) => d.type === 'turn-start' && d.turn === 'b'), 'the handover');
    await killCli(r.agent);
    await until(() => r.agent.status === 'stopped', 'the crash');
    assert.equal(r.state('b'), 'unknown');
  });

  test('a refused prompt failed; it is not sent again', {}, async (r) => {
    await r.agent.post({ id: 'f', origin: person, text: 'fail', files: [] });
    await until(() => r.state('f') === 'failed', 'the failure');
    assert.deepEqual(r.agent.record.inputs[0]!.state, { type: 'failed', reason: 'not signed in' });
  });

  /** Run `script` whenever Agy is about to call the model, before the relay's hook does its work. */
  const beforeHook = (h: Harness, script: string) => {
    const [name, hooks] = Object.entries(JSON.parse(readFileSync(h.hooks!, 'utf8')))[0] as [string, any];
    hooks.PreInvocation[0].command = hooks.PreInvocation[0].command.replace('|| exec', `|| { ${script}; } || exec`);
    writeFileSync(h.hooks!, JSON.stringify({ [name]: hooks }));
  };

  test('a message whose hand-over is cut off by an interrupt begins the next turn', {}, async (r, _, h) => {
    await r.agent.post({ id: 'a', origin: person, text: 'sleep 300 A', files: [] });
    await until(() => r.agent.record.run?.turn, 'the turn');
    // The hook has taken the message, but Agy does not get to hear of it in time.
    beforeHook(h, `cat > /dev/null; mv "$RELAY_RUN_DIR/offer.json" "$RELAY_RUN_DIR/gone"; sleep 2`);
    await r.agent.post({ id: 'b', origin: person, text: 'reply B', files: [] });
    await until(() => existsSync(join(r.agent.ref!.dir, 'gone')), 'the hook');
    await r.agent.interrupt();
    await until(() => r.state('b') === 'done' && r.texts().includes('B'), 'the next turn');
    assert.equal(r.state('a'), 'interrupted');
  });

  test('a message that the hook took just before a crash is in doubt; one that was only offered is not', {}, async (r) => {
    for (const [id, taken] of [['x', true], ['y', false]] as const) {
      await r.agent.post({ id: `${id}0`, origin: person, text: 'sleep 60000 A', files: [] });
      await until(() => r.shown.some((d) => d.type === 'input' && d.id === `${id}0` && d.state.type === 'read'), 'the turn');
      await r.agent.post({ id, origin: person, text: `reply ${id}`, files: [] });
      const { dir } = r.agent.ref!;
      await until(() => existsSync(join(dir, 'offer.json')), 'the offer');
      if (taken) append(join(dir, 'events.jsonl'), { type: 'taken', id, at: 1 });
      await killCli(r.agent);
      await until(() => r.agent.status === 'stopped', 'the crash');
      assert.equal(r.state(id), taken ? 'unknown' : 'queued');
      if (taken) await r.agent.resolve(id, 'drop');
      await r.agent.start();
    }
    await until(() => r.state('y') === 'done', 'the message that was kept');
  });

  test('a slash command waits for a turn of its own, and nothing overtakes it', {}, async (r) => {
    for (const [id, text] of [['a', 'sleep 300 A'], ['b', 'reply B'], ['c', '/compact'], ['d', 'reply D']] as const) {
      await r.agent.post({ id, origin: person, text, files: [] });
      if (id === 'a') await until(() => r.agent.record.run?.turn, 'the turn');
    }
    await until(() => r.state('d') === 'done' && !r.agent.record.outbox.length, 'the end');
    const turns = r.shown.flatMap((d) => (d.type === 'input' && d.state.type === 'read' ? [`${d.id} in ${d.state.turn}`] : []));
    assert.deepEqual(turns, ['a in a', 'b in a', 'c in c', 'd in c']);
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
    const { text: answer, session: copy } = await h.backend.ask({ ...copied, session, cwd: '/' }, 'history');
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

  test('/ask: the copy knows what the original knows and has its permissions', {}, async (r, say, h) => {
    await say('reply A');
    const spec = { ...copied, session: r.agent.record.session!, cwd: '/' };
    const { instructions, mode, flags } = JSON.parse((await h.backend.ask(spec, 'settings')).text);
    assert.deepEqual({ instructions, mode, flags }, { instructions: 'You are "tester".\nYou are a copy.', mode: 'default', flags: ['--dangerously-skip-permissions'] });
    const plan = JSON.parse((await h.backend.ask({ ...spec, profile: 'plan' }, 'settings')).text);
    assert.deepEqual({ mode: plan.mode, flags: plan.flags }, { mode: 'plan', flags: [] });

    // UserFacing artifacts count as an answer when no chat text was streamed.
    assert.equal((await h.backend.ask(spec, 'plan-only')).text, '# Artifact answer');

    await assert.rejects(h.backend.ask({ ...spec, signal: AbortSignal.timeout(500) }, 'sleep 60000 A'), /aborted/);

    // Real Agy ends the turn without a word when a permission request is denied.
    await assert.rejects(h.backend.ask({ ...spec, profile: 'plan' }, 'deny-abort'), /denied: run_command; stopReason: end_turn/);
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

  it('reports subagents, but not the agent itself, and records when the root pauses on background work', async () => {
    await using tmp = await temporary();
    await hook(tmp.dir, { hookEventName: 'SessionStart', conversationId: 'main' });
    await hook(tmp.dir, { hookEventName: 'SessionStart', conversationId: 'child' });
    await hook(tmp.dir, { hookEventName: 'Stop', conversationId: 'child', fullyIdle: false });
    assert.equal(takePaused(tmp.dir, 'main'), undefined);
    assert.equal(takePaused(tmp.dir, 'child'), undefined);
    await hook(tmp.dir, { hookEventName: 'Stop', conversationId: 'main', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
    assert.equal(takePaused(tmp.dir, 'main'), undefined);
    await hook(tmp.dir, { hookEventName: 'Stop', conversationId: 'main', fullyIdle: false, terminationReason: 'USER_CANCELED' });
    assert.equal(takePaused(tmp.dir, 'main'), undefined);
    await hook(tmp.dir, { hookEventName: 'Stop', conversationId: 'main', fullyIdle: false, terminationReason: 'NO_TOOL_CALL' });
    assert.equal(typeof takePaused(tmp.dir, 'main'), 'number');
    assert.equal(takePaused(tmp.dir, 'main'), undefined);
    await hook(tmp.dir, { hookEventName: 'Stop', conversationId: 'child', fullyIdle: true });
    assert.deepEqual((await read(join(tmp.dir, 'events.jsonl'))).entries.map((e) => [e.record.id, e.record.state]), [['child', 'started'], ['child', 'ended']]);

    // Waking an idle subagent via send_message reports a fresh started event (SessionStart only fires once).
    const postSend = (Recipient: string, extra: object = {}) =>
      hook(tmp.dir, { hookEventName: 'PostToolUse', conversationId: 'main', toolCall: { name: 'send_message', args: { Recipient } }, ...extra });
    // Failed send_message or messaging a non-subagent peer does not emit started.
    await postSend('child', { error: 'conversation terminated' });
    await postSend('other-peer');
    assert.equal((await read(join(tmp.dir, 'events.jsonl'))).entries.length, 2);
    // Successful send_message to idle child emits started; repeating while already started does not duplicate.
    await postSend('child', { error: '' });
    await postSend('child');
    await hook(tmp.dir, { hookEventName: 'Stop', conversationId: 'child', fullyIdle: true });
    assert.deepEqual(
      (await read(join(tmp.dir, 'events.jsonl'))).entries.map((e) => [e.record.id, e.record.state]),
      [['child', 'started'], ['child', 'ended'], ['child', 'started'], ['child', 'ended']],
    );
  });

  it('hands what is offered over once, and only to the session it is meant for', async () => {
    await using tmp = await temporary();
    offer(tmp.dir, 'main', [{ input: 'a', text: 'one' }, { input: 'b', text: 'two\n"lines"' }]);
    const before = (conversationId: string) => hook(tmp.dir, { hookEventName: 'PreInvocation', conversationId });
    assert.equal(await before('child'), '');
    assert.deepEqual(JSON.parse(await before('main')), { injectSteps: [{ userMessage: 'one' }, { userMessage: 'two\n"lines"' }] });
    assert.equal(await before('main'), '');
    assert.deepEqual((await read(join(tmp.dir, 'events.jsonl'))).entries.map((e) => [e.record.type, e.record.id]), [['taken', 'a'], ['taken', 'b']]);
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

  it('recognises lazy and eager MCP tool calls without prefix collisions', () => {
    const servers = ['relay', 'relay_extra', 'discord-reader'];
    assert.deepEqual(mcpToolOf('call_mcp_tool', { ServerName: 'relay', ToolName: 'send_message', Arguments: { message: 'hi' } }, servers), { server: 'relay', tool: 'send_message', args: { message: 'hi' } });
    assert.deepEqual(mcpToolOf('mcp_relay_send_message', { message: 'hi' }, servers), { server: 'relay', tool: 'send_message', args: { message: 'hi' } });
    assert.deepEqual(mcpToolOf('mcp_relay_extra_ping', {}, servers), { server: 'relay_extra', tool: 'ping', args: {} });
    assert.deepEqual(mcpToolOf('mcp_discord-reader_read_session', { target: 'a' }, servers), { server: 'discord-reader', tool: 'read_session', args: { target: 'a' } });
    assert.equal(mcpToolOf('send_message', { Recipient: 'x' }, servers), undefined);
    assert.deepEqual(stepFrom({ name: 'mcp_relay_send_message', args: { to: 'b', message: 'hello', toolSummary: 'Message b' } }, '/', servers), {
      summary: 'relay.send_message · hello',
      detail: 'hello',
    });
  });

  it('collapses agy models into base families with supported efforts and splits legacy names', () => {
    const models = parseAgyModels([
      'Fetching available models...',
      'gemini-4-neon-xhigh\tGemini Neon (Extra High)',
      'gemini-4-neon-low\tGemini Neon (Low)',
      'gemini-4-neon-high\tGemini Neon (High)',
      'gemini-4-carbon-high\tGemini Carbon (High)',
      'gemini-4-carbon-low\tGemini Carbon (Low)',
      'gemini-pro-orchestrator\tOrchestrator',
    ].join('\n'));
    assert.deepEqual(models, [
      { value: 'gemini-4-neon', label: 'Gemini Neon — gemini-4-neon', efforts: ['low', 'high', 'xhigh'] },
      { value: 'gemini-4-carbon', label: 'Gemini Carbon — gemini-4-carbon', efforts: ['low', 'high'] },
      { value: 'gemini-pro-orchestrator', label: 'Orchestrator — gemini-pro-orchestrator' },
    ]);
    assert.deepEqual(splitAgyModel('gemini-4-neon-xhigh', undefined), { model: 'gemini-4-neon', effort: 'xhigh' });
    assert.deepEqual(splitAgyModel('gemini-4-neon-xhigh', 'low'), { model: 'gemini-4-neon', effort: 'low' });
    assert.deepEqual(splitAgyModel('gemini-4-neon', 'high'), { model: 'gemini-4-neon', effort: 'high' });
    assert.deepEqual(splitAgyModel('gemini-pro-orchestrator', undefined), { model: 'gemini-pro-orchestrator' });
    assert.deepEqual(splitAgyModel(undefined, 'medium'), { effort: 'medium' });
  });

  it('maps Agy context ceilings to model auto-compact defaults and honors AGY_CLI_AUTO_COMPACT_OVERRIDE', () => {
    const raw = 1_048_576;
    assert.equal(autoCompactLimit('gemini-4-neon', raw, ''), 512_000);
    assert.equal(autoCompactLimit('gemini-4-neon-xhigh', raw, ''), 512_000);
    assert.equal(autoCompactLimit('gemini-helium', raw, ''), 512_000);
    assert.equal(autoCompactLimit('gemini-4-carbon', raw, ''), 512_000);
    assert.equal(autoCompactLimit('gemini-pro-orchestrator', raw, ''), 512_000);
    assert.equal(autoCompactLimit('gemini-3.8-flash', raw, ''), 128_000);
    assert.equal(autoCompactLimit('gemini-3.1-pro-high', raw, ''), 128_000);
    assert.equal(autoCompactLimit('future-model', raw, ''), raw);
    assert.equal(autoCompactLimit(undefined, raw, ''), raw);
    assert.equal(autoCompactLimit('gemini-4-neon', 1000, ''), 1000);
    assert.equal(autoCompactLimit('gemini-4-neon', raw, '700000'), 700_000);
    assert.equal(autoCompactLimit('gemini-4-neon', raw, '800K'), 800_000);
    assert.equal(autoCompactLimit('gemini-4-neon', raw, '0.6M'), 600_000);
    assert.equal(autoCompactLimit('gemini-4-neon', raw, '80%'), Math.round(raw * 0.8));
    // Out-of-range or malformed overrides fall back to the model default.
    assert.equal(autoCompactLimit('gemini-4-neon', raw, '2M'), 512_000);
    assert.equal(autoCompactLimit('gemini-4-neon', raw, 'bogus'), 512_000);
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
    const { Stop, PreInvocation, PostToolUse } = hooks['discord-relay-agents'];
    assert.equal(PostToolUse[0].matcher, 'send_message');
    for (const [{ command }] of [Stop, PreInvocation, PostToolUse[0].hooks]) {
      execFileSync('/bin/sh', ['-c', command], { env: { PATH: '/nowhere' }, input: '', stdio: ['pipe', 'pipe', 'pipe'] });
    }
    // Nor does it start node for an agent to whom nothing is offered.
    execFileSync('/bin/sh', ['-c', PreInvocation[0].command], { env: { PATH: '/nowhere', RELAY_RUN_DIR: tmp.dir }, input: '', stdio: ['pipe', 'pipe', 'pipe'] });
  });
});
