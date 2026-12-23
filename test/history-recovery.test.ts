import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { codex } from '../src/agents/codex.ts';
import { Room, type RelayContext } from '../src/discord/room.ts';
import { readJsonl, reverseLines } from '../src/jsonl.ts';
import { Store } from '../src/store.ts';

const line = (o: unknown) => JSON.stringify(o) + '\n';
const turn = (type: string, id = 'a') => line({ type: 'event_msg', payload: { type, turn_id: id } });
const reply = (text: string) => line({ type: 'response_item', payload: {
  type: 'message', role: 'assistant', content: [{ type: 'output_text', text }],
} });
const padding = () => line({ type: 'attachment', data: 'x'.repeat(2300000) });
const huge = () => line({ type: 'attachment', data: '字'.repeat(1500000) });

async function fixture(t: TestContext, kind = 'codex') {
  const dir = await mkdtemp(join(tmpdir(), 'relay-history-'));
  const file = join(dir, 'transcript.jsonl');
  const store = new Store(join(dir, 'state.json'));
  const record = Room.newRecord({ channelId: 't', guildId: 'g', name: 'bot', kind, cwd: dir });
  Object.assign(record.agent, { status: 'running', sessionId: 'native', transcript: file });
  store.data.rooms.t = record;
  const sent: string[] = [];
  const rooms: Room[] = [];
  function create() {
    const room = new Room(store.data.rooms.t!, {
      store, config: { dataDir: dir, agents: {}, maxReplyParts: 10, maxUploadBytes: 100 },
      subagents: { of: () => [], stopAll: async () => {} }, directoryFile: () => '', claimedTranscripts: () => new Set(), log: () => {},
    } as unknown as RelayContext);
    rooms.push(room);
    room.post = async p => { sent.push(p.content); return { id: p.content } as never; };
    room.session.screen = async () => 'ready';
    room.session['checkAlive'] = async () => {};
    room.session['pollSubagents'] = async () => {};
    return room;
  }
  t.after(async () => {
    for (const room of rooms) {
      room.session.stopWatching();
      room['stopTyping']();
    }
    await store.save();
    await rm(dir, { recursive: true, force: true });
  });
  const reload = async () => {
    await store.save();
    await store.load();
    const restored = create();
    restored.restore();
    restored.session.stopWatching();
    return restored;
  };
  const room = create();
  return { room, session: room.session, dir, file, sent, reload };
}

test('a long partial record consumes nothing until complete, then advances exactly once', async t => {
  const { file } = await fixture(t);
  const data = huge();
  await writeFile(file, data.slice(0, -1));
  assert.equal((await readJsonl(file, 0)).offset, 0);
  await appendFile(file, '\n' + line('next'));
  const batch = await readJsonl(file, 0);
  assert.equal(batch.records.length, 1);
  assert.equal(batch.offset, Buffer.byteLength(data));
  assert.deepEqual((await readJsonl(file, batch.offset)).records, ['next']);
});

test('oversized line is reported once, never parsed in fragments, and following output survives', async t => {
  const { file, session, sent } = await fixture(t);
  await writeFile(file, '');
  await truncate(file, 33 << 20);
  await appendFile(file, reply('fragment') + reply('following'));
  await session['pollTranscript'](Infinity);
  assert.equal(sent.length, 2);
  assert.match(sent[0]!, /32 MiB/);
  assert.equal(sent[1], 'following');
  assert.equal(session.record.deliveryIssues?.length, 1);
});

test('reverse lines handle UTF-8 split across chunks and missing final newline', async t => {
  const { file } = await fixture(t);
  const rows = ['first', 'ä'.repeat(200000), '字' + 'x'.repeat((256 << 10) - 1)];
  await writeFile(file, rows.join('\n'));
  const actual = await Array.fromAsync(reverseLines(file, () => assert.fail()));
  assert.deepEqual(actual, rows.reverse());
});

test('Codex verifies long metadata and recovers usage beyond the last 4 MiB', async t => {
  const { file, session, dir } = await fixture(t);
  const tokens = (used: number) => line({ payload: { type: 'token_count', info: {
    model_context_window: 400000, last_token_usage: { total_tokens: used },
  } } });
  await writeFile(file, line({ type: 'session_meta', payload: { id: 'native', source: 'cli', cwd: dir, data: 'a'.repeat(80000) } }) +
    line({ type: 'turn_context', payload: { model: 'test-model' } }) + tokens(3) + tokens(456) + huge());
  assert.equal((await codex.discover!(session.record, new Set()))?.transcript, file);
  const usage = await codex.context!({ transcript: file } as never);
  assert.match(usage, /456 \/ 400000/);
  assert.match(usage, /test-model/);
});

test('reattach gates input, keeps a busy turn and joins only its own reply IDs after recovery', async t => {
  const { file, session, sent, reload } = await fixture(t);
  await writeFile(file, turn('task_started') + reply('before'));
  await session['pollTranscript']();
  const restored = await reload();
  assert.equal(restored.state, 'syncing');
  assert.equal(restored.session.canType, false);
  assert.equal(restored.session.idle, false);
  await restored.session['tick']();
  assert.equal(restored.state, 'working');
  await appendFile(file, reply('after') + turn('task_complete'));
  await restored.session['tick']();
  restored.session['finishTurn'](true);
  assert.deepEqual(sent, ['before', 'after']);
  assert.deepEqual(restored.checkpointFor('before')?.messageIds, ['before', 'after']);
  assert.equal(restored.state, 'idle');
});

test('expired end timer waits for all offline output before creating a checkpoint', async t => {
  const { session, file, reload } = await fixture(t);
  await writeFile(file, turn('task_started') + reply('before') + turn('task_complete'));
  await session['pollTranscript']();
  session.progress.turnEndAt = 1;
  await appendFile(file, padding() + padding() + reply('late'));
  const restored = await reload();
  await restored.session['tick']();
  assert.deepEqual(restored.checkpointFor('late')?.messageIds, ['before', 'late']);
  assert.equal(restored.state, 'idle');
});

test('legacy busy signal is read silently and absent evidence stays unknown', async t => {
  const { session, file, sent, reload } = await fixture(t);
  await writeFile(file, turn('task_started') + reply('history'));
  session.record.transcriptOffset = Buffer.byteLength(turn('task_started') + reply('history'));
  delete session.record.progress;
  const restored = await reload();
  await restored.session['tick']();
  assert.equal(restored.state, 'working');
  assert.deepEqual(sent, []);
  await writeFile(file, '');
  delete restored.record.agent.progress;
  restored.record.agent.transcriptOffset = 0;
  const empty = await reload();
  await empty.session['tick']();
  assert.equal(empty.state, 'unknown');
  assert.equal(empty.session.idle, false);
});

test('interrupted delivery cannot turn partial replies into a checkpoint', async t => {
  const { file, session, reload } = await fixture(t);
  await writeFile(file, turn('task_started') + reply('partial'));
  await session['pollTranscript']();
  session.record.pendingDeliveries = [{ at: 1, stream: 'transcript', offset: session.record.transcriptOffset }];
  await appendFile(file, turn('task_complete'));
  const restored = await reload();
  await restored.session['tick']();
  restored.session['finishTurn'](true);
  assert.equal(restored.checkpointFor('partial'), undefined);
});

test('new CLI launch drops stale process state and drains final output once on kill using fake tmux', async t => {
  const { file, session, dir, sent } = await fixture(t);
  const path = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => { process.env.PATH = path; });
  await writeFile(join(dir, 'tmux'), '#!/bin/sh\n[ "$1" != has-session ]\n', { mode: 0o700 });
  session['ctx'].launch.command = '/fake';
  await mkdir(session.stateDir, { recursive: true });
  await writeFile(file, line({ type: 'session_meta', payload: { id: 'native', cwd: dir, source: 'cli' } }));
  Object.assign(session.progress, { busy: true, turnEndAt: 1, turnId: 'stale', replyIds: ['old'], awaitingAnswer: true });
  session['pendingSends'].set('old', { to: 'peer', text: 'old' });
  await session.start('native');
  session.stopWatching();
  assert.equal(session.idle, true);
  assert.deepEqual(session.progress.replyIds, []);
  assert.equal(session.progress.turnId, undefined);
  assert.equal(session['pendingSends'].size, 0);
  await appendFile(file, line({ ...JSON.parse(reply('last')), timestamp: new Date().toISOString() }));
  await session.kill();
  assert.equal(sent.filter(x => x === 'last').length, 1);
  assert.equal(session.record.status, 'exited');
});
