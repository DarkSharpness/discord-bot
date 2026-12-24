import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DiscordAPIError } from 'discord.js';
import { TOOL_SETS } from '../../src/tools/index.ts';
import { temporary, until } from '../support/agent.ts';
import { FakeChannel, FakeGuild, type FakeMessage, type FakeThread } from '../support/discord.ts';
import { Desk, shows } from '../support/service.ts';
import type { Agent } from '../../src/core/agent.ts';

function test(title: string, body: (d: Desk, dir: string) => Promise<void>): void {
  it(title, async () => {
    await using tmp = await temporary();
    const desk = await Desk.open(tmp.dir);
    try {
      await body(desk, tmp.dir);
    } finally {
      await desk.close();
    }
  });
}

const reacts = (m: FakeMessage, ...emojis: string[]) => until(() => [...m.emojis].join() === emojis.join(), () => `${emojis} but it is ${[...m.emojis]}`);
const tool = (d: Desk, by: Agent, name: string, args: Record<string, unknown> = {}, id = name) => {
  const { host } = d.service as unknown as { host: Parameters<(typeof TOOL_SETS)['relay'][number]['run']>[0]['host'] };
  return Object.values(TOOL_SETS).flat().find((t) => t.name === name)!.run({ id, by, host }, args);
};

describe('a conversation', { concurrency: 4 }, () => {
  test('/new opens a thread, runs the first message, and answers what is addressed to it', async (d) => {
    const { room, agent } = await d.agent('one', { options: { prompt: 'reply HELLO' } });
    assert.match(room.text, /🚀 \*\*one\*\* \(fake · trusted\)/);
    await shows(room, /^\*\*one\*\*\nHELLO$/);
    await reacts(room.find(/First message, from <@ann>/)!, '✅');
    const message = d.say(room, 'bob', '<@bot> reply THERE');
    await shows(room, /THERE$/);
    await reacts(message, '✅');
    d.say(room, 'bob', 'nobody listens');
    d.say(room, 'stranger', '<@bot> let me in');
    d.say(room, 'bob', 'reply AGAIN', room.find(/HELLO/)); // a reply to the agent addresses it
    await shows(room, /AGAIN$/);
    assert.deepEqual(agent.record.inputs.map((i) => i.text), ['reply HELLO', 'reply THERE', 'reply AGAIN']);
  });

  test('/listen passes everything on except talk among people', async (d) => {
    const { room, agent } = await d.agent('one');
    assert.match((await d.use(room, 'bob', 'listen', { on: true })).replies[0]!, /Only the manager/);
    await d.use(room, 'ann', 'listen', { on: true });
    for (const text of ['reply YES', '// not this', '/typo']) d.say(room, 'bob', text);
    await shows(room, /YES$/);
    assert.equal(agent.record.inputs.length, 1);
    assert.match((d.say(room, 'ann', '<@bot> /clear'), await shows(room, /Use Discord \/new/)).content, /fresh conversation/);
  });

  test('messages wait for a stopped agent, can be taken back, and go out in order', async (d) => {
    const { room, agent } = await d.agent('one');
    await d.use(room, 'ann', 'kill');
    const stopped = await shows(room, /⏹️ \*\*one\*\* stopped/);
    const [a, b, c] = ['reply A', 'reply B', 'reply C'].map((text) => d.say(room, 'ann', `<@bot> ${text}`));
    await reacts(c!, '⏳', '↩️');
    await d.service.onReaction({ message: { id: a!.id, channelId: room.id }, emoji: { name: '↩️' } } as never, 'bob'); // not bob's
    await d.service.onReaction({ message: { id: b!.id, channelId: room.id }, emoji: { name: '↩️' } } as never, 'ann');
    await reacts(b!, '🗑️');
    await d.press(stopped, 'ann', 'Resume');
    await shows(room, /\nC$/);
    assert.ok(room.log.indexOf(room.find(/\nA$/)!) < room.log.indexOf(room.find(/\nC$/)!));
    assert.equal(room.find(/\nB$/), undefined);
    await reacts(a!, '✅');
    assert.equal(agent.status === 'stopped', false);
  });

  test('an unknown delivery is decided with a button', async (d) => {
    const { room } = await d.agent('one');
    d.machine.forgetful = true;
    d.machine.onSubmit = (_, process) => (process.kill(1), false);
    const message = d.say(room, 'ann', '<@bot> reply LATER');
    const question = await shows(room, /❓ The process ended/);
    await reacts(message, '❓');
    d.machine.onSubmit = () => true;
    await d.press(question, 'bob', 'Send again');
    assert.match(question.content, /it is sent again \(<@bob>\)/);
    await d.use(room, 'ann', 'restart');
    await shows(room, /LATER$/);
  });

  test('after a relay restart nothing is lost or shown twice', async (d, dir) => {
    const { room, agent } = await d.agent('one');
    d.say(room, 'ann', '<@bot> sleep 60 SLOW');
    await until(() => agent.status === 'working', 'the turn');
    const again = await d.restarted(dir);
    await shows(room, /SLOW$/);
    again.say(room, 'ann', '<@bot> reply NEXT');
    await shows(room, /NEXT$/);
    assert.equal(room.log.filter((m) => /SLOW$/.test(m.content) && m.author.bot).length, 1);
  });

  test('a failed post is repeated, and not doubled if it had arrived', async (d) => {
    const { room, agent, thread } = await d.agent('one');
    // The second part of a reply fails once; the first part must not come twice.
    const send = room.send.bind(room);
    let posts = 0;
    room.send = async (payload) => {
      if (payload.content?.startsWith('**one**\n') && ++posts === 2) throw new Error('network');
      return send(payload);
    };
    const long = ['a', 'b'].map((c) => c.repeat(1500)).join('\n');
    d.processOf(agent).emit({ type: 'text', text: long });
    await until(() => /could not show text: network/.test(d.log.join()), 'the failure');
    await until(() => /b{1500}/.test(room.text), 'the rest', 12_000);
    assert.equal(room.log.filter((m) => /a{1500}/.test(m.content)).length, 1);
    assert.ok(thread.record.shownUntil);
  });

  test('what Discord refuses for good does not hold up the rest', async (d) => {
    const { room } = await d.agent('one');
    room.failing = new DiscordAPIError({ code: 50035, message: 'Invalid Form Body' }, 50035, 400, 'POST', '', {});
    d.say(room, 'ann', '<@bot> reply REFUSED');
    await until(() => /text can not be shown/.test(d.log.join()), 'the refusal');
    room.failing = undefined;
    d.say(room, 'ann', '<@bot> reply FINE');
    await shows(room, /FINE$/);
  });
});

describe('questions', { concurrency: 4 }, () => {
  test('are answered with a button or in own words, once', async (d) => {
    const { room, agent } = await d.agent('one');
    d.say(room, 'ann', '<@bot> ask');
    const first = await shows(room, /<@ann> ❓ \*\*Which color\?\*\*/);
    await d.press(first, 'bob', 'blue');
    await until(() => /✅ blue \(<@bob>\)/.test(first.content), 'the note');
    await shows(room, /blue$/);
    assert.match((await d.press(first, 'ann', 'agent:answer:0.0')).replies[0]!, /no longer open/);

    d.say(room, 'ann', '<@bot> ask');
    const second = await until(() => room.log.findLast((m) => m !== first && /Which color/.test(m.content)), 'the second question');
    assert.equal((await d.press(second, 'ann', '✏️ Own answer')).payloads[0].title, 'Which color?');
    await d.press(second, 'ann', '✏️ Own answer', { written: 'green' });
    await shows(room, /green$/);

    d.say(room, 'ann', '<@bot> ask');
    const third = await until(() => room.log.findLast((m) => m !== second && m !== first && /Which color/.test(m.content)), 'the third question');
    d.processOf(agent).answer(agent.record.requests[0]!.id, { type: 'answers', answers: { q: { options: ['red'] } } }, 'terminal');
    await until(() => /Answered at the terminal/.test(third.content), 'the terminal to win');
    assert.deepEqual(third.controls, {});
  });

  test('several questions come one after the other; plans and approvals are choices', async (d) => {
    const { room, agent } = await d.agent('one');
    const process = d.processOf(agent);
    const answers: unknown[] = [];
    process.answer = (id, answer, by) => { answers.push(answer); process.emit({ type: 'request-closed', id, by }); return true; };
    const options = ['x', 'y', 'z'].map((id) => ({ id, label: id.toUpperCase() }));
    process.emit({ type: 'request', request: { id: 'r1', type: 'question', questions: [
      { id: 'q1', text: 'One?', options, multiple: false, freeText: false },
      { id: 'q2', text: 'Many?', options, multiple: true, freeText: true },
    ] } });
    const card = await shows(room, /One\?\*\* \(1\/2\)/);
    await d.press(card, 'ann', 'Y');
    assert.match(card.content, /Many\?\*\* \(2\/2\)/);
    assert.match((await d.press(card, 'bob', 'agent:answer:0.0')).replies[0]!, /no longer open/); // the first question, again
    await d.press(card, 'ann', 'Choose any number', { pick: ['0', '2'] });
    await until(() => /✅ Y · X, Z/.test(card.content), 'the note');

    process.emit({ type: 'request', request: { id: 'r2', type: 'plan', plan: '# The plan', choices: [{ id: 'yes', label: 'Go' }, { id: 'no', label: 'Keep planning' }] } });
    await d.press(await shows(room, /Go on with this plan/), 'ann', 'Keep planning');
    assert.ok(room.find(/# The plan/));
    process.emit({ type: 'request', request: { id: 'r3', type: 'approval', title: 'Bash', detail: 'rm x', choices: [{ id: 'ok', label: 'Allow' }] } });
    await d.press(await shows(room, /🔐 \*\*Bash\*\*\n```\nrm x/), 'ann', 'Allow');
    assert.deepEqual(answers, [
      { type: 'answers', answers: { q1: { options: ['y'] }, q2: { options: ['x', 'z'] } } },
      { type: 'choice', choice: 'no' }, { type: 'choice', choice: 'ok' },
    ]);
  });
});

describe('what an agent does', { concurrency: 4 }, () => {
  test('tool calls fold into one line with their steps behind a button', async (d) => {
    const { room, agent } = await d.agent('one');
    const process = d.processOf(agent);
    process.emit({ type: 'tool', step: { summary: 'Bash · ls', detail: 'ls -la' } });
    process.emit({ type: 'tool', step: { summary: 'Read · a.ts', detail: 'a.ts' } });
    process.emit({ type: 'text', text: 'done' });
    await shows(room, /done$/);
    const line = room.find(/🔧/)!;
    assert.match(line.content, /1 command, read 1 file/);
    assert.ok(room.log.indexOf(line) < room.log.indexOf(room.find(/done$/)!));
    const card = await d.press(line, 'bob', 'Show 2 steps');
    assert.match(card.replies[0]!, /\*\*2 steps · Summary\*\*[\s\S]*Bash/);
  });

  test('notices: terminal, compaction, subagents, menus, versions, end of the connection', async (d) => {
    d.machine.untestedVersion = '9.9';
    const { room, agent } = await d.agent('one');
    const process = d.processOf(agent);
    await shows(room, /not tested with fake 9\.9/);
    process.type('reply TYPED');
    await shows(room, /🖥️ from the terminal\nreply TYPED/);
    process.emit({ type: 'compacting' });
    process.emit({ type: 'compacted', auto: true, tokens: 150_000 });
    process.emit({ type: 'subagent', id: 's', label: 'explorer', state: 'started' });
    process.emit({ type: 'subagent', id: 's', label: 'explorer', state: 'ended', steps: [{ summary: 'Bash · ls' }] });
    process.emit({ type: 'menu', what: 'login' });
    process.emit({ type: 'warning', text: 'careful' });
    process.emit({ type: 'turn-end', turn: 'x', outcome: 'error', error: 'overloaded' });
    process.emit({ type: 'detached', reason: 'pipe closed' });
    await shows(room, /lost its connection/);
    assert.match(room.find(/🗜️/)!.content, /compacted automatically \(from 150k tokens\)/);
    assert.deepEqual(Object.keys(room.find(/explorer\*\* done · 1 command/)!.controls), ['Show step']);
    assert.ok(room.find(/waits at a menu of its own \(login\)/) && room.find(/⚠️ careful/) && room.find(/turn failed: overloaded/));
    assert.match((await d.use(room, 'bob', 'subagents')).replies[0]!, /✅ \*\*explorer\*\*/);
  });

  test('/interrupt, /screen, /keys, /context, /status and /help', async (d) => {
    const { room, agent } = await d.agent('one');
    assert.match((await d.use(room, 'ann', 'interrupt')).replies[0]!, /not working/);
    const message = d.say(room, 'ann', '<@bot> sleep 60000');
    await until(() => agent.status === 'working', 'the turn');
    await until(() => room.typed, 'typing');
    await d.use(room, 'bob', 'interrupt');
    await reacts(message, '⏹️');
    assert.match((await d.use(room, 'bob', 'screen')).replies[0]!, /the screen/);
    assert.match((await d.use(room, 'bob', 'keys', { keys: 'Escape' })).replies[0]!, /limited to the relay owner/);
    await d.use(room, 'owner', 'keys', { keys: 'Down Enter' });
    assert.deepEqual(d.keys, [['Down', 'Enter']]);
    assert.match((await d.use(room, 'bob', 'context')).replies[0]!, /🧠 \*\*one\*\*/);
    assert.match((await d.use(room, 'owner', 'status')).replies[0]!, /\*\*one\*\* · fake · 💤 idle · trusted[\s\S]*tmux attach -t relay-one-/);
    assert.doesNotMatch((await d.use(room, 'bob', 'status')).replies[0]!, /tmux/);
    assert.match((await d.use(d.general, 'bob', 'status')).replies[0]!, new RegExp(`<#${room.id}> \\*\\*one\\*\\*`));
    assert.match((await d.use(room, 'bob', 'help')).replies[0]!, /快速上手/);
    d.machine.caps = { ...d.machine.caps, terminal: 'borrowed' };
    assert.match((await d.use(room, 'bob', 'screen')).replies[0]!, /no terminal while the relay runs it/);
  });
});

describe('managing agents', { concurrency: 4 }, () => {
  test('/new checks name, directory, mode and servers', async (d) => {
    await d.agent('one');
    const refused = async (options: Record<string, string>, why: RegExp, user = 'ann') =>
      assert.match((await d.use(d.general, user, 'new', { dir: d.work, ...options })).replies.at(-1)!, why);
    await refused({ name: 'ONE' }, /already exists/);
    await refused({ name: 'old-agent' }, /already exists/); // an agent of the old code
    await refused({ name: 'a b' }, /may use letters/);
    await refused({ dir: '/etc' }, /only under/);
    await refused({ agent: 'nonsense' }, /Unknown agent type/);
    await refused({ mcps: 'nonsense' }, /Unknown MCP servers/);
    await refused({ prompt: '/clear' }, /fresh conversation/);
    d.config.agents.fake!.mode = 'acceptEdits';
    await refused({}, /neither plan nor trusted/);
    assert.equal(d.service.threads.all.length, 1);
    await d.agent('two', { user: 'owner', options: { dir: '/', mode: 'plan', mcps: 'discord-reader — Read' } });
    const two = d.service.threads.all[1]!;
    assert.deepEqual([two.agent.record.cwd, two.agent.record.profile, two.agent.record.mcps], ['/', 'plan', ['discord-reader']]);
    assert.match((await d.use(d.client.channels.cache.get(two.id) as FakeThread, 'owner', 'new', { dir: '/' })).replies[0]!, /already has an agent/);
  });

  test('a start that fails can be repeated', async (d) => {
    const { launch } = d.service['o'].backends.get('fake')!;
    d.service['o'].backends.get('fake')!.launch = async () => { throw new Error('no such model'); };
    const { room, agent } = await d.agent('one', { options: { prompt: 'reply HI' } });
    await shows(room, /did not start: no such model/);
    d.service['o'].backends.get('fake')!.launch = launch;
    await d.use(room, 'ann', 'restart', { mode: 'plan' });
    await shows(room, /HI$/);
    assert.equal(agent.record.profile, 'plan');
  });

  test('/rename, /avatar, /close', async (d, dir) => {
    const { room, agent } = await d.agent('one');
    assert.match((await d.use(room, 'bob', 'rename', { name: 'new' })).replies[0]!, /Only the manager/);
    await d.use(room, 'ann', 'rename', { name: 'new' });
    assert.deepEqual([agent.record.name, room.name], ['new', 'new']);
    await d.use(room, 'ann', 'avatar', { url: 'https://example.com/a.png' });
    assert.equal(d.service.threads.all[0]!.record.avatar!.url, 'https://example.com/a.png');
    assert.match((await d.use(room, 'ann', 'avatar', { url: 'http://x' })).replies[0]!, /must start with/);
    await d.use(room, 'ann', 'close');
    assert.deepEqual([room.archived, d.service.threads.all.length, existsSync(join(dir, 'data/fleet', agent.record.id))], [true, 0, false]);
    assert.match((await d.use(room, 'ann', 'kill')).replies[0]!, /no agent in this channel/);
    // Whatever was still being shown must not bring the directory back.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(existsSync(join(dir, 'data/fleet', agent.record.id)), false);
  });

  test('/fork and Fork from here continue a copy; /ask answers from one', async (d) => {
    const { room, agent } = await d.agent('one', { options: { prompt: 'reply FIRST' } });
    const first = await shows(room, /\nFIRST$/);
    await until(() => d.service.threads.all[0]!.record.points.length, 'the end of the turn');
    assert.match((await d.use(room, 'bob', 'fork', { prompt: 'reply FORKED' })).replies.at(-1)!, /Forked/);
    const fork = d.service.threads.all[1]!;
    assert.deepEqual([fork.agent.record.name, fork.record.manager, fork.agent.record.start], ['one-fork', 'ann', { type: 'fork', session: agent.record.session }]);
    await shows(d.client.channels.cache.get(fork.id) as FakeThread, /FORKED$/);

    const { interaction } = await import('../support/discord.ts');
    const { FORK_HERE } = await import('../../src/discord/commands.ts');
    const here = interaction(room, 'ann', { command: FORK_HERE, target: first });
    await d.service.onInteraction(here.interaction);
    assert.match(here.replies.at(-1)!, /Forked \*\*one\*\* at/);
    const at = d.service.threads.all[2]!.agent.record.start;
    assert.equal(at.type === 'fork' && at.at, d.service.threads.all[0]!.record.points[0]!.point);

    const asked = await d.use(room, 'bob', 'ask', { question: 'why?' });
    assert.match(asked.replies.at(-1)!, /side question to \*\*one\*\*[\s\S]*> why\?/);
  });

  test('/file shows the workspace and nothing else', async (d, dir) => {
    const { room } = await d.agent('one');
    await writeFile(join(d.work, 'note.md'), 'some words');
    await writeFile(join(dir, 'secret'), 'token');
    assert.match((await d.use(room, 'bob', 'file', { path: 'note.md' })).replies.join(), /some words/);
    for (const path of ['../secret', join(dir, 'data'), '/etc/passwd']) assert.match((await d.use(room, 'bob', 'file', { path })).replies[0]!, /was not found/);
    assert.deepEqual(await d.complete(room, 'bob', 'file', 'path', { path: 'no' }), [join(d.work, 'note.md')]);
  });

  test('suggestions for directories, servers, models and channels', async (d) => {
    await mkdir(join(d.work, 'alpha'));
    const secret = new FakeChannel(d.guild, 'secret', ['owner']);
    const { room } = await d.agent('one');
    assert.deepEqual(await d.complete(d.general, 'bob', 'new', 'dir', { dir: `${d.work}/al` }), [join(d.work, 'al'), join(d.work, 'alpha')]);
    assert.deepEqual(await d.complete(d.general, 'bob', 'new', 'dir', { dir: '/et' }), []);
    assert.deepEqual(await d.complete(d.general, 'bob', 'new', 'mcps', { mcps: 'disc' }), ['discord-reader']);
    assert.ok((await d.complete(d.general, 'bob', 'new', 'model', { model: 'my-model' })).includes('my-model'));
    assert.deepEqual(await d.complete(room, 'bob', 'fork', 'channel'), [d.general.id]);
    assert.deepEqual(await d.complete(room, 'owner', 'fork', 'channel'), [d.general.id, secret.id]);
    assert.deepEqual(await d.complete(room, 'stranger', 'fork', 'channel'), []);
  });
});

describe('agents among each other', { concurrency: 4 }, () => {
  test('see each other as far as channels allow, and messages appear in both threads', async (d) => {
    const hidden = new FakeChannel(d.guild, 'hidden', ['ann', 'owner']);
    const [a, b, h] = [await d.agent('a'), await d.agent('b'), await d.agent('h', { channel: hidden })];
    await assert.rejects(tool(d, a.agent, 'send_message', { to: 'h', message: 'psst' }), /no agent "h"/);
    await tool(d, h.agent, 'send_message', { to: 'a', message: 'from hidden' });
    await tool(d, a.agent, 'send_message', { to: 'b', message: 'reply DONE' }, 'x');
    await shows(b.room, /\*\*📨 a\*\*\nreply DONE/);
    await shows(b.room, /DONE$/);
    await shows(a.room, /📤 to \*\*b\*\*\nreply DONE/);
    const directory = JSON.parse(await readFile(join(d.config.dataDir, 'fleet', a.agent.record.id, 'directory.json'), 'utf8'));
    assert.deepEqual(directory.agents.map((x: { name: string }) => x.name), ['a', 'b']); // but not h
  });

  test('spawn_agent works for the person who asked, with the rights of that person', async (d) => {
    const { room, agent } = await d.agent('one', { user: 'owner' });
    const args = { name: 'child', dir: '/', task: 'reply HI' };
    // The manager is an owner but did not ask for this turn.
    await assert.rejects(tool(d, agent, 'spawn_agent', args, 'c1'), /only under/);
    d.say(room, 'owner', '<@bot> sleep 60000');
    await until(() => agent.record.inputs.some((i) => i.state.type === 'read'), 'the turn');
    await tool(d, agent, 'spawn_agent', args, 'c2');
    await tool(d, agent, 'spawn_agent', args, 'c2');
    const child = d.service.threads.all[1]!;
    assert.deepEqual([d.service.threads.all.length, child.agent.record.parent, child.record.manager], [2, agent.record.id, 'owner']);
    const childRoom = d.client.channels.cache.get(child.id) as FakeThread;
    assert.match(childRoom.text, /Started by \*\*one\*\* .* at the request of <@owner>/);
    await shows(childRoom, /HI$/);
    d.config.maxAgentsPerServer = 2;
    await assert.rejects(tool(d, agent, 'spawn_agent', { ...args, name: 'more' }, 'c3'), /limit 2/);
  });

  test('a subagent shows its start, its end and its steps, not its answer', async (d) => {
    const { room, agent } = await d.agent('one');
    await tool(d, agent, 'spawn_subagent', { agent: 'fake', task: 'sleep 30 RESULT' }, 'sub');
    await shows(room, /🧩 \*\*fake-1\*\* \(fake\) started/);
    const end = await shows(room, /🧩 \*\*fake-1\*\* answered · 1 command/);
    assert.deepEqual(Object.keys(end.controls), ['Show step']);
    await until(() => agent.record.inputs.find((i) => i.origin.type === 'subagent')?.state.type === 'done', 'the answer');
    assert.doesNotMatch(room.text, /RESULT/);
    await tool(d, agent, 'send_message', { to: 'fake-1', message: 'sleep 60000' }, 'more');
    await until(() => d.service['c'].fleet.get('sub')!.status === 'working', 'its turn');
    const card = await d.use(room, 'ann', 'subagents');
    const { stop } = Object.fromEntries((card.payloads[0].components[0].toJSON().components as { label: string; custom_id: string }[]).map((b) => [b.label.split(' ')[0]!.toLowerCase(), b.custom_id]));
    await d.press(end, 'ann', stop!);
    await shows(room, /fake-1\*\* did not finish/);
    // What the owner may no longer do, its subagents may not either.
    await d.use(room, 'ann', 'restart', { mode: 'plan' });
    assert.equal(d.service['c'].fleet.get('sub')!.record.profile, 'plan');
  });

  test('the reader reads public threads, if it was enabled', async (d) => {
    const hidden = new FakeChannel(d.guild, 'hidden', ['ann']);
    const [{ agent }, plain] = [await d.agent('one', { options: { mcps: 'discord-reader' } }), await d.agent('two', { options: { prompt: 'reply HELLO' } })];
    await d.agent('three', { channel: hidden });
    await shows(plain.room, /HELLO$/);
    const list = await tool(d, agent, 'list_readable_sessions');
    assert.match(list, /two \[id: .*#general/);
    assert.doesNotMatch(list, /three/);
    assert.match(await tool(d, agent, 'read_session', { target: 'two' }), /bot: \*\*two\*\*\nHELLO/);
    await assert.rejects(tool(d, agent, 'read_session', { target: 'three' }), /no public agent thread/);
    await assert.rejects(tool(d, plain.agent, 'read_session', { target: 'one' }), /not enabled/);
  });

  test('/peers opens the way to another server', async (d) => {
    const other = new FakeChannel(new FakeGuild(d.client, 'Away'), 'general');
    const [a, b] = [await d.agent('a'), await d.agent('b', { channel: other })];
    assert.match((await d.use(d.general, 'ann', 'peers', {}, 'list')).replies[0]!, /limited to the relay owner/);
    const [session] = await d.complete(a.room, 'owner', 'peers', 'session', {}, 'allow');
    assert.equal(session, `agent:${b.agent.record.id}`);
    await d.use(a.room, 'owner', 'peers', { session: session!, bidirectional: true }, 'allow');
    assert.match((await d.use(a.room, 'owner', 'peers', {}, 'list')).replies[0]!, /↔ \*\*Away\/b\*\*/);
    await tool(d, a.agent, 'send_message', { to: 'Away/b', message: 'hi' });
    assert.equal(b.agent.record.inputs[0]!.origin.type === 'agent' && b.agent.record.inputs[0]!.origin.name, 'Home/a');
    await d.use(a.room, 'owner', 'peers', { session: session!, bidirectional: true }, 'revoke');
    await assert.rejects(tool(d, b.agent, 'send_message', { to: 'Home/a', message: 'hi' }, 'back'), /no agent/);
  });
});
