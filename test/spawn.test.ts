import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ChannelType } from 'discord.js';
import type { Config } from '../src/config.ts';
import { Relay } from '../src/discord/bot.ts';
import { Room } from '../src/discord/room.ts';

/** An owner's agent living outside the workspace; agents it starts are only recorded. */
async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'relay-spawn-')));
  for (const d of ['work', 'own/sub', 'other', 'data']) await mkdir(join(dir, d), { recursive: true });
  const relay = new Relay({
    allowedUsers: ['owner', 'guest'], allowedGuilds: [], owners: ['owner'], guilds: [], agents: {}, mcps: {},
    dataDir: join(dir, 'data'), workspaceRoots: [join(dir, 'work')], maxAgentsPerServer: 12,
  } as unknown as Config);
  t.after(async () => { await relay.client.destroy(); await rm(dir, { recursive: true, force: true }); });
  const parent = {
    id: 'p', guildId: 'g', type: ChannelType.GuildText, guild: { roles: { everyone: 'everyone' } },
    isDMBased: () => false, isThread: () => false, isTextBased: () => true, permissionsFor: () => ({ has: () => true }),
  };
  const thread = { ...parent, id: 'r', parent, isThread: () => true, type: ChannelType.PublicThread };
  relay.client.channels.cache.set('r', thread as never);
  relay.client.channels.fetch = (async () => thread) as never;
  const record = Room.newRecord({ guildId: 'g', channelId: 'r', name: 'lead', kind: 'claude', cwd: join(dir, 'own') });
  const room = new Room(record, relay['ctx']);
  relay.rooms.set('r', room);
  const started: { cwd: string; mode?: string; attended?: boolean; member?: string }[] = [];
  relay['createAgent'] = (async (o: { cwd: string; attended?: boolean; member?: string }) => { started.push(o); return room; }) as never;
  const spawn = (path: string, attended: boolean, member = 'owner', agent?: string) =>
    relay['spawnAgent'](room, { type: 'spawn', agent, id: 'x', name: 'worker', dir: path, task: 't', at: 0 }, member, attended);
  return { dir, spawn, started, record };
}

test('an owner who started the turn can open any directory', async (t) => {
  const { dir, spawn, started } = await fixture(t);
  await spawn(join(dir, 'other'), true);
  assert.deepEqual(started.map((o) => [o.cwd, o.attended, o.member]), [[join(dir, 'other'), true, 'owner']]);
});

test('without the owner in the turn, only the workspace and the own directory are open', async (t) => {
  const { dir, spawn, started } = await fixture(t);
  await spawn(join(dir, 'work/new'), false);
  await spawn(join(dir, 'own'), false);
  await spawn(join(dir, 'own/sub'), false);
  assert.deepEqual(started.map((o) => o.cwd), ['work/new', 'own', 'own/sub'].map((d) => join(dir, d)));
  await assert.rejects(spawn(join(dir, 'other'), false), /Agents start only under/);
  await assert.rejects(spawn(join(dir, 'own/../other'), false), /Agents start only under/);
  await symlink(join(dir, 'other'), join(dir, 'own/link'));
  await assert.rejects(spawn(join(dir, 'own/link'), false), /Agents start only under/);
  assert.equal(started.length, 3);
});

test('someone who lost access cannot be the authority behind a spawn', async (t) => {
  const { dir, spawn } = await fixture(t);
  await assert.rejects(spawn(join(dir, 'work'), false, 'stranger'), /allowed user/);
});

test('a worker inherits the profile across CLIs even with no configured mode', async t => {
  const { dir, spawn, started, record } = await fixture(t);
  record.agent.mode = 'plan';
  await spawn(join(dir, 'own'), false, 'owner', 'codex');
  record.agent.mode = 'auto';
  await spawn(join(dir, 'own'), false, 'owner', 'agy');
  record.agent.mode = 'acceptEdits';
  await assert.rejects(spawn(join(dir, 'own'), false, 'owner', 'agy'), /legacy/);
  assert.deepEqual(started.map(s => s.mode), ['read-only', 'bypass']);
});
