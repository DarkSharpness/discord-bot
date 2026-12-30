import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { after, describe, it } from 'node:test';
import type { Agent } from '../../src/core/agent.ts';
import type { Input } from '../../src/core/input.ts';
import { newRecord } from '../../src/core/record.ts';
import { append, read } from '../../src/host/journal.ts';
import { callsFile, repliesFile } from '../../src/tools/calls.ts';
import { briefing } from '../../src/tools/instructions.ts';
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
    assert.match(subProc.instructions ?? '', /You are the subagent "sub:fake-1", working for the parent agent "lead"[\s\S]*relay\.list_agents, relay\.send_message[\s\S]*never wait or poll for a reply, end your turn\.[\s\S]*Message a sibling only if your parent told you to, or to answer its question\. Keep messages and reports short, with no thanks or acknowledgements\.[\s\S]*<system-prompt-file path="[^"]*audit\.md">\nCheck invariants\.\n<\/system-prompt-file>\nRead-only auditor\.\n<\/agent-instructions>$/);
  });

  test('supports explicit opt-in optional MCP forwarding on spawn_agent and spawn_subagent without default inheritance', async (w) => {
    const plain = await w.agent('plain');
    const lead = await w.agent('lead', { mcps: ['discord-reader', 'extra-mcp'] });

    assert.doesNotMatch(await w.call(plain, 'list_agents'), /mcps:/);
    assert.match(await w.call(lead, 'list_agents'), /You are: lead \[id: [^\]]+\] \(fake · \/ · mcps: discord-reader, extra-mcp\)/);

    // Default: optional MCPs are NOT inherited.
    await w.call(lead, 'spawn_agent', { name: 'peer-default', dir: '/', task: 'reply OK' }, 'p-def');
    await w.call(lead, 'spawn_subagent', { agent: 'fake', name: 'sub-default', task: 'reply OK' }, 's-def');
    assert.deepEqual(w.fleet.get('p-def')!.record.mcps, []);
    assert.deepEqual(w.fleet.get('s-def')!.record.mcps, []);

    // Explicit opt-in: case-insensitive canonical subset, deduped.
    await w.call(lead, 'spawn_agent', { name: 'peer-reader', dir: '/', task: 'reply OK', mcps: ['Discord-Reader', 'discord-reader'] }, 'p-opt');
    await w.call(lead, 'spawn_subagent', { agent: 'fake', name: 'sub-reader', task: 'reply OK', mcps: ['DISCORD-READER'] }, 's-opt');
    assert.deepEqual(w.fleet.get('p-opt')!.record.mcps, ['discord-reader']);
    assert.deepEqual(w.fleet.get('s-opt')!.record.mcps, ['discord-reader']);
    assert.match(await w.call(w.fleet.get('s-opt')!, 'list_agents'), /mcps: discord-reader/);
    await got(lead, 'subagent', 2);
    await until(() => w.fleet.get('s-def')!.status === 'stopped' && w.fleet.get('s-opt')!.status === 'stopped', 'subagents finished');

    // Cannot pass an optional MCP not enabled on the caller's own session.
    await assert.rejects(w.call(plain, 'spawn_agent', { name: 'bad1', dir: '/', task: 'hi', mcps: ['discord-reader'] }), /no optional MCP servers enabled/);
    await assert.rejects(w.call(plain, 'spawn_subagent', { agent: 'fake', task: 'hi', mcps: ['discord-reader'] }), /no optional MCP servers enabled/);
    await assert.rejects(w.call(lead, 'spawn_agent', { name: 'bad2', dir: '/', task: 'hi', mcps: ['unknown-mcp'] }), /Enabled on your session: discord-reader, extra-mcp/);
    await assert.rejects(w.call(lead, 'spawn_subagent', { agent: 'fake', task: 'hi', mcps: ['unknown-mcp'] }), /Enabled on your session: discord-reader, extra-mcp/);
    await assert.rejects(w.call(lead, 'spawn_subagent', { agent: 'fake', task: 'hi', mcps: 'discord-reader' }), /must be an array of strings/);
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

describe('fork', { concurrency: 4 }, () => {
  test('spawn_subagent and spawn_agent start from a copy of the caller, with its settings', async (w, dir) => {
    const systemPrompt = { text: 'Be brief.' };
    const a = await w.agent('a', { model: 'm', effort: 'high', mcps: ['discord-reader'], systemPrompt });
    await until(() => a.record.session, 'the session');
    const { session } = a.record;
    await w.call(a, 'spawn_subagent', { fork: true, name: 'copy', dir, task: 'reply ONE' }, 'sub');
    await w.call(a, 'spawn_subagent', { fork: true, name: 'copy', dir, task: 'reply ONE' }, 'sub');
    await w.call(a, 'spawn_agent', { fork: true, agent: 'fake', model: 'm', name: 'peer', dir: '/', task: 'reply TWO' }, 'peer');
    const [sub, peer] = [w.fleet.get('sub')!, w.fleet.get('peer')!];
    for (const { record } of [sub, peer]) {
      assert.deepEqual([record.backend, record.model, record.effort, record.mcps, record.systemPrompt, record.start], ['fake', 'm', 'high', ['discord-reader'], systemPrompt, { type: 'fork', session }]);
      // The call returns once the copy is made.
      assert.ok(record.session && record.session !== session);
    }
    assert.deepEqual([sub.record.cwd, sub.record.fork, peer.record.fork], [dir, { of: 'a', forTask: true, cwd: dir }, { of: 'a', forTask: true }]);
    assert.deepEqual([w.fleet.subagentsOf(a.record.id).length, (await got(a, 'subagent'))[0]!.text], [1, 'ONE']);
  });

  test('is refused with other settings, or without a conversation', async (w) => {
    const a = await w.agent('a', { model: 'm' });
    await until(() => a.record.session, 'the session');
    for (const other of [{ agent: 'other' }, { model: 'x' }, { effort: 'low' }, { system_prompt: 'x' }, { system_prompt_files: ['x'] }, { mcps: ['x'] }]) {
      for (const [tool, more] of [['spawn_subagent', {}], ['spawn_agent', { name: 'p', dir: '/' }]] as const) {
        await assert.rejects(w.call(a, tool, { fork: true, task: 'reply', ...more, ...other }), new RegExp(`Leave out ${Object.keys(other)[0]},`));
      }
    }
    await assert.rejects(w.call(a, 'spawn_subagent', { task: 'reply' }), /agent is required/);
    await a.update((record) => { delete record.session; });
    await assert.rejects(w.call(a, 'spawn_subagent', { fork: true, task: 'reply' }), /no conversation to fork/);
    assert.equal(w.fleet.all.length, 1);
  });

  it('a forked subagent is told so until it has read something', () => {
    const record = newRecord({ id: 's', name: 'sub:s', backend: 'fake', cwd: '/w', profile: 'trusted', owner: 'a', start: { type: 'fork', session: 'x' }, fork: { of: 'a', forTask: true, cwd: '/w' } });
    const { instructions, note } = briefing(record, 'a');
    assert.equal(note, instructions);
    assert.match(note!, /a fork of the agent "a"[\s\S]*Do only that[\s\S]*directory is \/w[\s\S]*You are the subagent "sub:s", working for the parent agent "a"/);
    record.inputs.push({ id: 'i', origin: { type: 'owner', id: 'a', name: 'a' }, text: '', files: [], at: 0, state: { type: 'done' } });
    assert.deepEqual(briefing(record, 'a'), { instructions });
  });
});

describe('spawn_subagent', { concurrency: 4 }, () => {
  test('answers each message once and has no process in between', async (w) => {
    const a = await w.agent('a');
    assert.match(await w.call(a, 'spawn_subagent', { agent: 'fake', model: 'Some Model', task: 'reply ONE' }, 'call'), /Started sub:some-model-1/);
    await w.call(a, 'spawn_subagent', { agent: 'fake', model: 'Some Model', task: 'reply ONE' }, 'call');
    assert.equal((await got(a, 'subagent'))[0]!.text, 'ONE');
    const subagent = w.fleet.get('call')!;
    await until(() => subagent.status === 'stopped', 'the end of its process');
    const session = subagent.record.session;
    // Both at once: each has a turn and an answer of its own.
    await Promise.all(['TWO', 'THREE'].map((word) => w.call(a, 'send_message', { to: 'sub:some-model-1', message: `sleep 50 ${word}` })));
    assert.deepEqual((await got(a, 'subagent', 3)).map((i) => i.text), ['ONE', 'TWO', 'THREE']);
    await until(() => subagent.status === 'stopped', 'the end of its process');
    assert.equal(subagent.record.session, session);
    assert.match(await w.call(a, 'list_agents'), /Your subagents:\nsub:some-model-1 \[id: call\] · fake · waiting for a message · \//);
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
    await assert.rejects(w.call(b, 'send_message', { to: 'sub:fake-1', message: 'hi' }), /no agent "sub:fake-1"/);
    await until(() => w.fleet.get('call')!.status === 'working', 'its turn');
    await w.call(a, 'stop_agent', { name: 'sub:fake-1' });
    assert.match((await got(a, 'subagent'))[0]!.text, /sub:fake-1 did not finish \(interrupted\)/);
  });

  test('supports explicit sub: names, Plan A collisions, parallel auto-names, and bare-name hints', async (w) => {
    const [a, peerReviewer] = [await w.agent('a'), await w.agent('reviewer')];
    // Explicit name accepts bare or "sub:" prefixed form.
    assert.match(await w.call(a, 'spawn_subagent', { agent: 'fake', name: 'reviewer', task: 'reply R1' }, 'r1'), /Started sub:reviewer/);
    assert.match(await w.call(a, 'spawn_subagent', { agent: 'fake', name: 'sub:fake-1', task: 'reply F1' }, 'f1'), /Started sub:fake-1/);
    assert.equal((await got(a, 'subagent', 2)).length, 2);
    // Plan A: duplicate explicit name (case-insensitive) is rejected with remove hint.
    await assert.rejects(w.call(a, 'spawn_subagent', { agent: 'fake', name: 'Reviewer', task: 'reply' }), /Subagent "sub:reviewer" already exists[\s\S]*remove: true/);
    await assert.rejects(w.call(a, 'spawn_subagent', { agent: 'fake', name: 'sub:reviewer', task: 'reply' }), /Subagent "sub:reviewer" already exists/);
    // Invalid explicit names are rejected.
    for (const bad of ['sub:', 'a:b', 'a/b', '-bad', 'x'.repeat(33)]) {
      await assert.rejects(w.call(a, 'spawn_subagent', { agent: 'fake', name: bad, task: 'reply' }), /1-32 characters/);
    }
    // Auto-naming skips sub:fake-1 and handles parallel spawns without colliding.
    const [p1, p2] = await Promise.all([
      w.call(a, 'spawn_subagent', { agent: 'fake', task: 'reply A1' }, 'p1'),
      w.call(a, 'spawn_subagent', { agent: 'fake', task: 'reply A2' }, 'p2'),
    ]);
    assert.deepEqual([p1, p2].map((s) => s.match(/Started (sub:\S+)\./)![1]).sort(), ['sub:fake-2', 'sub:fake-3']);
    // Bare name "reviewer" still routes to the peer agent, never shadowed by sub:reviewer.
    await w.call(a, 'send_message', { to: 'reviewer', message: 'reply PEER' });
    assert.equal((await got(peerReviewer, 'agent'))[0]!.text, 'reply PEER');
    // When no peer matches bare name, send_message and stop_agent hint at the sub: name.
    await assert.rejects(w.call(a, 'send_message', { to: 'fake-1', message: 'hi' }), /Did you mean your subagent "sub:fake-1"\?/);
    await assert.rejects(w.call(a, 'stop_agent', { name: 'fake-1' }), /Did you mean your subagent "sub:fake-1"\?/);
  });

  test('stop_agent with remove: true discards a subagent and frees its name, and rejects peers/self', async (w) => {
    const a = await w.agent('a');
    await w.call(a, 'spawn_agent', { name: 'child', dir: '/', task: 'sleep 60000' }, 'child');
    await assert.rejects(w.call(a, 'stop_agent', { remove: true }), /only applies to subagents/);
    await assert.rejects(w.call(a, 'stop_agent', { name: 'child', remove: true }), /only applies to subagents/);

    await w.call(a, 'spawn_subagent', { agent: 'fake', name: 'worker', task: 'sleep 60000' }, 's1');
    await until(() => w.fleet.get('s1')!.status === 'working', 'running subagent');
    await w.call(a, 'send_message', { to: 'sub:worker', message: 'reply NEXT' });
    const removed = await w.call(a, 'stop_agent', { name: 'sub:worker', remove: true });
    assert.match(removed, /sub:worker has been stopped and removed\. It had not read its last queued message, which was taken back\. Its name is now free\./);
    assert.equal(w.fleet.get('s1'), undefined);
    assert.equal((w.calls as unknown as { following: Map<string, AbortController> }).following.has('s1'), false);
    assert.doesNotMatch(await w.call(a, 'list_agents'), /sub:worker/);
    // The freed name can now be reused for a fresh subagent.
    assert.match(await w.call(a, 'spawn_subagent', { agent: 'fake', name: 'worker', task: 'reply FRESH' }, 's2'), /Started sub:worker/);
    assert.equal((await got(a, 'subagent', 2)).at(-1)!.text, 'FRESH');
    await until(() => w.fleet.get('s2')!.status === 'stopped', 'fresh subagent end');
    // Removing an already-stopped subagent works cleanly too.
    assert.match(await w.call(a, 'stop_agent', { name: 'sub:worker', remove: true }), /stopped and removed/);
    assert.equal(w.fleet.get('s2'), undefined);
  });

  test('sibling subagents message each other and report to parent explicitly, without forwarding sibling turn text', async (w) => {
    const [a, b] = [await w.agent('lead'), await w.agent('other')];
    await w.call(a, 'spawn_subagent', { agent: 'fake', name: 'coder', task: 'reply C0' }, 's-coder');
    await w.call(a, 'spawn_subagent', { agent: 'fake', name: 'reviewer', task: 'reply R0' }, 's-rev');
    await w.call(b, 'spawn_subagent', { agent: 'fake', name: 'coder', task: 'reply B0' }, 'b-coder');
    assert.equal((await got(a, 'subagent', 2)).length, 2);
    assert.equal((await got(b, 'subagent', 1)).length, 1);
    const [coder, reviewer] = [w.fleet.get('s-coder')!, w.fleet.get('s-rev')!];
    await until(() => coder.status === 'stopped' && reviewer.status === 'stopped', 'both stopped');

    // list_agents for a subagent shows itself, its parent address, and only its own siblings.
    const listed = await w.call(coder, 'list_agents');
    assert.match(listed, /You are: sub:coder \[id: s-coder\]/);
    assert.match(listed, /Parent agent: lead \[id: [^\]]+\] \(address as "parent" or "lead"/);
    assert.match(listed, /Sibling subagents you can message:\nsub:reviewer \[id: s-rev\]/);
    assert.doesNotMatch(listed, /\bother\b|b-coder/);

    // Disallowed targets: self, peers, other parents' subagents.
    await assert.rejects(w.call(coder, 'send_message', { to: 'sub:coder', message: 'hi' }), /to yourself/);
    await assert.rejects(w.call(coder, 'send_message', { to: 'other', message: 'hi' }), /no sibling subagent "other"/);
    await assert.rejects(w.call(coder, 'send_message', { to: 'b-coder', message: 'hi' }), /no sibling subagent "b-coder"/);
    await assert.rejects(w.call(coder, 'send_message', { to: 'reviewer', message: 'hi' }), /Did you mean "sub:reviewer"\?/);

    // Sibling turns that call send_message do not forward plain turn text to the parent; a subagent can both
    // thank a sibling and explicitly send_message(to: "parent" | name | id) in the same turn.
    assert.match(await w.call(coder, 'send_message', { to: 'sub:reviewer', message: 'sleep 80 REVIEW_INTERNAL' }), /sub:reviewer has your message/);
    await until(() => reviewer.status === 'working', 'reviewer working on sibling turn');
    await w.call(reviewer, 'send_message', { to: 'sub:coder', message: 'sleep 80 CODER_INTERNAL' });
    await until(() => coder.status === 'working', 'coder working on sibling reply');
    // Reviewer finishes its sibling turn silently (no send_message) -> fallback rescues its text to parent (fix A).
    await w.call(coder, 'send_message', { to: 'sub:reviewer', message: 'reply TEAL_FALLBACK' });
    assert.match(await w.call(coder, 'send_message', { to: 'parent', message: 'FINAL_CONCLUSION' }), /Sent to your parent lead/);
    assert.match(await w.call(coder, 'send_message', { to: 'lead', message: 'BY_NAME' }), /Sent to your parent lead/);
    assert.match(await w.call(coder, 'send_message', { to: a.record.id, message: 'BY_ID' }), /Sent to your parent lead/);
    await until(() => reviewer.status === 'stopped' && coder.status === 'stopped', 'sibling exchange complete');
    const answers = await got(a, 'subagent', 6);
    assert.deepEqual(answers.map((i) => [i.origin.type === 'subagent' ? i.origin.name : '', i.text]), [
      ['sub:coder', 'C0'],
      ['sub:reviewer', 'R0'],
      ['sub:coder', 'FINAL_CONCLUSION'],
      ['sub:coder', 'BY_NAME'],
      ['sub:coder', 'BY_ID'],
      ['sub:reviewer', '(Reply to sub:coder, which did not get it.)\nTEAL_FALLBACK'],
    ]);

    // Interrupted sibling turn notifies the parent even if it had not sent a message (fix B).
    await w.call(coder, 'send_message', { to: 'sub:reviewer', message: 'sleep 60000 PARTIAL' });
    await until(() => reviewer.status === 'working', 'reviewer working before interrupt');
    await w.call(a, 'stop_agent', { name: 'sub:reviewer' });
    const afterInterrupt = await got(a, 'subagent', 7);
    assert.match(afterInterrupt.at(-1)!.text, /sub:reviewer did not finish \(interrupted\) while handling a message from sub:coder/);

    // Sibling wake obeys parent's maxSubagents limit.
    w.limits.subagents = 1;
    await w.call(a, 'send_message', { to: 'sub:coder', message: 'sleep 60000' });
    await until(() => coder.status === 'working', 'coder running');
    await assert.rejects(w.call(coder, 'send_message', { to: 'sub:reviewer', message: 'reply NO' }), /which is the limit/);
    await w.call(a, 'stop_agent', { name: 'sub:coder' });
    await until(() => coder.status === 'stopped', 'coder stopped');

    // Sibling messages obey acceptsAgainAt and reset when the parent writes to the target.
    // reviewer already received 3 sibling messages above since its initial owner task.
    w.limits.subagents = 4;
    w.limits.messages = 3;
    w.limits.windowMs = 0;
    await assert.rejects(w.call(coder, 'send_message', { to: 'sub:reviewer', message: 'reply M4' }), /once your parent has written to it/);
    w.limits.messages = 1;
    await w.call(a, 'send_message', { to: 'sub:reviewer', message: 'reply OWNER_RESET' });
    await until(() => reviewer.status === 'stopped', 'reviewer reset');
    assert.match(await w.call(coder, 'send_message', { to: 'sub:reviewer', message: 'reply M4_OK' }), /sub:reviewer has your message/);
    await until(() => reviewer.status === 'stopped', 'reviewer M4_OK');
    await assert.rejects(w.call(coder, 'send_message', { to: 'sub:reviewer', message: 'reply M5' }), /once your parent has written to it/);
  });

  test('Fleet.stop and stop_agent(remove: true) stay clean even when a sibling wakes a halted subagent mid-teardown', async (w) => {
    const a = await w.agent('lead');
    await w.call(a, 'spawn_subagent', { agent: 'fake', name: 'one', task: 'sleep 60000' }, 's1');
    await w.call(a, 'spawn_subagent', { agent: 'fake', name: 'two', task: 'sleep 60000' }, 's2');
    const [s1, s2] = [w.fleet.get('s1')!, w.fleet.get('s2')!];
    await until(() => s1.status === 'working' && s2.status === 'working', 'both working');

    // Simulate s2 messaging s1 right after s1 finishes its first halt during Fleet.stop(a).
    const origHalt = s1.halt.bind(s1);
    let wokeDuringStop = false;
    s1.halt = async () => {
      const n = await origHalt();
      if (!wokeDuringStop) {
        wokeDuringStop = true;
        await w.call(s2, 'send_message', { to: 'sub:one', message: 'sleep 60000' });
      }
      return n;
    };
    await w.fleet.stop(a);
    s1.halt = origHalt;
    assert.equal(wokeDuringStop, true);
    assert.deepEqual([a.status, s1.status, s2.status], ['stopped', 'stopped', 'stopped']);
    assert.deepEqual([s1.waiting, s2.waiting], [0, 0]);

    // Simulate s2 waking s1 while stop_agent(remove: true) waits on s1.shown().
    await a.start();
    await w.call(a, 'send_message', { to: 'sub:one', message: 'sleep 60000' });
    await w.call(a, 'send_message', { to: 'sub:two', message: 'sleep 60000' });
    await until(() => s1.status === 'working' && s2.status === 'working', 'both working again');
    const origShown = s1.shown.bind(s1);
    s1.shown = async () => {
      await origShown();
      await w.call(s2, 'send_message', { to: 'sub:one', message: 'sleep 60000' });
      await until(() => s1.record.run !== undefined, 's1 woken mid-remove');
    };
    assert.match(await w.call(a, 'stop_agent', { name: 'sub:one', remove: true }), /sub:one has been stopped and removed/);
    assert.equal(w.fleet.get('s1'), undefined);
    await w.fleet.stop(a);
  });

  test('a start that fails is reported, and its time is limited', async (w) => {
    const a = await w.agent('a');
    w.fleet.backend('fake').launch = async () => { throw new Error('no such model'); };
    await w.call(a, 'spawn_subagent', { agent: 'fake', task: 'reply' }, 'broken');
    assert.match((await got(a, 'watch'))[0]!.text, /not delivered: no such model/);
    delete (w.fleet.backend('fake') as { launch?: unknown }).launch;
    await w.call(a, 'spawn_subagent', { agent: 'fake', task: 'sleep 60000 X' }, 'slow');
    await until(() => w.fleet.get('slow')!.status === 'working', 'its turn');
    // subagentMs = 0 disables the timeout.
    const savedLimit = w.limits.subagentMs;
    w.limits.subagentMs = 0;
    await w.supervisor.look(Date.now() + 999_999_999);
    assert.equal(w.fleet.get('slow')!.status, 'working');
    w.limits.subagentMs = savedLimit;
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

  test('a tool call finishing after the agent is removed or its run dir vanishes does not crash', async (w, dir) => {
    const a = await w.agent('a');
    const run = join(dir, 'gone-run');
    mkdirSync(run);
    let release!: () => void;
    let started!: () => void;
    const inFlight = new Promise<void>((r) => { started = r; });
    const origReachable = w.host.reachable;
    w.host.reachable = async (from) => {
      started();
      await new Promise<void>((r) => { release = r; });
      return origReachable(from);
    };
    w.calls.follow(a, run);
    append(callsFile(run), { id: 'c1', tool: 'list_agents', args: {} });
    await inFlight;
    rmSync(run, { recursive: true, force: true });
    // Even without unfollow, append ENOENT is caught and logged rather than crashing with an unhandled rejection.
    release();
    await until(() => w.log.some((line) => /reply write failed/.test(line)), 'logged reply failure');

    // With unfollow before the call settles, no write is attempted and nothing is logged.
    const run2 = join(dir, 'gone-run-2');
    mkdirSync(run2);
    w.log.length = 0;
    const inFlight2 = new Promise<void>((r) => { started = r; });
    w.calls.follow(a, run2);
    append(callsFile(run2), { id: 'c2', tool: 'list_agents', args: {} });
    await inFlight2;
    w.calls.unfollow(a.record.id);
    rmSync(run2, { recursive: true, force: true });
    release();
    await new Promise((r) => setTimeout(r, 50));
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

    // Subagent relay set exposes only list_agents and send_message, refuses other tools, and still blocks native subagents.
    const subServer = open('relay-subagent');
    const subTools = (await subServer.ask(1, 'tools/list')).result.tools as { name: string }[];
    assert.deepEqual(subTools.map((t) => t.name), ['list_agents', 'send_message']);
    const unlisted = (await subServer.ask(2, 'tools/call', { name: 'spawn_agent', arguments: {}, _meta: { 'x/id': 'root-1', 'x/root': 'root-1' } })).result;
    assert.ok(unlisted.isError && /Unknown tool spawn_agent/.test(unlisted.content[0].text));
    const nativeSub = (await subServer.ask(3, 'tools/call', { name: 'list_agents', arguments: {}, _meta: { 'x/parent': 'root-1', 'x/id': 'sub-1', 'x/root': 'root-1' } })).result;
    assert.ok(nativeSub.isError && /not to its native subagents/.test(nativeSub.content[0].text));
    subServer.proc.stdin.end();
  });
});
