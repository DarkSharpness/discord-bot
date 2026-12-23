import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claude } from '../src/agents/claude.ts';
import { codex, modelArgs, summarizeExec } from '../src/agents/codex.ts';
import { READ_ONLY_TOOLS } from '../src/agents/claude.ts';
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
  const spec = claude.launch({ record, hookCommand: "'node' 'hook.ts' 'ev'", hookArgv: ['node', 'hook.ts'], events: 'ev', guardCommand: "'node' 'guard.ts' 'dir'", stateDir: '/state', instructions: 'ctx', mcp });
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
  assert.deepEqual(settings.hooks.PreToolUse, [{ matcher: 'SendMessage', hooks: [{ type: 'command', command: "'node' 'guard.ts' 'dir'", timeout: 10 }] }]);
  const resumed = claude.launch({ record, resume: 'abc', hookCommand: 'h', hookArgv: ['node', 'h'], events: 'ev', guardCommand: 'g', stateDir: '/s', instructions: '', mcp });
  assert.ok(resumed.argv.includes('--resume') && !resumed.argv.includes('--session-id'));
  // A fork resumes a copy under a new id chosen up front.
  const forked = claude.launch({ record, resume: 'abc', fork: true, hookCommand: 'h', hookArgv: ['node', 'h'], events: 'ev', guardCommand: 'g', stateDir: '/s', instructions: '', mcp });
  const at = forked.argv.indexOf('--resume');
  assert.deepEqual(forked.argv.slice(at, at + 4), ['--resume', 'abc', '--fork-session', '--session-id']);
  assert.equal(forked.argv[at + 4], forked.sessionId);
  assert.notEqual(forked.sessionId, 'abc');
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
  assert.deepEqual(claude.parseHook({ hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'Explore', agent_transcript_path: '/sub.jsonl' }), {
    type: 'subagent-start',
    id: 'a1',
    label: 'Explore',
    transcript: '/sub.jsonl',
  });
  assert.deepEqual(claude.parseHook({ hook_event_name: 'SubagentStop', agent_id: 'a1', agent_type: 'Explore', agent_transcript_path: '/sub.jsonl' }), {
    type: 'subagent-end',
    id: 'a1',
    label: 'Explore',
    transcript: '/sub.jsonl',
  });
});

test('claude transcript records', () => {
  const assistant = {
    type: 'assistant',
    cwd: '/repo',
    message: {
      content: [
        { type: 'thinking', thinking: '', signature: 'hidden' },
        { type: 'text', text: 'Done.' },
        { type: 'tool_use', name: 'Bash', input: { command: 'npm test\nmore' } },
        { type: 'tool_use', name: 'Edit', input: { file_path: '/repo/src/a.ts' } },
        { type: 'tool_use', name: 'AskUserQuestion', input: {} },
      ],
    },
  };
  assert.deepEqual(claude.parseTranscript(assistant), [
    { type: 'text', text: 'Done.' },
    { type: 'tool', summary: 'Bash · npm test…', detail: 'npm test\nmore' },
    { type: 'tool', summary: 'Edit · src/a.ts', detail: 'src/a.ts' },
    { type: 'question' },
  ]);
  assert.deepEqual(claude.parseTranscript({ type: 'user', message: { content: 'hi there' } }), [{ type: 'prompt', text: 'hi there' }]);
  assert.deepEqual(claude.parseTranscript({ type: 'user', message: { content: '<command-name>/clear</command-name>' } }), []);
  assert.deepEqual(claude.parseTranscript({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't0', content: 'x' }] } }), [
    { type: 'tool-result', id: 't0', error: false, text: 'x' },
  ]);
  assert.deepEqual(claude.parseTranscript({ type: 'user', isMeta: true, message: { content: 'meta' } }), []);
  assert.deepEqual(claude.parseTranscript({ type: 'api-request-blob', message: { content: [{ type: 'text', text: 'x' }] } }), []);
  assert.deepEqual(claude.parseTranscript({ ...assistant, isSidechain: true }), []);
  // The input queue, as Claude records it.
  assert.deepEqual(claude.parseTranscript({ type: 'queue-operation', operation: 'enqueue', content: 'hi' }), [{ type: 'queue', op: 'enqueue', text: 'hi' }]);
  assert.deepEqual(claude.parseTranscript({ type: 'queue-operation', operation: 'dequeue' }), [{ type: 'queue', op: 'dequeue', text: '' }]);
  assert.deepEqual(claude.parseTranscript({ type: 'queue-operation', operation: 'other' }), []);
  // Native agent messaging: SendMessage calls and cross-session messages received.
  const send = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'SendMessage', input: { to: 'worker [3fa9c1]', message: 'go', summary: 's' } }] } };
  const sendWithId = { ...send, message: { content: [{ ...send.message.content[0], id: 'tu1' }] } };
  assert.deepEqual(claude.parseTranscript(sendWithId), [{ type: 'sent', id: 'tu1', to: 'worker [3fa9c1]', text: 'go' }]);
  const refused = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true, content: 'blocked by hook' }] } };
  assert.deepEqual(claude.parseTranscript(refused), [{ type: 'tool-result', id: 'tu1', error: true, text: 'blocked by hook' }]);
  const peer = { type: 'user', isMeta: true, origin: { kind: 'peer', name: 'relaytesta', body: 'hello from A' }, message: { content: 'Another Claude session sent a message: …' } };
  assert.deepEqual(claude.parseTranscript(peer), [{ type: 'received', from: 'relaytesta', text: 'hello from A' }]);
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
    { type: 'tool', summary: 'exec_command · ls -la', detail: 'ls -la' },
  ]);
  assert.deepEqual(codex.parseTranscript({ type: 'event_msg', payload: { type: 'task_complete' } }), [{ type: 'turn-end' }]);
  const launch = codex.launch({ record: { ...record, mode: 'never' }, resume: 'id1', hookCommand: '', hookArgv: [], events: '', guardCommand: '', stateDir: '', instructions: 'Be "brief"', mcp });
  assert.deepEqual(launch.argv.slice(0, 2), ['resume', 'id1']);
  assert.ok(launch.argv.includes('mcp_servers.relay.default_tools_approval_mode="approve"'));
  assert.ok(launch.argv.includes('developer_instructions="Be \\"brief\\""'));
  assert.ok(launch.argv.includes('mcp_servers.relay.command="node"'));
  assert.ok(launch.argv.includes('mcp_servers.relay.env={ RELAY_OUTBOX = "/o" }'));
  assert.deepEqual(launch.argv.slice(-6), ['-C', '/repo', '-m', 'haiku', '-a', 'never']);
  const forked = codex.launch({ record, resume: 'id1', fork: true, hookCommand: '', hookArgv: [], events: '', guardCommand: '', stateDir: '', instructions: '', mcp });
  assert.deepEqual(forked.argv.slice(0, 2), ['fork', 'id1']);
  assert.equal(forked.sessionId, undefined, 'the fork id is discovered, never the source id');
  const plan = codex.launch({ record: { ...record, mode: 'read-only' }, resume: 'id1', hookCommand: '', hookArgv: [], events: '', guardCommand: '', stateDir: '', instructions: '', mcp });
  assert.deepEqual(plan.argv.slice(-4), ['-s', 'read-only', '-a', 'never']);
  assert.ok(!plan.argv.includes('--dangerously-bypass-approvals-and-sandbox'));
  const defaultBypass = codex.launch({ record: { ...record, mode: undefined }, hookCommand: '', hookArgv: [], events: '', guardCommand: '', stateDir: '', instructions: '', mcp });
  assert.ok(defaultBypass.argv.includes('--dangerously-bypass-approvals-and-sandbox'));
});

test('codex exec calls are summarized by the tools they call', () => {
  assert.equal(summarizeExec('const r = await tools.mcp__relay__send_message({to:"reviewer", message:"hi"});'), 'mcp__relay__send_message · reviewer');
  assert.equal(summarizeExec('await tools.exec_command({cmd: "npm test"})'), 'exec_command · npm test');
  assert.match(summarizeExec('text(ALL_TOOLS.length)'), /^exec · text/);
});

test('codex model choices carry the reasoning effort', () => {
  assert.deepEqual(modelArgs('gpt-6.3-astra:high'), ['-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="high"']);
  assert.deepEqual(modelArgs('gpt-6.3-astra · max'), ['-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="max"']);
  assert.deepEqual(modelArgs('gpt-6.3-astra'), ['-m', 'gpt-6.3-astra']);
  assert.deepEqual(modelArgs(undefined), []);
});

test('side questions only get tools that cannot change anything', () => {
  for (const tool of ['Write', 'Edit', 'NotebookEdit', 'Bash', 'Bash(find:*)', 'Bash(rm:*)']) assert.ok(!READ_ONLY_TOOLS.includes(tool), tool);
  assert.ok(READ_ONLY_TOOLS.includes('Read') && READ_ONLY_TOOLS.includes('Bash(git log:*)'));
});

test('Claude: visible thinking is shown as text, hidden thinking is not', async () => {
  const { claude } = await import('../src/agents/claude.ts');
  const record = { type: 'assistant', uuid: 'u', message: { role: 'assistant', content: [
    { type: 'thinking', thinking: '', signature: 'x' },
    { type: 'thinking', thinking: 'Codex has not replied yet.\n\n', signature: 'y' },
    { type: 'text', text: 'Done.' },
  ] } };
  assert.deepEqual(claude.parseTranscript(record), [{ type: 'text', text: 'Codex has not replied yet.' }, { type: 'text', text: 'Done.' }]);
});

test('Claude: pasted text is unwrapped in queue and prompt records', async () => {
  const { claude } = await import('../src/agents/claude.ts');
  const wrapped = '<pasted_content id="6ca0">\n<agent-message from="x">\nhi\n</agent-message>\n</pasted_content id="6ca0">';
  assert.deepEqual(claude.parseTranscript({ type: 'queue-operation', operation: 'remove', content: wrapped }), [
    { type: 'queue', op: 'remove', text: '<agent-message from="x">\nhi\n</agent-message>' },
  ]);
  assert.deepEqual(claude.parseTranscript({ type: 'user', message: { role: 'user', content: `${wrapped}` } }), [
    { type: 'prompt', text: '<agent-message from="x">\nhi\n</agent-message>' },
  ]);
});

test('agy transcript steps, hooks and launch', async () => {
  const { agy } = await import('../src/agents/agy.ts');
  const step = (o: object) => ({ status: 'DONE', ...o });
  assert.deepEqual(agy.parseTranscript(step({ type: 'USER_INPUT', content: '<USER_REQUEST>\nhello\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nt\n</ADDITIONAL_METADATA>' })), [{ type: 'prompt', text: 'hello' }]);
  assert.deepEqual(agy.parseTranscript(step({ type: 'PLANNER_RESPONSE', content: 'ok', tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls -a', toolSummary: 'List files' } }] })), [
    { type: 'text', text: 'ok' },
    { type: 'tool', summary: 'run_command · ls -a', detail: 'ls -a', description: 'List files' },
  ]);
  assert.deepEqual(agy.parseTranscript(step({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'discord-relay', ToolName: 'send_message', Arguments: { to: 'x', message: 'hi' } } }] })), [
    { type: 'tool', summary: 'mcp__relay__send_message · hi', detail: 'hi' },
  ]);
  assert.deepEqual(agy.parseTranscript({ status: 'RUNNING', type: 'PLANNER_RESPONSE', content: 'partial' }), []);
  assert.deepEqual(agy.parseTranscript(step({ type: 'GENERIC', content: 'output' })), []);
  const base = { conversationId: 'c1', transcriptPath: '/t.jsonl' };
  const session = { type: 'session', sessionId: 'c1', transcript: '/t.jsonl', source: 'startup' };
  assert.deepEqual(agy.parseHook({ ...base, rootConversationId: 'c1', hookEventName: 'PreInvocation', invocationNum: 0 }), [session, { type: 'turn-start' }]);
  assert.deepEqual(agy.parseHook({ ...base, hookEventName: 'PreInvocation', invocationNum: 3 }), [session]);
  assert.deepEqual(agy.parseHook({ ...base, hookEventName: 'Stop', fullyIdle: true }), [session, { type: 'turn-end' }]);
  assert.deepEqual(agy.parseHook({ ...base, rootConversationId: 'c1', hookEventName: 'Stop', fullyIdle: false }), [session, { type: 'turn-end' }]);
  assert.deepEqual(agy.parseHook({ conversationId: 'sub1', rootConversationId: 'c1', transcriptPath: '/sub.jsonl', hookEventName: 'PreInvocation', invocationNum: 0 }), [
    { type: 'subagent-active', id: 'sub1', transcript: '/sub.jsonl' },
  ]);
  assert.deepEqual(agy.parseHook({ conversationId: 'sub1', rootConversationId: 'c1', transcriptPath: '/sub.jsonl', hookEventName: 'Stop', fullyIdle: true }), [
    { type: 'subagent-end', id: 'sub1', transcript: '/sub.jsonl' },
  ]);
  assert.equal(agy.parseHook({}), null);
  assert.ok(!agy.noFork);
  assert.ok(agy.systemPrompt);
  assert.equal(typeof agy.fork, 'function');
  assert.equal(typeof agy.ask, 'function');
  assert.equal(agy.detectModel?.({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high' }), 'gemini-4-neon-high');
  assert.equal(agy.detectModel?.({ hookEventName: 'PreInvocation', conversationId: 'c1', rootConversationId: 'c1', modelName: 'gemini-4-carbon-medium' }), 'gemini-4-carbon-medium');
  assert.equal(agy.detectModel?.({ hookEventName: 'PreInvocation', conversationId: 'sub1', rootConversationId: 'c1', modelName: 'gemini-3.8-flash' }), undefined);
  assert.equal(claude.detectModel?.({ type: 'assistant', message: { model: 'claude-opus-4-6' } }), 'claude-opus-4-6');
  assert.equal(codex.detectModel?.({ type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }), 'gpt-6.3-astra');
});

test('agy PreInvocation hook injects instructions once per conversation and hash, ignoring subagents', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { agyInjection } = await import('../src/hooks/inject.ts');
  const dir = mkdtempSync(join(tmpdir(), 'relay-inject-'));
  try {
    writeFileSync(join(dir, 'instructions.txt'), 'You are agent "alpha".');
    const mainEv = { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: 'c1', rootConversationId: 'c1' };
    // Subagents and non-zero invocations are ignored.
    assert.equal(agyInjection({ ...mainEv, conversationId: 'sub1' }, dir), null);
    assert.equal(agyInjection({ ...mainEv, invocationNum: 1 }, dir), null);
    // First main invocation injects.
    const first = agyInjection(mainEv, dir);
    assert.deepEqual(JSON.parse(first!), { injectSteps: [{ systemMessage: { systemMessage: 'You are agent "alpha".' } }] });
    // Second call for the same conversation and instructions is deduped.
    assert.equal(agyInjection(mainEv, dir), null);
    // Updated instructions (e.g. after /rename) inject again once.
    writeFileSync(join(dir, 'instructions.txt'), 'You are agent "beta".');
    const renamed = agyInjection(mainEv, dir);
    assert.deepEqual(JSON.parse(renamed!), { injectSteps: [{ systemMessage: { systemMessage: 'You are agent "beta".' } }] });
    assert.equal(agyInjection(mainEv, dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
