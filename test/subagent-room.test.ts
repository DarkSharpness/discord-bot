import { canContinue } from '../src/profiles.ts';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Room, type RelayContext } from '../src/discord/room.ts';
import type { ControlEntry } from '../src/mcp/server.ts';
import { Store } from '../src/store.ts';
import { SubagentManager } from '../src/subagents.ts';

/** An agent's room whose "codex" subagents are the shell script `script`. */
async function fixture(t: TestContext, script: string, kind = 'claude') {
  const dir = await mkdtemp(join(tmpdir(), 'relay-subroom-'));
  const command = join(dir, 'codex');
  await writeFile(command, `#!/bin/sh\ncat >/dev/null\n${script}\n`);
  await chmod(command, 0o755);
  const store = new Store(join(dir, 'state.json'));
  const rooms: Room[] = [];
  const owner = (id: string) => rooms.find((r) => r.record.agent.id === id);
  const subagents = new SubagentManager({
    dataDir: dir, command: () => command, limits: () => ({ running: 3, minutes: 1 }), log: () => {},
    canRun: (s) => canContinue(owner(s.owner)?.record.agent, s),
    resumed: (s) => void owner(s.owner)?.subagentStarted(s), finished: async (s, o) => owner(s.owner)?.subagentFinished(s, o),
  });
  const add = (name: string) => {
    const record = Room.newRecord({ channelId: name, guildId: 'g', name, kind, mode: kind === 'claude' ? 'auto' : 'bypass', cwd: dir });
    record.agent.status = 'running';
    store.data.rooms[name] = record;
    const room = new Room(record, {
      config: { dataDir: dir, agents: { codex: { mode: 'bypass' } }, maxAgentTurns: 50, agentMessageWindowMinutes: 1, maxReplyParts: 4, maxUploadBytes: 1000 },
      store, subagents, maySubmit: () => true, isAgent: (_: string, n: string) => n === 'codex-0002', spawnedAgent: () => undefined, directoryFile: () => '', log: () => {},
    } as unknown as RelayContext);
    const sent: string[] = [];
    const notices: string[] = [];
    room.session.send = async (text) => { sent.push(text); };
    room.notice = async (text) => { notices.push(text); return { id: 'n' } as never; };
    room.post = async () => { throw new Error('nothing else is posted'); };
    rooms.push(room);
    /** What the MCP server would get back for a control request. */
    const ask = async (entry: object) => {
      let reply: { ok: boolean; text: string } | undefined;
      room.session.reply = async (_id, r) => { reply = r; };
      await room['agentSent']({ id: Math.random().toString(36), at: Date.now(), ...entry } as ControlEntry);
      return reply!;
    };
    return { room, record, sent, notices, ask };
  };
  t.after(async () => {
    for (const r of rooms) { await subagents.drop(r.record.agent.id).saved; r.session.stopWatching(); r['stopTyping'](); }
    await store.save();
    await sleep(50);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const settle = async (sent: string[], n: number) => {
    for (let i = 0; i < 160 && sent.length < n; i++) await sleep(50).then(() => subagents.poll());
    assert.equal(sent.length, n);
  };
  return { ...add('bot'), add, subagents, settle, dir };
}

const spawn = { type: 'spawn-subagent', agent: 'codex', task: 'Review it' };
const ANSWER = `echo '{"type":"thread.started","thread_id":"x1"}'
echo '{"type":"item.started","item":{"type":"command_execution","command":"ls"}}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"found a bug"}}'`;
const SLOW = `echo '{"type":"thread.started","thread_id":"x1"}'; sleep 30`;

test('the user sees two lines; the answer goes to the agent only, and it can be continued', async (t) => {
  const { room, ask, settle, sent, notices, record } = await fixture(t, ANSWER);
  assert.match((await ask(spawn)).text, /^Started codex-0001\./);
  await settle(sent, 1);
  assert.equal(notices.length, 2);
  assert.equal(notices[0], '-# 🤖 subagent **codex-0001** (Review it) started');
  assert.match(notices[1]!, /codex-0001\*\* done .*1/);
  assert.doesNotMatch(notices.join(), /found a bug/);
  assert.match(sent[0]!, /<agent-message from="codex-0001"[\s\S]*"Review it"\), round 1: done[\s\S]*found a bug/);
  const { key } = room.subagents[0]!;
  assert.equal((await room.activitySteps(`${key}r1`))!.length, 1);
  assert.match((await ask({ type: 'message-subagent', target: 'CODEX-0001', message: 'more' })).text, /working on it/);
  await settle(sent, 2);
  assert.match(sent[1]!, /round 2: done/);
  // codex-0002 is the name of an agent: skipped.
  assert.match((await ask(spawn)).text, /codex-0003/);
  assert.equal(record.subagentCount, 3);
});

test('stop_agent ends its work without a report', async (t) => {
  const { ask, subagents, sent, notices } = await fixture(t, SLOW);
  await ask(spawn);
  assert.match((await ask({ type: 'stop', target: 'codex-0001' })).text, /Stopped codex-0001/);
  assert.match(notices.at(-1)!, /stopped/);
  await subagents.poll();
  assert.equal(sent.length, 0);
  assert.match((await ask({ type: 'stop', target: 'codex-0001' })).text, /not working \(stopped\)/);
});

test('/clear drops them and answers still waiting; ids are not reused', async (t) => {
  const { room, record, ask, sent, subagents } = await fixture(t, ANSWER);
  room.session.send = async () => { throw new Error('a dialog is open'); };
  await ask(spawn);
  for (let i = 0; i < 100 && !record.agent.inbox.length; i++) await sleep(50).then(() => subagents.poll());
  assert.equal(record.agent.inbox.length, 1);
  delete record.agent.inbox[0]!.attempting;
  await room['sink']().sessionChanged('clear');
  assert.deepEqual(record.agent.inbox, []);
  assert.deepEqual(room.subagents, []);
  assert.match((await ask({ type: 'message-subagent', target: 'codex-0001', message: 'x' })).text, /^codex-0001 no longer exists\.$/);
  assert.match((await ask({ type: 'message-subagent', target: 'codex-0009', message: 'x' })).text, /No agent or subagent/);
  assert.match((await ask(spawn)).text, /codex-0003/);
  assert.equal(sent.length, 0);
});

test('when the agent stops, so does their work, and it is told once it is back', async (t) => {
  const { room, record, ask, sent, settle } = await fixture(t, SLOW);
  await ask(spawn);
  await sleep(300); // its session is known
  record.agent.status = 'exited';
  await room['sink']().exited();
  assert.equal(room.subagents[0]!.status, 'stopped');
  record.agent.status = 'running';
  await settle(sent, 1);
  assert.match(sent[0]!, /round 1: stopped[\s\S]*conversation is kept/);
});

test('a fork neither inherits nor reaches them, is told why, and numbers its own after them', async (t) => {
  const { ask, add, sent, settle, record } = await fixture(t, ANSWER);
  await ask(spawn);
  const fork = add('fork');
  fork.record.subagentCount = fork.record.forkedSubagents = record.subagentCount!; // as launchAgent does
  assert.deepEqual(fork.room.subagents, []);
  for (const entry of [{ type: 'message-subagent', target: 'codex-0001', message: 'x' }, { type: 'stop', target: 'codex-0001' }]) {
    assert.deepEqual(await fork.ask(entry), { ok: false, text: 'codex-0001 was started before this conversation was forked and belongs to the original agent.' });
  }
  assert.match((await fork.ask(spawn)).text, /codex-0003/);
  await settle(sent, 1);
  await settle(fork.sent, 1);
  assert.match(fork.sent[0]!, /codex-0003/);
});

test('legacy approval modes cannot launch unattended tasks', async (t) => {
  const { ask, record, subagents } = await fixture(t, ANSWER, 'codex');
  record.agent.mode = 'on-request';
  assert.match((await ask(spawn)).text, /plan or trusted/);
  assert.equal(subagents.all.size, 0);
});

test('a tool the relay no longer has says so', async (t) => {
  const { ask } = await fixture(t, ANSWER);
  assert.match((await ask({ type: 'delegate', agent: 'codex', task: 'x' })).text, /restart/);
});

test('an answer is delivered once, even if its receipt was lost', async (t) => {
  const { room, ask, settle, sent, subagents } = await fixture(t, ANSWER);
  await ask(spawn);
  await settle(sent, 1);
  room.subagents[0]!.reported = false; // the relay died before it could save this
  await subagents.poll();
  await room.drain();
  assert.equal(sent.length, 1);
});

test('a failed inbox write cannot turn a retry into an unpersisted acknowledgement', async t => {
  const { room, ask, record } = await fixture(t, ANSWER);
  await ask(spawn);
  const sub = room.subagents[0]!;
  const store = room['ctx'].store;
  const original = store.save.bind(store);
  store.save = async () => { throw new Error('disk full'); };
  try {
    for (let i = 0; i < 2; i++) await assert.rejects(room.subagentFinished(sub, { steps: [] }), /disk full/);
  } finally { store.save = original; }
  await room.subagentFinished(sub, { steps: [] });
  assert.equal(record.agent.inbox.length, 1);
});

test('a downgrade blocks both queued and explicit follow-ups to a trusted child', async t => {
  const { record, ask, sent, settle, subagents } = await fixture(t, ANSWER);
  await ask(spawn);
  await settle(sent, 1);
  const sub = [...subagents.all.values()][0]!;
  assert.equal(sub.mode, 'bypass');
  sub.queue.push('queued before downgrade');
  record.agent.mode = 'plan';
  await subagents.poll();
  assert.deepEqual(sub.queue, []);
  await assert.rejects(subagents.message(sub, 'continue'), /incompatible/);
  assert.equal(sub.round, 1);
  assert.ok((await ask(spawn)).ok);
  assert.equal([...subagents.all.values()][1]!.mode, 'read-only');
  await settle(sent, 2);
});
