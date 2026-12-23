import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { claude } from '../src/agents/claude.ts';
import { Room, type RelayContext } from '../src/discord/room.ts';
import type { ControlEntry } from '../src/mcp/server.ts';
import { Store } from '../src/store.ts';

const MIN = 60_000;

/** A lead that spawned a worker; time is passed to checkWatches. */
async function fixture(t: TestContext, kind = 'claude') {
  const dir = await mkdtemp(join(tmpdir(), 'relay-watch-'));
  const store = new Store(join(dir, 'state.json'));
  const rooms: Room[] = [];
  const closed = new Set<string>(); // threads the lead may not see into
  const ctx = {
    config: { dataDir: dir, agents: {}, maxAgentTurns: 50, agentMessageWindowMinutes: 1, maxReplyParts: 4, maxUploadBytes: 1000, allowedUsers: [] },
    store, subagents: { of: () => [], drop: () => ({ rounds: [], saved: Promise.resolve() }) }, maySubmit: () => true, isAgent: () => true, directoryFile: () => '', log: () => {},
    canReach: (_: Room, to: Room) => !closed.has(to.name),
    agentRoom: (id: string) => rooms.find((r) => r.record.agent.id === id),
    spawnedAgent: (from: Room, name: string) => rooms.find((r) => r.name === name && r.record.spawnedBy?.id === from.record.agent.id),
    routeAgentMessage: async (from: Room, entry: { toId: string }) =>
      rooms.find((r) => r.record.agent.id === entry.toId)!.receive(entry as never, from.name, from.record.agent.id, 'url'),
  } as unknown as RelayContext;
  const sent: string[] = [];
  const add = (name: string, k: string, spawnedBy?: Room) => {
    const record = Room.newRecord({ channelId: name, guildId: 'g', name, kind: k, cwd: dir });
    record.agent.status = 'running';
    if (spawnedBy) record.spawnedBy = { id: spawnedBy.record.agent.id, name: spawnedBy.name };
    store.data.rooms[name] = record;
    const room = new Room(record, ctx);
    room.session.progress.known = true;
    room.post = async () => ({ id: 'm', url: 'url' }) as never;
    room.notice = async () => ({ id: 'n' }) as never;
    room['react'] = async () => {};
    room.session.send = async (text) => { if (name === 'lead') sent.push(text); };
    rooms.push(room);
    return room;
  };
  const lead = add('lead', 'claude');
  const worker = add('worker', kind, lead);
  t.after(async () => {
    for (const r of rooms) { r.session.stopWatching(); r['stopTyping'](); }
    await store.save();
    await rm(dir, { recursive: true, force: true });
  });
  const watch = async (target = 'worker', more: object = {}) => {
    let reply: { ok: boolean; text: string } | undefined;
    lead.session.reply = async (_id, r) => { reply = r; };
    await lead['agentSent']({ type: 'watch', id: 'x', target, at: Date.now(), ...more } as ControlEntry);
    return reply!;
  };
  const start = Date.now();
  /** Check at `minutes` after the start; returns the notices the lead has got so far. */
  const at = async (minutes: number) => {
    await lead.checkWatches(start + minutes * MIN);
    await lead.drain();
    return sent.length;
  };
  return { closed, dir, store, rooms, lead, worker, add, watch, at, sent };
}

test('an idle worker is reported once, with its last reply', async (t) => {
  const { worker, lead, watch, at, sent } = await fixture(t);
  worker.session.progress.background = 0;
  await worker['agentText']('All tests pass.\x1b');
  const reply = await watch();
  assert.match(reply.text, /worker is idle\.\nIts last reply:\nAll tests pass\.\nWatching/);
  assert.equal(await at(0.1), 0);
  assert.equal(await at(4.9), 0);
  assert.equal(await at(5.2), 1);
  assert.match(sent[0]!, /worker is idle \(for 5 min\)\. It has not messaged you[\s\S]*All tests pass\.[\s\S]*automatic notice/);
  assert.doesNotMatch(sent[0]!, /cannot see/);
  assert.equal(await at(30), 1);
  assert.deepEqual(lead.record.watches, []);
});

test('work the relay knows about is not idleness, and a new turn restarts the clock', async (t) => {
  const { worker, watch, at, sent } = await fixture(t);
  const { progress } = worker.session;
  progress.background = 1;
  assert.match((await watch()).text, /idle, but has 1 background command/);
  assert.equal(await at(0.1), 0);
  assert.equal(await at(20), 0);
  progress.background = 0;
  worker.session.subagents.set('s', { status: 'running' } as never);
  assert.equal(await at(30), 0);
  worker.session.subagents.clear();
  assert.equal(await at(31), 0);
  progress.lastPromptAt = Date.now() + 34 * MIN; // a short turn between two checks
  assert.equal(await at(35), 0);
  assert.equal(await at(39), 0);
  assert.equal(await at(40.1), 1);
  assert.match(sent[0]!, /for 5 min/);
});

test('a busy worker is reported at the time limit', async (t) => {
  const { worker, watch, at, sent } = await fixture(t);
  worker.session.progress.busy = true;
  await watch('worker', { idleMinutes: 5, maxMinutes: 30 });
  assert.equal(await at(29), 0);
  assert.equal(await at(30.1), 1);
  assert.match(sent[0]!, /still working after 30 min/);
});

test('a stopped or closed worker is reported at once, a prompt after a minute', async (t) => {
  const { worker, rooms, watch, at, sent } = await fixture(t);
  await watch();
  worker.session.progress.awaitingAnswer = true;
  assert.equal(await at(1), 0);
  assert.equal(await at(2.1), 1);
  assert.match(sent[0]!, /waiting for a person to answer a prompt/);
  await watch();
  worker.record.agent.status = 'exited';
  worker.record.agent.starting = true; // /restart
  assert.equal(await at(3), 1);
  worker.record.agent.starting = false;
  assert.equal(await at(3.1), 2);
  assert.match(sent[1]!, /worker is stopped/);
  assert.match((await watch()).text, /Not watching/);
  worker.record.agent.status = 'running';
  await watch();
  rooms.splice(rooms.indexOf(worker), 1);
  assert.equal(await at(4), 3);
  assert.match(sent[2]!, /thread was closed/);
});

test('a prompt of a CLI without an attention hook counts only if it is new', async (t) => {
  const { worker, watch, at } = await fixture(t, 'codex');
  worker.session.progress.busy = true;
  worker['askedAt'] = Date.now() - MIN;
  await watch();
  assert.equal(await at(5), 0);
  worker['askedAt'] = Date.now() + MIN;
  assert.equal(await at(6), 0);
  assert.equal(await at(7.1), 1);
});

test('a report from the worker ends the watch; what it waits for is named otherwise', async (t) => {
  const { lead, worker, add, watch, at, sent } = await fixture(t, 'codex');
  const other = add('other', 'claude');
  const message = (to: Room, text: string) => worker['agentSent']({ id: text, to: to.name, toId: to.record.agent.id, message: text, at: Date.now() });
  await watch();
  await message(lead, 'done');
  assert.deepEqual(lead.record.watches, []);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await at(60), 1); // the message itself
  await watch();
  await new Promise((r) => setTimeout(r, 5));
  await message(other, 'question');
  await at(61);
  assert.equal(await at(66.1), 2);
  assert.match(sent[1]!, /It messaged other and has had no message back\. The relay cannot see/);
});

test('only spawned agents can be watched; watches are saved, replaced and wait for a stopped lead', async (t) => {
  const { dir, lead, add, watch, at, store } = await fixture(t);
  add('stranger', 'claude');
  assert.equal((await watch('stranger')).ok, false);
  await watch();
  await watch('worker', { idleMinutes: 10 });
  const saved = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
  assert.deepEqual(saved.rooms.lead.watches.map((w: { idleMs: number }) => w.idleMs), [10 * MIN]);
  lead.record.agent.status = 'exited';
  assert.equal(await at(90), 0);
  assert.equal(lead.record.watches?.length, 1);
  assert.equal(store.data.rooms.lead!.agent.inbox.length, 0);
});

test('Claude tells at each turn end what still runs', () => {
  assert.deepEqual(claude.parseHook({ hook_event_name: 'Stop', background_tasks: [{ status: 'running' }, { status: 'completed' }], session_crons: [{}] }),
    { type: 'turn-end', background: 1, timers: 1 });
  assert.deepEqual(claude.parseHook({ hook_event_name: 'Stop' }), { type: 'turn-end' });
});

test('what a thread closed to the lead says or whom it messages is not passed on', async (t) => {
  const { closed, worker, add, watch, at, sent } = await fixture(t);
  const other = add('other', 'claude');
  await worker['agentText']('secret plan');
  closed.add('worker').add('other');
  assert.doesNotMatch((await watch()).text, /secret/);
  await new Promise((r) => setTimeout(r, 5));
  await worker['agentSent']({ id: 'q', to: 'other', toId: other.record.agent.id, message: 'q', at: Date.now() });
  await at(1);
  assert.equal(await at(7), 1);
  assert.match(sent[0]!, /worker is idle/);
  assert.doesNotMatch(sent[0]!, /secret|other/);
});

test('a reply from before /clear is not quoted', async (t) => {
  const { worker, watch } = await fixture(t);
  await worker['agentText']('old news');
  await worker['sink']().sessionChanged('clear');
  assert.doesNotMatch((await watch()).text, /old news/);
});
