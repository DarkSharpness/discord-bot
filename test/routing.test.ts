import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockedCommand, stripBotMention, uniqueName } from '../src/discord/routing.ts';
import { findMenu } from '../src/screen.ts';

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
});

test('a numbered list without a cursor is not a menu', () => {
  assert.equal(findMenu('Plan:\n1. read code\n2. write tests\n3. ship'), null);
});
