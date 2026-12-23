import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeMode, childMode, profileOf, modeLabel } from '../src/profiles.ts';
import { runCommand } from '../src/subagents.ts';
import { commandDefinitions } from '../src/discord/commands.ts';

test('only plan and trusted are offered and round trip through all native modes', () => {
  const kinds = ['claude', 'codex', 'agy'];
  for (const name of ['new', 'restart']) {
    const cmd = commandDefinitions(kinds).find(c => c.name === name);
    assert.ok(cmd && 'options' in cmd);
    const mode = cmd.options?.find(o => o.name === 'mode');
    assert.ok(mode && 'choices' in mode);
    assert.deepEqual(mode.choices?.map(c => c.value), ['plan', 'trusted']);
  }
  for (const profile of ['plan', 'trusted']) {
    for (const kind of kinds) {
      const parent = { kind, mode: nativeMode(kind, profile) };
      assert.equal(profileOf(parent), profile);
      for (const target of kinds) assert.equal(childMode(parent, target, true), nativeMode(target, profile));
    }
  }
  assert.equal(modeLabel({ kind: 'codex' }), 'trusted (bypass)');
  assert.equal(modeLabel({ kind: 'claude', mode: 'auto' }), 'trusted (auto)');
  assert.equal(modeLabel({ kind: 'agy', mode: 'auto' }), 'legacy (auto)');
  assert.equal(childMode({ kind: 'claude' }, 'claude'), undefined);
});

test('codex exec and resume use the explicit read-only sandbox for plan', () => {
  for (const resume of [true, false]) {
    const argv = runCommand({ kind: 'codex', mode: 'read-only', sessionId: 'id' }, 'codex', 'test', resume);
    assert.deepEqual(argv.slice(0, 7), ['codex', '-a', 'never', 'exec', '--sandbox', 'read-only', resume ? 'resume' : '--json']);
    assert.ok(!argv.includes('--dangerously-bypass-approvals-and-sandbox'));
  }
});
