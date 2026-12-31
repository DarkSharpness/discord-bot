import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DiscordAPIError } from 'discord.js';
import { promptText } from '../../src/core/envelope.ts';
import { hasFont } from '../../src/format/picture.ts';
import { PRIVATE } from '../../src/discord/ui.ts';
import { TOOL_SETS } from '../../src/tools/index.ts';
import { temporary, until } from '../support/agent.ts';
import { FakeChannel, FakeGuild, FakeMessage, type FakeThread } from '../support/discord.ts';
import { Desk, shows } from '../support/service.ts';
import type { Fleet } from '../../src/core/fleet.ts';
import type { Agent } from '../../src/core/agent.ts';
import type { LaunchSpec } from '../../src/core/backend.ts';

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
    await d.use(room, 'ann', 'stop');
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

  test('emojis hold nothing up, and what a restart cuts short is put right', async (d, dir) => {
    const { room, agent } = await d.agent('one');
    const message = d.say(room, 'ann', '<@bot> sleep 50 HELLO');
    message.react = () => new Promise(() => {}); // Discord takes its time
    await shows(room, /HELLO$/);
    await until(() => agent.record.inputs.at(-1)!.state.type === 'done', 'the end of the turn');
    assert.deepEqual([...message.emojis], []);
    delete (message as Partial<FakeMessage>).react;
    await d.restarted(dir);
    await reacts(message, '✅');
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

  test('a silent agent: the line says what it is at, once, and is gone or final when something comes', async (d, dir) => {
    const { room, agent } = await d.agent('one');
    const process = d.processOf(agent);
    const later = (seconds: number) => d.service.lookAtSilence(Date.now() + seconds * 1000);
    const since = '<t:\\d+:R>$';
    process.emit({ type: 'turn-start', turn: 't' });
    await until(() => agent.status === 'working' && !agent.record.outbox.length, 'the turn');
    later(10);
    later(25);
    const line = await shows(room, new RegExp(`-# 💭 thinking, since ${since}`));
    later(60);
    process.emit({ type: 'tool', step: { summary: 'Bash · make', detail: 'make' }, id: 'a' });
    await until(() => line.content.endsWith('-# 🔧 Bash `make`'), 'the tool in its place');
    later(25);
    await until(() => new RegExp(`-# 🔧 Bash \`make\` · ⏱️ running, since ${since}`).test(line.content), 'the command');
    process.emit({ type: 'tool', step: { summary: 'Read · a.ts' }, id: 'b' });
    process.emit({ type: 'tool-ended', id: 'b' });
    await until(() => line.content.endsWith('a.ts` · 2 steps'), 'the next step');
    later(25);
    await until(() => /· 2 steps · ⏱️ Bash `make` is running, since/.test(line.content), 'what still runs');
    process.emit({ type: 'tool-ended', id: 'a' });
    await until(() => line.content.endsWith('2 steps'), 'the end');
    later(25);
    await until(() => /2 steps · 💭 thinking/.test(line.content), 'thinking');
    process.emit({ type: 'text', text: 'said' });
    await shows(room, /said$/);
    assert.match(line.content, /1 command, read 1 file$/);

    // With nothing else to say, the line goes away; for a subagent it does not claim to think.
    process.emit({ type: 'subagent', id: 's', label: 'explorer', state: 'started' });
    await shows(room, /explorer\*\* started/);
    await until(() => !agent.record.outbox.length, 'the subagent');
    later(25);
    await shows(room, /-# ⏱️ subagent \*\*explorer\*\* is at work, since/);
    process.emit({ type: 'request', request: { id: 'r', type: 'question', questions: [{ id: 'q', text: 'Which?', options: [{ id: 'x', label: 'x' }], multiple: false, freeText: false }] } });
    await shows(room, /Which\?/);
    assert.equal(room.find(/is at work/), undefined);
    later(25);
    process.emit({ type: 'request-closed', id: 'r', by: 'terminal' });
    process.emit({ type: 'subagent', id: 's', label: 'explorer', state: 'ended' });
    await shows(room, /explorer\*\* done/);
    await until(() => !agent.record.outbox.length, 'the answer');
    later(25);
    await shows(room, /💭 thinking/);

    // After a relay restart it would count on for ever.
    await d.restarted(dir);
    await until(() => !room.find(/💭/), 'the old line to go');
  });

  test('a message to another agent is shown once, whether its step comes before or after it', async (d) => {
    const [{ room, agent }] = [await d.agent('one'), await d.agent('two')];
    const process = d.processOf(agent);
    const step = (text: string) => process.emit({ type: 'tool', step: { summary: `mcp__relay__send_message · ${text}`, detail: text } });
    process.emit({ type: 'tool', step: { summary: 'Bash · ls', detail: 'ls' } });
    step('first');
    await until(() => !agent.record.outbox.length, 'the steps');
    await tool(d, agent, 'send_message', { to: 'two', message: 'first' }, 'm1');
    await tool(d, agent, 'send_message', { to: 'two', message: 'second' }, 'm2');
    await shows(room, /📤[^\n]*\nsecond/);
    step('second');
    step('refused');
    process.emit({ type: 'text', text: 'done' });
    await shows(room, /done$/);
    const lines = room.log.filter((m) => /🔧|📨 \d|1 message|1 command/.test(m.content)).map((m) => Object.keys(m.controls).join());
    assert.deepEqual(lines, ['Show step', 'Show step']); // the command, and the message that was refused
    assert.match(room.log.filter((m) => m.controls['Show step']).at(-1)!.content, /1 message/);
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
    assert.match((await d.press(room.find(/waits at a menu of its own \(login\)/)!, 'bob', '🖥️ Show screen')).replies[0]!, /the screen/);
    assert.ok( room.find(/⚠️ careful/) && room.find(/turn failed: overloaded/));
    assert.match((await d.use(room, 'bob', 'subagents')).replies[0]!, /✅ \*\*explorer\*\*/);
  });

  test('a compaction that never ends is closed with the turn, or with the process', async (d) => {
    const { room, agent } = await d.agent('one');
    const process = d.processOf(agent);
    const unfinished = () => room.log.filter((m) => m.content === '-# 🗜️ The compaction did not finish.').length;
    process.emit({ type: 'compacting' });
    process.emit({ type: 'compacting' });
    process.emit({ type: 'turn-end', turn: 'x', outcome: 'interrupted' });
    await shows(room, /Interrupted/);
    assert.equal(unfinished(), 1);
    process.emit({ type: 'compacting' });
    process.emit({ type: 'exited', code: 0 });
    await shows(room, /stopped/);
    assert.equal(unfinished(), 2);
    assert.equal(room.find(/Compacting/), undefined);
  });

  test('⏩ puts a waiting message before the running turn; its sender or, for agents, anyone may do so', async (d) => {
    const { room, agent } = await d.agent('one');
    const other = await d.agent('two');
    const running = d.say(room, 'ann', '<@bot> sleep 60000');
    await until(() => agent.status === 'working', 'the turn');
    const [first, second] = [d.say(room, 'ann', '<@bot> reply FIRST'), d.say(room, 'ann', '<@bot> sleep 60000')];
    await tool(d, other.agent, 'send_message', { to: 'one', message: 'sleep 60000' });
    const third = await shows(room, /📨/);
    for (const m of [first, second, third]) await reacts(m, '⏳', '↩️', '⏩');
    const press = (m: FakeMessage, user: string) => d.service.onReaction({ message: { id: m.id, channelId: room.id }, emoji: { name: '⏩' } } as never, user);
    await press(second, 'bob');
    assert.equal(agent.record.inputs.find((i) => i.ref === running.id)!.state.type, 'read');
    await press(second, 'ann');
    await reacts(running, '⏹️');
    await reacts(second, '👀');
    // The fake reads one message at the start of a turn; the others still wait for its next step.
    await press(third, 'bob');
    await reacts(third, '👀');
    await reacts(second, '⏹️');
    await reacts(first, '⏳', '↩️', '⏩');
    await d.use(room, 'ann', 'stop');
    await reacts(first, '⏳', '↩️');
  });

  test('/interrupt, /screen, /keys, /context, /status and /help', async (d) => {
    const { room, agent } = await d.agent('one');
    assert.match((await d.use(room, 'ann', 'interrupt')).replies[0]!, /not working/);
    const message = d.say(room, 'ann', '<@bot> sleep 60000');
    await until(() => agent.status === 'working', 'the turn');
    await until(() => room.typed, 'typing');
    const later = d.say(room, 'ann', '<@bot> sleep 60000');
    await reacts(later, '⏳', '↩️', '⏩');
    assert.match((await d.use(room, 'bob', 'interrupt')).replies.at(-1)!, /^Interrupted one\. It goes on with the message that waits\.$/);
    await reacts(later, '👀');
    assert.match((await d.use(room, 'bob', 'interrupt')).replies.at(-1)!, /^Interrupted one\.$/);
    await reacts(message, '⏹️');
    assert.match((await d.use(room, 'bob', 'screen')).replies[0]!, /the screen/);
    assert.match((await d.use(room, 'bob', 'keys', { keys: 'Escape' })).replies[0]!, /limited to the relay owner/);
    await d.use(room, 'owner', 'keys', { keys: 'Down Enter' });
    assert.deepEqual(d.keys, [['Down', 'Enter']]);
    assert.match((await d.use(room, 'bob', 'context')).replies[0]!, /🧠 \*\*one\*\*/);
    const ownerThreadStatus = (await d.use(room, 'owner', 'status')).replies[0]!;
    assert.match(ownerThreadStatus, /\*\*one\*\* · fake · 💤 idle · trusted[\s\S]*tmux attach -t relay-[a-f0-9-]{36}/);
    assert.match(ownerThreadStatus, /-# relay `abc1234` · pid 4242 · started <t:\d+:R>/);
    const bobThreadStatus = (await d.use(room, 'bob', 'status')).replies[0]!;
    assert.doesNotMatch(bobThreadStatus, /tmux|relay `abc1234`/);
    const bobListStatus = (await d.use(d.general, 'bob', 'status')).replies[0]!;
    assert.match(bobListStatus, new RegExp(`<#${room.id}> \\*\\*one\\*\\*`));
    assert.doesNotMatch(bobListStatus, /relay `abc1234`/);
    assert.match((await d.use(d.general, 'owner', 'status')).replies[0]!, /-# relay `abc1234` · pid 4242 · started <t:\d+:R>/);
    assert.match((await d.use(room, 'bob', 'help')).replies[0]!, /快速上手/);
    d.machine.caps = { ...d.machine.caps, terminal: 'borrowed' };
    assert.match((await d.use(room, 'bob', 'screen')).replies[0]!, /no terminal while the relay runs it/);
  });
});

describe('what everybody can see', { concurrency: 4 }, () => {
  test('shows no paths and session ids of the machine', async (d) => {
    d.service['o'].backends.get('fake')!.terminalCommand = async () => "sh '/home/u/terminal.sh'";
    const { room, agent } = await d.agent('one');
    const process = d.processOf(agent);
    const id = '01a2a9d9-c770-7422-886d-6d8712b5f7fa';
    process.emit({ type: 'warning', text: `no rollout found for ${id} in '/home/u/.codex/sessions', see https://example.com/a/b and /compact` });
    process.emit({ type: 'turn-end', turn: 'x', outcome: 'error', error: "ENOENT: no such file, open '~/.claude/x.json'" });
    await shows(room, /turn failed: ENOENT: no such file, open '…'/);
    await shows(room, /no rollout found for … in '…', see https:\/\/example\.com\/a\/b and \/compact/);
    await d.use(room, 'ann', 'stop');
    const stopped = await shows(room, /⏹️ \*\*one\*\* stopped\. Its conversation is kept\.$/);
    assert.deepEqual(Object.keys(stopped.controls), ['Resume', 'Terminal command']);
    assert.match((await d.press(stopped, 'ann', 'Terminal command')).replies[0]!, /limited to the relay owner/);
    assert.match((await d.press(stopped, 'owner', 'Terminal command')).replies[0]!, /sh '\/home\/u\/terminal\.sh'/);
    assert.doesNotMatch(room.text, /\/home|tmux|[0-9a-f]{8}-[0-9a-f]{4}/);
  });
});

describe('managing agents', { concurrency: 4 }, () => {
  test('/new checks name, directory, mode and servers', async (d) => {
    await d.agent('one');
    const refused = async (options: Record<string, string>, why: RegExp, user = 'ann') =>
      assert.match((await d.use(d.general, user, 'new', { dir: d.work, ...options })).replies.at(-1)!, why);
    await refused({ name: 'ONE' }, /already exists/);
    await refused({ name: 'a b' }, /may use letters/);
    await refused({ dir: '/etc' }, /only under/);
    await refused({ agent: 'nonsense' }, /Unknown agent type/);
    await refused({ mcps: 'nonsense' }, /Unknown MCP servers/);
    await refused({ prompt: '/clear' }, /fresh conversation/);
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
    await d.use(room, 'ann', 'resume');
    await shows(room, /HI$/);
    assert.ok(agent.record.run);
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
    assert.match((await d.use(room, 'ann', 'stop')).replies[0]!, /new was closed/);
    // Whatever was still being shown must not bring the directory back.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(existsSync(join(dir, 'data/fleet', agent.record.id)), false);
  });

  test('an agent forks itself into a thread of its own, which says so', async (d) => {
    const { agent } = await d.agent('one', { options: { prompt: 'reply FIRST' } });
    await until(() => agent.record.session, 'the session');
    await tool(d, agent, 'spawn_agent', { fork: true, name: 'two', dir: d.work, task: 'reply SECOND' }, 'f');
    const two = d.service.threads.all[1]!;
    const { start, fork, parent, model, effort } = two.agent.record;
    assert.deepEqual([start, fork, parent, model, effort], [{ type: 'fork', session: agent.record.session }, { of: 'one', forTask: true }, agent.record.id, agent.record.model, agent.record.effort]);
    assert.match((d.client.channels.cache.get(two.id) as FakeThread).text, /Started by \*\*one\*\*.*with a copy of its conversation/);
    assert.match(d.processOf(two.agent).instructions ?? '', /started you in the middle of its turn for one task/);
  });

  test('/fork and Fork from here continue a copy; /ask answers from one', async (d) => {
    const { room, agent } = await d.agent('one', { options: { prompt: 'reply FIRST' } });
    const first = await shows(room, /\nFIRST$/);
    await until(() => d.service.threads.all[0]!.record.points.length, 'the end of the turn');
    assert.match((await d.use(room, 'bob', 'fork', { name: 'mine', prompt: 'reply FORKED' })).replies.at(-1)!, /Forked/);
    const fork = d.service.threads.all[1]!;
    assert.deepEqual([fork.agent.record.name, fork.record.manager, fork.agent.record.start], ['mine', 'bob', { type: 'fork', session: agent.record.session }]);
    await shows(d.client.channels.cache.get(fork.id) as FakeThread, /FORKED$/);

    const { interaction } = await import('../support/discord.ts');
    const { FORK_HERE } = await import('../../src/discord/commands.ts');
    const here = interaction(room, 'ann', { command: FORK_HERE, target: first });
    await d.service.onInteraction(here.interaction);
    const { custom_id: button, components: [{ components: [field] }] } = here.payloads[0];
    assert.deepEqual([field.value, d.service.threads.all.length], ['one-fork', 2]);
    const named = async (written: string) => {
      const form = interaction(room, 'ann', { button, written });
      await d.service.onInteraction(form.interaction);
      return form.replies.at(-1)!;
    };
    assert.match(await named('mine'), /already exists/);
    assert.match(await named('earlier'), /Forked \*\*one\*\* at/);
    const { name, start: at } = d.service.threads.all[2]!.agent.record;
    assert.equal(name, 'earlier');
    assert.equal(at.type === 'fork' && at.at, d.service.threads.all[0]!.record.points[0]!.point);

    const asked = await d.use(room, 'bob', 'ask', { question: 'why?' });
    assert.match(asked.replies.at(-1)!, /side question to \*\*one\*\*, answered[\s\S]*> why\?/);
  });

  test('/ask shows the question while it waits, and can be cancelled', async (d) => {
    const { room } = await d.agent('one', { options: { prompt: 'reply FIRST' } });
    await shows(room, /\nFIRST$/);
    const { interaction } = await import('../support/discord.ts');
    const { interaction: asked, replies, payloads } = interaction(room, 'bob', { command: 'ask', options: { question: 'forever' } });
    const done = d.service.onInteraction(asked);
    await until(() => replies.length, 'the question');
    assert.match(replies[0]!, /side question to \*\*one\*\*, a copy is answering…\n> forever/);
    const cancel = payloads.at(-1).components[0].toJSON().components[0].custom_id;
    const press = async () => {
      const pressed = interaction(room, 'bob', { button: cancel });
      await d.service.onInteraction(pressed.interaction);
      return pressed.replies;
    };
    assert.deepEqual(await press(), []);
    await done;
    assert.match(replies.at(-1)!, /cancelled\n> forever/);
    assert.deepEqual([replies.length, payloads.at(-1).components], [2, []]);
    assert.match((await press())[0]!, /not being answered any more/);

    // A long answer stays together: only a pointer to it is left where the question was.
    const long = await d.use(room, 'bob', 'ask', { question: 'long '.repeat(500) });
    const [, first, pointer, ...rest] = long.replies;
    assert.match(first!, /, answered by a copy · 1s\n> long/);
    assert.match(pointer!, /, answered by a copy · 1s → \[below\]\(https:[^)]+\)\n> long/);
    assert.match(rest.at(-1)!, /\(after 1 inputs\)$/);
    assert.equal(rest.length, 2);
    assert.deepEqual(long.payloads.slice(-4).map((p) => p.components.length), [0, 0, 0, 1]);

    const failed = (await d.use(room, 'bob', 'ask', { question: 'fail' })).replies;
    assert.match(failed.at(-2)!, /not answered\n> fail/);
    assert.match(failed.at(-1)!, /⚠️/);
  });

  test('a fork is told so until it has read something, also after /close and /resume; a native one is not', async (d) => {
    const { room } = await d.agent('one', { options: { prompt: 'reply FIRST' } });
    await shows(room, /\nFIRST$/);
    const fake = d.service['o'].backends.get('fake')!;
    const launch = fake.launch.bind(fake);
    const specs: LaunchSpec[] = [];
    fake.launch = (spec) => { specs.push(spec); return launch(spec); };
    const made = async (options: Record<string, string | boolean>) => {
      await d.use(room, 'bob', 'fork', options);
      const thread = d.service.threads.all.at(-1)!;
      await until(() => thread.agent.status === 'idle', 'the fork');
      return { thread, room: d.client.channels.cache.get(thread.id) as FakeThread };
    };

    const copy = await made({ name: 'copy' });
    assert.match(specs[0]!.note!, /^You are "copy", a fork of the agent "one"/);
    assert.ok(specs[0]!.instructions.endsWith(specs[0]!.note!));
    await d.use(copy.room, 'bob', 'restart');
    assert.equal(specs[1]!.note, specs[0]!.note);
    await d.say(copy.room, 'bob', '<@bot> reply READ');
    await shows(copy.room, /READ$/);
    await d.use(copy.room, 'bob', 'close');
    await d.use(copy.room, 'bob', 'resume');
    await until(() => specs.length === 3, 'the start');
    assert.deepEqual([specs[2]!.start.type, specs[2]!.note], ['resume', undefined]);
    assert.equal(specs[2]!.instructions, specs[0]!.instructions);

    const native = await made({ name: 'plain', native: true });
    const { note, instructions } = specs[3]!;
    assert.deepEqual([note, /fork of/.test(instructions), native.thread.agent.record.fork], [undefined, false, undefined]);
    assert.match(native.room.text, /not told that it is a fork/);
  });

  test('/config shows and changes model and effort, and forks take them over', async (d) => {
    const { room, agent } = await d.agent('one', { options: { effort: 'high' } });
    assert.match(room.text, /🚀 \*\*one\*\* \(fake · high · trusted\)/);
    assert.equal(d.processOf(agent).effort, 'high');
    assert.match((await d.use(room, 'bob', 'status')).replies[0]!, /\*\*one\*\* · fake · high · 💤 idle/);
    assert.match((await d.use(room, 'bob', 'config')).replies[0]!, /model \*\*default\*\* · effort \*\*high\*\*/);
    assert.match((await d.use(room, 'bob', 'config', { effort: 'low' })).replies[0]!, /Only the manager/);
    assert.match((await d.use(room, 'ann', 'config', { effort: 'nonsense' })).replies.at(-1)!, /not supported/);
    assert.equal(agent.record.effort, 'high');

    const run = agent.record.run!.id;
    d.say(room, 'ann', '<@bot> sleep 60000');
    await until(() => agent.status === 'working', 'the turn');
    assert.match((await d.use(room, 'ann', 'config', { effort: 'medium', model: 'fake' })).replies.at(-1)!, /from the next turn on\. The running turn goes on as it is/);
    assert.deepEqual([d.processOf(agent).effort, d.processOf(agent).model, agent.record.run!.id], ['medium', 'fake', run]);
    await shows(room, /⚙️ \*\*one\*\* model → \*\*fake\*\* · effort → \*\*medium\*\*, from the next turn on \(<@ann>\)/);
    await d.use(room, 'bob', 'fork', { name: 'one-fork' });
    assert.equal(d.service.threads.all[1]!.agent.record.effort, 'medium');

    assert.match((await d.use(room, 'ann', 'config', { effort: 'default' })).replies.at(-1)!, /effort → \*\*default\*\*, after the next \/restart/);
    assert.match((await d.use(room, 'ann', 'restart')).replies.at(-1)!, /Its running turn was ended/);
    assert.equal(d.processOf(agent).effort, undefined);
    await d.use(room, 'ann', 'stop');
    assert.match((await d.use(room, 'ann', 'config', { effort: 'low' })).replies.at(-1)!, /once it is resumed/);
    assert.match((await d.use(room, 'bob', 'resume')).replies.at(-1)!, /Only the manager/);
    await d.use(room, 'ann', 'resume');
    assert.equal(d.processOf(agent).effort, 'low');
    assert.match((await d.use(room, 'ann', 'resume')).replies.at(-1)!, /running already\. \/restart/);
    d.say(room, 'ann', '<@bot> /effort high');
    await shows(room, /Use Discord \/config/);
  });

  test('a new agent has a model and an effort: what was typed, else the default of the person, else that of the relay', async (d) => {
    const got = async (name: string, options = {}, user = 'ann') => {
      const { agent: { record } } = await d.agent(name, { options, user });
      return [record.model, record.effort];
    };
    const prefs = async (options: Record<string, string>, user = 'ann') => (await d.use(d.general, user, 'prefs', options)).replies.at(-1)!;
    assert.match(await prefs({ agent: 'fake', effort: 'low' }), /no default model yet/);
    assert.match(await prefs({}), /\*\*fake\*\*: the CLI's own default/);
    d.config.defaults = { fake: { model: 'fake', effort: 'high', efforts: { small: 'low' } } };

    const { room, agent } = await d.agent('one');
    assert.match(room.text, /🚀 \*\*one\*\* \(fake · fake · high · trusted\)/);
    assert.deepEqual(await got('typed', { model: 'fake', effort: 'low' }), ['fake', 'low']);
    assert.deepEqual(await got('other', { model: 'Small — cheap' }), ['small', 'low']);
    assert.deepEqual(await got('none', { model: 'plain' }), ['plain', undefined]);
    assert.deepEqual(await got('unlisted', { model: 'new' }), ['new', 'high']);
    assert.deepEqual(await got('within', { model: 'fake-medium' }), ['fake', 'medium']);
    d.config.defaults.fake!.efforts = {};
    assert.deepEqual(await got('lower', { model: 'small' }), ['small', 'medium']);

    // One call sets one thing: with an effort, the model only says whose effort it is.
    assert.match(await prefs({ agent: 'fake', model: 'small', effort: 'low' }), /Saved: your effort for \*\*small\*\* on \*\*fake\*\* → \*\*low\*\*[\s\S]*\*\*fake\*\*: \*\*fake\*\* · effort \*\*high\*\* · your other efforts: small low/);
    assert.match(await prefs({ agent: 'fake', model: 'Small — cheap' }), /your model on \*\*fake\*\* → \*\*small\*\*[\s\S]*\*\*small\*\* \(yours\) · effort \*\*low\*\* \(yours\)/);
    assert.deepEqual([await got('mine'), await got('theirs', {}, 'bob')], [['small', 'low'], ['fake', 'high']]);
    assert.match(await prefs({ agent: 'fake', effort: 'medium' }), /your effort for \*\*small\*\*/);
    assert.match(await prefs({ agent: 'fake', effort: 'high' }), /not supported by small/);
    assert.match(await prefs({ model: 'small' }), /Add `agent:`/);
    assert.match(await prefs({ agent: 'fake' }), /default_agent:fake/);
    assert.deepEqual(await d.complete(d.general, 'ann', 'prefs', 'effort', { agent: 'fake', effort: '' }), ['medium', 'low', 'default']);
    assert.deepEqual([agent.record.model, agent.record.effort], ['fake', 'high']);

    // Another model comes with its effort; what an agent starts takes over its own, or gets the defaults of its person.
    assert.match((await d.use(room, 'ann', 'config', { model: 'small' })).replies.at(-1)!, /model → \*\*small\*\* · effort → \*\*medium\*\*, from the next turn on/);
    await d.use(room, 'ann', 'config', { effort: 'low' });
    await d.use(room, 'ann', 'config', { model: 'small' });
    assert.equal(agent.record.effort, 'low');
    for (const [id, more] of [['same', {}], ['big', { model: 'fake' }]] as const) {
      await tool(d, agent, 'spawn_agent', { name: id, dir: d.work, task: 'hi', ...more }, id);
      await tool(d, agent, 'spawn_subagent', { agent: 'fake', name: id, task: 'hi', ...more }, `sub-${id}`);
    }
    const { host } = d.service as unknown as { host: { fleet: Fleet } };
    const settings = (id: string) => { const { model, effort } = host.fleet.get(id)!.record; return [model, effort]; };
    assert.deepEqual(['same', 'sub-same', 'big', 'sub-big'].map(settings), [['small', 'low'], ['small', 'low'], ['fake', 'high'], ['fake', 'high']]);

    await prefs({ agent: 'fake', effort: 'default' });
    assert.match(await prefs({ agent: 'fake', model: 'default' }), /\*\*fake\*\*: \*\*fake\*\* · effort \*\*high\*\*\n/);
    assert.match(await prefs({ default_agent: 'fake' }), /`\/new` starts \*\*fake\*\* \(yours\)/);
    await prefs({ default_agent: 'default' });
    assert.equal(d.settings.data.userPrefs.ann!.agent, undefined);
  });

  test('/resume brings a closed agent back into its thread, also after a relay restart', async (d, dir) => {
    const { room, agent, thread } = await d.agent('one', { options: { prompt: 'reply HELLO', effort: 'high', mcps: 'discord-reader' } });
    await shows(room, /HELLO$/);
    await d.use(room, 'ann', 'listen', { on: true });
    await d.use(room, 'ann', 'todo', { add: 'later' });
    const { session } = agent.record;
    const asked = await d.use(room, 'ann', 'close');
    assert.match(asked.replies[0]!, /\/resume brings it back/);
    assert.equal(room.archived, true);
    const next = await d.restarted(dir);
    assert.match((await next.use(room, 'ann', 'interrupt')).replies[0]!, /one was closed\. \/resume/);
    assert.equal(next.service.closedIn(room.id), 'one');

    // Only those who may bring it back are offered it.
    assert.deepEqual(await next.complete(next.general, 'bob', 'resume', 'agent'), []);
    assert.deepEqual(await next.complete(next.general, 'ann', 'resume', 'agent'), [agent.record.id]);
    assert.match((await next.use(room, 'bob', 'resume')).replies.at(-1)!, /Only the manager of one \(<@ann>\)/);
    assert.match((await next.use(next.general, 'ann', 'resume', { agent: agent.record.id })).replies.at(-1)!, new RegExp(`Resumed \\*\\*one\\*\\* in <#${room.id}>`));
    const again = next.service.threads.of(agent.record.id)!;
    await until(() => again.agent.status === 'idle', 'the start');
    const { record } = again.agent;
    assert.deepEqual([room.archived, record.session, record.effort, record.mcps, record.todos?.[0]?.text, again.record.manager, again.record.listen], [false, session, 'high', ['discord-reader'], 'later', 'ann', true]);
    assert.equal(next.processOf(again.agent).history.texts[0], 'reply HELLO');
    assert.equal(next.service.closedIn(room.id), undefined);
    assert.ok(thread);

    // With the button, too; its name was taken meanwhile.
    await next.use(room, 'ann', 'close');
    await next.agent('one');
    const card = new FakeMessage(room, 'bot', asked.payloads[0]);
    await next.press(card, 'ann', 'Resume');
    assert.equal(next.service.threads.of(agent.record.id)!.agent.record.name, 'one-2');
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
    assert.deepEqual(await d.complete(d.general, 'bob', 'new', 'effort'), ['low', 'medium', 'high']);
    assert.deepEqual(await d.complete(room, 'bob', 'config', 'effort', { effort: 'hi' }), ['high']);
    d.service['o'].backends.get('fake')!.models = async () => [
      { value: 'alpha', label: 'Alpha — alpha', efforts: ['low', 'high'] },
      { value: 'beta', label: 'Beta — beta', efforts: ['low', 'medium', 'high', 'xhigh'] },
    ];
    assert.deepEqual(await d.complete(d.general, 'bob', 'new', 'effort', { model: 'alpha' }), ['low', 'high']);
    assert.deepEqual(await d.complete(d.general, 'bob', 'new', 'effort', { model: 'alpha-high' }), ['low', 'high']);
    assert.deepEqual(await d.complete(d.general, 'bob', 'new', 'effort', { model: 'beta:xhigh' }), ['low', 'medium', 'high', 'xhigh']);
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
    await shows(b.room, /\*\*📨 a\*\*\n-# from .*\nreply DONE/);
    await shows(b.room, /DONE$/);
    // Each copy links to the other one, whichever came first.
    const copy = (room: FakeThread, what: RegExp) => until(() => room.find(what), () => `${what} in ${room.text}`);
    const sent = await copy(a.room, /📤 to \[\*\*b\*\*\]\(\S+\/\d+\/\d+\/\d+\)\nreply DONE/);
    const received = await copy(b.room, /from \[\*\*a\*\*\]\(\S+\/\d+\/\d+\/\d+\)\nreply DONE/);
    assert.ok(sent.content.includes(`(${received.url})`), sent.content);
    assert.ok(received.content.includes(`(${sent.url})`), received.content);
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
    await shows(room, /🧩 \*\*sub:fake-1\*\* \(fake\) started/);
    const end = await shows(room, /🧩 \*\*sub:fake-1\*\* answered · 1 command/);
    assert.deepEqual(Object.keys(end.controls), ['Show step']);
    await until(() => agent.record.inputs.find((i) => i.origin.type === 'subagent')?.state.type === 'done', 'the answer');
    assert.doesNotMatch(room.text, /RESULT/);
    await tool(d, agent, 'send_message', { to: 'sub:fake-1', message: 'sleep 60000' }, 'more');
    await until(() => d.service['c'].fleet.get('sub')!.status === 'working', 'its turn');
    const card = await d.use(room, 'ann', 'subagents');
    const { stop } = Object.fromEntries((card.payloads[0].components[0].toJSON().components as { label: string; custom_id: string }[]).map((b) => [b.label.split(' ')[0]!.toLowerCase(), b.custom_id]));
    await d.press(end, 'ann', stop!);
    await shows(room, /sub:fake-1\*\* did not finish/);
  });

  test('sibling subagents get relay-subagent MCP, report to parent, and close persisted entries after restart', async (d) => {
    const { room, agent, thread } = await d.agent('one');
    await tool(d, agent, 'spawn_subagent', { agent: 'fake', name: 'alpha', task: 'reply A0' }, 'sa');
    await tool(d, agent, 'spawn_subagent', { agent: 'fake', name: 'beta', task: 'reply B0' }, 'sb');
    await shows(room, /🧩 \*\*sub:alpha\*\* answered/);
    await shows(room, /🧩 \*\*sub:beta\*\* answered/);
    const [alpha, beta] = [d.service['c'].fleet.get('sa')!, d.service['c'].fleet.get('sb')!];
    await until(() => alpha.status === 'stopped' && beta.status === 'stopped', 'both stopped');
    // Verify launchContext gave subagents the relay-subagent MCP set.
    const betaProc = [...d.machine.processes.values()].find((p) => p.session === beta.record.session)!;
    assert.deepEqual(betaProc.mcp.map((m) => [m.name, m.args.at(-1)]), [['relay', 'relay-subagent']]);

    // Sibling handoff: alpha -> beta -> alpha -> parent; simulate relay restart losing in-memory subagentSteps
    // before beta exits so we verify endedAt is still written from persisted record.subagents.
    await tool(d, alpha, 'send_message', { to: 'sub:beta', message: 'sleep 80 B_INTERNAL', summary: 'check diff' });
    await shows(room, /🧩 \*\*sub:alpha\*\* → \*\*sub:beta\*\*: check diff/);
    await until(() => beta.status === 'working', 'beta working');
    await shows(room, /🧩 \*\*sub:beta\*\* \(fake\) started/);
    // A second turn-start while the entry is still open (e.g. background wake-up) reuses it without a spurious done.
    const textBefore = room.text;
    await thread.showPrivate(beta, { type: 'turn-start', turn: 'bg-followup' });
    assert.equal(room.text, textBefore);
    // Drop in-memory step map as a relay restart would.
    (thread as unknown as { subagentSteps: Map<string, unknown> }).subagentSteps.clear();

    await tool(d, beta, 'send_message', { to: 'sub:alpha', message: 'sleep 200 A_INTERNAL', summary: 'looks good' });
    await shows(room, /🧩 \*\*sub:beta\*\* → \*\*sub:alpha\*\*: looks good/);
    await until(() => alpha.status === 'working', 'alpha working');
    await tool(d, alpha, 'send_message', { to: 'parent', message: 'ALL_CLEAR', summary: 'final report' });
    await shows(room, /🧩 \*\*sub:beta\*\* done/);
    await shows(room, /🧩 \*\*sub:alpha\*\* → \*\*one\*\*: final report/);
    await shows(room, /🧩 \*\*sub:alpha\*\* done/);
    await until(() => agent.record.inputs.some((i) => i.origin.type === 'subagent' && i.text === 'ALL_CLEAR' && i.state.type === 'done'), 'parent read report');
    assert.ok(thread.record.subagents.every((s) => s.endedAt !== undefined));
  });

  test('the reader reads public threads, active and archived, if it was enabled', async (d, dir) => {
    const hidden = new FakeChannel(d.guild, 'hidden', ['ann']);
    const [{ agent }, plain, priv] = [
      await d.agent('one', { options: { mcps: 'discord-reader' } }),
      await d.agent('two', { options: { prompt: 'reply HELLO' } }),
      await d.agent('three', { channel: hidden, options: { prompt: 'reply SECRET' } }),
    ];
    await shows(plain.room, /^\*\*two\*\*\nHELLO$/);
    await shows(priv.room, /^\*\*three\*\*\nSECRET$/);
    const list = await tool(d, agent, 'list_readable_sessions');
    assert.match(list, /two \[id: .*#general/);
    assert.doesNotMatch(list, /three/);
    assert.match(await tool(d, agent, 'read_session', { target: 'two' }), /bot: \*\*two\*\*\nHELLO/);
    await assert.rejects(tool(d, agent, 'read_session', { target: 'three' }), /no public agent thread/);
    await assert.rejects(tool(d, plain.agent, 'read_session', { target: 'one' }), /not enabled/);

    // Once closed, public threads remain discoverable (include_archived) and readable without unarchiving, also after a relay restart.
    const twoSession = plain.agent.record.session!;
    await d.use(plain.room, 'ann', 'close');
    await d.use(priv.room, 'ann', 'close');
    assert.equal(plain.room.archived, true);
    assert.doesNotMatch(await tool(d, agent, 'list_readable_sessions'), /\btwo\b/);
    const withArchived = await tool(d, agent, 'list_readable_sessions', { include_archived: true });
    assert.match(withArchived, new RegExp(`two \\[id: .*archived.*#general[\\s\\S]*session_id: ${twoSession}`));
    assert.doesNotMatch(withArchived, /three/);
    assert.match(await tool(d, agent, 'list_readable_sessions', { include_archived: true, query: twoSession.slice(0, 8) }), /\btwo\b/);
    assert.match(await tool(d, agent, 'read_session', { target: 'two' }), /bot: \*\*two\*\*\nHELLO/);
    assert.equal(plain.room.archived, true);
    await assert.rejects(tool(d, agent, 'read_session', { target: 'three' }), /no public agent thread/);

    const next = await d.restarted(dir);
    const readerAfter = next.service.threads.of(agent.record.id)!.agent;
    assert.match(await tool(next, readerAfter, 'list_readable_sessions', { include_archived: true }), /\btwo\b.*archived/);
    assert.match(await tool(next, readerAfter, 'read_session', { target: 'two' }), /bot: \*\*two\*\*\nHELLO/);
    assert.equal(plain.room.archived, true);
  });

  test('spawn_agent and spawn_subagent only receive optional MCPs when explicitly opted in, and subagents resolve owner guild', async (d) => {
    const hidden = new FakeChannel(d.guild, 'hidden', ['ann']);
    const [{ agent: lead }, plain, priv] = [
      await d.agent('lead', { options: { mcps: 'discord-reader' } }),
      await d.agent('two', { options: { prompt: 'reply HELLO' } }),
      await d.agent('three', { channel: hidden, options: { prompt: 'reply SECRET' } }),
    ];
    await shows(plain.room, /^\*\*two\*\*\nHELLO$/);
    await shows(priv.room, /^\*\*three\*\*\nSECRET$/);

    // Without mcps: neither spawned peer nor subagent gets discord-reader.
    await tool(d, lead, 'spawn_agent', { name: 'p-plain', dir: d.work, task: 'reply P0' }, 'p-plain');
    await tool(d, lead, 'spawn_subagent', { agent: 'fake', name: 's-plain', task: 'reply S0' }, 's-plain');
    const pPlain = d.service.threads.of('p-plain')!.agent;
    const sPlain = d.service['c'].fleet.get('s-plain')!;
    await until(() => sPlain.status === 'stopped', 's-plain stopped');
    assert.deepEqual(d.processOf(pPlain).mcp.map((m) => m.name), ['relay']);
    const sPlainProc = [...d.machine.processes.values()].find((p) => p.session === sPlain.record.session)!;
    assert.deepEqual(sPlainProc.mcp.map((m) => [m.name, m.args.at(-1)]), [['relay', 'relay-subagent']]);
    await assert.rejects(tool(d, pPlain, 'list_readable_sessions'), /not enabled for you/);
    await assert.rejects(tool(d, sPlain, 'list_readable_sessions'), /not enabled for you/);

    // With explicit mcps: ['discord-reader'], both mount discord-reader and respect public/private server scope.
    await tool(d, lead, 'spawn_agent', { name: 'p-read', dir: d.work, task: 'reply P1', mcps: ['discord-reader'] }, 'p-read');
    await tool(d, lead, 'spawn_subagent', { agent: 'fake', name: 's-read', task: 'reply S1', mcps: ['discord-reader'] }, 's-read');
    const pRead = d.service.threads.of('p-read')!.agent;
    const sRead = d.service['c'].fleet.get('s-read')!;
    await until(() => sRead.status === 'stopped', 's-read stopped');
    assert.deepEqual(d.processOf(pRead).mcp.map((m) => [m.name, m.args.at(-1)]), [['relay', 'relay'], ['discord-reader', 'discord-reader']]);
    const sReadProc = [...d.machine.processes.values()].find((p) => p.session === sRead.record.session)!;
    assert.deepEqual(sReadProc.mcp.map((m) => [m.name, m.args.at(-1)]), [['relay', 'relay-subagent'], ['discord-reader', 'discord-reader']]);

    const subList = await tool(d, sRead, 'list_readable_sessions');
    assert.match(subList, /\btwo\b/);
    assert.doesNotMatch(subList, /\bthree\b/);
    assert.match(await tool(d, sRead, 'read_session', { target: 'two' }), /bot: \*\*two\*\*\nHELLO/);
    await assert.rejects(tool(d, sRead, 'read_session', { target: 'three' }), /no public agent thread/);
    assert.match(await tool(d, pRead, 'read_session', { target: 'two' }), /bot: \*\*two\*\*\nHELLO/);
  });

  test('unattended spawned threads auto-close on clean stop while human-participated, crashed, waiting, or restarting ones stay', async (d, dir) => {
    const { agent: lead } = await d.agent('lead', { options: { mcps: 'discord-reader' } });
    // 1. Default config (unattended: 0, human: null): unattended worker auto-closes after posting its final reply and stays readable in archive.
    await tool(d, lead, 'spawn_agent', { name: 'w1', dir: d.work, task: 'reply DONE1' }, 'w1');
    const w1 = d.service.threads.all.find((t) => t.agent.record.name === 'w1')!;
    const w1Room = d.client.channels.cache.get(w1.id) as FakeThread;
    await shows(w1Room, /^\*\*w1\*\*\nDONE1$/);
    await tool(d, w1.agent, 'stop_agent');
    await until(() => w1Room.archived && !d.service.threads.of('w1'), 'w1 auto-closed');
    assert.match(w1Room.text, /stopped and archived/);
    assert.equal(existsSync(join(dir, 'data/fleet', 'w1')), false);
    assert.match(await tool(d, lead, 'read_session', { target: 'w1' }), /DONE1/);

    // 2. Restarting an unattended worker must not auto-close it mid-restart.
    await tool(d, lead, 'spawn_agent', { name: 'w2', dir: d.work, task: 'reply HI2' }, 'w2');
    const w2 = d.service.threads.all.find((t) => t.agent.record.name === 'w2')!;
    await shows(d.client.channels.cache.get(w2.id) as FakeThread, /^\*\*w2\*\*\nHI2$/);
    await d.service['c'].fleet.restart(w2.agent);
    assert.ok(d.service.threads.of('w2') && w2.agent.record.run);

    // 3. Unexpected crash (non-zero exit) on unattended worker does not auto-close.
    d.processOf(w2.agent).kill(1);
    await until(() => w2.agent.status === 'stopped' && !w2.agent.record.outbox.length, 'w2 crash');
    await d.service.closeStopped(Date.now() + 60_000);
    assert.ok(d.service.threads.of('w2'));

    // 4. Unattended worker stopped while a message waits in queue does not auto-close.
    await tool(d, lead, 'spawn_agent', { name: 'w3', dir: d.work, task: 'sleep 60000' }, 'w3');
    const w3 = d.service.threads.all.find((t) => t.agent.record.name === 'w3')!;
    await until(() => w3.agent.status === 'working', 'w3 busy');
    await tool(d, lead, 'send_message', { to: 'w3', message: 'follow-up' }, 'f1');
    await tool(d, lead, 'stop_agent', { name: 'w3' });
    await until(() => w3.agent.status === 'stopped' && !w3.agent.record.outbox.length, 'w3 stopped');
    await d.service.closeStopped(Date.now() + 60_000);
    assert.ok(d.service.threads.of('w3'));

    // 5. Human participation (e.g. a person speaking or /stop) switches a spawned thread to the `human` delay.
    await tool(d, lead, 'spawn_agent', { name: 'w4', dir: d.work, task: 'reply HI4' }, 'w4');
    const w4 = d.service.threads.all.find((t) => t.agent.record.name === 'w4')!;
    const w4Room = d.client.channels.cache.get(w4.id) as FakeThread;
    await shows(w4Room, /^\*\*w4\*\*\nHI4$/);
    d.say(w4Room, 'ann', '// taking a look');
    await until(() => w4.record.humanParticipated === true, 'human noted');
    await tool(d, lead, 'stop_agent', { name: 'w4' });
    await until(() => w4.agent.status === 'stopped' && !w4.agent.record.outbox.length, 'w4 stopped');
    await d.service.closeStopped(Date.now() + 10 * 24 * 3600_000);
    assert.ok(d.service.threads.of('w4') && !w4Room.archived);

    // 6. Non-zero configurable delays close unattended and human threads at their respective thresholds.
    d.config.autoCloseStoppedMinutes = { unattended: 5, human: 60 };
    await tool(d, lead, 'spawn_agent', { name: 'w5', dir: d.work, task: 'reply HI5' }, 'w5');
    const w5 = d.service.threads.all.find((t) => t.agent.record.name === 'w5')!;
    await shows(d.client.channels.cache.get(w5.id) as FakeThread, /^\*\*w5\*\*\nHI5$/);
    await tool(d, lead, 'stop_agent', { name: 'w5' });
    await until(() => w5.agent.status === 'stopped' && !w5.agent.record.outbox.length && w5.record.stoppedAt !== undefined, 'w5 stopped');
    const t0 = w5.record.stoppedAt!;
    await d.service.closeStopped(t0 + 4 * 60_000);
    assert.ok(d.service.threads.of('w5'));
    await d.service.closeStopped(t0 + 5 * 60_000);
    assert.equal(d.service.threads.of('w5'), undefined);
    // w4 (humanParticipated) closes once 60 minutes pass from its stoppedAt.
    await d.service.closeStopped(w4.record.stoppedAt! + 59 * 60_000);
    assert.ok(d.service.threads.of('w4'));
    await d.service.closeStopped(w4.record.stoppedAt! + 60 * 60_000);
    assert.equal(d.service.threads.of('w4'), undefined);
  });

  test('/peers links cross-server agents point-to-point by id without leaking to siblings', async (d) => {
    const other = new FakeChannel(new FakeGuild(d.client, 'Away'), 'general');
    const [a, a2, b, b2] = [
      await d.agent('a'),
      await d.agent('a2'),
      await d.agent('b', { channel: other }),
      await d.agent('b2', { channel: other }),
    ];
    assert.match((await d.use(d.general, 'ann', 'peers', {}, 'list')).replies[0]!, /limited to the relay owner/);
    // Outside an agent thread, cross-server [server] targets are not offered and cannot be linked.
    assert.deepEqual(await d.complete(d.general, 'owner', 'peers', 'session', {}, 'allow'), []);
    assert.match((await d.use(d.general, 'owner', 'peers', { session: `agent:${b.agent.record.id}` }, 'allow')).replies[0]!, /inside an agent thread/);

    // One-way a -> Away/b: a2 still cannot see Away/b, and Away/b remains in a's allow choices as "(add reverse)".
    const aChoices = await d.complete(a.room, 'owner', 'peers', 'session', {}, 'allow');
    assert.ok(aChoices.includes(`agent:${b.agent.record.id}`));
    await d.use(a.room, 'owner', 'peers', { session: `agent:${b.agent.record.id}` }, 'allow');
    await tool(d, a.agent, 'send_message', { to: 'Away/b', message: 'one-way' });
    await assert.rejects(tool(d, a2.agent, 'send_message', { to: 'Away/b', message: 'nope' }, 'a2-try'), /no agent/);
    await assert.rejects(tool(d, b.agent, 'send_message', { to: 'Home/a', message: 'nope' }, 'b-try'), /no agent/);
    assert.ok((await d.complete(a.room, 'owner', 'peers', 'session', {}, 'allow')).includes(`agent:${b.agent.record.id}`));

    // Upgrade a <-> Away/b to bidirectional; b2 in Away still cannot reach Home/a.
    await d.use(a.room, 'owner', 'peers', { session: `agent:${b.agent.record.id}`, bidirectional: true }, 'allow');
    assert.ok(!(await d.complete(a.room, 'owner', 'peers', 'session', {}, 'allow')).includes(`agent:${b.agent.record.id}`));
    assert.match((await d.use(a.room, 'owner', 'peers', {}, 'list')).replies[0]!, /\*\*a\*\* ↔ \*\*Away\/b\*\*/);
    await tool(d, b.agent, 'send_message', { to: 'Home/a', message: 'reply' }, 'b-back');
    const lastOrigin = a.agent.record.inputs.at(-1)!.origin;
    assert.equal(lastOrigin.type === 'agent' && lastOrigin.name, 'Away/b');
    await assert.rejects(tool(d, b2.agent, 'send_message', { to: 'Home/a', message: 'nope' }, 'b2-try'), /no agent/);

    // Independent sibling a2 can also link to Away/b; revoking a <-> Away/b leaves a2 <-> Away/b intact.
    assert.ok((await d.complete(a2.room, 'owner', 'peers', 'session', {}, 'allow')).includes(`agent:${b.agent.record.id}`));
    await d.use(a2.room, 'owner', 'peers', { session: `agent:${b.agent.record.id}`, bidirectional: true }, 'allow');
    await d.use(a.room, 'owner', 'peers', { session: `agent:${b.agent.record.id}`, bidirectional: true }, 'revoke');
    await assert.rejects(tool(d, a.agent, 'send_message', { to: 'Away/b', message: 'gone' }, 'a-after'), /no agent/);
    await assert.rejects(tool(d, b.agent, 'send_message', { to: 'Home/a', message: 'gone' }, 'b-after'), /no agent/);
    await tool(d, a2.agent, 'send_message', { to: 'Away/b', message: 'still works' }, 'a2-ok');
    await tool(d, b.agent, 'send_message', { to: 'Home/a2', message: 'still works' }, 'b-to-a2');

    // Closing a2 prunes its peer links, and a new agent with the same name "a2" does not inherit them.
    await d.use(a2.room, 'owner', 'close');
    const a2New = await d.agent('a2');
    await assert.rejects(tool(d, a2New.agent, 'send_message', { to: 'Away/b', message: 'reborn' }, 'a2-new'), /no agent/);
    await assert.rejects(tool(d, b.agent, 'send_message', { to: 'Home/a2', message: 'reborn' }, 'b-new'), /no agent/);
  });
});

describe('long messages between agents', { concurrency: 4 }, () => {
  const paragraphs = Array.from({ length: 60 }, (_, n) => `Paragraph ${n} of the report, with | signs | and *stars*.`);
  const long = ['# Handover of `parser`', ...paragraphs].join('\n\n');
  const length = `${long.length.toLocaleString('en-US')} characters`;

  test('are folded on both sides, titled by their summary; the agent gets all of it', async (d) => {
    const [a, b] = [await d.agent('a'), await d.agent('b')];
    await tool(d, a.agent, 'send_message', { to: 'b', message: long, summary: 'Fixes reviewed;\ntwo *small* things left' });
    const sent = await shows(a.room, /📤/);
    const received = await shows(b.room, /📨/);
    await until(() => sent.content.includes(received.url) && received.content.includes(sent.url), 'the links');
    assert.equal(sent.content, `**a**\n📤 to [**b**](${received.url}) · Fixes reviewed; · ${length}`);
    assert.equal(received.content, `**📨 a**\nfrom [**a**](${sent.url}) · Fixes reviewed; · ${length}`);
    await reacts(received, '✅');
    assert.equal(d.processOf(b.agent).history.texts[0], promptText({ origin: { type: 'agent', id: '', name: 'a' }, text: long, files: [] }));
    assert.doesNotMatch(a.room.text + b.room.text, /Paragraph/);

    for (const [room, folded] of [[a.room, sent], [b.room, received]] as const) {
      let page = await d.press(folded, 'bob', 'Show message');
      let text = '';
      for (let n = 1; n < 10; n++) {
        const card = new FakeMessage(room, 'bot', page.payloads[0]);
        assert.equal(n === 1 ? page.payloads[0].flags : PRIVATE.flags, PRIVATE.flags);
        assert.match(card.content, new RegExp(`^-# \\[↩ Back to message\\]\\(${folded.url}\\) · page ${n} of \\d\n`));
        assert.ok(card.content.length <= 2000);
        text += card.content;
        if (card.components[0].components[1].disabled) break;
        page = await d.press(card, 'bob', 'Next ▶');
      }
      for (const line of paragraphs) assert.ok(text.includes(line), line);
    }
  });

  test('take their first line as the title without a summary; short ones are shown as they are', async (d) => {
    const [a, b] = [await d.agent('a'), await d.agent('b')];
    await tool(d, a.agent, 'send_message', { to: 'b', message: long }, '1');
    await shows(b.room, /\*\*📨 a\*\*\nfrom \S+ · Handover of parser · /);
    await tool(d, a.agent, 'send_message', { to: 'b', message: `${'w'.repeat(299)}😀${'w'.repeat(200)}` }, '2');
    await shows(b.room, / · w{100}… · 501 characters$/);
    await tool(d, a.agent, 'send_message', { to: 'b', message: '1\n2\n3\n4', summary: 'unused' }, '3');
    assert.deepEqual((await shows(b.room, /1\n2\n3\n4$/)).controls, {});
    await tool(d, a.agent, 'send_message', { to: 'b', message: '1\n2\n3\n4\n5' }, '4');
    await shows(b.room, / · 1 · 9 characters$/);
    d.processOf(b.agent).emit({ type: 'terminal-input', text: long, from: 'peer' });
    await shows(b.room, /📨 from \*\*peer\*\*, a native message · Handover of parser/);
    // People and answers to people are not folded.
    await d.agent('c', { options: { prompt: long } }).then(({ room }) => shows(room, /Paragraph 3 of/));
  });

  test('can still be opened, taken back and fail after a relay restart', async (d, dir) => {
    const [a, b] = [await d.agent('a'), await d.agent('b')];
    await d.use(b.room, 'ann', 'stop');
    await tool(d, a.agent, 'send_message', { to: 'b', message: long, summary: 'first' }, '1');
    await tool(d, a.agent, 'send_message', { to: 'b', message: `${long}!`, summary: 'second' }, '2');
    const [first, second] = [await shows(b.room, /first/), await shows(b.room, /second/)];
    await reacts(second, '⏳', '↩️');
    const next = await d.restarted(dir);
    assert.match((await next.press(first, 'ann', 'Show message')).replies[0]!, /Paragraph 0/);
    await next.service.onReaction({ message: { id: first.id, channelId: b.room.id }, emoji: { name: '↩️' } } as never, 'bob');
    await reacts(first, '🗑️');

    next.machine.onSubmit = (input, process) => (process.emit({ type: 'input-rejected', input: input.id, reason: 'too long' }), false);
    await next.use(b.room, 'ann', 'restart');
    const failure = await shows(b.room, /was not delivered: too long/);
    assert.ok(failure.content.includes(second.url));
    await reacts(second, '❌');
    assert.equal(b.room.log.filter((m) => /second/.test(m.content)).length, 1);
  });

  test('are read in full by an agent that may read the thread', async (d) => {
    const [a] = [await d.agent('a', { options: { mcps: 'discord-reader' } }), await d.agent('b')];
    await tool(d, a.agent, 'send_message', { to: 'b', message: long, summary: 'the report' });
    await until(() => d.service.threads.all.every((t) => t.agent.status === 'idle' && !t.agent.record.outbox.length), 'the end of the work');
    const read = await tool(d, a.agent, 'read_session', { target: 'b' });
    assert.ok(read.includes(`the report · ${length}\n${long}`));
  });
});

describe('a person who is needed', { concurrency: 4 }, () => {
  const MINUTE = 60_000;
  const reminders = (room: FakeThread) => room.log.filter((m) => m.content.startsWith('⏰'));

  test('is reminded once per request, also across a relay restart', async (d, dir) => {
    const { room, agent } = await d.agent('one');
    d.say(room, 'ann', '<@bot> ask');
    const question = await shows(room, /Which color/);
    await d.service.remind(Date.now() + 9 * MINUTE);
    assert.equal(reminders(room).length, 0);

    const next = await d.restarted(dir);
    room.failing = new Error('network');
    await next.service.remind(Date.now() + 11 * MINUTE);
    room.failing = undefined;
    await Promise.all([next.service.remind(Date.now() + 11 * MINUTE), next.service.remind(Date.now() + 11 * MINUTE)]);
    assert.deepEqual(reminders(room).map((m) => m.content), [`⏰ <@ann> **one** still waits for an answer to [a question](${question.url}).`]);
    const last = await next.restarted(dir);
    await last.service.remind(Date.now() + 60 * MINUTE);
    assert.equal(reminders(room).length, 1);

    // Each request has a reminder of its own.
    await last.press(question, 'ann', 'blue');
    await until(() => last.service.threads.of(agent.record.id)!.agent.status === 'idle', 'the end of the turn');
    last.processOf(agent).emit({ type: 'request', request: { id: 'p', type: 'plan', plan: '# Plan', choices: [{ id: 'yes', label: 'Go' }] } });
    await shows(room, /Go on with this plan/);
    await last.service.remind(Date.now() + 11 * MINUTE);
    assert.match(reminders(room).at(-1)!.content, /\[a plan\]/);
    assert.equal(reminders(room).length, 2);
  });

  test('is not reminded of what was answered, or of a process that is gone', async (d) => {
    const [one, two] = [await d.agent('one'), await d.agent('two')];
    for (const { room } of [one, two]) d.say(room, 'ann', '<@bot> ask');
    const process = d.processOf(one.agent);
    process.answer = () => true; // the CLI takes its time to confirm
    await d.press(await shows(one.room, /Which color/), 'bob', 'red');
    await shows(two.room, /Which color/);
    await d.use(two.room, 'ann', 'stop');
    await d.service.remind(Date.now() + 11 * MINUTE);
    assert.deepEqual([...reminders(one.room), ...reminders(two.room)], []);
  });

  test('finds waiting agents first in /status', async (d) => {
    const [one, two] = [await d.agent('one'), await d.agent('two')];
    d.say(two.room, 'ann', '<@bot> ask');
    const question = await shows(two.room, /Which color/);
    const lines = (await d.use(d.general, 'bob', 'status')).replies[0]!.split('\n');
    assert.deepEqual(lines, [
      '**2 agents** · 1 need a person',
      `<#${two.room.id}> **two** · fake · ✋ waiting for an answer to [a question](${question.url})`,
      `<#${one.room.id}> **one** · fake · 💤 idle`,
    ]);
  });
});

describe('found by using it', { concurrency: 4 }, () => {
  const questions = { id: 'r1', type: 'question' as const, questions: ['One?', 'Two?'].map((text, n) => ({
    id: `q${n}`, text, options: ['x', 'y'].map((id) => ({ id, label: id.toUpperCase() })), multiple: false, freeText: true })) };

  const subagents = (d: Desk, { record }: Agent) => (d.service as unknown as { c: { fleet: { subagentsOf(id: string): Agent[] } } }).c.fleet.subagentsOf(record.id);

  test('several questions go on after a relay restart', async (d, dir) => {
    const { room, agent } = await d.agent('one');
    const process = d.processOf(agent);
    const answers: unknown[] = [];
    process.answer = (id, answer, by) => { answers.push(answer); process.emit({ type: 'request-closed', id, by }); return true; };
    process.emit({ type: 'request', request: questions });
    const card = await shows(room, /One\?\*\* \(1\/2\)/);
    await d.press(card, 'ann', 'X');
    const again = await d.restarted(dir);
    await again.press(card, 'ann', 'Y');
    await until(() => /✅ X · Y/.test(card.content), 'the note');
    assert.deepEqual(answers, [{ type: 'answers', answers: { q0: { options: ['x'] }, q1: { options: ['y'] } } }]);
  });

  test('a reply to a question answers it; one to a permission prompt says how', async (d) => {
    const { room, agent } = await d.agent('one');
    const process = d.processOf(agent);
    const answers: unknown[] = [];
    process.answer = (id, answer, by) => { answers.push(answer); process.emit({ type: 'request-closed', id, by }); return true; };
    process.emit({ type: 'request', request: questions });
    const card = await shows(room, /One\?/);
    d.say(room, 'ann', 'neither', card);
    await until(() => /Two\?/.test(card.content), 'the second question');
    d.say(room, 'ann', 'both', card);
    await until(() => /✅ neither · both \(<@ann>\)/.test(card.content), 'the note');
    assert.deepEqual(answers, [{ type: 'answers', answers: { q0: { options: [], text: 'neither' }, q1: { options: [], text: 'both' } } }]);
    process.emit({ type: 'request', request: { id: 'r2', type: 'approval', title: 'Bash', detail: 'rm x', choices: [{ id: 'ok', label: 'Allow' }] } });
    d.say(room, 'ann', 'yes', await shows(room, /rm x/));
    await shows(room, /answered with its buttons/);
    assert.deepEqual(agent.record.inputs, []);
  });

  test('the first answer counts, and a long command can be read in full', async (d) => {
    const { room, agent } = await d.agent('one');
    const process = d.processOf(agent);
    const answers: unknown[] = [];
    process.answer = (_, answer) => { answers.push(answer); return true; };
    const detail = `${'echo step; '.repeat(200)}rm -rf /srv/data`;
    process.emit({ type: 'request', request: { id: 'r', type: 'approval', title: 'Bash', detail, choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }] } });
    const card = await shows(room, /🔐/);
    assert.match(card.content, /characters not shown …\][^]*rm -rf \/srv\/data\n```$/);
    assert.ok(card.content.length <= 2000);
    const pages = (await d.press(card, 'bob', 'Show all of it')).payloads[0];
    assert.equal(pages.flags, PRIVATE.flags);
    await d.press(card, 'ann', 'Allow');
    assert.match((await d.press(card, 'bob', 'Deny')).replies[0]!, /Already answered: Allow \(<@ann>\)/);
    process.emit({ type: 'request-closed', id: 'r', by: 'relay' });
    await until(() => /✅ Allow \(<@ann>\)/.test(card.content), 'the note');
    assert.deepEqual([answers, Object.keys(card.controls)], [[{ type: 'choice', choice: 'allow' }], ['Show all of it']]);
  });

  test('/close ends a subagent whatever waits for it', async (d) => {
    const { room, agent } = await d.agent('one');
    await tool(d, agent, 'spawn_subagent', { agent: 'fake', task: 'sleep 60000' });
    const [sub] = subagents(d, agent);
    await until(() => sub!.status === 'working', 'the subagent');
    await tool(d, agent, 'send_message', { to: sub!.record.name, message: 'sleep 60000' });
    await d.use(room, 'ann', 'close');
    await until(() => room.archived, 'the archiving');
    assert.equal(d.service.threads.of(agent.record.id), undefined);
    assert.deepEqual([sub!.status, sub!.record.inputs.at(-1)!.state.type], ['stopped', 'recalled']);
    assert.ok(!room.find(/\*\*one\*\* stopped/));
  });

  test('a stopped subagent does not go on with the next message', async (d) => {
    const { room, agent } = await d.agent('one');
    await tool(d, agent, 'spawn_subagent', { agent: 'fake', task: 'sleep 60000' });
    const [sub] = subagents(d, agent);
    await until(() => sub!.status === 'working', 'the subagent');
    await tool(d, agent, 'send_message', { to: sub!.record.name, message: 'sleep 60000' });
    const card = new FakeMessage(room, 'bot', (await d.use(room, 'bob', 'subagents')).payloads[0]);
    await d.press(card, 'bob', `Stop ${sub!.record.name}`);
    assert.equal(sub!.status, 'stopped');
    assert.deepEqual(sub!.record.inputs.map((i) => i.state.type), ['interrupted', 'recalled']);
    // It can be used again, and the tool says what was not read.
    await tool(d, agent, 'send_message', { to: sub!.record.name, message: 'sleep 60000' }, 'm2');
    await until(() => sub!.status === 'working', 'the subagent again');
    await tool(d, agent, 'send_message', { to: sub!.record.name, message: 'reply X' }, 'm3');
    assert.match(await tool(d, agent, 'stop_agent', { name: sub!.record.name }), /had not read its last queued message/);
  });

  test('whoever watches an agent hears of its end, although its thread closes by itself', async (d) => {
    const { agent } = await d.agent('lead', { user: 'owner' });
    for (const name of ['w1', 'w2']) {
      await tool(d, agent, 'spawn_agent', { name, dir: d.work, task: `reply DONE-${name}` }, name);
      await until(() => d.service.threads.of(name)?.agent.record.said === `DONE-${name}`, 'its answer');
      await tool(d, agent, 'watch_agent', { name }, `watch-${name}`);
    }
    await tool(d, d.service.threads.of('w1')!.agent, 'stop_agent');
    await until(() => agent.record.inputs.some((i) => /w1 has stopped and its thread was archived[^]*DONE-w1/.test(i.text)), 'the notice');
    // It stopped this one itself.
    await tool(d, agent, 'stop_agent', { name: 'w2' });
    await until(() => !d.service.threads.of('w2'), 'the closing');
    assert.ok(!agent.record.inputs.some((i) => /w2 has stopped/.test(i.text)));
    assert.deepEqual(agent.record.watches, []);
  });

  test('an agent in a private thread reaches those it starts, and the owner can link it to others', async (d) => {
    const { agent, thread, room } = await d.agent('boss', { user: 'owner' });
    Object.assign(room, { type: 12 }); // a private thread
    await tool(d, agent, 'spawn_agent', { name: 'kid', dir: d.work, task: 'reply HELLO' }, 'kid');
    const kid = d.service.threads.of('kid')!;
    await until(() => kid.agent.record.said === 'HELLO', 'its answer');
    await tool(d, kid.agent, 'send_message', { to: 'boss', message: 'reply OK' });

    const out = await d.agent('out', { user: 'owner' });
    await assert.rejects(tool(d, out.agent, 'send_message', { to: 'boss', message: 'x' }, 'm1'), /no agent/);
    const choice = `agent:${agent.record.id}`;
    assert.deepEqual(await d.complete(out.room, 'owner', 'peers', 'session', {}, 'allow'), [choice, `agent:${kid.agent.record.id}`]);
    assert.match((await d.use(out.room, 'owner', 'peers', { session: choice }, 'allow')).replies[0]!, /\*\*out\*\* ↔ \*\*boss\*\*/); // the way out is open anyway
    await tool(d, out.agent, 'send_message', { to: 'boss', message: 'reply IN' }, 'm2');
    assert.match((await d.use(out.room, 'owner', 'peers', {}, 'list')).replies[0]!, /\*\*out\*\* → \*\*boss\*\*|\*\*out\*\* ↔ \*\*boss\*\*/);
    await d.use(out.room, 'owner', 'peers', { session: `p2p:${out.agent.record.id}:${agent.record.id}` }, 'revoke');
    await assert.rejects(tool(d, out.agent, 'send_message', { to: 'boss', message: 'x' }, 'm3'), /no agent/);
    assert.ok(thread);
  });

  test('a one-way message says so, names its sender in full, and can be cut from both ends', async (d) => {
    const other = new FakeChannel(new FakeGuild(d.client, 'Away'), 'general');
    const [a, b] = [await d.agent('builder'), await d.agent('reviewer', { channel: other })];
    await d.use(a.room, 'owner', 'peers', { session: `agent:${b.agent.record.id}` }, 'allow');
    assert.match(await tool(d, a.agent, 'send_message', { to: 'Away/reviewer', message: 'look' }), /cannot write back/);
    const input = b.agent.record.inputs.at(-1)!;
    assert.match(promptText(input), /from="Home\/builder"[^]*You cannot reply/);
    assert.doesNotMatch(promptText(input), /To reply/);
    // "(add reverse)" adds the reverse, whatever the option says.
    assert.match((await d.use(a.room, 'owner', 'peers', { session: `agent:${b.agent.record.id}` }, 'allow')).replies[0]!, /↔/);
    const [link] = (await d.complete(a.room, 'owner', 'peers', 'session', {}, 'revoke')).filter((v) => v.startsWith(`p2p:${b.agent.record.id}`));
    assert.match((await d.use(a.room, 'owner', 'peers', { session: link! }, 'revoke')).replies[0]!, /\*\*builder\*\* can still message \*\*Away\/reviewer\*\*/);
    assert.match((await d.use(a.room, 'owner', 'peers', { session: link! }, 'revoke')).replies[0]!, /no such link/);
  });

  test('/status has pages, and an undecided message counts as one that needs a person', async (d) => {
    const agents = [];
    for (let n = 0; n < 40; n++) agents.push(await d.agent(`worker-with-a-long-name-${n}`));
    const { agent } = agents.at(-1)!;
    await agent.update((record) => { record.inputs.push({ id: 'x', origin: { type: 'person', user: 'ann' }, text: 'x', files: [], at: 0, state: { type: 'unknown' } }); });
    const asked = await d.use(d.general, 'ann', 'status');
    const [head, first] = asked.replies[0]!.split('\n');
    assert.match(head!, /^\*\*40 agents\*\* · 1 need a person · page 1 of \d$/);
    assert.match(first!, /worker-with-a-long-name-39.*❓/);
    const card = new FakeMessage(d.general as unknown as FakeThread, 'bot', asked.payloads[0]);
    const seen = new Set<string>();
    for (;;) {
      assert.ok(card.content.length <= 2000);
      for (const [, name] of card.content.matchAll(/\*\*(worker[\w-]+)\*\*/g)) seen.add(name!);
      if (card.components[0].components[1].disabled) break;
      await d.press(card, 'ann', '▶');
    }
    assert.equal(seen.size, 40);
    // From within a thread as well.
    assert.match((await d.use(agents[0]!.room, 'ann', 'status')).replies[0]!, /^\*\*worker-with-a-long-name-0\*\*/);
    assert.match((await d.use(agents[0]!.room, 'ann', 'status', { all: true })).replies[0]!, /^\*\*40 agents/);
  });

  test('/new refuses an unknown effort before it opens a thread', async (d) => {
    assert.match((await d.use(d.general, 'ann', 'new', { dir: d.work, name: 'two', effort: 'hihg' })).replies[0]!, /not supported/);
    assert.equal(d.service.threads.all.length, 0);
  });

  test('a question mentions whose messages the agent has read, not who wrote last', async (d) => {
    const { agent, room } = await d.agent('one', { user: 'owner' });
    d.say(room, 'ann', '<@bot> sleep 200');
    await until(() => agent.status === 'working', 'the turn');
    d.say(room, 'bob', '<@bot> ask');
    await shows(room, /^<@ann> <@bob> ❓/);
    d.say(room, 'owner', '<@bot> reply LATER'); // waits
    const process = d.processOf(agent);
    process.emit({ type: 'request', request: { id: 'r', type: 'approval', title: 'Bash', choices: [{ id: 'ok', label: 'Allow' }] } });
    await shows(room, /^<@ann> <@bob> 🔐/);
    // Nobody wrote to this one but its parent.
    await tool(d, agent, 'spawn_agent', { name: 'kid', dir: d.work, task: 'ask' });
    const kid = d.service.threads.all.find((t) => t.agent.record.name === 'kid')!;
    await shows(d.client.channels.cache.get(kid.id) as FakeThread, new RegExp(`^<@${kid.record.manager}> ❓`));
  });

  test('/usage answers at once, also while it reads the records', async (d) => {
    const release: (() => void)[] = [];
    d.readUsage = async ({ since, today, days, timezone, now }) => {
      await new Promise<void>((resolve) => release.push(resolve));
      return { ok: true, data: { today, since, days, timezone, fetchedAt: now!, daily: [], sessions: [], unpricedModels: [] } };
    };
    const command = d.use(d.general, 'owner', 'usage');
    await until(() => release.length === 1, 'the reading');
    release.shift()!();
    const asked = await command;
    assert.match(asked.replies[0]!, /⏳ Reading/);
    const card = new FakeMessage(d.general as unknown as FakeThread, 'bot', asked.payloads.at(-1));
    const refresh = d.press(card, 'owner', '🔄 Refresh');
    await until(() => release.length === 1, 'the reading');
    assert.ok(card.controls['⏳ Refreshing…']);
    await d.press(card, 'owner', '📅 Daily');
    assert.match(card.content, /Daily breakdown[^]*⏳ Reading/);
    release.shift()!();
    await refresh;
    assert.match(card.content, /Daily breakdown/);
    assert.doesNotMatch(card.content, /⏳/);
  });
});

describe('wide tables', { concurrency: 4, skip: !(await hasFont()) }, () => {
  const table = (name: string, columns = 3) => {
    const row = (cell: string) => `| ${Array(columns).fill(cell).join(' | ')} |`;
    return [row(name), row('---'), row('a cell with several words')].join('\n');
  };

  /** The file in a private reply: its name and text. */
  const file = async ({ payloads: [{ files: [sent], flags }] }: { payloads: any[] }): Promise<[string, string]> => {
    assert.equal(flags, PRIVATE.flags);
    return [sent.name, String(sent.attachment)];
  };

  test('become images with their text behind a button, also after a relay restart', async (d, dir) => {
    const { room, agent } = await d.agent('one');
    d.processOf(agent).emit({ type: 'text', text: `Before\n\n${table('First')}\n\nAfter\n\n${table('Second', 20)}` });
    const first = await shows(room, /\nBefore$/);
    const second = await shows(room, /\nAfter$/);
    assert.deepEqual([first.files, second.files], [['table.png'], ['table.md']]);
    const next = await d.restarted(dir);
    assert.deepEqual(await file(await next.press(first, 'bob', 'Show text')), ['table.md', table('First')]);
    assert.match((await file(await next.press(second, 'bob', 'Show text')))[1]!, /\| Second \|/);
  });

  test('and formulas, too', async (d) => {
    const { room, agent } = await d.agent('one');
    d.processOf(agent).emit({ type: 'text', text: 'For $x_i$:\n$$\\frac{a}{b}$$\nDone' });
    const formula = await shows(room, /\nFor xᵢ:$/);
    assert.deepEqual(formula.files, ['formula.png']);
    assert.deepEqual(await file(await d.press(formula, 'bob', 'Show text')), ['formula.md', '$$\\frac{a}{b}$$']);
    await shows(room, /\nDone$/);
  });

  test('are posted as text if Discord refuses the image, and hold up nothing', async (d) => {
    const { room, agent } = await d.agent('one');
    const send = room.send.bind(room);
    room.send = async (post) => {
      if (post.files?.length) throw new DiscordAPIError({ code: 50013, message: 'Missing Permissions' }, 50013, 403, 'POST', '', {});
      return send(post);
    };
    d.processOf(agent).emit({ type: 'text', text: `Before\n${table('First')}\nAfter` });
    await shows(room, /\nAfter$/);
    const [before, block, after] = room.log.slice(-3).map((m) => m.content);
    assert.match(before!, /\nBefore$/);
    assert.match(block!, /```\nFirst +│ First/);
    assert.match(after!, /\nAfter$/);
  });

  test('are neither lost nor repeated for ever after a failed post', async (d) => {
    const { room, agent } = await d.agent('one');
    const send = room.send.bind(room);
    let failures = 1;
    room.send = async (post) => {
      if (/After$/.test(post.content ?? '') && failures--) throw new Error('network');
      return send(post);
    };
    d.processOf(agent).emit({ type: 'text', text: `Before\n${table('First')}\n\n${table('Second')}\nAfter` });
    await until(() => /could not show text: network/.test(d.log.join()), 'the failure');
    await until(() => /\nAfter$/.test(room.log.at(-1)!.content), 'the rest', 12_000);
    assert.equal(room.log.filter((m) => /\nBefore$/.test(m.content)).length, 1);
    // The image without a text cannot be recognized: it comes twice, but not more often.
    assert.equal(room.log.filter((m) => m.files.length).length, 3);
  });
});

describe('todos', { concurrency: 4 }, () => {
  test('an agent notes one, and people see it, settle it and have it done', async (d) => {
    const { room, agent } = await d.agent('one');
    d.say(room, 'ann', '<@bot> sleep 300 X');
    await until(() => agent.status === 'working' && agent.record.inputs[0]!.state.type === 'read', 'the turn');
    for (const [n, text] of ['push it', 'look at Y', 'a mistake'].entries()) await tool(d, agent, 'todo_add', { text, ...(!n && { note: 'reply NOTE' }) }, `add-${n}`);
    const noted = await shows(room, /^-# 📌 Todo #3: a mistake$/);
    await d.press(noted, 'bob', 'Drop');
    assert.deepEqual(noted.controls, {});
    await shows(room, /^-# 🗑️ Todo #3 was dropped: a mistake \(<@bob>\)$/);

    const asked = await d.use(room, 'ann', 'todo');
    assert.equal(asked.payloads[0].flags, PRIVATE.flags);
    assert.equal(asked.replies[0], '📌 **Todos of one** · 2 pending\n- `#1` push it\n- `#2` look at Y');
    const list = new FakeMessage(room, 'bot', asked.payloads[0]);
    await d.press(list, 'ann', 'Open one…', { pick: ['1'] });
    assert.match(list.content, /^📌 \*\*#1\*\* push it\n-# pending · added <t:\d+:d> · \[the message\]\(https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+\)\nreply NOTE$/);
    const old = { ...list.controls };
    await d.press(list, 'ann', 'Done');
    assert.match(list.content, /1 pending\n- `#2` look at Y$/);
    assert.match((await d.press(list, 'ann', old['Drop']!)).replies[0]!, /#1 is done already/);

    await d.press(list, 'ann', 'Open one…', { pick: ['2'] });
    await d.press(list, 'ann', 'Do it now');
    await shows(room, /📋 Todo #2, from <@ann>\n> Do todo #2 now: look at Y$/);
    assert.deepEqual(agent.record.inputs.at(-1)!.origin, { type: 'person', user: 'ann' });
  });

  test('a person adds one, it survives a restart, and a fork does not get it', async (d, dir) => {
    const { room, agent } = await d.agent('one', { options: { prompt: 'reply X' } });
    await shows(room, /X$/);
    assert.match((await d.use(room, 'ann', 'todo', { add: 'later' })).replies[0]!, /Noted as #1/);
    await shows(room, /^-# 📌 Todo #1: later \(<@ann>\)$/);
    assert.equal(agent.record.inputs.length, 1);
    const next = await d.restarted(dir);
    assert.match((await next.use(room, 'ann', 'todo')).replies[0]!, /`#1` later$/);
    await next.use(room, 'ann', 'fork', { name: 'copy' });
    const copy = await until(() => next.service.threads.all.find((t) => t.agent.record.name === 'copy'), 'the fork');
    assert.equal(copy.agent.record.todos, undefined);
    assert.match((await next.use(room, 'ann', 'close')).replies[0]!, /Still to do were:\n- later$/);
  });

  test('a long list has pages, and every menu fits', async (d) => {
    const { room, agent } = await d.agent('one');
    for (let n = 1; n <= 10; n++) await tool(d, agent, 'todo_add', { text: `${n} ${'x'.repeat(190)}` }, `add-${n}`);
    const asked = await d.use(room, 'ann', 'todo');
    const list = new FakeMessage(room, 'bot', asked.payloads[0]);
    assert.ok(list.content.length <= 2000);
    assert.ok(list.components[0].components[0].options.every((o: { label: string }) => o.label.length <= 100));
    await d.press(list, 'ann', '▶');
    assert.match(list.content, /10 pending\n- `#9` 9 x+\n- `#10` 10 x+$/);
  });

  test('all:True shows those of the threads one may see', async (d) => {
    const { agent, room } = await d.agent('one');
    const hidden = new FakeChannel(d.guild, 'secret', ['ann']);
    const { agent: other } = await d.agent('two', { channel: hidden });
    assert.match((await d.use(room, 'bob', 'todo', { all: true })).replies[0]!, /Nothing is pending in this server/);
    await tool(d, agent, 'todo_add', { text: 'public' }, 'p');
    await tool(d, other, 'todo_add', { text: 'private' }, 's');
    assert.equal((await d.use(room, 'bob', 'todo', { all: true })).replies[0], `<#${room.id}>\n- \`#1\` public`);
    assert.match((await d.use(d.general, 'ann', 'todo')).replies[0]!, /public[\s\S]*private/);
  });
});

describe('/usage and /prefs timezone', { concurrency: 4 }, () => {
  test('/prefs saves, validates, autocompletes, and clears timezone', async (d) => {
    const tzChoices = await d.complete(d.general, 'ann', 'prefs', 'timezone', { timezone: '+8' });
    assert.ok(tzChoices.includes('Asia/Shanghai'));
    const defaultChoices = await d.complete(d.general, 'ann', 'prefs', 'timezone', { timezone: '' });
    assert.equal(defaultChoices[0], 'default');

    assert.match((await d.use(d.general, 'ann', 'prefs', { timezone: 'Mars/Base' })).replies[0]!, /Unknown timezone/);

    const saved = await d.use(d.general, 'ann', 'prefs', { timezone: 'Asia/Shanghai' });
    assert.match(saved.replies[0]!, /Saved: timezone[\s\S]*`Asia\/Shanghai` \(UTC\+8\)/);
    assert.equal(d.settings.data.userPrefs.ann?.timezone, 'Asia/Shanghai');

    const cleared = await d.use(d.general, 'ann', 'prefs', { timezone: 'default' });
    assert.match(cleared.replies[0]!, /server default/);
    assert.equal(d.settings.data.userPrefs.ann?.timezone, undefined);
  });

  test('/usage is owner-only, respects /prefs timezone, caches view switches, and resolves relay sessions', async (d) => {
    // Non-owner cannot use /usage or autocomplete its timezone.
    assert.match((await d.use(d.general, 'ann', 'usage')).replies[0]!, /limited to the relay owner/);
    assert.deepEqual(await d.complete(d.general, 'ann', 'usage', 'timezone', { timezone: '+8' }), []);
    assert.ok((await d.complete(d.general, 'owner', 'usage', 'timezone', { timezone: '+8' })).includes('Asia/Shanghai'));

    // One live agent and one archived agent, so Top Sessions can resolve both.
    const { agent: live } = await d.agent('live-worker', { user: 'owner' });
    const { agent: gone, room: goneRoom } = await d.agent('old-worker', { user: 'owner' });
    const liveSession = live.record.session!;
    const goneSession = gone.record.session!;
    await d.use(goneRoom, 'owner', 'close');

    // Provide live limits via backend.accountLimits.
    const fakeBackend = d.service.threads.all[0]!.agent.backend as { accountLimits?: () => Promise<string[]> };
    fakeBackend.accountLimits = async () => ['7-day limit: 42% used'];

    await d.use(d.general, 'owner', 'prefs', { timezone: 'Asia/Shanghai' });

    let calls = 0;
    let seenTz = '';
    d.readUsage = async ({ since, today, days, timezone, now }) => {
      calls++;
      seenTz = timezone;
      return {
        ok: true,
        data: {
          today,
          since,
          days,
          timezone,
          fetchedAt: now ?? Date.now(),
          unpricedModels: [],
          daily: [
            {
              date: today,
              cost: 123.45,
              tokens: 200_000_000,
              inputTokens: 10_000_000,
              outputTokens: 1_000_000,
              cacheReadTokens: 189_000_000,
              cacheCreationTokens: 0,
              byAgent: [{ name: 'fake', cost: 123.45, tokens: 200_000_000, inputTokens: 10_000_000, outputTokens: 1_000_000, cacheReadTokens: 189_000_000, cacheCreationTokens: 0 }],
              byModel: [{ name: 'model-1', cost: 123.45, tokens: 200_000_000, inputTokens: 10_000_000, outputTokens: 1_000_000, cacheReadTokens: 189_000_000, cacheCreationTokens: 0 }],
            },
          ],
          sessions: [
            { agent: 'fake', period: liveSession, sessionId: liveSession, cost: 80, tokens: 120_000_000, models: ['model-1'] },
            { agent: 'fake', period: `2026/12/26/rollout-${goneSession}`, sessionId: goneSession, cost: 43.45, tokens: 80_000_000, models: ['model-1'] },
          ],
        },
      };
    };

    const asked = await d.use(d.general, 'owner', 'usage', { days: 7 });
    assert.equal(seenTz, 'Asia/Shanghai');
    assert.equal(calls, 1);
    assert.equal(asked.payloads[0].flags, PRIVATE.flags);
    const replyPayload = asked.payloads.at(-1);
    assert.match(replyPayload.content, /Asia\/Shanghai.*\(UTC\+8\)/);
    assert.match(replyPayload.content, /7-day limit: 42% used/);
    assert.match(replyPayload.content, /\$123\.45/);

    // View switches work in a plain channel (no agent thread) and hit the cache.
    const card = new FakeMessage(d.general as unknown as FakeThread, 'bot', replyPayload);
    assert.match((await d.press(card, 'ann', '📅 Daily')).replies[0]!, /limited to the relay owner/);

    await d.press(card, 'owner', '📅 Daily');
    assert.equal(calls, 1);
    assert.match(card.content, /Daily breakdown/);

    await d.press(card, 'owner', '🤖 Models');
    assert.equal(calls, 1);
    assert.match(card.content, /`model-1` — \*\*\$123\.45\*\*/);

    await d.press(card, 'owner', '🔥 Sessions');
    assert.equal(calls, 1);
    assert.match(card.content, /\*\*live-worker\*\*/);
    assert.match(card.content, /\*\*old-worker\*\* \(archived\)/);

    // Refresh bypasses the cache.
    await d.press(card, 'owner', '🔄 Refresh');
    assert.equal(calls, 2);
  });

  test('/new and spawn_agent persist system_prompt and system_prompt_files across /fork and /close -> /resume', async (d, dir) => {
    const rolePath = join(d.work, 'role.md');
    const rulesPath = join(d.work, 'rules.md');
    const binPath = join(d.work, 'blob.bin');
    await writeFile(rolePath, 'Be concise.');
    await writeFile(rulesPath, 'Never guess.');
    await writeFile(binPath, Buffer.from([0x89, 0x50, 0x00, 0x47]));

    // Autocomplete suggests relative paths and supports comma-separated lists.
    assert.deepEqual(await d.complete(d.general, 'ann', 'new', 'system_prompt_files', { dir: d.work, system_prompt_files: 'ro' }), ['role.md']);
    assert.deepEqual(await d.complete(d.general, 'ann', 'new', 'system_prompt_files', { dir: d.work, system_prompt_files: 'role.md, ru' }), ['role.md, rules.md']);

    // Security & validation: rejects dataDir, missing files, binary files, and oversized combined prompts.
    for (const bad of [join(dir, 'data', 'token'), 'missing.md', 'blob.bin']) {
      const res = await d.use(d.general, 'ann', 'new', { dir: d.work, name: 'bad', system_prompt_files: bad });
      assert.match(res.replies.at(-1)!, /not found|not allowed|binary/);
    }
    d.config.maxSystemPromptChars = 15;
    const tooBig = await d.use(d.general, 'ann', 'new', { dir: d.work, name: 'big', system_prompt_files: 'role.md, rules.md' });
    assert.match(tooBig.replies.at(-1)!, /at most 15/);
    d.config.maxSystemPromptChars = 0; // 0 = unlimited

    const { room, agent } = await d.agent('one', {
      options: { prompt: 'reply HI', system_prompt: 'Always reply in haiku.', system_prompt_files: 'role.md, rules.md, role.md' },
    });
    await shows(room, /HI$/);
    assert.match(room.text, /system prompt: role\.md, rules\.md \+ inline/);
    assert.deepEqual(agent.record.systemPrompt, {
      text: 'Always reply in haiku.',
      files: [{ path: rolePath, text: 'Be concise.' }, { path: rulesPath, text: 'Never guess.' }],
    });
    const inst = d.processOf(agent).instructions ?? '';
    assert.match(inst, /Additional instructions from the user[\s\S]*<system-prompt-file path="[^"]*role\.md">\nBe concise\.\n<\/system-prompt-file>\n<system-prompt-file path="[^"]*rules\.md">\nNever guess\.\n<\/system-prompt-file>\nAlways reply in haiku\.$/);
    assert.doesNotMatch(inst, /<agent-instructions/);

    // /fork inherits system_prompt + file snapshots.
    await d.use(room, 'ann', 'fork', { name: 'one-fork' });
    const forked = d.service.threads.all.find((t) => t.agent.record.name === 'one-fork')!;
    await until(() => forked.agent.status === 'idle', 'fork start');
    assert.deepEqual(forked.agent.record.systemPrompt, agent.record.systemPrompt);
    assert.match(d.processOf(forked.agent).instructions ?? '', /<system-prompt-file path="[^"]*role\.md">\nBe concise\.\n<\/system-prompt-file>/);

    // spawn_agent reads system_prompt_files relative to child dir and attaches caller provenance.
    await tool(d, agent, 'spawn_agent', {
      name: 'helper',
      dir: d.work,
      task: 'reply READY',
      system_prompt: 'Only edit tests.',
      system_prompt_files: ['rules.md'],
    }, 'sp-1');
    const helper = d.service.threads.all.find((t) => t.agent.record.name === 'helper')!;
    await until(() => helper.agent.record.said === 'READY', 'helper ready');
    assert.deepEqual(helper.agent.record.systemPrompt, {
      text: 'Only edit tests.',
      files: [{ path: rulesPath, text: 'Never guess.' }],
      from: 'one',
    });
    assert.match(d.processOf(helper.agent).instructions ?? '', /<agent-instructions from="one">\n<system-prompt-file path="[^"]*rules\.md">\nNever guess\.\n<\/system-prompt-file>\nOnly edit tests\.\n<\/agent-instructions>$/);

    // /close -> restart -> /resume restores system_prompt and file snapshots.
    await d.use(room, 'ann', 'close');
    const next = await d.restarted(dir);
    await next.use(next.general, 'ann', 'resume', { agent: agent.record.id });
    const resumed = next.service.threads.of(agent.record.id)!;
    await until(() => resumed.agent.status === 'idle', 'resumed start');
    assert.deepEqual(resumed.agent.record.systemPrompt, agent.record.systemPrompt);
    assert.match(next.processOf(resumed.agent).instructions ?? '', /<system-prompt-file path="[^"]*role\.md">\nBe concise\.\n<\/system-prompt-file>/);
  });
});
