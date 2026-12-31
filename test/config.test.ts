import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HOT_SETTINGS, loadConfig, loadDefaults } from '../src/config.ts';

async function load(t: TestContext, own: object) {
  const dir = await mkdtemp(join(tmpdir(), 'relay-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'token'), 'test-token\n');
  await writeFile(join(dir, 'config.json'), JSON.stringify(own));
  return loadConfig(dir);
}

test('config.default.json covers every setting and holds nothing private', async () => {
  const defaults = await loadDefaults();
  for (const key of HOT_SETTINGS) if (key !== 'owners') assert.ok(key in defaults, key);
  for (const key of ['agents', 'agentIdentities', 'defaultAgent', 'guilds', 'terminal']) assert.ok(key in defaults, key);
  assert.deepEqual([defaults.allowedUsers, defaults.allowedGuilds, defaults.guilds], [[], [], []]);
  assert.ok(!('token' in defaults));
  assert.deepEqual([defaults.maxAgentTurns, defaults.agentMessageWindowMinutes], [100, 10]);
});

test('an installation overrides the defaults key by key', async (t) => {
  const defaults = await loadDefaults();
  const config = await load(t, { allowedUsers: [1], maxAgentTurns: 7, agents: { claude: { args: ['--x'] } }, defaults: { claude: { model: 'opus', efforts: { opus: 'high' } } }, terminal: { width: 80 }, mcps: { 'discord-reader': null } });
  assert.equal(config.maxAgentTurns, 7);
  assert.equal(config.agentMessageWindowMinutes, defaults.agentMessageWindowMinutes);
  assert.deepEqual(config.agents.claude, { ...defaults.agents.claude, args: ['--x'] });
  assert.deepEqual(config.defaults, { claude: { model: 'opus', efforts: { opus: 'high' } } });
  assert.deepEqual(config.agents.codex, defaults.agents.codex);
  assert.deepEqual(config.terminal, { width: 80, height: defaults.terminal.height });
  assert.deepEqual(config.mcps, {});
  assert.deepEqual(config.owners, ['1']);
});

test('a mode that is no permission profile is refused, not replaced', async (t) => {
  await assert.rejects(load(t, { allowedUsers: [1], agents: { claude: { mode: 'auto' } } }), /mode of "claude" is "auto"/);
  await assert.rejects(load(t, { allowedUsers: [1], agents: { claude: { model: 'opus' } } }), /of "claude" belong into "defaults"/);
});

test('autoCloseStoppedMinutes enforces valid values and unattended <= human', async (t) => {
  const defaults = await load(t, { allowedUsers: [1] });
  assert.deepEqual(defaults.autoCloseStoppedMinutes, { unattended: 0, human: null });
  const both = await load(t, { allowedUsers: [1], autoCloseStoppedMinutes: { unattended: 5, human: 4320 } });
  assert.deepEqual(both.autoCloseStoppedMinutes, { unattended: 5, human: 4320 });
  const never = await load(t, { allowedUsers: [1], autoCloseStoppedMinutes: { unattended: null, human: null } });
  assert.deepEqual(never.autoCloseStoppedMinutes, { unattended: null, human: null });
  await assert.rejects(load(t, { allowedUsers: [1], autoCloseStoppedMinutes: { unattended: 60, human: 30 } }), /unattended.*<=.*human/);
  await assert.rejects(load(t, { allowedUsers: [1], autoCloseStoppedMinutes: { unattended: null, human: 4320 } }), /unattended.*<=.*human/);
  await assert.rejects(load(t, { allowedUsers: [1], autoCloseStoppedMinutes: { unattended: -1 } }), /non-negative number or null/);
});
