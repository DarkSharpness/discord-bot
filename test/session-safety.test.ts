import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AgentSession, type AgentSink, type SessionContext } from '../src/agent-session.ts';
import { codex } from '../src/agents/codex.ts';
import { Relay } from '../src/discord/bot.ts';
import { Room } from '../src/discord/room.ts';
import type { Config } from '../src/config.ts';
import * as tmux from '../src/tmux.ts';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'relay-safety-'));
  const { PATH, CODEX_HOME } = process.env;
  process.env.PATH = dir;
  process.env.CODEX_HOME = dir;
  t.after(async () => {
    process.env.PATH = PATH;
    if (CODEX_HOME === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = CODEX_HOME;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, 'tmux'), '#!/bin/sh\n[ "$1" = new-session ]\n', { mode: 0o700 });
  const record = Room.newRecord({ guildId: 'g', channelId: 't', name: 'demo', kind: 'codex', cwd: dir }).agent;
  const received: string[] = [];
  const ctx = {
    dataDir: dir, launch: { command: '/fake', args: [] }, terminal: { width: 80, height: 30 },
    instructions: 'test', directoryFile: join(dir, 'dir'), save: async () => {}, claimedTranscripts: () => new Set<string>(),
    log: () => {},
  } as SessionContext;
  const sink = { text: async (s: string) => { received.push(s); } } as AgentSink;
  const session = new AgentSession(record, codex, sink, ctx);
  t.after(() => session.stopWatching());
  async function rollout(id: string, day = new Date().toISOString().slice(0, 10).replaceAll('-', '/')) {
    const folder = join(dir, 'sessions', day);
    await mkdir(folder, { recursive: true });
    const file = join(folder, 'rollout-' + id + '.jsonl');
    await writeFile(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd: dir, timestamp: new Date(), source: 'cli' } }) + '\n');
    return file;
  }
  return { dir, record, ctx, sink, session, received, rollout };
}

const message = (text: string, timestamp = new Date(), role = 'assistant') => JSON.stringify({
  timestamp, type: 'response_item', payload: { type: 'message', role, content: [{ type: 'output_text', text }] },
}) + '\n';

test('restart recovers historical usage by ID before any prompt and delivers only new output', async t => {
  const { record, session, rollout, received } = await fixture(t);
  const original = await rollout('original', '2025/01/01');
  await appendFile(original, message('old') + JSON.stringify({ payload: {
    type: 'token_count', info: { model_context_window: 250000, last_token_usage: { total_tokens: 234 } },
  } }) + '\n');
  record.sessionId = 'original';
  record.transcript = await rollout('unrelated');
  await session.start(record.sessionId);
  session.stopWatching();
  assert.equal(record.transcript, original);
  assert.match(await session.context(), /234 \/ 250000/);
  await appendFile(original, message('first'));
  await session['pollTranscript']();
  assert.deepEqual(received, ['first']);
});

test('missing resume never borrows a different ID or skips output written before discovery', async t => {
  const { record, session, rollout, received } = await fixture(t);
  await rollout('other');
  await session.start('expected');
  session.stopWatching();
  assert.equal(record.transcript, undefined);
  const file = await rollout('expected');
  await appendFile(file, message('history', new Date(0)) + message('first'));
  await session['discover']();
  await session['pollTranscript']();
  assert.deepEqual(received, ['first']);
});

test('fork ignores parent, concurrent launch and user text with a copied marker', async t => {
  const { record, session, rollout } = await fixture(t);
  record.sessionId = 'parent';
  record.transcript = await rollout('parent');
  await session.start('parent', true);
  session.stopWatching();
  assert.ok(record.rolloutMarker);
  assert.equal(record.sessionId, undefined);
  await appendFile(await rollout('other'), message(record.rolloutMarker, new Date(), 'user'));
  assert.equal(await codex.discover!(record, new Set()), null);
  const file = await rollout('child');
  await appendFile(file, message(record.rolloutMarker, new Date(), 'developer'));
  await session['discover']();
  assert.equal(record.transcript, file);
  assert.equal(record.sessionId, 'child');
});

test('two simultaneous polls cannot both publish a claim on the same file', async t => {
  const { record, ctx, sink } = await fixture(t);
  const records = [record, { ...record, id: 'second' }];
  const adapter = { ...codex, discover: async () => ({ sessionId: 's', transcript: '/shared' }) };
  const sessions = records.map(r => {
    r.status = 'running';
    return new AgentSession(r, adapter, sink, {
      ...ctx, claimedTranscripts: () => new Set(records.flatMap(other => other !== r && other.transcript ? [other.transcript] : [])),
    });
  });
  await Promise.all(sessions.map(s => s['discover']()));
  assert.equal(records.filter(r => r.transcript).length, 1);
});

test('creation reserves thread and case-insensitive name before awaiting Discord and releases on failure', async t => {
  const { dir } = await fixture(t);
  const relay = new Relay({ dataDir: dir, agents: {} } as Config);
  t.after(() => relay.client.destroy());
  const gate = Promise.withResolvers<Room>();
  let starts = 0;
  relay['launchAgent'] = async () => { starts++; return gate.promise; };
  const create = (name: string, id: string) => relay['createAgent']({
    name, channel: { id, isThread: () => true } as never, guildId: 'g', kind: 'codex', cwd: dir,
  });
  const first = create('one', 't');
  await assert.rejects(create('ONE', 'u'), /already exists/);
  await assert.rejects(create('two', 't'), /already starting/);
  assert.equal(starts, 1);
  gate.reject(new Error('failed'));
  await assert.rejects(first, /failed/);
  await assert.rejects(create('one', 't'), /failed/);
  assert.equal(starts, 2);
});

test('stale buttons and double clicks cannot answer the next question with identical options', async t => {
  const { session } = await fixture(t);
  const question = (n: number) => 'Question ' + n + '\n❯ 1. Yes\n  2. No';
  const keys: string[] = [];
  let screen = question(2);
  session.screen = async () => screen;
  session.keys = async key => { keys.push(key); screen = question(3); };
  assert.equal(await session.pressPanel(session.panelToken(question(1)), '1'), false);
  assert.deepEqual(keys, []);
  const token = session.panelToken(screen);
  assert.deepEqual(await Promise.all([session.pressPanel(token, '1'), session.pressPanel(token, '1')]), [true, false]);
  assert.deepEqual(keys, ['1']);
  const stale = session.panelToken(screen);
  await session.start();
  assert.equal(await session.pressPanel(stale, '1'), false);
});

test('tmux failure never propagates argv, env or stderr to the caller', async t => {
  const { dir } = await fixture(t);
  await writeFile(join(dir, 'tmux'), '#!/bin/sh\necho fake-secret >&2\nexit 7\n');
  await assert.rejects(tmux.newSession({
    name: 'test', cwd: dir, command: ['fake', 'fake-secret'], env: { KEY: 'fake-secret' }, width: 80, height: 30,
  }), (e: Error) => {
    assert.match(e.message, /exit 7/);
    assert.doesNotMatch(String(e.stack) + JSON.stringify(e), /fake-secret/);
    return true;
  });
});

test('a legacy unbound launch cannot guess ownership from cwd and time', async t => {
  const { rollout, record } = await fixture(t);
  await rollout('other');
  assert.equal(await codex.discover!(record, new Set()), null);
});

test('a current menu can still move the cursor and confirm the selected option', async t => {
  const { session } = await fixture(t);
  const keys: string[] = [];
  let screen = 'Question\n❯ 1. Yes\n  2. No';
  session.screen = async () => screen;
  session.keys = async key => {
    keys.push(key);
    if (key === 'Down') screen = 'Question\n  1. Yes\n❯ 2. No';
  };
  assert.ok(await session.pressPanel(session.panelToken(screen), '2'));
  assert.deepEqual(keys, ['2', 'Down', 'Enter']);
});

test('broken sibling rollouts do not prevent discovering the correct marker', async t => {
  const { record, session, rollout } = await fixture(t);
  await session.start();
  session.stopWatching();
  const broken = await rollout('broken');
  await appendFile(broken, '{"type":"response_item","payload":{"role":"developer","content":{}}}\n');
  const dir = await rollout('directory');
  await rm(dir);
  await mkdir(dir);
  const valid = await rollout('valid');
  await appendFile(valid, message(record.rolloutMarker!, new Date(), 'developer'));
  assert.equal((await codex.discover!(record, new Set()))?.sessionId, 'valid');
  record.sessionId = 'valid';
  assert.deepEqual(await codex.discoverSubagents!(record), []);
});
