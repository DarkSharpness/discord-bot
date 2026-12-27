import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accessLevel, canAgentSeeInGuild, blockedCommand, forAgent, promptDenial, stripBotMention, uniqueName } from '../src/discord/routing.ts';

test('strips bot user and role mentions', () => {
  assert.deepEqual(stripBotMention('<@123> hi <@&9>', '123', ['9']), { mentioned: true, text: 'hi' });
  assert.deepEqual(stripBotMention('<@!123>  run tests', '123'), { mentioned: true, text: 'run tests' });
  assert.equal(stripBotMention('<@456> hi', '123').mentioned, false);
});

test('commands that would swap the conversation are blocked', () => {
  assert.equal(blockedCommand('/clear'), 'clear');
  assert.equal(blockedCommand('/resume abc'), 'resume');
  assert.equal(blockedCommand('/compact'), null);
  assert.equal(blockedCommand('please /clear the cache'), null);
});

test('unique names within a server', () => {
  assert.equal(uniqueName('Claude', []), 'claude');
  assert.equal(uniqueName('claude', ['claude', 'Claude-2']), 'claude-3');
  assert.equal(uniqueName('my reviewer!', []), 'my-reviewer');
});

test('which chat messages go to the agent', () => {
  const go = (text: string, o: { addressed?: boolean; listening?: boolean; requireMention?: boolean } = {}) =>
    forAgent({ addressed: false, listening: false, requireMention: true, ...o, text });
  // Default: only addressed messages.
  assert.equal(go('fix it'), false);
  assert.equal(go('fix it', { addressed: true }), true);
  assert.equal(go('/compact', { addressed: true }), true); // @bot /compact
  // Listening: everything but // talk and bare slash commands.
  assert.equal(go('fix it', { listening: true }), true);
  assert.equal(go('// note to self', { listening: true }), false);
  assert.equal(go('  //aside', { listening: true }), false);
  assert.equal(go('/kill', { listening: true }), false);
  assert.equal(go('/compact', { listening: true, addressed: true }), true);
  assert.equal(go('a // b', { listening: true }), true);
  // requireMention off behaves like listening everywhere.
  assert.equal(go('fix it', { requireMention: false }), true);
  assert.equal(go('/kill', { requireMention: false }), false);
});

test('one-way private channel isolation within a server', () => {
  const pub1 = { parentId: 'c-pub1', isPrivate: false };
  const pub2 = { parentId: 'c-pub2', isPrivate: false };
  const priv1 = { parentId: 'c-priv1', isPrivate: true };
  const priv2 = { parentId: 'c-priv2', isPrivate: true };
  // Public agents are visible to everyone (public and private).
  assert.equal(canAgentSeeInGuild(pub1, pub2), true);
  assert.equal(canAgentSeeInGuild(priv1, pub1), true);
  // Same private channel agents can see each other.
  assert.equal(canAgentSeeInGuild(priv1, { parentId: 'c-priv1', isPrivate: true }), true);
  // Public and other private channels cannot see a private channel's agents.
  assert.equal(canAgentSeeInGuild(pub1, priv1), false);
  assert.equal(canAgentSeeInGuild(priv2, priv1), false);
});

test('who manages an agent is still subject to admission and gets no rights beyond it', () => {
  const lists = { allowedUsers: ['admin', 'member', 'manager'], allowedGuilds: ['open'], owners: ['admin'] };
  assert.equal(accessLevel(lists, 'g', 'stranger', 'stranger'), 'denied');
  assert.equal(accessLevel(lists, 'open', 'stranger'), 'member');
  assert.equal(accessLevel(lists, 'g', 'member', 'manager'), 'member');
  assert.equal(accessLevel(lists, 'g', 'manager', 'manager'), 'manager');
  assert.equal(accessLevel(lists, 'g', 'admin', 'manager'), 'owner');
});

test('native commands that end or replace a session', () => {
  for (const command of ['/rename test', '/exit']) {
    assert.ok(promptDenial(command, false));
    assert.equal(promptDenial(command, true), undefined);
  }
  for (const manager of [false, true]) {
    for (const command of ['  /Rewind', '/clear title', '/reset', '/new', '/resume', '/restart', '/model opus', '/effort high']) assert.match(promptDenial(command, manager)!, /Discord/);
    for (const text of ['/compact', 'Discuss /clear', '/effort-check']) assert.equal(promptDenial(text, manager), undefined);
  }
});
