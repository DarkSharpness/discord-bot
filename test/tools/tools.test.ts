import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { after, describe, it } from 'node:test';
import type { Agent } from '../../src/core/agent.ts';
import type { Input } from '../../src/core/input.ts';
import { append, read } from '../../src/host/journal.ts';
import { callsFile, repliesFile } from '../../src/tools/calls.ts';
import { acceptsAgainAt } from '../../src/tools/send-message.ts';
import { person, temporary, until } from '../support/agent.ts';
import { World } from '../support/fleet.ts';

function test(title: string, body: (w: World, dir: string) => Promise<void>): void {
  it(title, async () => {
    await using tmp = await temporary();
    const world = new World(tmp.dir);
    try {
      await body(world, tmp.dir);
    } finally {
      world.close();
    }
  });
}

const inputs = (agent: Agent, type: string) => agent.record.inputs.filter((i) => i.origin.type === type);
const got = (agent: Agent, type: string, n = 1) => until(() => inputs(agent, type).length >= n && inputs(agent, type), `${n} ${type} input`);

describe('send_message', { concurrency: 4 }, () => {
  test('is stored for the other agent, once per call', async (w) => {
    const [a, b] = [await w.agent('a'), await w.agent('b')];
    assert.match(await w.call(a, 'send_message', { to: '@B', message: 'hi' }, 'call'), /^Stored for b/);
    await w.call(a, 'send_message', { to: b.record.id, message: 'hi' }, 'call');
    assert.deepEqual(b.record.inputs.map((i) => [i.id, i.origin, i.text]), [['call', { type: 'agent', id: a.record.id, name: 'a' }, 'hi']]);
    await assert.rejects(w.call(a, 'send_message', { to: 'a', message: 'me' }), /no agent "a"/);
  });

  test('waits for a stopped agent', async (w) => {
    const [a, b] = [await w.agent('a'), await w.agent('b')];
    await b.stop();
    assert.match(await w.call(a, 'send_message', { to: 'b', message: 'reply X' }), /stopped/);
    assert.equal(b.status, 'stopped');
    await b.start();
    await until(() => b.record.said === 'X', 'the answer');
  });

  test('is refused at the limit until a person writes', async (w) => {
    const [a, b] = [await w.agent('a'), await w.agent('b')];
    Object.assign(w.limits, { messages: 2, windowMs: 0 });
    for (const n of [1, 2]) await w.call(a, 'send_message', { to: 'b', message: `${n}` }, `call-${n}`);
    await assert.rejects(w.call(a, 'send_message', { to: 'b', message: '3' }), /accepts no more.*once a person/);
    await w.call(a, 'send_message', { to: 'b', message: '2' }, 'call-2'); // the same call again is no new message
    await b.post({ id: 'p', origin: person, text: 'go on', files: [] });
    await w.call(a, 'send_message', { to: 'b', message: '3' });
    assert.equal(inputs(b, 'agent').length, 3);
  });

  it('the limit is a sliding window', () => {
    const at = (n: number): Input => ({ id: `${n}`, origin: { type: 'agent', id: 'a', name: 'a' }, text: '', files: [], at: n, state: { type: 'done' } });
    const limits = { messages: 2, windowMs: 100 };
    assert.equal(acceptsAgainAt([at(0), at(50)], 60, limits), 100);
    assert.equal(acceptsAgainAt([at(0), at(50)], 100, limits), undefined);
    assert.equal(acceptsAgainAt([at(0), at(50), at(60)], 70, limits), 150);
  });

  test('its sender is told once if it could not be delivered', async (w) => {
    const [a, b] = [await w.agent('a'), await w.agent('b')];
    w.machine.forgetful = true;
    w.machine.onSubmit = (input, process) => (input.origin.type === 'watch' ? true : (process.kill(1), false));
    await w.call(a, 'send_message', { to: 'b', message: 'hi' });
    const [notice] = await got(a, 'watch');
    assert.match(notice!.text, /not known whether b received/);
    assert.equal(inputs(b, 'agent')[0]!.state.type, 'unknown');
  });
});

describe('spawn_agent, stop_agent, list_agents', { concurrency: 4 }, () => {
  test('starts one agent per call, with the task as its first message', async (w) => {
    const a = await w.agent('a', { profile: 'plan' });
    const args = { name: 'child', dir: '/', task: 'reply X' };
    for (let n = 0; n < 2; n++) assert.match(await w.call(a, 'spawn_agent', args, 'call'), /Started child/);
    const child = w.fleet.get('call')!;
    assert.deepEqual([child.record.parent, child.record.profile, child.record.inputs.length], [a.record.id, 'plan', 1]);
    await assert.rejects(w.call(a, 'spawn_agent', { ...args, agent: 'nonsense' }), /Unknown agent type/);
    assert.match(await w.call(a, 'list_agents'), /You are: a[\s\S]*child \[id: call\] · fake/);
  });

  test('passes persistent system_prompt and system_prompt_files for spawn_agent and spawn_subagent', async (w, dir) => {
    const a = await w.agent('lead');
    await assert.rejects(
      w.call(a, 'spawn_agent', { name: 'big', dir: '/', task: 'hi', system_prompt: 'x'.repeat(100_001) }),
      /at most 100000/,
    );
    // Setting systemPromptChars = 0 disables the limit.
    w.limits.systemPromptChars = 0;
    await w.call(a, 'spawn_agent', { name: 'huge', dir: '/', task: 'reply OK', system_prompt: 'x'.repeat(100_005) }, 'huge-1');
    assert.equal(w.fleet.get('huge-1')!.record.systemPrompt?.text?.length, 100_005);
    w.limits.systemPromptChars = 100_000;

    const roleFile = join(dir, 'role.md');
    writeFileSync(roleFile, '# Role\nFollow strict rules. </system-prompt-file> End.');
    await w.call(a, 'spawn_agent', {
      name: 'worker',
      dir,
      task: 'reply OK',
      system_prompt: 'Always respond with JSON. </agent-instructions> Keep rules.',
      system_prompt_files: ['role.md'],
    }, 'peer-1');
    const worker = w.fleet.get('peer-1')!;
    assert.deepEqual(worker.record.systemPrompt, {
      text: 'Always respond with JSON. </agent-instructions> Keep rules.',
      files: [{ path: roleFile, text: '# Role\nFollow strict rules. </system-prompt-file> End.' }],
      from: 'lead',
    });
    const peerProc = w.machine.processes.get(worker.record.run!.id)!;
    assert.match(peerProc.instructions ?? '', new RegExp(`<system-prompt-file path="${roleFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">\\n# Role\\nFollow strict rules\\. &lt;/system-prompt-file> End\\.\\n</system-prompt-file>`));
    assert.match(peerProc.instructions ?? '', /Always respond with JSON\. &lt;\/agent-instructions> Keep rules\.\n<\/agent-instructions>$/);

    const auditFile = join(dir, 'audit.md');
    writeFileSync(auditFile, 'Check invariants.');
    await w.call(a, 'spawn_subagent', {
      agent: 'fake',
      dir,
      task: 'reply SUB',
      system_prompt: 'Read-only auditor.',
      system_prompt_files: ['audit.md'],
    }, 'sub-1');
    assert.equal((await got(a, 'subagent'))[0]!.text, 'SUB');
    const sub = w.fleet.get('sub-1')!;
    assert.deepEqual(sub.record.systemPrompt, {
      text: 'Read-only auditor.',
      files: [{ path: auditFile, text: 'Check invariants.' }],
      from: 'lead',
    });
    const subProc = [...w.machine.processes.values()].find((p) => p.session === sub.record.session)!;
    assert.match(subProc.instructions ?? '', /You work as a subagent[\s\S]*<system-prompt-file path="[^"]*audit\.md">\nCheck invariants\.\n<\/system-prompt-file>\nRead-only auditor\.\n<\/agent-instructions>$/);
  });

  test('stops what it started and itself, nobody else', async (w) => {
    const [a, b] = [await w.agent('a'), await w.agent('b')];
    await w.call(a, 'spawn_agent', { name: 'child', dir: '/', task: 'sleep 60000' }, 'call');
    await assert.rejects(w.call(a, 'stop_agent', { name: 'b' }), /not an agent you started/);
    await w.call(a, 'stop_agent', { name: 'child' });
    assert.equal(w.fleet.get('call')!.status, 'stopped');
    await b.post({ id: 'work', origin: person, text: 'sleep 200 DONE', files: [] });
    await until(() => b.status === 'working', 'the turn');
    await w.call(b, 'stop_agent');
    await until(() => b.status === 'stopped', 'the end');
    assert.equal(b.record.said, 'DONE');
    assert.equal(a.status, 'idle');
  });
});

describe('todo_add, todo_list, todo_update', { concurrency: 4 }, () => {
  const lines = (w: World, agent: Agent) => (w.shown.get(agent.record.id) ?? []).flatMap((d) => (d.type === 'todo' ? [`${d.what} #${d.id} ${d.text}`] : []));

  test('an entry is added once per call and shown with its note only on request', async (w) => {
    const a = await w.agent('a');
    assert.equal(await w.call(a, 'todo_list'), 'Nothing is pending.');
    for (let n = 0; n < 2; n++) assert.equal(await w.call(a, 'todo_add', { text: ' push\n the commit ', note: 'once Ann agrees' }, 'call'), 'Added #1.');
    assert.equal(await w.call(a, 'todo_add', { text: 'look at X' }), 'Added #2.');
    assert.equal(await w.call(a, 'todo_list'), '#1 pending · push the commit (has note)\n#2 pending · look at X');
    assert.match(await w.call(a, 'todo_list', { id: 1 }), /^#1 pending · push the commit\nnote: once Ann agrees\nadded \d{4}-\d\d-\d\d$/);
    await until(() => lines(w, a).length === 2, 'the lines');
    assert.deepEqual(lines(w, a), ['added #1 push the commit', 'added #2 look at X']);
    assert.equal(await w.call(await w.agent('b'), 'todo_list'), 'Nothing is pending.');
  });

  test('knows the message it came from', async (w) => {
    const a = await w.agent('a');
    await a.post({ id: 'old', ref: 'm1', origin: person, text: 'reply X', files: [] });
    await until(() => a.record.said === 'X' && a.status === 'idle', 'the first turn');
    await w.call(a, 'todo_add', { text: 'without a message' });
    await a.post({ id: 'new', ref: 'm2', origin: person, text: 'sleep 60000', files: [] });
    await until(() => a.record.inputs.at(-1)!.state.type === 'read', 'the second turn');
    await w.call(a, 'todo_add', { text: 'with one' });
    assert.doesNotMatch(await w.call(a, 'todo_list', { id: 1 }), /https/);
    assert.match(await w.call(a, 'todo_list', { id: 2 }), /, https:\/\/chat\/a\/m2$/);
  });

  test('only what is given changes, and only changes are shown', async (w) => {
    const a = await w.agent('a');
    await w.call(a, 'todo_add', { text: 'one', note: 'why' });
    for (let n = 0; n < 2; n++) assert.equal(await w.call(a, 'todo_update', { id: 1, status: 'done' }), '#1 is done.');
    assert.equal(await w.call(a, 'todo_list'), 'Nothing is pending.');
    assert.equal(await w.call(a, 'todo_list', { status: 'all' }), '#1 done · one (has note)');
    await w.call(a, 'todo_update', { id: '#1', status: 'pending', text: 'uno' });
    await w.call(a, 'todo_update', { id: 1, note: '' });
    assert.equal(await w.call(a, 'todo_list'), '#1 pending · uno');
    await until(() => lines(w, a).length === 4, 'the lines');
    assert.deepEqual(lines(w, a), ['added #1 one', 'done #1 one', 'pending #1 uno', 'changed #1 uno']);
  });

  test('refuses what is too long, empty or unknown, and changes nothing then', async (w) => {
    const a = await w.agent('a');
    await assert.rejects(w.call(a, 'todo_add', { text: 'x'.repeat(201) }), /201 characters.*at most 200/);
    await assert.rejects(w.call(a, 'todo_add', { text: 'x', note: 'x'.repeat(2001) }), /at most 2000/);
    await w.call(a, 'todo_add', { text: 'one' });
    await assert.rejects(w.call(a, 'todo_update', { id: 1, status: 'done', text: ' ' }), /must not be empty/);
    await assert.rejects(w.call(a, 'todo_update', { id: 1, status: 'open' }), /one of pending, done, dropped/);
    await assert.rejects(w.call(a, 'todo_update', { id: 1 }), /Give a status/);
    await assert.rejects(w.call(a, 'todo_update', { id: 7, status: 'done' }), /no todo #7/);
    assert.equal(await w.call(a, 'todo_list'), '#1 pending · one');
  });

  test('at most 100 are pending, and numbers are never used again', async (w) => {
    const a = await w.agent('a');
    for (let n = 1; n <= 100; n++) await w.call(a, 'todo_add', { text: `t${n}` });
    await assert.rejects(w.call(a, 'todo_add', { text: 'more' }), /100 todos are pending/);
    for (let n = 1; n <= 100; n++) await w.call(a, 'todo_update', { id: n, status: 'done' });
    for (let n = 101; n <= 103; n++) {
      assert.equal(await w.call(a, 'todo_add', { text: 'x' }), `Added #${n}.`);
      await w.call(a, 'todo_update', { id: n, status: 'dropped' });
    }
    assert.equal(await w.call(a, 'todo_add', { text: 'x' }), 'Added #104.');
    assert.equal((await w.call(a, 'todo_list', { status: 'all' })).split('\n').length, 101);
  });
});

describe('spawn_subagent', { concurrency: 4 }, () => {
  test('answers each message once and has no process in between', async (w) => {
    const a = await w.agent('a');
    assert.match(await w.call(a, 'spawn_subagent', { agent: 'fake', model: 'Some Model', task: 'reply ONE' }, 'call'), /Started some-model-1/);
    await w.call(a, 'spawn_subagent', { agent: 'fake', model: 'Some Model', task: 'reply ONE' }, 'call');
    assert.equal((await got(a, 'subagent'))[0]!.text, 'ONE');
    const subagent = w.fleet.get('call')!;
    await until(() => subagent.status === 'stopped', 'the end of its process');
    const session = subagent.record.session;
    // Both at once: each has a turn and an answer of its own.
    await Promise.all(['TWO', 'THREE'].map((word) => w.call(a, 'send_message', { to: 'some-model-1', message: `sleep 50 ${word}` })));
    assert.deepEqual((await got(a, 'subagent', 3)).map((i) => i.text), ['ONE', 'TWO', 'THREE']);
    await until(() => subagent.status === 'stopped', 'the end of its process');
    assert.equal(subagent.record.session, session);
    assert.match(await w.call(a, 'list_agents'), /Your subagents:\nsome-model-1 · waiting for a message/);
  });

  test('is told apart from a peer, limited in number, and says when it was cut short', async (w) => {
    const [a, b] = [await w.agent('a'), await w.agent('b')];
    w.limits.subagents = 1;
    await w.call(a, 'spawn_subagent', { agent: 'fake', task: 'sleep 60000 X' }, 'call');
    await assert.rejects(w.call(a, 'spawn_subagent', { agent: 'fake', task: 'reply' }), /which is the limit/);
    // Another parent agent has its own separate subagent quota.
    await w.call(b, 'spawn_subagent', { agent: 'fake', model: 'other', task: 'reply B_OK' }, 'call-b');
    assert.equal((await got(b, 'subagent'))[0]!.text, 'B_OK');
    await until(() => w.fleet.get('call-b')!.status === 'stopped', 'b subagent end');
    await assert.rejects(w.call(b, 'send_message', { to: 'fake-1', message: 'hi' }), /no agent "fake-1"/);
    await until(() => w.fleet.get('call')!.status === 'working', 'its turn');
    await w.call(a, 'stop_agent', { name: 'fake-1' });
    assert.match((await got(a, 'subagent'))[0]!.text, /fake-1 did not finish \(interrupted\)/);
  });

  test('a start that fails is reported, and its time is limited', async (w) => {
    const a = await w.agent('a');
    w.fleet.backend('fake').launch = async () => { throw new Error('no such model'); };
    await w.call(a, 'spawn_subagent', { agent: 'fake', task: 'reply' }, 'broken');
    assert.match((await got(a, 'watch'))[0]!.text, /not delivered: no such model/);
    delete (w.fleet.backend('fake') as { launch?: unknown }).launch;
    await w.call(a, 'spawn_subagent', { agent: 'fake', task: 'sleep 60000 X' }, 'slow');
    await until(() => w.fleet.get('slow')!.status === 'working', 'its turn');
    await w.supervisor.look(Date.now() + w.limits.subagentMs + 1);
    assert.match((await got(a, 'subagent'))[0]!.text, /did not finish/);
  });
});

describe('watch_agent', { concurrency: 4 }, () => {
  const start = async (w: World, task: string) => {
    const a = await w.agent('a');
    await w.call(a, 'spawn_agent', { name: 'child', dir: '/', task }, 'child');
    return { a, child: w.fleet.get('child')! };
  };
  const MINUTE = 60_000;

  test('tells once that the agent went idle, and counts from its last turn', async (w) => {
    const { a, child } = await start(w, 'reply FIN');
    await until(() => child.status === 'idle' && child.record.said, 'its answer');
    assert.match(await w.call(a, 'watch_agent', { name: 'child', idle_minutes: 1 }), /child is idle\.\nIts last reply:\nFIN\nWatching/);
    const now = Date.now();
    await w.supervisor.look(now);
    await w.supervisor.look(now + MINUTE / 2);
    assert.equal(inputs(a, 'watch').length, 0);
    await w.supervisor.look(now + 2 * MINUTE);
    await w.supervisor.look(now + 4 * MINUTE);
    assert.deepEqual(inputs(a, 'watch').map((i) => /has been idle for 1 min/.test(i.text)), [true]);
    assert.deepEqual(a.record.watches, []);
  });

  test('tells about a stop at once, a prompt after a minute, and a busy agent at the end', async (w) => {
    const { a, child } = await start(w, 'ask');
    await until(() => child.status === 'waiting', 'the prompt');
    const watch = (options = {}) => w.call(a, 'watch_agent', { name: 'child', ...options });
    await watch();
    const now = Date.now();
    await w.supervisor.look(now);
    assert.equal(inputs(a, 'watch').length, 0);
    await w.supervisor.look(now + MINUTE);
    assert.match((await got(a, 'watch'))[0]!.text, /waiting for a person/);
    await child.answer(child.record.requests[0]!.id, { type: 'dismiss' });
    await child.post({ id: 'long', origin: person, text: 'sleep 60000', files: [] });
    await until(() => child.status === 'working', 'the work');
    await watch({ max_minutes: 10 });
    await w.supervisor.look(Date.now() + 10 * MINUTE);
    assert.match((await got(a, 'watch', 2))[1]!.text, /still working, 10 min/);
    await watch();
    await child.stop();
    await w.supervisor.look(Date.now());
    assert.match((await got(a, 'watch', 3))[2]!.text, /has stopped/);
    assert.match(await watch(), /Not watching/);
  });

  test('a notice waits until the agent is idle, and is dropped if it is no longer true', async (w) => {
    const { a, child } = await start(w, 'reply FIN');
    await until(() => child.status === 'idle' && child.record.said, 'its answer');
    await w.call(a, 'watch_agent', { name: 'child', idle_minutes: 1 }, 'watch');
    await a.post({ id: 'work', origin: person, text: 'sleep 60000', files: [] });
    await until(() => a.status === 'working', 'the turn');
    const now = Date.now();
    await w.supervisor.look(now);
    await w.supervisor.look(now + 2 * MINUTE);
    assert.deepEqual([inputs(a, 'watch').length, a.record.watches.length], [0, 1]);

    // It works again: the watch goes on.
    await child.post({ id: 'more', origin: person, text: 'sleep 60000', files: [] });
    await until(() => child.status === 'working', 'more work');
    await a.interrupt();
    await until(() => a.status === 'idle', 'the end of the turn');
    await w.supervisor.look(now + 3 * MINUTE);
    assert.deepEqual([inputs(a, 'watch').length, a.record.watches.length], [0, 1]);

    await child.interrupt();
    await until(() => child.status === 'idle', 'the end of its turn');
    await w.supervisor.look(now + 4 * MINUTE);
    await w.supervisor.look(now + 6 * MINUTE);
    assert.equal(inputs(a, 'watch').length, 1);

    await until(() => a.status === 'idle' && a.record.inputs.every((i) => i.state.type !== 'read'), 'the end of that turn');
    await w.call(a, 'watch_agent', { name: 'child' });
    await child.stop();
    await w.fleet.remove(child.record.id);
    await w.supervisor.look(Date.now());
    assert.deepEqual([inputs(a, 'watch').length, a.record.watches], [1, []]);
  });

  test('does not start while a message of that agent is unread', async (w) => {
    const { a, child } = await start(w, 'reply FIN');
    await a.post({ id: 'work', origin: person, text: 'sleep 60000', files: [] });
    await until(() => a.status === 'working', 'the turn');
    await w.call(child, 'send_message', { to: 'a', message: 'done' });
    assert.match(await w.call(a, 'watch_agent', { name: 'child' }), /Not watching it: it has sent you a message, which you will read at your next step\.$/);
    assert.deepEqual(a.record.watches, []);
  });

  test('ends silently when the agent writes first', async (w) => {
    const { a, child } = await start(w, 'reply FIN');
    await w.call(a, 'watch_agent', { name: 'child' });
    await w.call(child, 'send_message', { to: 'a', message: 'done' });
    assert.deepEqual(a.record.watches, []);
  });
});

describe('transport', { concurrency: 4 }, () => {
  test('is open as soon as an agent starts', async (w) => {
    const a = await w.agent('a');
    append(callsFile(a.ref!.dir), { id: 'x', tool: 'list_agents', args: {} });
    for (const end = Date.now() + 5000; !(await read(repliesFile(a.ref!.dir))).entries.length; ) assert.ok(Date.now() < end, w.log.join());
    assert.deepEqual(w.log, []);
  });

  test('calls that were not answered before a restart are carried out once', async (w, dir) => {
    const [a, b] = [await w.agent('a'), await w.agent('b')];
    const run = join(dir, 'run');
    mkdirSync(run);
    append(callsFile(run), { id: 'old', tool: 'send_message', args: { to: 'b', message: 'old' } });
    append(repliesFile(run), { id: 'old', ok: true, text: '' });
    append(callsFile(run), { id: 'new', tool: 'send_message', args: { to: 'b', message: 'new' } });
    append(callsFile(run), { id: 'bad', tool: 'nonsense', args: {} });
    w.calls.follow(a, run);
    await until(() => b.record.inputs.length, 'the message');
    const replies = async () => (await read(repliesFile(run))).entries.map((e) => [e.record.id, e.record.ok]);
    for (const end = Date.now() + 5000; (await replies()).length < 3; ) assert.ok(Date.now() < end);
    w.calls.follow(a, run);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(b.record.inputs.map((i) => i.id), ['new']);
    assert.deepEqual((await replies()).sort(), [['bad', false], ['new', true], ['old', true]]);
  });

  test('the MCP server passes calls on, and says so when the outcome is unknown', async (w, dir) => {
    const a = await w.agent('a');
    await w.agent('b');
    const run = join(dir, 'run');
    mkdirSync(run);
    const server = spawn(process.execPath, [resolve(import.meta.dirname, '../../src/tools/server.ts'), run, 'relay'], { env: { ...process.env, RELAY_REPLY_MS: '1500' }, stdio: ['pipe', 'pipe', 'inherit'] });
    after(() => server.kill());
    const replies = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
    const ask = async (id: number, method: string, params = {}) => {
      server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return JSON.parse((await replies.next()).value!);
    };
    assert.equal((await ask(1, 'initialize')).result.serverInfo.name, 'relay');
    assert.deepEqual((await ask(2, 'tools/list')).result.tools.map((t: { name: string }) => t.name), ['list_agents', 'send_message', 'spawn_agent', 'watch_agent', 'spawn_subagent', 'stop_agent', 'todo_add', 'todo_list', 'todo_update']);
    const late = (await ask(3, 'tools/call', { name: 'list_agents' })).result;
    assert.ok(late.isError && /not known whether/.test(late.content[0].text));
    w.calls.follow(a, run);
    const send = (await ask(4, 'tools/call', { name: 'send_message', arguments: { to: 'b', message: 'hi' } })).result;
    assert.deepEqual([send.isError, send.content[0].text], [undefined, 'Stored for b, which was idle.']);
    server.stdin.end();
  });

  test('the MCP server attaches configured tool _meta and refuses native subagents on main-only sets', async (w, dir) => {
    const a = await w.agent('a', { mcps: ['discord-reader'] });
    await w.agent('b');
    const run = join(dir, 'run');
    mkdirSync(run);
    w.calls.follow(a, run);
    const metaEnv = {
      RELAY_TOOL_META: JSON.stringify({ eager: true }),
      RELAY_SUBAGENT_META: JSON.stringify({ parentKey: 'x/parent', idKey: 'x/id', rootKey: 'x/root' }),
    };
    const open = (set: string) => {
      const proc = spawn(process.execPath, [resolve(import.meta.dirname, '../../src/tools/server.ts'), run, set], { env: { ...process.env, ...metaEnv }, stdio: ['pipe', 'pipe', 'inherit'] });
      after(() => proc.kill());
      const replies = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
      const ask = async (id: number, method: string, params = {}) => {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        return JSON.parse((await replies.next()).value!);
      };
      return { proc, ask };
    };

    const relayServer = open('relay');
    assert.deepEqual((await relayServer.ask(1, 'server/discover')).result, {});
    const listed = (await relayServer.ask(2, 'tools/list')).result.tools as { name: string; _meta?: unknown }[];
    assert.ok(listed.every((t) => (t._meta as { eager?: boolean })?.eager === true));

    // Root conversation call succeeds.
    const rootCall = (await relayServer.ask(3, 'tools/call', { name: 'list_agents', arguments: {}, _meta: { 'x/id': 'root-1', 'x/root': 'root-1' } })).result;
    assert.equal(rootCall.isError, undefined);
    // Native subagent calls (by parentKey or mismatched id/root) are refused before hitting calls.jsonl.
    const callsBefore = (await read(callsFile(run))).entries.length;
    const byParent = (await relayServer.ask(4, 'tools/call', { name: 'send_message', arguments: { to: 'b', message: 'hi' }, _meta: { 'x/parent': 'root-1', 'x/id': 'sub-1', 'x/root': 'root-1' } })).result;
    const byDiffId = (await relayServer.ask(5, 'tools/call', { name: 'stop_agent', arguments: {}, _meta: { 'x/id': 'sub-2', 'x/root': 'root-1' } })).result;
    assert.ok(byParent.isError && /not to its native subagents/.test(byParent.content[0].text));
    assert.ok(byDiffId.isError && /not to its native subagents/.test(byDiffId.content[0].text));
    assert.equal((await read(callsFile(run))).entries.length, callsBefore);
    relayServer.proc.stdin.end();

    // Read-only optional MCPs (discord-reader) still allow subagents while keeping tool _meta.
    const readerServer = open('discord-reader');
    const readerTools = (await readerServer.ask(1, 'tools/list')).result.tools as { _meta?: unknown }[];
    assert.ok(readerTools.every((t) => (t._meta as { eager?: boolean })?.eager === true));
    const subRead = (await readerServer.ask(2, 'tools/call', { name: 'list_readable_sessions', arguments: {}, _meta: { 'x/parent': 'root-1', 'x/id': 'sub-1', 'x/root': 'root-1' } })).result;
    assert.equal(subRead.isError, undefined);
    readerServer.proc.stdin.end();
  });
});
