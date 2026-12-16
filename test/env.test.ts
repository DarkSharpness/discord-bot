import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isInheritedIdentity, scrubEnvironment, unsetPrefix } from '../src/env.ts';

test('inherited Claude session identity is dropped, configuration kept', () => {
  for (const n of ['CLAUDECODE', 'CLAUDE_CODE_BRIDGE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_PID', 'CLAUDE_JOB_DIR', 'AI_AGENT']) assert.ok(isInheritedIdentity(n), n);
  for (const n of ['CLAUDE_CONFIG_DIR', 'HOME', 'ANTHROPIC_API_KEY', 'CLAUDE_CODEX']) assert.ok(!isInheritedIdentity(n), n);
  const env: NodeJS.ProcessEnv = { HOME: '/root', CLAUDE_CONFIG_DIR: '/c', CLAUDE_CODE_SESSION_ID: 'x', CLAUDECODE: '1' };
  assert.deepEqual(scrubEnvironment(env).sort(), ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID']);
  assert.deepEqual(env, { HOME: '/root', CLAUDE_CONFIG_DIR: '/c' });
  scrubEnvironment(); // this test may itself run inside a Claude session
  assert.deepEqual(unsetPrefix(['CLAUDE_PID', 'PATH', 'CLAUDE_CODE_X'], ['CLAUDE_CODE_X']), ['env', '-u', 'CLAUDE_PID']);
});
