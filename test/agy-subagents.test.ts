import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentSession, type AgentSink, type SessionContext } from '../src/agent-session.ts';
import { agy } from '../src/agents/agy.ts';
import type { AgentRecord } from '../src/store.ts';
import { Relay } from '../src/discord/bot.ts';
import type { Room } from '../src/discord/room.ts';

const id = 'e8e8b608-example';
function fixture(transcriptPath?: string) {
  const notices: string[] = [];
  const sink: Partial<AgentSink> = {
    subagentStarted: async sub => { notices.push(`started ${sub.label}`); },
    subagentEnded: async sub => { notices.push(`done ${sub.label}`); },
  };
  const session = new AgentSession({} as AgentRecord, agy, sink as AgentSink, {} as SessionContext);
  const hook = async (hookEventName: string, fullyIdle?: boolean) => {
    const signals = agy.parseHook({ hookEventName, conversationId: id, rootConversationId: 'parent', fullyIdle, transcriptPath });
    assert.ok(signals);
    for (const signal of [signals].flat()) await session['onSignal'](signal, 0);
  };
  return { session, notices, hook, sub: () => session.subagents.get(id)! };
}

test('Agy background wakeups are silent, including the first invocation after relay restart', async () => {
  const { hook, session, notices, sub } = fixture();
  await hook('PreInvocation');
  assert.equal(sub().status, 'running');
  const activity = sub().activityId;
  await hook('Stop', false);
  assert.equal(sub().status, 'waiting');
  const room = { name: 'test', id: '123', session, subagents: [] as unknown[] } as Room;
  const panel = Relay.prototype['renderSubagentsView'](room);
  assert.match(panel.content, /1 waiting/);
  assert.match(panel.content, /e8e8b608.*waiting for background work/);
  await hook('PreInvocation');
  assert.equal(sub().status, 'running');
  assert.equal(sub().activityId, activity);
  assert.deepEqual(notices, []);
  await hook('Stop', true);
  await hook('Stop', true);
  assert.equal(sub().status, 'done');
  assert.deepEqual(notices, ['done e8e8b608']);
});

test('Agy announces a new session once and reuses its cursor after fully idle', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-wake-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'child.jsonl');
  const step = (name: string, created_at = new Date().toISOString()) =>
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', created_at, tool_calls: [{ name }] }) + '\n';
  await writeFile(path, step('read_file', '2001-01-01T00:00:00Z'));
  const { hook, sub, notices } = fixture(path);
  await hook('SessionStart');
  await hook('SessionStart');
  await hook('PreInvocation');
  await hook('Stop', true);
  const old = sub();
  assert.equal(old.steps.length, 1);
  await hook('PreInvocation');
  assert.notEqual(sub().activityId, old.activityId);
  assert.equal(sub().offset, old.offset);
  assert.equal(sub().endedAt, undefined);
  await appendFile(path, step('run_command'));
  await hook('Stop', true);
  assert.equal(sub().steps.length, 1);
  assert.deepEqual(notices, ['started e8e8b608', 'done e8e8b608', 'done e8e8b608']);

  await writeFile(path, step('read_file', '2001-01-01T00:00:00Z'));
  const restored = fixture(path);
  await restored.hook('PreInvocation');
  await appendFile(path, step('run_command'));
  await restored.hook('Stop', true);
  assert.equal(restored.sub().steps.length, 1);
  assert.match(restored.sub().steps[0]!.summary, /run_command/);
});
