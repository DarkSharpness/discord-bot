import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claude } from '../src/agents/claude.ts';
import { codex } from '../src/agents/codex.ts';
import type { AgentRecord } from '../src/store.ts';

const record: AgentRecord = {
  id: 'x',
  handle: 'claude',
  kind: 'claude',
  cwd: '/repo',
  tmux: 't',
  launchedAt: 0,
  status: 'running',
  transcriptOffset: 0,
  eventsOffset: 0,
  outboxOffset: 0,
  inbox: [],
  model: 'haiku',
  mode: 'plan',
};

const mcp = { name: 'relay', command: 'node', args: ['mcp.ts'], env: { RELAY_OUTBOX: '/o' }, tools: ['list_agents', 'send_message'] };

test('claude launch injects hooks, the relay MCP server and a session id', () => {
  const spec = claude.launch({ record, hookCommand: "'node' 'hook.ts' 'ev'", stateDir: '/state', instructions: 'ctx', mcp });
  assert.ok(spec.sessionId);
  const arg = (flag: string) => spec.argv[spec.argv.indexOf(flag) + 1];
  assert.equal(arg('--settings'), '/state/claude-settings.json');
  assert.equal(arg('--mcp-config'), '/state/claude-mcp.json');
  assert.equal(arg('--allowedTools'), 'mcp__relay__list_agents,mcp__relay__send_message');
  assert.equal(arg('--append-system-prompt'), 'ctx');
  assert.equal(arg('--name'), 'claude');
  const mcpConfig = JSON.parse(spec.files!.find((f) => f.path.endsWith('claude-mcp.json'))!.content);
  assert.deepEqual(mcpConfig.mcpServers.relay, { type: 'stdio', command: 'node', args: ['mcp.ts'], env: { RELAY_OUTBOX: '/o' } });
  assert.ok(spec.argv.includes('--session-id'));
  assert.deepEqual(spec.argv.slice(spec.argv.indexOf('--model'), spec.argv.indexOf('--model') + 2), ['--model', 'haiku']);
  const settings = JSON.parse(spec.files![0]!.content);
  assert.equal(settings.hooks.Stop[0].hooks[0].command, "'node' 'hook.ts' 'ev'");
  const resumed = claude.launch({ record, resume: 'abc', hookCommand: 'h', stateDir: '/s', instructions: '', mcp });
  assert.ok(resumed.argv.includes('--resume') && !resumed.argv.includes('--session-id'));
});

test('claude hook payloads', () => {
  assert.deepEqual(claude.parseHook({ hook_event_name: 'SessionStart', session_id: 's', transcript_path: '/t.jsonl', source: 'clear' }), {
    type: 'session',
    sessionId: 's',
    transcript: '/t.jsonl',
    source: 'clear',
  });
  assert.deepEqual(claude.parseHook({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'm' }), {
    type: 'attention',
    message: 'm',
  });
  assert.equal(claude.parseHook({ hook_event_name: 'Notification', notification_type: 'idle_prompt' }), null);
  assert.deepEqual(claude.parseHook({ hook_event_name: 'Stop' }), { type: 'turn-end' });
});

test('claude transcript records', () => {
  const assistant = {
    type: 'assistant',
    cwd: '/repo',
    message: {
      content: [
        { type: 'thinking', thinking: '...' },
        { type: 'text', text: 'Done.' },
        { type: 'tool_use', name: 'Bash', input: { command: 'npm test\nmore' } },
        { type: 'tool_use', name: 'Edit', input: { file_path: '/repo/src/a.ts' } },
        { type: 'tool_use', name: 'AskUserQuestion', input: {} },
      ],
    },
  };
  assert.deepEqual(claude.parseTranscript(assistant), [
    { type: 'text', text: 'Done.' },
    { type: 'tool', summary: 'Bash · npm test…' },
    { type: 'tool', summary: 'Edit · src/a.ts' },
    { type: 'question' },
  ]);
  assert.deepEqual(claude.parseTranscript({ type: 'user', message: { content: 'hi there' } }), [{ type: 'prompt', text: 'hi there' }]);
  assert.deepEqual(claude.parseTranscript({ type: 'user', message: { content: '<command-name>/clear</command-name>' } }), []);
  assert.deepEqual(claude.parseTranscript({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }), []);
  assert.deepEqual(claude.parseTranscript({ type: 'user', isMeta: true, message: { content: 'meta' } }), []);
  assert.deepEqual(claude.parseTranscript({ type: 'api-request-blob', message: { content: [{ type: 'text', text: 'x' }] } }), []);
  assert.deepEqual(claude.parseTranscript({ ...assistant, isSidechain: true }), []);
});

test('codex rollout records', () => {
  const item = (payload: object) => ({ type: 'response_item', payload });
  assert.deepEqual(codex.parseTranscript(item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] })), [
    { type: 'text', text: 'ok' },
  ]);
  assert.deepEqual(codex.parseTranscript(item({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'sys' }] })), []);
  assert.deepEqual(
    codex.parseTranscript(item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>x' }] })),
    [],
  );
  assert.deepEqual(codex.parseTranscript(item({ type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls -la"}' })), [
    { type: 'tool', summary: 'exec_command · ls -la' },
  ]);
  assert.deepEqual(codex.parseTranscript({ type: 'event_msg', payload: { type: 'task_complete' } }), [{ type: 'turn-end' }]);
  const launch = codex.launch({ record: { ...record, mode: 'never' }, resume: 'id1', hookCommand: '', stateDir: '', instructions: '', mcp });
  assert.deepEqual(launch.argv.slice(0, 2), ['resume', 'id1']);
  assert.ok(launch.argv.includes('mcp_servers.relay.command="node"'));
  assert.ok(launch.argv.includes('mcp_servers.relay.env={ RELAY_OUTBOX = "/o" }'));
  assert.deepEqual(launch.argv.slice(-6), ['-C', '/repo', '-m', 'haiku', '-a', 'never']);
});
