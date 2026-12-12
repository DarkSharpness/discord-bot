import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAddressee, parseHandoff, stripBotMention, uniqueHandle } from '../src/discord/routing.ts';
import { findMenu } from '../src/screen.ts';

test('strips bot user and role mentions', () => {
  assert.deepEqual(stripBotMention('<@123> hi <@&9>', '123', ['9']), { mentioned: true, text: 'hi' });
  assert.deepEqual(stripBotMention('<@!123>  run tests', '123'), { mentioned: true, text: 'run tests' });
  assert.equal(stripBotMention('<@456> hi', '123').mentioned, false);
});

test('addresses an agent with @name, name: or name,', () => {
  const handles = ['claude', 'codex'];
  assert.deepEqual(parseAddressee('@codex review this', handles), { handle: 'codex', text: 'review this' });
  assert.deepEqual(parseAddressee('Codex: review', handles), { handle: 'codex', text: 'review' });
  assert.deepEqual(parseAddressee('claude，继续', handles), { handle: 'claude', text: '继续' });
  assert.deepEqual(parseAddressee('all: stop', handles), { handle: 'all', text: 'stop' });
});

test('a bare word is not an address', () => {
  assert.deepEqual(parseAddressee('codex is slow today', ['codex']), { text: 'codex is slow today' });
  assert.deepEqual(parseAddressee('all good', ['codex']), { text: 'all good' });
  assert.deepEqual(parseAddressee('gemini: hi', ['codex']), { text: 'gemini: hi' });
});

test('hand-off only to another agent in the room', () => {
  assert.deepEqual(parseHandoff('@codex please review\nthe diff', ['claude', 'codex'], 'claude'), {
    target: 'codex',
    body: '@codex please review\nthe diff',
  });
  assert.equal(parseHandoff('@claude talking to myself', ['claude', 'codex'], 'claude'), null);
  assert.equal(parseHandoff('Hi @codex', ['claude', 'codex'], 'claude'), null);
  assert.equal(parseHandoff('@nobody hi', ['claude'], 'claude'), null);
});

test('unique handles', () => {
  assert.equal(uniqueHandle('Claude', []), 'claude');
  assert.equal(uniqueHandle('claude', ['claude', 'claude-2']), 'claude-3');
  assert.equal(uniqueHandle('my reviewer!', []), 'my-reviewer');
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
