import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandDefinitions, FORK_HERE } from '../src/discord/commands.ts';
import { promptDenial } from '../src/discord/routing.ts';

test('native conversation replacement is disabled for everyone, while new rooms and forks remain available', () => {
  const kinds = ['claude', 'codex', 'agy'];
  for (const kind of kinds) for (const manager of [true, false]) {
    for (const cmd of ['  /Rewind', '/clear title', '/reset', '/new', '/resume']) assert.ok(promptDenial(cmd, manager, kind));
    assert.equal(promptDenial('/compact', manager, kind), undefined);
    assert.equal(promptDenial('Discuss /clear', manager, kind), undefined);
  }
  const names = commandDefinitions(kinds).map(c => c.name);
  assert.ok(names.includes('new') && names.includes(FORK_HERE));
  assert.ok(!names.some(n => /rewind/i.test(n)));
});
