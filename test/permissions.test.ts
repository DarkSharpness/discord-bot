import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ChannelType } from 'discord.js';
import { Relay } from '../src/discord/bot.ts';
import { Room } from '../src/discord/room.ts';
import { accessLevel, promptDenial } from '../src/discord/routing.ts';
import { FORK_HERE } from '../src/discord/commands.ts';
import { agy } from '../src/agents/agy.ts';
import type { Config } from '../src/config.ts';

const acl = { allowedUsers: ['admin', 'member', 'manager'], allowedGuilds: ['open'], owners: ['admin'] };

test('session management does not bypass admission or grant global privileges', () => {
  assert.equal(accessLevel(acl, 'g', 'stranger', 'stranger'), 'denied');
  assert.equal(accessLevel(acl, 'open', 'stranger'), 'member');
  assert.equal(accessLevel(acl, 'g', 'member', 'manager'), 'member');
  assert.equal(accessLevel(acl, 'g', 'manager', 'manager'), 'manager');
  assert.equal(accessLevel(acl, 'g', 'admin', 'manager'), 'owner');
});

test('native session controls respect the manager boundary on chat and initial prompts', () => {
  for (const command of ['/rename test', '/restart', '/exit']) {
    assert.ok(promptDenial(command, false, 'codex'));
    assert.equal(promptDenial(command, true, 'codex'), undefined);
  }
  for (const manager of [false, true]) {
    assert.match(promptDenial('  /Rewind', manager, 'claude')!, /Discord/);
    assert.equal(promptDenial('Discuss /rewind', manager, 'claude'), undefined);
  }
  assert.ok(promptDenial('  /resume', true, 'codex'));
  assert.equal(promptDenial('/compact', false, 'codex'), undefined);
  assert.equal(promptDenial('Discuss /clear', false, 'codex'), undefined);
});

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'relay-acl-'));
  const relay = new Relay({ ...acl, agents: {}, guilds: [], dataDir: dir, workspaceRoots: [dir] } as unknown as Config);
  t.after(async () => { await relay.client.destroy(); await rm(dir, { recursive: true, force: true }); });
  const parent = (id: string, visible = true, publicChannel = true) => ({
    id, guildId: 'g', type: ChannelType.GuildText, guild: { roles: { everyone: 'everyone' }, members: { fetch: async ({ user }: { user: string }) => ({ id: user }) } },
    isDMBased: () => false, isThread: () => false, isTextBased: () => true,
    permissionsFor: (who: string) => ({ has: (key: string) => who === 'everyone' ? publicChannel : visible && key !== 'ManageThreads' }),
  });
  function add(id: string, channel = parent('p'), privateThread = false, kind = 'codex') {
    const record = Room.newRecord({ guildId: 'g', channelId: id, name: id, kind, cwd: dir });
    record.createdBy = 'manager';
    const room = new Room(record, relay['ctx']);
    relay.rooms.set(id, room);
    const thread = {
      ...channel, id, parent: channel, isThread: () => true,
      type: privateThread ? ChannelType.PrivateThread : ChannelType.PublicThread,
      members: { fetch: async () => { throw new Error('not a member'); } },
    };
    relay.client.channels.cache.set(id, thread as never);
    return room;
  }
  return { relay, parent, add, dir };
}

test('management entry points deny before mutating the session or updating buttons', async t => {
  const { relay, add } = await fixture(t);
  const room = add('r');
  const i = { guildId: 'g', channelId: 'r', user: { id: 'member' }, options: { getString: () => 'new-name' } };
  for (const commandName of ['restart', 'rename', 'kill', 'close', 'listen']) {
    await assert.rejects(relay['command']({ ...i, commandName } as never), /Only the manager/);
  }
  room.record.checkpoints = [{ messageIds: ['1'], sessionId: 'session', uuid: 'point', at: 0 }];
  const button = { ...i, customId: 'relay:restart:r:r:' };
  await assert.rejects(relay['button'](button as never), /Only the manager/);
  await assert.rejects(relay['button']({ ...button, channelId: 'other' } as never), /no longer/);
  assert.equal(room.name, 'r');
  assert.equal(relay['canManage'](room, 'admin'), true);
  assert.equal(relay['canManage'](room, 'manager'), true);
});

test('Fork from here pins even the latest idle checkpoint', async t => {
  const { relay, add } = await fixture(t);
  for (const kind of ['claude', 'codex']) {
    const room = add(kind, undefined, false, kind);
    const cp = { messageIds: ['1'], sessionId: 'session', uuid: 'point', at: 0 };
    room.record.agent.sessionId = cp.sessionId;
    room.record.checkpoints = [cp];
    Object.defineProperty(room.session, 'idle', { get: () => true });
    const i = {
      guildId: 'g', channelId: kind, user: { id: 'manager' }, targetId: '1', targetMessage: { url: 'link' },
      deferReply: async () => {}, editReply: async () => {},
    };
    await assert.rejects(relay['fromHere']({ ...i, commandName: '⏪ Rewind to here' } as never), /no longer available/);
    const forks: unknown[] = [];
    relay['forkAgent'] = async (_, id, opts) => { forks.push([id, opts.checkpoint]); return room; };
    await relay['fromHere']({ ...i, commandName: FORK_HERE } as never);
    assert.deepEqual(forks, [['session', 'point']]);
  }
});

test('fork checks destination and workspace before copying a checkpoint', async t => {
  const { relay, add, parent } = await fixture(t);
  const room = add('r');
  const opts = { member: 'member', channelId: 'dest', checkpoint: 'point' };
  await assert.rejects(relay['forkAgent'](room, 's', { ...opts, prompt: '/clear' }), /Discord/);
  relay.client.channels.cache.set('dest', parent('dest', false) as never);
  await assert.rejects(relay['forkAgent'](room, 's', opts), /visible destination/);
  relay.client.channels.cache.set('dest', parent('dest') as never);
  const secret = add('secret', parent('hidden', true, false));
  await assert.rejects(relay['forkAgent'](secret, 's', opts), /private conversations/);
  room.record.agent.cwd = '/';
  await assert.rejects(relay['forkAgent'](room, 's', opts), /outside the workspace/);
});

test('fork retains source management even through a second fork and preserves private thread type', async t => {
  const { relay, add, parent } = await fixture(t);
  const channel = parent('p');
  const source = add('r', channel, true);
  // No Discord, tmux, or model calls. Only stub the boundaries of the actual creation path.
  let n = 0;
  Object.assign(channel, { threads: { create: async (options: { type: ChannelType }) => {
    assert.equal(options.type, ChannelType.PrivateThread);
    const id = 'fork' + (++n);
    const thread = { ...relay.client.channels.cache.get('r'), id, members: { add: async () => {} } };
    relay.client.channels.cache.set(id, thread as never);
    return thread;
  } } });
  t.mock.method(source.session.constructor.prototype, 'start', async () => {});
  t.mock.method(Room.prototype, 'notice', async () => {});
  t.mock.method(Room.prototype, 'afterStart', async () => {});
  const fork = await relay['forkAgent'](source, 's', { member: 'member' });
  assert.equal(fork.record.createdBy, 'manager');
  assert.equal(fork.lastSpeaker, 'member');
  assert.equal(relay['canManage'](fork, 'member'), false);
  const next = await relay['forkAgent'](fork, 's2', { member: 'admin' });
  assert.equal(next.record.createdBy, 'manager');
  delete source.record.createdBy;
  const legacy = await relay['forkAgent'](source, 's', { member: 'member', name: 'legacy' });
  assert.equal(legacy.record.createdBy, undefined);
});

test('directory and live routing exclude unknown channels and other private threads', async t => {
  const { relay, add, dir } = await fixture(t);
  const pub = add('pub');
  const a = add('a', undefined, true);
  const b = add('b', undefined, true);
  assert.equal(await relay['canUserViewRoom'](a, 'member'), false);
  assert.equal(relay['canAgentReach'](a, b), false);
  assert.equal(relay['canAgentReach'](a, pub), true);
  assert.equal(relay['canAgentReach'](pub, a), false);
  const legacy = join(dir, 'legacy.json');
  relay['legacyDirectories'].set('g', [legacy]);
  const names = async (file: string) => JSON.parse(await readFile(file, 'utf8')).agents.map((a: { name: string }) => a.name);
  const file = relay['ctx'].directoryFile('g', 'a');
  await relay['refreshDirectories']();
  assert.deepEqual(await names(file), ['pub', 'a']);
  assert.deepEqual(await names(legacy), ['pub']);
  relay.client.channels.cache.delete('a');
  assert.equal(relay['canAgentReach'](a, pub), false);
  await relay['refreshDirectories']();
  assert.deepEqual(await names(file), []);
});

test('agy /ask stops before prompt on mode failure and cancels permission requests', async t => {
  const { dir } = await fixture(t);
  const binary = join(dir, 'fake-acp');
  await writeFile(binary, `#!/usr/bin/env node
const send = m => console.log(JSON.stringify(m));
let prompt;
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params,result} = JSON.parse(line);
  if (method === 'session/fork') return send({id,result:{sessionId:params.sessionId}});
  if (method === 'session/set_mode' && (params.sessionId === 'reject' || params.modeId !== 'plan'))
    return send({id,error:{message:'mode rejected'}});
  if (method === 'session/prompt') {
    require('node:fs').writeFileSync('prompted','yes');
    prompt=id;
    return send({id:99,method:'session/request_permission'});
  }
  if (id === 99) {
    send({method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:{text:result.outcome.outcome}}}});
    return send({id:prompt,result:{}});
  }
  send({id,result:{}});
});`, { mode: 0o700 });
  const ask = (sessionId: string) => agy.ask!({ binary, sessionId, cwd: dir, question: 'test', timeoutMs: 3000 });
  await assert.rejects(ask('reject'), /mode rejected/);
  await assert.rejects(readFile(join(dir, 'prompted')), { code: 'ENOENT' });
  assert.equal((await ask('ok')).text, 'cancelled');
});

for (const remote of [false, true]) {
  test(`queued ${remote ? 'cross-server' : 'local'} messages follow IDs through renames and never switch recipients`, async t => {
    const { relay, add } = await fixture(t);
    const from = add('sender');
    const original = add('original');
    const replacement = add('replacement');
    const delivered: string[] = [];
    from.ensureFreshAvatar = async () => undefined;
    for (const target of [original, replacement]) {
      if (remote) target.record.guildId = 'other';
      target.receive = async () => { delivered.push(target.id); };
    }
    let peers = [original, replacement];
    relay['allowedRemoteRooms'] = () => remote ? peers : [];
    const to = remote ? relay['remoteAgentLabel'](original) : original.name;
    const entry = { id: 'msg', to, toId: original.record.agent.id, message: 'hello', at: Date.now() };
    const send = (item = entry) => relay['routeAgentMessage'](from, item, 'url');
    original.record.agent.handle = 'renamed';
    replacement.record.agent.handle = 'original';
    await send();
    peers = [replacement];
    relay.rooms.delete(original.id);
    await assert.rejects(send(), /no longer reachable/);
    await assert.rejects(send({ ...entry, toId: '' }), /Missing recipient ID/);
    await send({ ...entry, id: 'new', toId: replacement.record.agent.id });
    assert.deepEqual(delivered, ['original', 'replacement']);
  });
}

test('/kill answers Discord before it stops the session', async t => {
  const { relay, add } = await fixture(t);
  const room = add('r');
  const calls: string[] = [];
  room.session.kill = async () => { calls.push('kill'); };
  await relay['command']({
    guildId: 'g', channelId: 'r', user: { id: 'manager' }, commandName: 'kill', options: { getString: () => null },
    deferReply: async () => { calls.push('defer'); }, editReply: async () => { calls.push('edit'); },
  } as never);
  assert.deepEqual(calls, ['defer', 'kill', 'edit']);
});

test('/interrupt and /keys wait for the message being typed in', async t => {
  const { relay, add } = await fixture(t);
  const room = add('r');
  const calls: string[] = [];
  let typed!: () => void;
  room.session['type'] = async () => { calls.push('paste'); await new Promise<void>(r => (typed = r)); calls.push('enter'); };
  room.session['keys'] = async (...keys: string[]) => { calls.push(...keys); };
  const sending = room.session.send('hello');
  const run = (commandName: string) => relay['command']({
    guildId: 'g', channelId: 'r', user: { id: 'admin' }, commandName, options: { getString: () => 'C-c Down' },
    deferReply: async () => {}, editReply: async () => {},
  } as never);
  const pressing = [run('interrupt'), run('keys')];
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(calls, ['paste']);
  typed();
  await Promise.all([sending, ...pressing]);
  assert.deepEqual(calls, ['paste', 'enter', 'Escape', 'C-c', 'Down']);
});

test('/restart replaces a running process only when its input is blocked', async t => {
  const { relay, add } = await fixture(t);
  const room = add('r');
  const calls: string[] = [];
  room.session.alive = async () => true;
  room.session.stopQuietly = async () => { calls.push('stop'); };
  room.session.start = async () => { calls.push('start'); };
  room.afterStart = async () => {};
  const restart = () => relay['command']({
    guildId: 'g', channelId: 'r', user: { id: 'manager' }, commandName: 'restart', options: { getString: () => null },
    deferReply: async () => {}, editReply: async () => {},
  } as never);
  await assert.rejects(restart(), /already running/);
  assert.deepEqual(calls, []);
  room.record.agent.inputBlocked = true;
  await restart();
  assert.deepEqual(calls, ['stop', 'start']);
});

test('queued input requires current membership and thread send permission', async t => {
  const { relay, add, parent } = await fixture(t);
  const submit = relay['ctx'].maySubmit;
  assert.equal(await submit(add('private', parent('p'), true), 'member', 'message', true), false);
  const r = add('thread');
  assert.equal(await submit(r, 'member', 'message', true), true);
  Object.assign(relay.client.channels.cache.get('thread')!, { permissionsFor: () => ({ has: (s: string) => s === 'ViewChannel' }) });
  assert.equal(await submit(r, 'member', 'message', true), false);
});

test('restart validates the profile and stops the previous CLI before changing its mode', async t => {
  const { relay, add } = await fixture(t);
  const room = add('r');
  room.record.agent.mode = 'bypass';
  const calls: string[] = [];
  room.session.alive = async () => true;
  room.session.stopQuietly = async () => { calls.push('stop ' + room.record.agent.mode); };
  room.session.start = async () => { calls.push('start ' + room.record.agent.mode); };
  room.afterStart = async () => {};
  room.notice = async () => ({}) as never;
  const restart = (mode: string) => relay['command']({
    guildId: 'g', channelId: 'r', user: { id: 'manager' }, commandName: 'restart',
    options: { getString: (k: string) => k === 'mode' ? mode : null },
    deferReply: async () => {}, editReply: async () => {},
  } as never);
  await assert.rejects(restart('bypass'), /plan or trusted/);
  await restart('plan');
  assert.deepEqual(calls, ['stop bypass', 'start read-only']);
});
