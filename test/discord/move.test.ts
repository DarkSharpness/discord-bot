// The way from the old relay code to the new one and back, on made-up records.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import type { Attachment, Guild } from 'discord.js';
import { FakeBackend, FakeMachine } from '../../src/backends/fake/fake.ts';
import { loadDefaults, type Config } from '../../src/config.ts';
import { Document } from '../../src/core/document.ts';
import { Relay } from '../../src/discord/bot.ts';
import { convert, gone, isToStart, losses, markToStart, obstacle, saveOld } from '../../src/discord/move.ts';
import { Room } from '../../src/discord/room.ts';
import type { RoomRecord } from '../../src/store.ts';
import { temporary, until } from '../support/agent.ts';
import { FakeChannel, FakeClient, FakeGuild, FakeThread, interaction } from '../support/discord.ts';

function oldRoom(o: { mode?: string; channel?: string; guild?: string } = {}): RoomRecord {
  const record = Room.newRecord({ channelId: o.channel ?? 'c', guildId: o.guild ?? 'g', name: 'veteran', kind: 'claude', cwd: '/', model: 'opus', mode: o.mode ?? 'auto', mcps: ['discord-reader'] });
  Object.assign(record, { createdBy: 'ann', listen: true, spawnedBy: { id: 'boss', name: 'boss' }, relayMessages: ['11', '12'], checkpoints: [{ messageIds: ['11'], sessionId: 'S', uuid: 'U', at: 1 }] });
  Object.assign(record.agent, {
    sessionId: 'S',
    inbox: [
      { id: 'i1', noticeId: '21', origin: 'human', userId: 'ann', from: 'user', fromId: 'ann', text: 'reply ONE', at: 1 },
      { id: 'i2', noticeId: '22', from: 'boss', fromId: 'boss', text: 'reply TWO', at: 2 },
      { id: 'i3', from: 'watch on x', fromId: 'watch:x', text: 'startup', at: 3, startupAlert: { childAgentId: 'x', launchedAt: 1 } },
      { id: 'i4', from: 'opus-1', fromId: 'subagent:key', text: 'answer', at: 4, attempting: true },
    ],
  });
  return record;
}

it('converts everything that belongs to an agent', () => {
  const { agent, thread } = convert(oldRoom());
  assert.deepEqual([agent.name, agent.backend, agent.model, agent.profile, agent.mcps, agent.session, agent.parent], ['veteran', 'claude', 'opus', 'trusted', ['discord-reader'], 'S', 'boss']);
  assert.deepEqual(agent.inputs.map((i) => [i.id, i.ref, i.origin.type, i.state.type]), [['21', '21', 'person', 'queued'], ['22', '22', 'agent', 'queued'], ['i4', undefined, 'subagent', 'unknown']]);
  assert.deepEqual([thread.manager, thread.listen, thread.posted, thread.points], ['ann', true, ['11', '12'], [{ messages: ['11'], session: 'S', point: 'U' }]]);
});

it('a mode of the CLI needs a choice first; busy agents stay', () => {
  assert.throws(() => convert(oldRoom({ mode: 'acceptEdits' })), /neither plan nor trusted/);
  assert.equal(convert(oldRoom({ mode: 'acceptEdits' }), 'plan').agent.profile, 'plan');
  const record = oldRoom();
  assert.match(obstacle({ record, state: 'working' }, 0)!, /not idle/);
  assert.match(obstacle({ record, state: 'idle' }, 1)!, /private subagents/);
  assert.equal(obstacle({ record, state: 'idle' }, 0), undefined);
  Object.assign(record.agent, { status: 'running', progress: { background: 2, timers: 1 } });
  assert.match(losses(record).join(), /2 background commands.*1 scheduled/);
});

it('notices when the old process does not go away', async () => {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  await assert.rejects(gone([child.pid!], 200), new RegExp(`still there \\(pid ${child.pid}\\)`));
  child.kill();
  await gone([child.pid!]);
});

it('starts what was moved while the relay was not running, without a word', async () => {
  await using tmp = await temporary();
  const config: Config = { ...(await loadDefaults()), dataDir: join(tmp.dir, 'data'), token: '', owners: [], agentIdentities: false };
  const client = new FakeClient();
  const parent = new FakeChannel(new FakeGuild(client, 'Home'), 'general');
  const rooms = ['one', 'two'].map((name, i) => new FakeThread(parent, name, 11 + i));
  const dirs: string[] = [];
  for (const [i, room] of rooms.entries()) {
    const old = oldRoom({ channel: room.id, guild: room.guildId });
    Object.assign(old.agent, { handle: room.name, inbox: [] });
    const { agent, thread } = convert(old);
    const dir = join(config.dataDir, 'fleet', agent.id);
    dirs.push(dir);
    await saveOld(dir, old);
    await new Document(join(dir, 'thread.json'), thread).save();
    await new Document(join(dir, 'agent.json'), agent).save();
    if (i === 0) await markToStart(dir); // the other one had been stopped before
  }
  const relay = new Relay(config);
  Object.assign(relay.client, { channels: client.channels, guilds: client.guilds, user: client.user });
  const service = relay['rewritten'];
  const machine = new FakeMachine();
  (service['o'].backends as Map<string, unknown>).set('claude', new FakeBackend(machine));
  try {
    await service.load();
    await service.start();
    await until(() => !isToStart(dirs[0]!), 'the start');
    const [one, two] = rooms.map((room) => service.threads.in(room.id)!.agent);
    await until(() => one!.record.run?.phase === 'ready', 'the agent');
    assert.deepEqual([one!.record.session, two!.record.run, machine.processes.size], ['S', undefined, 1]);
    assert.deepEqual(rooms.map((room) => room.log.length), [0, 0]);
  } finally {
    await Promise.all(service.threads.all.map((t) => t.agent.stop()));
    service.stop();
  }
});

it('/move takes an agent over and gives it back; /new follows the setting', async () => {
  await using tmp = await temporary();
  const config: Config = { ...(await loadDefaults()), dataDir: join(tmp.dir, 'data'), token: '', owners: ['owner'], allowedUsers: ['owner', 'ann'], workspaceRoots: [tmp.dir], agentIdentities: false };
  const relay = new Relay(config);
  const client = new FakeClient();
  const room = new FakeThread(new FakeChannel(new FakeGuild(client, 'Home'), 'general'), 'veteran', 11);
  Object.assign(relay.client, { channels: client.channels, guilds: client.guilds, user: client.user });
  const machine = new FakeMachine();
  (relay['rewritten']['o'].backends as Map<string, unknown>).set('claude', new FakeBackend(machine));
  const record = oldRoom({ channel: room.id, guild: room.guildId });
  record.agent.inbox.pop();
  // Many turns: the first one, U, must still be there at the end.
  for (let n = 0; n < 120; n++) record.checkpoints!.push({ messageIds: [`m${n}`], sessionId: 'S', uuid: `U${n}`, at: 1 });
  relay['store'].data.rooms[room.id] = record;
  relay.rooms.set(room.id, new Room(record, relay['ctx']));
  const use = async (user: string, command: string, options = {}) => {
    const asked = interaction(room, user, { command, options });
    await relay['onInteraction'](asked.interaction);
    return asked.replies.at(-1)!;
  };
  const { threads } = relay['rewritten'];
  // What the old code keeps about the agent must survive both ways.
  const files = relay.rooms.get(room.id)!.session.stateDir;
  mkdirSync(files, { recursive: true });
  writeFileSync(join(files, 'events.jsonl'), '');
  try {
    assert.match(await use('ann', 'move'), /limited to the relay owner/);
    assert.match(await use('owner', 'move'), /`rewrite` is off/);
    config.rewrite = true;
    assert.match(await use('owner', 'move'), /would move to the rewritten relay/);
    assert.equal(threads.all.length, 0);

    assert.match(await use('owner', 'move', { confirm: true }), /Moved veteran/);
    const { agent } = threads.in(room.id)!;
    assert.deepEqual([relay.rooms.size, relay['store'].data.rooms, agent.record.id], [0, {}, record.agent.id]);
    await until(() => /ONE$/.test(room.text.split('\n---\n').find((t) => /ONE/.test(t)) ?? '') && /\nTWO$/m.test(room.text), 'the waiting messages');
    assert.equal(agent.record.session, 'S');

    // The old code would start a real process here.
    Room.prototype.restart = async function () {};
    await agent.post({ id: '31', ref: '31', origin: { type: 'person', user: 'ann' }, text: 'x', files: [] });
    await until(() => agent.record.inputs.every((i) => i.state.type === 'done'), 'the end of the work');
    await agent.stop();
    config.rewrite = false;
    const definitions: { name: string }[][] = [];
    await relay['registerCommands'](Object.assign(room.guild, { commands: { set: async (d: { name: string }[]) => definitions.push(d) } }) as unknown as Guild);
    assert.ok(definitions[0]!.some((d) => d.name === 'move'), 'the way back stays open');
    const message = room.from('ann', 'later');
    message.attachments.set('1', { name: 'notes.txt', size: 5, url: 'data:text/plain,hello' } as Attachment);
    await relay['rewritten'].onMessage(message);
    const attachment = agent.record.inputs.at(-1)!.files[0]!;
    assert.match(await use('owner', 'move', { confirm: true }), /Moved veteran back/);
    const back = relay['store'].data.rooms[room.id]!;
    assert.deepEqual([back.agent.id, back.agent.sessionId, back.agent.mode, back.createdBy, back.checkpoints!.some((p) => p.uuid === 'U')], [record.agent.id, 'S', 'auto', 'ann', true]);
    assert.deepEqual(back.agent.inbox.map((m) => [m.origin, m.userId, m.noticeId, m.text]), [['human', 'ann', message.id, `later\n\nAttached files:\n- ${attachment}`]]);
    assert.equal(readFileSync(attachment, 'utf8'), 'hello');
    assert.deepEqual([threads.all.length, relay.rooms.size, existsSync(join(config.dataDir, 'fleet', record.agent.id)), existsSync(join(files, 'events.jsonl'))], [0, 1, false, true]);

    const asks = (command: string, where: FakeChannel | FakeThread = room.parent) => relay['isForRewritten'](interaction(where, 'ann', { command }).interaction);
    assert.equal(asks('new'), false);
    config.rewrite = true;
    assert.deepEqual([asks('new'), asks('status'), asks('new', room)], [true, false, false]);
  } finally {
    await Promise.all(threads.all.map((t) => t.agent.stop()));
    relay['rewritten'].stop();
  }
});
