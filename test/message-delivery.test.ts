import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { UserError } from '../src/agent-session.ts';
import { Room, type RelayContext } from '../src/discord/room.ts';
import { renderReply } from '../src/format/render.ts';
import { UncertainPaste } from '../src/tmux.ts';
import { Store } from '../src/store.ts';

async function fixture(t: TestContext, kind = 'codex') {
  const dir = await mkdtemp(join(tmpdir(), 'relay-delivery-'));
  t.after(async () => {
    room.session.stopWatching();
    room['stopTyping']();
    await Promise.all(room['reactions'].values());
    await store.save();
    await rm(dir, { recursive: true, force: true });
  });
  const record = Room.newRecord({ channelId: 't', guildId: 'g', name: 'bot', kind, cwd: dir });
  record.agent.status = 'running';
  const store = new Store(join(dir, 'state.json'));
  store.data.rooms.t = record;
  const room = new Room(record, {
    config: { dataDir: dir, agents: {}, maxAgentTurns: 3, agentMessageWindowMinutes: 1 },
    store, maySubmit: () => true, directoryFile: () => '', log: () => {},
  } as unknown as RelayContext);
  const sent: string[] = [];
  const notices: string[] = [];
  room.session.send = async text => { sent.push(text); };
  room.notice = async text => { notices.push(text); return {} as never; };
  const enqueue = (text: string, from = 'alice') => {
    record.agent.inbox.push({ id: 'msg', at: 42, text, from, fromId: 'id' });
  };
  return { dir, room, enqueue, record, sent, notices, store, session: room.session };
}

test('invalid escapes stay literal while later embeds and file links still work', async t => {
  const { dir } = await fixture(t);
  await writeFile(join(dir, '100%.png'), 'data');
  const bad = '![bad](100%.png) ![x](file:///a%ZZ) [broken](file:///x%E0%A4)';
  const output = await renderReply(bad + ' ![good](100%25.png) [doc](file:///ok%20file)', {
    cwd: dir, maxParts: 2, maxUploadBytes: 100,
  });
  assert.equal(output[0]?.content, bad + ' 📎 good doc (`/ok file`)');
  assert.deepEqual(output[0]?.files.map(f => f.name), ['100%.png']);
});

test('permanently invalid inbox messages are reported once without blocking or using a delivery slot', async t => {
  const { room, enqueue, record, sent, notices, dir } = await fixture(t);
  enqueue('bad\x1b[31m');
  enqueue('good');
  await room.drain();
  await room.drain();
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /control characters/);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /good/);
  assert.equal(record.agentDeliveries?.length, 1);
  const saved = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
  assert.deepEqual(saved.rooms.t.agent.inbox, []);
});

test('a malformed inbox item and a failed warning cannot stall the next message', async t => {
  const { room, enqueue, record, sent } = await fixture(t);
  record.agent.inbox.push({} as never);
  room.notice = async () => { throw new Error('offline'); };
  enqueue('valid');
  await room.drain();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /valid/);
});

test('menu and transport errors leave the queue intact and preserve order', async t => {
  const { room, enqueue, record, sent } = await fixture(t);
  enqueue('first');
  enqueue('second');
  const send = room.session.send;
  for (const error of [new UserError('menu open'), new Error('tmux unavailable')]) {
    room.session.send = async () => { throw error; };
    await room.drain();
    assert.deepEqual(record.agent.inbox.map(m => m.text), ['first', 'second']);
  }
  room.session.send = send;
  await room.drain();
  assert.equal(sent.length, 2);
  assert.match(sent[0]!, /first/);
  assert.match(sent[1]!, /second/);
});

test('long cross-server messages use the message ID for storage', async t => {
  const { room, enqueue, record, sent, dir } = await fixture(t);
  const body = 'a'.repeat(4000);
  enqueue(body, 'server/alice');
  await room.drain();
  const path = join(dir, 'messages', record.agent.id, '42-msg.md');
  assert.equal(await readFile(path, 'utf8'), body);
  assert.ok(sent[0]?.includes(path));
  assert.ok(sent[0]?.includes('server/alice'));
});

const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row) + '\n').join('');
const reply = (text: string) => ({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });
const turn = (type: string, turn_id: string) => ({ type: 'event_msg', payload: { type, turn_id } });

test('a failed reply does not replay a previous UTF-8 line or starve later replies', async t => {
  const { session, record, dir, notices } = await fixture(t);
  const file = record.agent.transcript = join(dir, 'rollout.jsonl');
  const prefix = ' \n{broken}\n' + lines(reply('你好'), reply('B'));
  await writeFile(file, prefix + lines(reply('C')) + '{"incomplete"');
  const seen: string[] = [];
  session['sink'].text = async text => {
    seen.push(text);
    if (text === 'B') throw new Error('uncertain');
  };
  await Promise.all([session['pollTranscript'](), session['pollTranscript']()]);
  assert.deepEqual(seen, ['你好', 'B', 'C']);
  assert.equal(record.agent.deliveryIssues?.[0]?.offset, Buffer.byteLength(prefix));
  assert.match(notices[0]!, /unconfirmed/);
});

test('outbox records are individually reserved before delivery, including control requests', async t => {
  const { session, record, dir } = await fixture(t);
  await mkdir(session.stateDir, { recursive: true });
  const first = lines({ type: 'spawn', id: 'one' });
  await writeFile(session['outboxFile'], first + lines({ type: 'stop', id: 'two' }));
  const seen: string[] = [];
  let persisted = 0;
  session['sink'].outgoing = async entry => {
    seen.push(entry.id);
    if (entry.id === 'one') {
      const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
      persisted = state.rooms.t.agent.pendingDeliveries[0].offset;
      throw new Error('lost acknowledgment');
    }
  };
  await session['pollOutbox']();
  await session['pollOutbox']();
  assert.equal(persisted, Buffer.byteLength(first));
  assert.deepEqual(seen, ['one', 'two']);
  assert.equal(record.agent.deliveryIssues?.length, 1);
  assert.deepEqual(record.agent.pendingDeliveries, []);
});

test('recovery reports an interrupted operation and continues after its saved position', async t => {
  const { room, session, record } = await fixture(t);
  const consumed = lines({ id: 'old' });
  await mkdir(session.stateDir, { recursive: true });
  await writeFile(session['outboxFile'], consumed + lines({ id: 'new' }));
  record.agent.outboxOffset = consumed.length;
  record.agent.pendingDeliveries = [{ stream: 'outbox', offset: consumed.length, at: 1 }];
  const seen: string[] = [];
  session['sink'].outgoing = async e => { seen.push(e.id); };
  room.restore();
  session.stopWatching();
  await session['pollOutbox']();
  assert.deepEqual(seen, ['new']);
  assert.equal(record.agent.deliveryIssues?.[0]?.offset, consumed.length);
});

test('a fast read and turn-end cannot be overtaken by slow Discord reactions', async t => {
  const { room, session, record } = await fixture(t);
  const gate = Promise.withResolvers<void>();
  const emojis: (string | null)[] = [];
  room['updateReaction'] = async (_, emoji) => { await gate.promise; emojis.push(emoji); };
  session.send = async text => {
    session['sink'].inputState(text, 'started');
    session['sink'].turnEnded();
  };
  await room.fromHuman('hello', { id: 'm', author: { id: 'user' } } as never);
  gate.resolve();
  await Promise.all(room['reactions'].values());
  assert.deepEqual(emojis, ['⏳', '👀', '✅']);
  assert.deepEqual(record.inFlight, []);
});

test('one identical prompt consumes only one item, short batches require whole inputs', async t => {
  const { room, record, session } = await fixture(t);
  for (const text of ['ok', 'ok', 'go']) await room.fromHuman(text, undefined, 'user');
  session['sink'].inputState('ok', 'started');
  assert.deepEqual(record.inFlight?.map(m => m.read), [true, false, false]);
  session['sink'].inputState('ok\ngo', 'absorbed');
  assert.deepEqual(record.inFlight?.map(m => m.read), [true, true, true]);
  await room.fromHuman('go', undefined, 'user');
  session['sink'].inputState('going', 'absorbed');
  session['sink'].turnEnded();
  assert.deepEqual(record.inFlight?.map(m => m.text), ['go']);
});

test('unacknowledged input becomes unknown and never completes just because a turn ended', async t => {
  const { room, session, record, sent } = await fixture(t);
  const emojis: (string | null)[] = [];
  room['updateReaction'] = async (_, emoji) => { emojis.push(emoji); };
  await room.fromHuman('hello', { id: 'm', author: { id: 'user' } } as never);
  record.inFlight![0]!.sentAt = 1;
  await room.drain();
  session['sink'].turnEnded();
  await Promise.all(room['reactions'].values());
  assert.deepEqual(emojis, ['⏳', '❓']);
  assert.deepEqual(sent, ['hello']);
});

test('adjacent Codex turns in one batch retain independent checkpoint IDs', async t => {
  const { room, session, record, dir } = await fixture(t);
  record.agent.sessionId = 'session';
  const file = record.agent.transcript = join(dir, 'rollout.jsonl');
  await writeFile(file, lines(...['a', 'b'].flatMap(id => [
    turn('task_started', id), reply(id), turn('task_complete', id),
  ])));
  room.post = async p => ({ id: p.content }) as never;
  await session['pollTranscript']();
  session['finishTurn'](true);
  assert.equal(room.checkpointFor('a')?.uuid, 'a');
  assert.equal(room.checkpointFor('b')?.uuid, 'b');
});

test('aborted or mismatched turns never create a checkpoint', async t => {
  const { room, session, record, dir } = await fixture(t);
  record.agent.sessionId = 'session';
  const file = record.agent.transcript = join(dir, 'rollout.jsonl');
  await writeFile(file, lines(turn('task_started', 'a'), reply('x'), turn('task_complete', 'wrong'),
    turn('task_started', 'b'), reply('y'), turn('turn_aborted', 'b')));
  room.post = async p => ({ id: p.content }) as never;
  await session['pollTranscript']();
  session['finishTurn'](true);
  assert.equal(record.checkpoints, undefined);
});

test('startup menu holds the initial task, peer input and human followup in order', async t => {
  const { room, session, sent, record, enqueue } = await fixture(t);
  room.beginStartup('first', 'u');
  enqueue('second');
  await room.fromHuman('third', undefined, 'u');
  session.waitUntilReady = async () => 'menu';
  await room.afterStart();
  assert.deepEqual(sent, []);
  session.waitUntilReady = async () => 'ready';
  await room.afterStart();
  assert.deepEqual(sent, ['first']);
  session['sink'].inputState('first', 'started');
  await room.drain();
  assert.equal(sent[0], 'first');
  assert.match(sent[1]!, /second/);
  assert.equal(sent[2], 'third');
  assert.equal(record.agent.starting, false);
});

test('an uncertain paste blocks later inputs, survives recovery and never retries', async t => {
  const { room, record, session, enqueue, sent } = await fixture(t);
  session.send = async text => { sent.push(text); throw new UncertainPaste(); };
  enqueue('first');
  enqueue('second');
  await room.drain();
  room.restore();
  session.stopWatching();
  await room.drain();
  assert.equal(record.agent.inputBlocked, true);
  assert.equal(sent.length, 1);
  assert.deepEqual(record.agent.inbox.map(m => m.text), ['second']);
  await assert.rejects(room.fromHuman('third'), /uncertain/);
});

test('failed human input leaves speaker, quota and spawn authority unchanged', async t => {
  const { room, record, session } = await fixture(t);
  room.lastSpeaker = 'previous';
  record.agentDeliveries = [123];
  session.send = async () => { throw new UserError('menu'); };
  await assert.rejects(room.fromHuman('try', undefined, 'other'), /menu/);
  assert.equal(room.lastSpeaker, 'previous');
  assert.deepEqual(record.agentDeliveries, [123]);
  assert.deepEqual(record.inFlight, []);
  assert.equal(room['requester'], undefined);
});

test('spawn uses the confirmed author, and the manager on mixed or missing identity', async t => {
  const { room, record, session } = await fixture(t);
  record.createdBy = 'manager';
  const request = () => ({ id: 'x', type: 'spawn' as const, at: Date.now(), name: 'new', dir: '.', task: 'test' });
  const users: string[] = [];
  room['ctx'].spawnAgent = async (_, __, user, attended) => { users.push(`${user}:${attended}`); return room; };
  room.beginStartup('initial', 'creator');
  session.waitUntilReady = async () => 'ready';
  await room.afterStart();
  await room['spawn'](request());
  session['sink'].inputState('initial', 'started');
  await room.fromHuman('next', undefined, 'other');
  await room['spawn'](request());
  session['sink'].inputState('next', 'absorbed');
  await room['spawn'](request());
  session['sink'].turnEnded();
  await room['spawn'](request());
  assert.deepEqual(users, ['manager:false', 'creator:true', 'manager:false', 'manager:false']);
  record.createdBy = undefined;
  await assert.rejects(room['spawn'](request()), /no recorded manager/);
});

test('Claude native ends separate replies even if both Stop hooks are late', async t => {
  const { room, session, record, dir } = await fixture(t, 'claude');
  record.agent.sessionId = 'session';
  const file = record.agent.transcript = join(dir, 'conversation.jsonl');
  await writeFile(file, lines(...['a', 'b'].flatMap(uuid => [
    { type: 'user', message: { content: 'question ' + uuid } },
    { type: 'assistant', uuid, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: uuid }] } },
  ])));
  room.post = async p => ({ id: p.content }) as never;
  await session['pollTranscript']();
  await session['onSignal']({ type: 'turn-end' }, 1);
  await session['onSignal']({ type: 'turn-start' }, 1);
  await session['onSignal']({ type: 'turn-end' }, 1);
  session['finishTurn'](true);
  assert.equal(room.checkpointFor('a')?.uuid, 'a');
  assert.equal(room.checkpointFor('b')?.uuid, 'b');
});

test('startup rechecks access for queued human messages before typing', async t => {
  const { room, session, sent, notices } = await fixture(t);
  room.beginStartup('initial', 'creator');
  await room.fromHuman('pending', undefined, 'removed');
  room['ctx'].maySubmit = (_, user) => user !== 'removed';
  session.waitUntilReady = async () => 'ready';
  await room.afterStart();
  assert.deepEqual(sent, ['initial']);
  session['sink'].inputState('initial', 'started');
  await room.drain();
  assert.deepEqual(sent, ['initial']);
  assert.match(notices[0]!, /permission denied/);
  assert.equal(room.lastSpeaker, 'creator');
});

test('startup input reserved during a crash is not automatically pasted on restore', async t => {
  const { room, session, sent, record } = await fixture(t);
  room.beginStartup('uncertain task', 'user');
  await room.fromHuman('later', undefined, 'user');
  record.agent.inbox[0]!.attempting = true;
  const restored = new Room(record, room['ctx']);
  restored.session.send = session.send;
  restored.restore();
  restored.session.stopWatching();
  await restored.drain();
  assert.equal(record.agent.inputBlocked, true);
  assert.deepEqual(record.agent.inbox.map(m => m.text), ['later']);
  assert.deepEqual(sent, []);
});

test('startup interrupted before typing resumes from the saved queue in order', async t => {
  const { room, session, sent, record, store } = await fixture(t);
  room.beginStartup('first', 'creator');
  await room.fromHuman('next', undefined, 'creator');
  await store.load();
  const saved = store.data.rooms[record.channelId]!;
  const restored = new Room(saved, room['ctx']);
  restored.session.send = session.send;
  restored.session.waitUntilReady = async () => 'ready';
  await restored.afterStart();
  assert.deepEqual(sent, ['first']);
  restored.session['sink'].inputState('first', 'started');
  await restored.drain();
  assert.deepEqual(sent, ['first', 'next']);
  assert.deepEqual(saved.agent.inbox, []);
});

test('identical pending text from different users lends nobody\'s access to a spawn', async t => {
  const { room, session } = await fixture(t);
  await room.fromHuman('start', undefined, 'a');
  await room.fromHuman('start', undefined, 'b');
  session['sink'].inputState('start', 'started');
  await assert.rejects(room['spawn']({ type: 'spawn', id: '1', name: 'new', dir: '.', task: 't', at: Date.now() }), /no recorded manager/);
});

test('a storage failure before the outbox reservation prevents execution', async t => {
  const { session, store, record } = await fixture(t);
  await mkdir(session.stateDir, { recursive: true });
  await writeFile(session['outboxFile'], lines({ id: 'x', type: 'spawn' }));
  let executions = 0;
  session['sink'].outgoing = async () => { executions++; };
  const save = store.save.bind(store);
  store.save = async () => { throw new Error('disk full'); };
  await assert.rejects(session['pollOutbox'](), /disk full/);
  store.save = save;
  assert.equal(executions, 0);
  assert.equal(record.agent.outboxOffset, 0);
  await session['pollOutbox']();
  assert.equal(executions, 1);
});

test('a repeated MCP request ID is not executed twice even after an uncertain result', async t => {
  const { session, record } = await fixture(t);
  await mkdir(session.stateDir, { recursive: true });
  const entry = { type: 'spawn', id: 'duplicate' };
  await writeFile(session['outboxFile'], lines(entry, entry));
  let attempts = 0;
  session['sink'].outgoing = async () => { attempts++; throw new Error('uncertain'); };
  await session['pollOutbox']();
  assert.equal(attempts, 1);
  assert.deepEqual(record.agent.recentOutboxIds, ['duplicate']);
});

test('a failed notification after spawning does not report the spawn as failed', async t => {
  const { room, session } = await fixture(t);
  await room.fromHuman('spawn', undefined, 'user');
  session['sink'].inputState('spawn', 'started');
  room['ctx'].spawnAgent = async () => room;
  room.notice = async () => { throw new Error('offline'); };
  const result = await room['spawn']({ type: 'spawn', id: '1', name: 'bot', dir: '.', task: 't', at: Date.now() });
  assert.match(result, /Started bot/);
});

test('an unexpected payload shape does not pin the transcript cursor', async t => {
  const { record, dir, session } = await fixture(t);
  const file = record.agent.transcript = join(dir, 'rollout.jsonl');
  const malformed = { type: 'response_item', payload: { type: 'message', role: 'assistant', content: {} } };
  const seen: string[] = [];
  session['sink'].text = async text => { seen.push(text); };
  await writeFile(file, lines(malformed, reply('next')));
  await session['pollTranscript']();
  await session['pollTranscript']();
  assert.deepEqual(seen, ['next']);
  assert.equal(record.agent.deliveryIssues?.[0]?.failed, true);
});

test('Claude absorbing another author after tool use preserves the active turn and its ambiguity', async t => {
  const { room, record, session } = await fixture(t, 'claude');
  await room.fromHuman('first', undefined, 'a');
  session['sink'].inputState('first', 'started');
  session.progress.replyIds.push('earlier');
  session.progress.lastPoint = 'tool-use';
  await room.fromHuman('second', undefined, 'b');
  await session['onItem']({ type: 'prompt', text: 'second' });
  assert.equal(room['ambiguous'], true);
  assert.equal(record.inFlight?.filter(m => m.read).length, 2);
  assert.deepEqual(session.progress.replyIds, ['earlier']);
  assert.equal(session.lastPoint, undefined);
});

test('a withdrawn long message cannot displace the next queued item during file I/O', async t => {
  const { room, enqueue, record, sent } = await fixture(t);
  enqueue('a'.repeat(4000));
  enqueue('survivor');
  record.agent.inbox[0]!.noticeId = 'withdraw';
  const pending = room.drain();
  assert.equal(await room.recallAgentMessage('withdraw', 'manager'), true);
  await pending;
  assert.deepEqual(record.agent.inbox.map(m => m.text), ['survivor']);
  await room.drain();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /survivor/);
});

/** Replay the two append-only streams independently, with no CLI or Discord calls. */
async function boundary(t: TestContext, kind: string, same = false) {
  const { room, record, dir, session } = await fixture(t, kind);
  const file = record.agent.transcript = join(dir, 'turns.jsonl');
  const hooks = join(session.stateDir, 'events.jsonl');
  await mkdir(session.stateDir, { recursive: true });
  const reactions: string[] = [];
  room['react'] = async (id, emoji) => { reactions.push(id + emoji); };
  room['updateTyping'] = () => {};
  room.drain = async () => {};
  for (const id of ['A', 'B']) {
    record.inFlight ??= [];
    record.inFlight.push({ id, userId: id, text: same ? 'ok' : id, read: false, state: 'waiting' });
  }
  const transcript = async (...rows: unknown[]) => {
    await appendFile(file, lines(...rows));
    await session['pollTranscript']();
  };
  const events = async (...rows: unknown[]) => {
    await appendFile(hooks, lines(...rows));
    await session['pollEvents']();
  };
  return { transcript, events, room, record, session, reactions };
}

const second = Date.parse('2026-12-24T00:00:25Z');
const agyInput = (step_index: number, text: string) => ({
  type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n' + text + '\n</USER_REQUEST>',
  step_index, created_at: new Date(second).toISOString(),
});
const startAgy = (step: number, lastUserInput: string) => ({
  hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: step + 1, lastUserInput, relay_received_at: second + 175,
});
const stopAgy = (lastUserInput: string) => ({ hookEventName: 'Stop', lastUserInput, relay_received_at: second + 26 });

for (const order of ['transcript first', 'hooks first', 'stop first', 'both transcripts first', 'both hooks first']) {
  for (const same of [false, true]) test('Agy consecutive turns: ' + order + (same ? ', identical prompts' : ''), async t => {
    const { transcript, events, session, room, reactions } = await boundary(t, 'agy', same);
    const a = same ? 'ok' : 'A', b = same ? 'ok' : 'B';
    if (order === 'both hooks first') await events(startAgy(0, a), stopAgy(a), startAgy(33, b), stopAgy(b));
    if (order === 'both transcripts first') await transcript(agyInput(0, a), agyInput(33, b));
    else await transcript(agyInput(0, a));
    if (order.startsWith('both')) {
      if (order === 'both hooks first') await transcript(agyInput(33, b));
      else await events(startAgy(0, a), stopAgy(a), startAgy(33, b), stopAgy(b));
    } else {
      await events(startAgy(0, a));
      if (order === 'transcript first') await transcript(agyInput(33, b));
      if (order === 'stop first') await events(stopAgy(a));
      else await events(stopAgy(a), startAgy(33, b));
      if (order !== 'transcript first') await transcript(agyInput(33, b));
      if (order === 'stop first') await events(startAgy(33, b));
      assert.equal(session.busy, true);
      assert.equal(room['requester'], 'B');
      assert.equal(room['ambiguous'], false);
      assert.deepEqual(reactions.filter(x => x.startsWith('B')), ['B👀']);
      await events(stopAgy(b));
    }
    session['finishTurn'](true);
    for (const id of ['A', 'B']) assert.deepEqual(reactions.filter(x => x.startsWith(id)), [id + '👀', id + '✅']);
    assert.equal(session.busy, false);
  });
}

test('Claude delayed Stop cannot consume the next input even when its Start arrives another poll later', async t => {
  const { transcript, events, session, room, reactions } = await boundary(t, 'claude');
  const prompt = (content: string) => ({ type: 'user', timestamp: new Date(second).toISOString(), message: { content } });
  const end = (uuid: string) => ({ type: 'assistant', uuid, message: { stop_reason: 'end_turn', content: [] } });
  await transcript(prompt('A'), end('a'), prompt('B'));
  await events({ hook_event_name: 'Stop', relay_received_at: second + 30 });
  session['finishTurn'](true);
  await events({ hook_event_name: 'UserPromptSubmit', relay_received_at: second + 50 });
  assert.equal(room['requester'], 'B');
  assert.deepEqual(reactions, ['A👀', 'A✅', 'B👀']);
  await transcript(end('b'));
  session['finishTurn'](true);
  assert.equal(reactions.at(-1), 'B✅');
});

test('Codex ignores an old completion while a different turn is active', async t => {
  const { transcript, session, reactions, room } = await boundary(t, 'codex');
  const prompt = (text: string) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  await transcript(turn('task_started', 'a'), prompt('A'), turn('task_complete', 'a'), turn('task_started', 'b'), prompt('B'), turn('task_complete', 'a'));
  session['finishTurn'](true);
  assert.equal(room['requester'], 'B');
  assert.equal(session.busy, true);
  await transcript(turn('task_complete', 'b'));
  session['finishTurn'](true);
  assert.deepEqual(reactions, ['A👀', 'A✅', 'B👀', 'B✅']);
});

test('Agy pending receipts survive a reload without restoring authority or replaying inputs', async t => {
  const { room, record, transcript, events, session } = await boundary(t, 'agy');
  await transcript(agyInput(0, 'A'));
  await events(startAgy(0, 'A'));
  await transcript(agyInput(33, 'B'));
  const restored = new Room(JSON.parse(JSON.stringify(record)), room['ctx']);
  const reactions: string[] = [];
  restored['react'] = async (id, emoji) => { reactions.push(id + emoji); };
  restored['updateTyping'] = () => {};
  restored.drain = async () => {};
  const file = join(session.stateDir, 'events.jsonl');
  await appendFile(file, lines(stopAgy('A'), startAgy(33, 'B')));
  await restored.session['pollEvents']();
  assert.equal(restored['requester'], undefined);
  assert.deepEqual(reactions, ['A✅']);
  assert.equal(restored.session.busy, true);
  await appendFile(file, lines(stopAgy('B')));
  await restored.session['pollEvents']();
  restored.session['finishTurn'](true);
  assert.deepEqual(reactions, ['A✅', 'B✅']);
});

test('Agy advancing during the flush delay cannot release the queue or stop the new invocation', async t => {
  const { room, session, transcript, events, reactions } = await boundary(t, 'agy');
  const effects: string[] = [];
  room.drain = async () => { effects.push('drain'); };
  session.kill = async () => { effects.push('kill'); };
  await transcript(agyInput(0, 'A'));
  room['stopAfterTurn'] = true;
  await events(startAgy(0, 'A'), stopAgy('A'), startAgy(33, 'B'));
  session['finishTurn'](true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(effects, []);
  assert.equal(session.busy, true);
  assert.equal(room['requester'], undefined);
  assert.deepEqual(reactions, ['A👀', 'A✅']);
  await transcript(agyInput(33, 'B'));
  await events(stopAgy('A'));
  session['finishTurn'](true);
  assert.equal(room['requester'], 'B');
  assert.equal(session.busy, true);
  assert.deepEqual(reactions, ['A👀', 'A✅', 'B👀']);
});

test('Agy never confirms a different input on a mismatched Stop', async t => {
  const { transcript, events, session, reactions } = await boundary(t, 'agy');
  await transcript(agyInput(0, 'A'));
  await events(startAgy(0, 'A'), stopAgy('other'));
  session['finishTurn'](true);
  assert.equal(session.busy, true);
  assert.deepEqual(reactions, ['A👀']);
  await events(stopAgy('A'));
  session['finishTurn'](true);
  assert.deepEqual(reactions, ['A👀', 'A✅']);
});

test('Claude hook-only completion still settles a turn when there is no native end', async t => {
  const { transcript, events, session, reactions } = await boundary(t, 'claude');
  await transcript({ type: 'user', message: { content: 'A' } });
  await events({ hook_event_name: 'Stop' });
  session['finishTurn'](true);
  assert.deepEqual(reactions, ['A👀', 'A✅']);
});

test('Agy receipts are invariant under every interleaving of two turns and flush timers', async () => {
  // Keep each file in order. A/B are transcript prompts and 0..3 are start/stop hooks.
  function* merge(a: string, b: string): Generator<string> {
    if (!a || !b) { yield a + b; return; }
    for (const rest of merge(a.slice(1), b)) yield a[0]! + rest;
    for (const rest of merge(a, b.slice(1))) yield b[0]! + rest;
  }
  for (const order of merge('AB', '0123')) for (const same of [true, false]) {
    // Five gaps between six records. In each gap the timer may or may not expire.
    for (let mask = 0; mask < 32; mask++) {
      const record = Room.newRecord({ channelId: 't', guildId: 'g', name: 'demo', kind: 'agy', cwd: tmpdir() });
      const room = new Room(record, {
        config: { dataDir: tmpdir(), agents: {} }, store: { save: async () => {} }, directoryFile: () => '',
      } as unknown as RelayContext);
      const { session } = room;
      const reactions: string[] = [];
      room['updateTyping'] = () => {};
      room.drain = async () => {};
      room['react'] = async (id, emoji) => { reactions.push(id + emoji); };
      record.inFlight = ['A', 'B'].map(id => ({ id, text: same ? 'ok' : id, read: false, agent: true, state: 'waiting' }));
      for (const [i, event] of [...order].entries()) {
        const step = 'A01'.includes(event) ? 0 : 33;
        const input = same ? 'ok' : step === 0 ? 'A' : 'B';
        if ('AB'.includes(event)) await session['onItem']({ type: 'prompt', text: input, step });
        else await session['onSignal']('02'.includes(event) ? { type: 'turn-start', step, input } : { type: 'turn-end', input }, 0);
        if (mask & (1 << i)) session['finishTurn'](true);
      }
      session['finishTurn'](true);
      const context = JSON.stringify({ order, same, mask });
      for (const id of ['A', 'B']) assert.deepEqual(reactions.filter(x => x.startsWith(id)), [id + '👀', id + '✅'], context);
      assert.equal(session.busy, false, context);
      assert.deepEqual(session.progress.agyTurns, [], context);
    }
  }
});
