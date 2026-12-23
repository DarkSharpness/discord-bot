import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AgentSession, type AgentSink, type SessionContext } from '../src/agent-session.ts';
import { claude } from '../src/agents/claude.ts';
import type { AgentRecord } from '../src/store.ts';

const start = Date.parse('2026-01-01T00:00:00Z');
const end = (seconds: number) => JSON.stringify({
  type: 'assistant', timestamp: new Date(start + seconds * 1000).toISOString(),
  message: { stop_reason: 'end_turn', content: [] },
}) + '\n';
const tool = JSON.stringify({
  type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'demo' } }] },
}) + '\n';
// Each line fits in one 4 MiB read, but two together do not.
const large = JSON.stringify({ type: 'attachment', data: 'a'.repeat(2200000) }) + '\n';

async function fixture(t: TestContext, history: string) {
  const dir = await mkdtemp(join(tmpdir(), 'subagent-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const transcript = join(dir, 'sub.jsonl');
  await writeFile(transcript, history);
  const discovered = [{ id: 'sub', transcript, startedAt: start }];
  const events: string[] = [];
  const session = new AgentSession(
    { launchedAt: start } as AgentRecord,
    { ...claude, discoverSubagents: async () => discovered },
    {
      subagentStarted: async () => { events.push('start'); },
      subagentEnded: async () => { events.push('done'); },
    } as unknown as AgentSink,
    {} as SessionContext,
  );
  const poll = async (times = 1) => {
    for (let i = 0; i < times; i++) await session['pollSubagents']();
  };
  return { transcript, session, events, poll, sub: () => session.subagents.get('sub')! };
}

test('multi-batch history restores every step and the last completion timestamp silently', async t => {
  const f = await fixture(t, tool + large + large + end(8) + large + tool + large + end(42) + large + tool);
  await f.poll();
  assert.equal(f.sub().status, 'running');
  await f.poll(7);
  assert.deepEqual(f.events, []);
  assert.equal(f.sub().steps.length, 3);
  assert.equal(f.sub().status, 'done');
  assert.equal(f.sub().endedAt, start + 42000);
});

test('a completion appended while replaying is announced once, even when it fits in the last batch', async t => {
  const f = await fixture(t, large + large + tool);
  await f.poll();
  await appendFile(f.transcript, end(60));
  await f.poll(4);
  assert.deepEqual(f.events, ['done']);
  assert.equal(f.sub().endedAt, start + 60000);
  assert.equal(f.sub().steps.length, 1);
});

test('a partial last line completed after discovery is live', async t => {
  const line = end(5);
  const f = await fixture(t, tool + line.slice(0, -5));
  await f.poll();
  await appendFile(f.transcript, line.slice(-5));
  await f.poll(3);
  assert.deepEqual(f.events, ['done']);
  assert.equal(f.sub().steps.length, 1);
});

test('a live stop hook during replay includes all steps without a second completion', async t => {
  const f = await fixture(t, tool + large + large + large + tool);
  await f.poll();
  await appendFile(f.transcript, end(90));
  await f.session['onSubagentEnd']('sub');
  await f.poll(4);
  assert.deepEqual(f.events, ['done']);
  assert.equal(f.sub().steps.length, 2);
});
