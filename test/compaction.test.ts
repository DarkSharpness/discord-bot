import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { claude } from '../src/agents/claude.ts';
import { Room, type RelayContext } from '../src/discord/room.ts';
import { Store } from '../src/store.ts';

const boundary = (trigger = 'auto', at = Date.now()) => ({
  type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', isSidechain: false,
  timestamp: new Date(at).toISOString(), compactMetadata: { trigger, preTokens: 220480, durationMs: 28026 },
});
const preCompact = (trigger = 'auto', at = Date.now()) => ({ hook_event_name: 'PreCompact', trigger, relay_received_at: at });

/** A Claude room following a transcript and an event log on disk. */
async function fixture(t: TestContext, busy: boolean) {
  const dir = await mkdtemp(join(tmpdir(), 'relay-compact-'));
  const record = Room.newRecord({ channelId: 't', guildId: 'g', name: 'bot', kind: 'claude', cwd: dir });
  const transcript = join(dir, 's.jsonl');
  Object.assign(record.agent, { status: 'running', sessionId: 's', transcript, transcriptOffset: 0 });
  const store = new Store(join(dir, 'state.json'));
  store.data.rooms.t = record;
  const room = new Room(record, {
    config: { dataDir: dir, agents: {} }, store, maySubmit: () => true, directoryFile: () => '', log: () => {},
  } as unknown as RelayContext);
  t.after(async () => {
    room.session.stopWatching();
    room['stopTyping']();
    await store.save();
    await rm(dir, { recursive: true, force: true });
  });
  const posts: string[] = [];
  const edits: string[] = [];
  room.post = async (post) => { posts.push(post.content); return { id: `m${posts.length}` } as never; };
  room.channel = async () => ({}) as never;
  (room['ctx'] as { poster: unknown }).poster = { edit: async (_: unknown, __: unknown, content: string) => void edits.push(content) };
  const session = room.session;
  session['progress'].busy = busy;
  const events = session['eventsFile'];
  await mkdir(dirname(events), { recursive: true });
  await writeFile(events, '');
  await writeFile(transcript, '');
  const hook = async (event: object) => { await appendFile(events, JSON.stringify(event) + '\n'); await session['pollEvents'](); };
  const log = async (row: object) => { await appendFile(transcript, JSON.stringify(row) + '\n'); await session['pollTranscript'](); };
  return { room, session, posts, edits, hook, log };
}

test('claude reports compactions, and its own helpers are not subagents', () => {
  assert.deepEqual(claude.parseHook(preCompact()), { type: 'compacting', auto: true });
  assert.deepEqual(claude.parseHook(preCompact('manual')), { type: 'compacting', auto: false });
  assert.deepEqual(claude.parseTranscript(boundary()), [{ type: 'compacted', auto: true, tokens: 220480, ms: 28026 }]);
  assert.deepEqual(claude.parseTranscript({ type: 'system', subtype: 'compact_boundary' }), [{ type: 'compacted', auto: false }]);
  assert.deepEqual(claude.parseTranscript({ type: 'system', subtype: 'informational' }), []);
  assert.equal(claude.parseHook({ hook_event_name: 'SubagentStop', agent_id: 'a1', agent_type: '' }), null);
  assert.equal((claude.parseHook({ hook_event_name: 'SubagentStop', agent_id: 'a1' }) as { type: string }).type, 'subagent-end');
});

test('an idle compaction posts one line when it is over', async (t) => {
  const { posts, edits, hook, log } = await fixture(t, false);
  await hook(preCompact());
  assert.deepEqual(posts, []);
  await hook({ hook_event_name: 'SubagentStop', agent_id: 'afd44973301adfbff', agent_type: '', relay_received_at: Date.now() });
  await log(boundary());
  assert.deepEqual(posts, ['-# 🗜️ Context auto-compacted while idle (was 220.5k tokens, took 28s). The conversation continues from a summary.']);
  assert.deepEqual(edits, []);
});

test('a compaction in the middle of a turn is announced, then the same line gets the result', async (t) => {
  const { session, posts, edits, hook, log } = await fixture(t, true);
  await hook(preCompact());
  assert.deepEqual(posts, ['-# 🗜️ Compacting the context…']);
  await log(boundary('auto', Date.now() + 5));
  assert.equal(posts.length, 1);
  assert.match(edits[0]!, /auto-compacted mid-task \(was 220\.5k tokens, took 28s\)/);
  assert.equal(session.busy, true);
});

test('a start read after its end is not announced', async (t) => {
  const { posts, edits, hook, log } = await fixture(t, true);
  const at = Date.now();
  await log(boundary('auto', at));
  await hook(preCompact('auto', at - 28_000));
  assert.equal(posts.length, 1);
  assert.match(posts[0]!, /mid-task/);
  assert.deepEqual(edits, []);
});

test('/compact posts only its result', async (t) => {
  const { posts, hook, log } = await fixture(t, true);
  await hook(preCompact('manual'));
  await log(boundary('manual'));
  assert.equal(posts.length, 1);
  assert.match(posts[0]!, /Context compacted \(was/);
});

test('a compaction that never ends is closed with the turn, and a failed edit falls back to a new line', async (t) => {
  const { room, session, posts, edits, hook, log } = await fixture(t, true);
  await hook(preCompact());
  session['sink'].turnEnded(false);
  await sleep(20);
  assert.deepEqual(edits, ['-# 🗜️ Compaction did not finish.']);
  session['progress'].busy = true;
  await hook(preCompact());
  (room['ctx'] as { poster: unknown }).poster = { edit: async () => { throw new Error('gone'); } };
  await log(boundary('auto', Date.now() + 5));
  assert.match(posts.at(-1)!, /mid-task/);
});
