import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockedCommand, stripBotMention, uniqueName } from '../src/discord/routing.ts';
import { findMenu, findMenuCursor } from '../src/screen.ts';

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

test('finds a numbered menu with a cursor', () => {
  const screen = [
    'some earlier text',
    '1. not a menu, just a list',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. Yes, and always allow access to /tmp from this project',
    '   3. No',
    ' esc to cancel',
  ].join('\n');
  assert.deepEqual(findMenu(screen), [
    { key: '1', label: 'Yes' },
    { key: '2', label: 'Yes, and always allow access to /tmp from this project' },
    { key: '3', label: 'No' },
  ]);
  assert.equal(findMenuCursor(screen), '1');
});

test('a numbered list without a cursor is not a menu', () => {
  assert.equal(findMenu('Plan:\n1. read code\n2. write tests\n3. ship'), null);
});

test('agent messages are limited per sliding window', async () => {
  const { agentWindow } = await import('../src/discord/routing.ts');
  const min = 60_000;
  const window = 30 * min;
  // 5 recent deliveries: room for one more.
  assert.equal(agentWindow([1, 2, 3, 4, 5].map((m) => m * min), 10 * min, 6, window).nextAt, null);
  // 6 within 30 min: the next may go when the oldest of them leaves the window.
  const six = [1, 2, 3, 4, 5, 6].map((m) => m * min);
  assert.equal(agentWindow(six, 10 * min, 6, window).nextAt, 31 * min);
  // Old deliveries drop out.
  const later = agentWindow(six, 31 * min + 1, 6, window);
  assert.equal(later.nextAt, null);
  assert.deepEqual(later.recent, six.slice(1));
  // Window 0: the old behaviour, held until a human speaks.
  assert.equal(agentWindow(six, 10 ** 12, 6, 0).nextAt, Infinity);
});

test('which chat messages go to the agent', async () => {
  const { forAgent } = await import('../src/discord/routing.ts');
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

test('one-way private channel isolation within a server', async () => {
  const { canAgentSeeInGuild } = await import('../src/discord/routing.ts');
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
