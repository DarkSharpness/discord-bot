import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../src/mcp/server.ts', import.meta.url));

/** Run the MCP server over real stdio and exchange JSON-RPC messages with it. */
async function withServer(fn: (rpc: (method: string, params?: object) => Promise<any>, files: { outbox: string }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'relay-mcp-'));
  const directory = join(dir, 'directory.json');
  const outbox = join(dir, 'outbox.jsonl');
  await writeFile(
    directory,
    JSON.stringify({
      agents: [
        { id: 'me', name: 'claude', kind: 'claude', cwd: '/a', status: 'working', queued: 0 },
        { id: 'r1', name: 'reviewer', kind: 'claude', cwd: '/b', status: 'idle', queued: 0 },
        { id: 'c1', name: 'codex', kind: 'codex', cwd: '/c', status: 'working', queued: 2 },
      ],
    }),
  );
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, RELAY_DIRECTORY: directory, RELAY_OUTBOX: outbox, RELAY_AGENT_ID: 'me' },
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
    await fn(rpc, { outbox });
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
    assert.deepEqual(result.tools.map((t: { name: string }) => t.name), ['list_agents', 'send_message']);
    assert.equal((await rpc('nope')).error.code, -32601);
  }));

test('list_agents leaves out the caller', () =>
  withServer(async (rpc) => {
    const { result } = await rpc('tools/call', { name: 'list_agents', arguments: {} });
    const text = result.content[0].text as string;
    assert.match(text, /reviewer · claude · idle · \/b/);
    assert.match(text, /codex · codex · working \(2 queued\)/);
    assert.doesNotMatch(text, /^claude/m);
  }));

test('send_message appends to the outbox; unknown names and self are errors', () =>
  withServer(async (rpc, { outbox }) => {
    const ok = await rpc('tools/call', { name: 'send_message', arguments: { to: '@Reviewer', message: 'please review', summary: 'review' } });
    assert.equal(ok.result.isError, undefined);
    assert.match(ok.result.content[0].text, /delivered right away/);
    const busy = await rpc('tools/call', { name: 'send_message', arguments: { to: 'codex', message: 'hi' } });
    assert.match(busy.result.content[0].text, /queued/);
    const self = await rpc('tools/call', { name: 'send_message', arguments: { to: 'claude', message: 'me?' } });
    assert.equal(self.result.isError, true);
    const unknown = await rpc('tools/call', { name: 'send_message', arguments: { to: 'ghost', message: 'x' } });
    assert.match(unknown.result.content[0].text, /No agent named "ghost". Known: reviewer, codex/);
    const lines = (await readFile(outbox, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => [l.to, l.toId, l.message, l.summary]), [['reviewer', 'r1', 'please review', 'review'], ['codex', 'c1', 'hi', undefined]]);
  }));
