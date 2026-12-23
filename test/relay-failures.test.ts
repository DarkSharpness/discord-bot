import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { codex, ignoredCodexRecord } from '../src/agents/codex.ts';
import { ReplyDeliveryError } from '../src/agent-session.ts';
import { Room, type RelayContext } from '../src/discord/room.ts';
import { readJsonl, reverseLines } from '../src/jsonl.ts';

test('Codex only skips known inert outer envelopes, never nested or quoted headers', () => {
  for (const [type, event] of [
    ['response_item', 'function_call_output'], ['response_item', 'custom_tool_call_output'],
    ['event_msg', 'exec_command_end'], ['event_msg', 'user_message'], ['event_msg', 'agent_message'],
    ['compacted', 'other'],
  ]) {
    const row = { timestamp: new Date().toISOString(), type, payload: { type: event, data: 'x' } };
    assert.equal(ignoredCodexRecord(JSON.stringify(row)), true);
    assert.deepEqual(codex.parseTranscript(row), []);
    assert.equal(codex.checkpoint?.(row), undefined);
    assert.equal(ignoredCodexRecord(JSON.stringify({ nested: row })), false);
  }
  for (const type of ['task_complete', 'task_started', 'turn_aborted', 'unknown', 'message']) {
    const row = { type: 'event_msg', payload: { type, body: '{"type":"exec_command_end"}' } };
    assert.equal(ignoredCodexRecord(JSON.stringify(row)), false);
  }
});

test('large tool output is skipped only when complete and only in Codex transcript mode', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-large-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'record.jsonl');
  await writeFile(file, '{"type":"response_item","payload":{"type":"custom_tool_call_output","output":"');
  const block = Buffer.alloc(1 << 20, 'x');
  for (let i = 0; i < 33; i++) await appendFile(file, block);
  const read = () => readJsonl(file, 0, undefined, Infinity, codex.ignoreOversizedTranscript);
  assert.equal((await read()).offset, 0);
  await appendFile(file, '"}}\n{"next":1}\n');
  const batch = await read();
  assert.equal(batch.oversized, undefined);
  assert.equal((await readJsonl(file, 0)).oversized, true);
  assert.deepEqual((await readJsonl(file, batch.offset)).records, [{ next: 1 }]);
  const rows = await Array.fromAsync(reverseLines(file, prefix => assert.ok(ignoredCodexRecord(prefix))));
  assert.deepEqual(rows, ['{"next":1}']);
});

const unavailable = () => Object.assign(new Error('private request details'), { status: 503 });
function fixture(mode = 'compact') {
  const record = Room.newRecord({ channelId: 't', guildId: 'g', name: 'bot', kind: 'codex', cwd: '.' });
  const calls: string[] = [];
  const room = new Room(record, {
    config: { dataDir: '.', agents: {}, showTools: mode },
    store: { save: async () => {} }, directoryFile: () => '', log: () => {},
    poster: { send: async (_: unknown, post: { content: string }) => {
      calls.push(post.content);
      if (post.content !== 'answer') throw unavailable();
      return { id: '1' };
    } },
  } as unknown as RelayContext);
  room.channel = async () => ({} as never);
  room['render'] = async content => [{ content }];
  return { room, calls };
}

test('overlapping failed timer and final card flush never suppress or duplicate the answer', async () => {
  for (const mode of ['compact', 'full']) {
    const { room, calls } = fixture(mode);
    room['agentTool']({ summary: 'Read' });
    const timer = assert.rejects(room['flushActivity'](), /private request/);
    await Promise.all([timer, room['agentText']('answer')]);
    assert.equal(calls.length, 2);
    assert.equal(calls[1], 'answer');
    assert.deepEqual(room['turnMessages'], ['1']);
  }
});

test('only pre-send lookup is retried, never an ambiguous POST', async () => {
  const { room, calls } = fixture();
  let attempts = 0;
  room.channel = async () => {
    if (++attempts === 1) throw unavailable();
    return {} as never;
  };
  await room['agentText']('answer');
  assert.equal(attempts, 2);
  await assert.rejects(room['agentText']('ambiguous'), error =>
    error instanceof ReplyDeliveryError && !error.unsent && error.message.includes('HTTP 503') && !error.message.includes('private'));
  assert.deepEqual(calls, ['answer', 'ambiguous']);
});

test('a failed destination lookup distinguishes unsent and partially sent replies', async () => {
  const { room, calls } = fixture();
  room.channel = async () => { throw Object.assign(new Error(), { status: 403 }); };
  await assert.rejects(room['agentText']('answer'), error => error instanceof ReplyDeliveryError && error.unsent);
  let n = 0;
  room.channel = async () => { if (n++) throw new Error(); return {} as never; };
  room['render'] = async () => [{ content: 'answer' }, { content: 'second' }];
  await assert.rejects(room['agentText']('ignored'), error =>
    error instanceof ReplyDeliveryError && !error.unsent && error.message.includes('2/2'));
  assert.deepEqual(calls, ['answer']);
});

test('a large Codex tool result preserves the checkpoint across both halves of the turn', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-turn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'turn.jsonl');
  const event = (type: string) => JSON.stringify({ type: 'event_msg', payload: { type, turn_id: 'turn' } }) + '\n';
  const reply = (text: string) => JSON.stringify({ type: 'response_item', payload: {
    type: 'message', role: 'assistant', content: [{ type: 'output_text', text }],
  } }) + '\n';
  await writeFile(file, event('task_started') + reply('before') + '{"type":"response_item","payload":{"type":"function_call_output","output":"');
  const block = Buffer.alloc(1 << 20, 'x');
  for (let i = 0; i < 33; i++) await appendFile(file, block);
  await appendFile(file, '"}}\n' + reply('after') + event('task_complete'));
  const { room } = fixture();
  const { session } = room;
  Object.assign(room.record.agent, { sessionId: 'session', transcript: file });
  session['sink'].busy = () => {};
  room.post = async post => ({ id: post.content }) as never;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await session['pollTranscript'](Infinity);
  t.mock.timers.tick(2000);
  session['finishTurn']();
  assert.deepEqual(room.checkpointFor('after')?.messageIds, ['before', 'after']);
});

test('a 503 during a real transcript poll warns once and continues to the next reply', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-post-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { room, calls } = fixture();
  const warnings: string[] = [];
  room.notice = async text => { warnings.push(text); return {} as never; };
  const file = room.record.agent.transcript = join(dir, 'reply.jsonl');
  await writeFile(file, ['lost', 'answer'].map(text => JSON.stringify({
    type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
  }) + '\n').join(''));
  await room.session['pollTranscript']();
  await room.session['pollTranscript']();
  assert.deepEqual(calls, ['lost', 'answer']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /part 1\/1 .*HTTP 503.*ref \d+/);
  assert.doesNotMatch(warnings[0]!, /private/);
});
