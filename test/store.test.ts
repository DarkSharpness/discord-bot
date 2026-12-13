import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.ts';

test('multi-agent rooms from v1 become one-agent rooms with unique names per server', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'relay-store-')), 'state.json');
  const agent = (handle: string) => ({ id: handle, handle, kind: 'claude', cwd: '/', tmux: 't', launchedAt: 0, status: 'running', transcriptOffset: 0, eventsOffset: 0 });
  const room = (id: string, guildId: string, handles: string[], defaultHandle: string) => ({
    channelId: id,
    guildId,
    title: 't',
    agents: handles.map(agent),
    defaultHandle,
    agentTurns: 0,
    authorship: { m1: defaultHandle },
  });
  await writeFile(file, JSON.stringify({ rooms: { a: room('a', 'g1', ['claude'], 'claude'), b: room('b', 'g1', ['codex', 'claude'], 'claude'), c: room('c', 'g2', ['claude'], 'claude') } }));
  const store = new Store(file);
  await store.load();
  const { a, b, c } = store.data.rooms;
  assert.equal(a!.agent.handle, 'claude');
  assert.equal(b!.agent.handle, 'claude-2', 'second "claude" in the same server is renamed');
  assert.equal(c!.agent.handle, 'claude', 'other servers are independent');
  assert.deepEqual(b!.relayMessages, ['m1']);
  assert.deepEqual(b!.agent.inbox, []);
  assert.equal('agents' in b!, false);
});
