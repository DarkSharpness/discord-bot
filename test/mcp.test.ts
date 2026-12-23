import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../src/mcp/server.ts', import.meta.url));

/** Run the MCP server over real stdio and exchange JSON-RPC messages with it. */
async function withServer(fn: (rpc: (method: string, params?: object) => Promise<any>, files: { outbox: string; replies: string }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'relay-mcp-'));
  const directory = join(dir, 'directory.json');
  const outbox = join(dir, 'outbox.jsonl');
  const replies = join(dir, 'replies');
  await mkdir(replies);
  await writeFile(
    directory,
    JSON.stringify({
      agents: [
        { id: 'me', name: 'claude', kind: 'claude', cwd: '/a', status: 'working', queued: 0 },
        { id: 'r1', name: 'reviewer', kind: 'claude', cwd: '/b', status: 'idle', queued: 0 },
        { id: 'c1', name: 'codex', kind: 'codex', cwd: '/c', status: 'working', queued: 2 },
      ],
      remoteAgents: [
        { id: 'x1', name: 'NDA-dev/maintain', kind: 'agy', cwd: '/d', status: 'idle', queued: 0 },
      ],
    }),
  );
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, RELAY_DIRECTORY: directory, RELAY_OUTBOX: outbox, RELAY_REPLIES: replies, RELAY_AGENT_ID: 'me' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const pending = new Map<number, (v: any) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
  });
  let next = 1;
  const rpc = (method: string, params?: object) =>
    new Promise<any>((resolve) => {
      const id = next++;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  try {
    await fn(rpc, { outbox, replies });
  } finally {
    child.kill();
  }
}

test('MCP handshake and tool list', () =>
  withServer(async (rpc) => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.deepEqual(init.result.capabilities, { tools: {} });
    const { result } = await rpc('tools/list');
    assert.deepEqual(result.tools.map((t: { name: string }) => t.name), ['list_agents', 'send_message', 'spawn_agent', 'stop_agent', 'watch_agent', 'spawn_subagent']);
    assert.equal((await rpc('nope')).error.code, -32601);
  }));

test('list_agents shows caller identity and lists others with ids', () =>
  withServer(async (rpc) => {
    const { result } = await rpc('tools/call', { name: 'list_agents', arguments: {} });
    const text = result.content[0].text as string;
    assert.match(text, /^You are: claude \[id: me\] \(claude · \/a\)/);
    assert.match(text, /reviewer \[id: r1\] · claude · idle · \/b/);
    assert.match(text, /codex \[id: c1\] · codex · working \(2 queued\)/);
    assert.match(text, /NDA-dev\/maintain \[id: x1\] · agy · idle · \/d/);
    assert.doesNotMatch(text, /^claude \[id:/m);
  }));

test('send_message appends to the outbox by name or UUID; unknown targets and self are errors', () =>
  withServer(async (rpc, { outbox }) => {
    const ok = await rpc('tools/call', { name: 'send_message', arguments: { to: '@Reviewer', message: 'please review', summary: 'review' } });
    assert.equal(ok.result.isError, undefined);
    assert.match(ok.result.content[0].text, /queued for reviewer .*Delivery is not yet confirmed/);
    const busy = await rpc('tools/call', { name: 'send_message', arguments: { to: 'codex', message: 'hi' } });
    assert.match(busy.result.content[0].text, /queued/);
    const self = await rpc('tools/call', { name: 'send_message', arguments: { to: 'claude', message: 'me?' } });
    assert.equal(self.result.isError, true);
    assert.match(self.result.content[0].text, /yourself/);
    const selfId = await rpc('tools/call', { name: 'send_message', arguments: { to: 'me', message: 'me?' } });
    assert.equal(selfId.result.isError, true);
    const unknown = await rpc('tools/call', { name: 'send_message', arguments: { to: 'ghost', message: 'x' } });
    assert.match(unknown.result.content[0].text, /No agent named or with id "ghost". Known: reviewer \[r1\], codex \[c1\], NDA-dev\/maintain \[x1\]/);
    const remote = await rpc('tools/call', { name: 'send_message', arguments: { to: 'x1', message: 'cross-server hi by id' } });
    assert.equal(remote.result.isError, undefined);
    const lines = (await readFile(outbox, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(
      lines.map((l) => [l.to, l.toId, l.message, l.summary]),
      [
        ['reviewer', 'r1', 'please review', 'review'],
        ['codex', 'c1', 'hi', undefined],
        ['NDA-dev/maintain', 'x1', 'cross-server hi by id', undefined],
      ],
    );
  }));

test('spawn_agent and stop_agent wait for the relay to answer', () =>
  withServer(async (rpc, { outbox, replies }) => {
    // Play the relay: answer each request once it shows up in the outbox.
    const answer = async (reply: object) => {
      for (;;) {
        const lines = (await readFile(outbox, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
        const last = lines.length ? JSON.parse(lines.at(-1)!) : undefined;
        if (last && !existsSync(join(replies, `${last.id}.done`))) {
          await writeFile(join(replies, `${last.id}.done`), '');
          await writeFile(join(replies, `${last.id}.json`), JSON.stringify(reply));
          return last;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const [spawned, request] = await Promise.all([
      rpc('tools/call', { name: 'spawn_agent', arguments: { name: 'rev', dir: '/root/agent/x', task: 'review it', agent: 'agy' } }),
      answer({ ok: true, text: 'Started rev' }),
    ]);
    assert.deepEqual([request.type, request.name, request.dir, request.task, request.agent], ['spawn', 'rev', '/root/agent/x', 'review it', 'agy']);
    assert.equal(spawned.result.content[0].text, 'Started rev');
    assert.ok(!existsSync(join(replies, `${request.id}.json`)), 'the reply is consumed');

    const [refused, stop] = await Promise.all([
      rpc('tools/call', { name: 'stop_agent', arguments: { name: 'other' } }),
      answer({ ok: false, text: 'not yours' }),
    ]);
    assert.deepEqual([stop.type, stop.target], ['stop', 'other']);
    assert.equal(refused.result.isError, true);
    assert.equal(refused.result.content[0].text, 'not yours');

    const [, watch] = await Promise.all([
      rpc('tools/call', { name: 'watch_agent', arguments: { name: '@rev', idle_minutes: 10 } }),
      answer({ ok: true, text: 'Watching' }),
    ]);
    assert.deepEqual([watch.type, watch.target, watch.idleMinutes, watch.maxMinutes], ['watch', 'rev', 10, undefined]);
    for (const bad of [{}, { name: 'rev', idle_minutes: 0 }, { name: 'rev', max_minutes: '5' }]) {
      assert.equal((await rpc('tools/call', { name: 'watch_agent', arguments: bad })).result.isError, true);
    }

    const [spawnedSub, subRequest] = await Promise.all([
      rpc('tools/call', { name: 'spawn_subagent', arguments: { agent: 'codex', task: ' review ', effort: 'high' } }),
      answer({ ok: true, text: 'Started codex-0001' }),
    ]);
    assert.deepEqual([subRequest.type, subRequest.agent, subRequest.task, subRequest.effort, subRequest.dir], ['spawn-subagent', 'codex', 'review', 'high', undefined]);
    assert.equal(spawnedSub.result.content[0].text, 'Started codex-0001');
    assert.equal((await rpc('tools/call', { name: 'spawn_subagent', arguments: { agent: 'codex' } })).result.isError, true);
    const [, more] = await Promise.all([
      rpc('tools/call', { name: 'send_message', arguments: { to: 'codex-0001', message: 'more' } }),
      answer({ ok: true, text: 'ok' }),
    ]);
    assert.deepEqual([more.type, more.target, more.message], ['message-subagent', 'codex-0001', 'more']);

    const missing = await rpc('tools/call', { name: 'spawn_agent', arguments: { name: 'x' } });
    assert.equal(missing.result.isError, true);
  }));
