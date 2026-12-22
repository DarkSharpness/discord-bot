import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentSession } from '../src/agent-session.ts';
import { claude } from '../src/agents/claude.ts';
import { codex } from '../src/agents/codex.ts';
import { rewindDenial } from '../src/discord/routing.ts';

test('Claude rewind is unavailable both as a Discord prompt and as an idle session operation', async () => {
  assert.match(rewindDenial('  /Rewind', 'claude')!, /paused/);
  assert.equal(rewindDenial('Discuss /rewind', 'claude'), undefined);
  assert.equal(rewindDenial('/rewind', 'codex'), undefined);
  const session = Object.create(AgentSession.prototype, {
    adapter: { value: claude }, idle: { value: true }, record: { value: { sessionId: 'native' } },
  }) as AgentSession;
  assert.equal(await session.rewindTo('point'), 'failed');
  assert.equal(typeof codex.revert, 'function');
});
