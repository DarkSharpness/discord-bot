import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildExtraMcps, MCP_TOOLS, READER_TOOLS } from '../src/agent-session.ts';
import { claude } from '../src/agents/claude.ts';
import { codex } from '../src/agents/codex.ts';
import type { LaunchRequest } from '../src/agents/types.ts';
import { formatReadableMessages, parseMcpSelection } from '../src/mcp/reader.ts';
import type { AgentRecord } from '../src/store.ts';

const READER_SCRIPT = fileURLToPath(new URL('../src/mcp/reader.ts', import.meta.url));
const PROXY_SCRIPT = fileURLToPath(new URL('../src/mcp/proxy.ts', import.meta.url));

function mcpRpc(script: string, args: string[], env: Record<string, string>, requests: object[]): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env: { PATH: process.env.PATH ?? '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const responses: any[] = [];
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      responses.push(JSON.parse(line));
      if (responses.length >= requests.length) {
        child.kill();
        resolve(responses);
      }
    });
    child.on('error', reject);
    child.on('exit', () => {
      if (responses.length < requests.length) reject(new Error(`Exited early with ${responses.length}/${requests.length} responses`));
    });
    for (const r of requests) child.stdin.write(`${JSON.stringify(r)}\n`);
  });
}

function sampleRequest(extraMcps: LaunchRequest['extraMcps']): LaunchRequest {
  const record: AgentRecord = {
    id: 'agent-1',
    handle: 'worker',
    kind: 'claude',
    cwd: '/tmp/work',
    tmux: 'relay-worker-123456',
    launchedAt: Date.now(),
    status: 'running',
    transcriptOffset: 0,
    eventsOffset: 0,
    outboxOffset: 0,
    inbox: [],
    mcps: ['discord-reader'],
  };
  return {
    record,
    hookCommand: 'true',
    hookArgv: ['true'],
    events: '/tmp/events.jsonl',
    guardCommand: 'true',
    stateDir: '/tmp/state',
    instructions: 'hi',
    mcp: {
      name: 'relay',
      command: process.execPath,
      args: ['server.ts'],
      env: { RELAY_OUTBOX: '/tmp/outbox.jsonl', RELAY_REPLIES: '/tmp/replies', RELAY_AGENT_ID: 'agent-1' },
      tools: MCP_TOOLS,
    },
    extraMcps,
  };
}

describe('parseMcpSelection', () => {
  it('parses comma-separated names, strips descriptions, deduplicates, and reports unknowns', () => {
    const known = ['discord-reader', 'github'];
    assert.deepEqual(parseMcpSelection('', known), { selected: [], unknown: [] });
    assert.deepEqual(parseMcpSelection('discord-reader — Read same-server public sessions', known), {
      selected: ['discord-reader'],
      unknown: [],
    });
    assert.deepEqual(parseMcpSelection('DISCORD-READER, github, discord-reader, bogus', known), {
      selected: ['discord-reader', 'github'],
      unknown: ['bogus'],
    });
  });
});

describe('buildExtraMcps & adapter launch specs', () => {
  const registry = {
    'discord-reader': { builtin: 'discord-reader' as const, description: 'Read public sessions' },
    github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GH_TOKEN: 'x' }, autoApprove: false },
  };
  const ipcEnv = { RELAY_OUTBOX: '/tmp/outbox.jsonl', RELAY_REPLIES: '/tmp/replies', RELAY_AGENT_ID: 'agent-1' };

  it('builds built-in self-gated and external env-gated specs', () => {
    const logs: string[] = [];
    const extras = buildExtraMcps(['discord-reader', 'github', 'missing'], registry, ipcEnv, (m) => logs.push(m));
    assert.equal(extras.length, 2);
    assert.equal(extras[0]!.name, 'discord-reader');
    assert.equal(extras[0]!.selfGated, true);
    assert.equal(extras[0]!.env.RELAY_READER_ENABLED, '1');
    assert.deepEqual(extras[0]!.tools, READER_TOOLS);
    assert.equal(extras[1]!.name, 'github');
    assert.equal(extras[1]!.selfGated, false);
    assert.equal(extras[1]!.envGate, 'RELAY_MCP_GITHUB');
    assert.equal(extras[1]!.env.RELAY_MCP_GITHUB, '1');
    assert.equal(extras[1]!.env.GH_TOKEN, 'x');
    assert.equal(logs.length, 1);
  });

  it('injects optional MCPs into Claude mcp-config and --allowedTools', () => {
    const extras = buildExtraMcps(['discord-reader', 'github'], registry, ipcEnv);
    const spec = claude.launch(sampleRequest(extras));
    const mcpFile = spec.files?.find((f) => f.path.endsWith('claude-mcp.json'));
    assert.ok(mcpFile);
    const parsed = JSON.parse(mcpFile.content);
    assert.ok(parsed.mcpServers.relay);
    assert.ok(parsed.mcpServers['discord-reader']);
    assert.ok(parsed.mcpServers.github);
    const allowedIdx = spec.argv.indexOf('--allowedTools');
    assert.ok(allowedIdx >= 0);
    const allowed = spec.argv[allowedIdx + 1]!;
    assert.match(allowed, /mcp__discord-reader__list_readable_sessions/);
    assert.match(allowed, /mcp__discord-reader__read_session/);
    assert.doesNotMatch(allowed, /mcp__github/);
  });

  it('injects optional MCPs into Codex -c overrides', () => {
    const extras = buildExtraMcps(['discord-reader', 'github'], registry, ipcEnv);
    const spec = codex.launch(sampleRequest(extras));
    const joined = spec.argv.join(' ');
    assert.match(joined, /mcp_servers\.discord-reader\.command=/);
    assert.match(joined, /mcp_servers\.discord-reader\.default_tools_approval_mode="approve"/);
    assert.match(joined, /mcp_servers\.github\.command="npx"/);
    assert.doesNotMatch(joined, /mcp_servers\.github\.default_tools_approval_mode="approve"/);
  });
});

describe('formatReadableMessages', () => {
  it('orders chronologically, skips empty and activity stubs, keeps attachments, and caps size', () => {
    const out = formatReadableMessages(
      [
        { id: '3', createdTimestamp: 3000, author: 'agent', content: 'Done!' },
        { id: '1', createdTimestamp: 1000, author: 'ziyi', content: 'Please check', attachments: ['plot.png'] },
        { id: '2', createdTimestamp: 2000, author: 'agent', content: '-# 🛠️ Bash · ls' },
        { id: '0', createdTimestamp: 500, author: 'bot', content: '   ' },
      ],
      1000,
    );
    assert.equal(out.shown, 2);
    assert.equal(out.skipped, 0);
    assert.equal(out.oldestId, '1');
    assert.match(out.body, /^\[1\] .* ziyi: Please check \[attachments: plot\.png\]\n\[3\] .* agent: Done!$/);

    const tight = formatReadableMessages(
      [
        { id: '1', createdTimestamp: 1000, author: 'a', content: 'x'.repeat(80) },
        { id: '2', createdTimestamp: 2000, author: 'b', content: 'latest' },
      ],
      60,
    );
    assert.equal(tight.shown, 1);
    assert.equal(tight.skipped, 1);
    assert.equal(tight.oldestId, '2');
    assert.match(tight.body, /b: latest/);
  });
});

describe('discord-reader & proxy stdio gating', () => {
  it('exposes no tools when RELAY_READER_ENABLED is unset, and both tools when enabled', async () => {
    const disabled = await mcpRpc(READER_SCRIPT, [], { RELAY_OUTBOX: '/tmp/o' }, [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_readable_sessions', arguments: {} } },
    ]);
    assert.deepEqual(disabled[0].result.tools, []);
    assert.equal(disabled[1].result.isError, true);

    const enabled = await mcpRpc(READER_SCRIPT, [], { RELAY_OUTBOX: '/tmp/o', RELAY_READER_ENABLED: '1' }, [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    ]);
    assert.deepEqual(
      enabled[0].result.tools.map((t: any) => t.name),
      ['list_readable_sessions', 'read_session'],
    );
  });

  it('proxy returns empty tools without spawning target when gate env var is unset', async () => {
    const res = await mcpRpc(PROXY_SCRIPT, ['RELAY_MCP_TEST', '/nonexistent/binary'], {}, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ]);
    assert.equal(res[0].result.serverInfo.name, 'mcp-proxy-disabled');
    assert.deepEqual(res[1].result.tools, []);
  });
});
