// Stands in for the `agy` binary: the part of ACP that the relay uses, and a
// "TUI" that adds what is typed to the session until the word "quit". Sessions
// are files in a directory.
//
//   node agy.ts <state directory> acp …
//   node agy.ts <state directory> … --conversation SESSION …
//
// Before it "calls the model" it runs the PreInvocation hooks of hooks.json in the
// state directory, and answers each message that they inject like a prompt.
//
// Prompts: "reply WORD", "sleep MS WORD", "ask", "allow", "mcp SERVER", "plan",
// "wake", "background MS", "background-busy MS1 MS2", "history", "settings", "fail".
// Anything else is answered with "ok".
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';

type Json = Record<string, any>;

const [state, ...args] = process.argv.slice(2) as [string, ...string[]];
const file = (session: string) => join(state, `${session}.json`);
const load = (session: string): string[] => JSON.parse(readFileSync(file(session), 'utf8'));
const save = (session: string, history: string[]) => writeFileSync(file(session), JSON.stringify(history));

const input = createInterface({ input: process.stdin });
const conversation = args.indexOf('--conversation');
if (conversation >= 0) {
  const session = args[conversation + 1]!;
  input.on('line', (line) => (line === 'quit' ? process.exit(0) : save(session, [...load(session), line])));
} else {
  acp();
}

function acp(): void {
  const send = (message: Json) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const settings: Json = {};
  let session = '';
  let steps = 0;
  let keepDenying = false;
  let open: { id: number; injected: string[]; timer?: NodeJS.Timeout; answered?: (result: Json) => unknown } | undefined;
  let bg: { timer: NodeJS.Timeout } | undefined;
  const queued: { id: number; text: string }[] = [];

  const update = (sessionUpdate: string, content: Json) => send({ method: 'session/update', params: { sessionId: session, update: { sessionUpdate, ...content } } });
  const tool = (name: string, toolArgs: Json) => update('tool_call', { toolCallId: randomUUID(), name, args: toolArgs, status: 'in_progress' });
  /** In two pieces, as a model streams. */
  const say = (text: string) => {
    const messageId = `step-${++steps}`;
    for (const piece of [text.slice(0, 2), text.slice(2)]) update('agent_message_chunk', { content: { type: 'text', text: piece }, messageId });
    update('usage_update', { used: 50, size: 1000 });
  };
  const runHooks = async (event: 'PreInvocation' | 'Stop', payload: Json): Promise<string[]> => {
    const hooks = existsSync(join(state, 'hooks.json')) ? Object.values(JSON.parse(readFileSync(join(state, 'hooks.json'), 'utf8')) as Json) : [];
    const outputs: string[] = [];
    for (const { command } of hooks.flatMap((h) => h[event] ?? [])) {
      const child = spawn('sh', ['-c', command], { stdio: ['pipe', 'pipe', 'inherit'] });
      child.stdin.on('error', () => {}).end(JSON.stringify({ hookEventName: event, conversationId: session, rootConversationId: session, ...payload }));
      outputs.push(await text(child.stdout));
    }
    return outputs;
  };
  const end = (stopReason: string, keepBg = false) => {
    if (!open) return;
    clearTimeout(open.timer);
    if (!keepBg && bg) {
      clearTimeout(bg.timer);
      bg = undefined;
    }
    send({ id: open.id, result: { stopReason } });
    open = undefined;
    if (stopReason === 'end_turn' && !keepBg && queued.length) {
      const next = queued.shift()!;
      prompt(next.id, next.text);
    }
  };
  /** Resolves with what the hooks want to say; what they return after the end of the turn is dropped. */
  const beforeModel = async (): Promise<void> => {
    const turn = open!;
    for (const out of await runHooks('PreInvocation', {})) {
      if (open !== turn) return;
      for (const { userMessage } of out ? JSON.parse(out).injectSteps : []) {
        save(session, [...load(session), userMessage]);
        update('user_message_chunk', { content: { type: 'text', text: userMessage } });
        turn.injected.push(userMessage);
      }
    }
  };
  const pauseForBg = async (): Promise<void> => {
    const turn = open;
    await runHooks('Stop', { fullyIdle: false, terminationReason: 'NO_TOOL_CALL' });
    if (open !== turn) return;
  };
  /** The tool has ended: the model reads on. */
  const answer = async (words: string): Promise<void> => {
    const turn = open;
    await beforeModel();
    if (open !== turn) return;
    say(words);
    const next = turn!.injected.shift();
    if (next) act(next);
    else if (bg) void pauseForBg();
    else end('end_turn');
  };
  const request = (method: string, params: Json, answered: (result: Json) => unknown) => {
    open!.answered = answered;
    send({ id: 'r1', method, params: { sessionId: session, ...params } });
  };
  const permission = (name: string, toolArgs: Json) => request('session/request_permission', {
    toolCall: { toolCallId: 'p', name, args: toolArgs },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
  }, ({ outcome }) => answer(outcome.optionId ?? outcome.outcome));

  function prompt(id: number, text: string): void {
    if (open) {
      // Slash commands wait for the open prompt to finish; normal prompts close it and keep background work alive.
      if (text.startsWith('/')) return void queued.push({ id, text });
      end('end_turn', true);
    }
    open = { id, injected: [] };
    save(session, [...load(session), text]);
    act(text);
  }

  function startBg(ms: number): void {
    say('started');
    bg = {
      timer: setTimeout(() => {
        bg = undefined;
        void answer('finished');
      }, ms),
    };
    void pauseForBg();
  }

  function act(text: string): void {
    const [verb, first, second] = text.split(' ');
    switch (verb) {
      case 'sleep':
        tool('run_command', { CommandLine: `sleep ${first}`, toolSummary: 'Wait' });
        open!.timer = setTimeout(() => answer(second!), Number(first));
        return;
      case 'ask':
        tool('ask_question', {});
        return request('elicitation/create', { mode: 'form', requestedSchema: { properties: {
          q1: { type: 'string', title: 'Which color?', oneOf: [{ const: '1', title: 'red' }, { const: '2', title: 'blue' }] },
          q1_other: { type: 'string', title: 'Other' },
          q2: { type: 'array', title: 'Which fruits?', items: { anyOf: [{ const: '1', title: 'apple' }, { const: '2', title: 'pear' }] } },
        } } }, ({ action, content }) => answer(action === 'accept' ? `${content.q1_other ?? ['', 'red', 'blue'][content.q1]} ${content.q2 ?? ''}` : action));
      case 'allow': return permission('run_command', { CommandLine: 'rm x' });
      case 'deny-abort':
        return request('session/request_permission', {
          toolCall: { toolCallId: 'p', name: 'run_command', args: { CommandLine: 'ls' } },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
        }, () => end('end_turn'));
      case 'deny-twice':
        keepDenying = true;
        return request('session/request_permission', {
          toolCall: { toolCallId: 'p', name: 'run_command', args: { CommandLine: 'ls' } },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
        }, () => end('end_turn'));
      case 'plan-only':
        tool('write_file', { TargetFile: '/plan.md', Content: '# Artifact answer', ArtifactMetadata: { UserFacing: true } });
        return end('end_turn');
      case 'mcp': return permission('call_mcp_tool', { ServerName: first, ToolName: 'do', Arguments: {} });
      case 'mcp-eager': return permission(`mcp_${first}_do`, { toolSummary: 'Do it' });
      case 'plan':
        tool('write_file', { TargetFile: '/plan.md', Content: '# The plan', ArtifactMetadata: { UserFacing: true } });
        return void answer('Please review it.');
      case 'wake':
        void answer('started');
        setTimeout(() => say('finished'), 300);
        return;
      case 'background':
        startBg(Number(first));
        return;
      case 'background-busy':
        // Simulates a message arriving while the final reply streams (no more PreInvocation before Stop(fullyIdle:false)).
        tool('run_command', { CommandLine: 'bg-setup', toolSummary: 'Setup' });
        open!.timer = setTimeout(() => startBg(Number(second)), Number(first));
        return;
      case 'background-allow':
        // Simulates a subagent bubbling up a permission prompt while the root is paused on background work.
        startBg(Number(first));
        request('session/request_permission', {
          toolCall: { toolCallId: 'sub-p', name: 'run_command', args: { CommandLine: 'rm x' } },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
        }, () => {});
        return;
      case 'history': return void answer(load(session).join('|'));
      case 'think': return; // nothing is heard of it
      case 'settings': return void answer(JSON.stringify({ ...settings, flags: args.slice(2) }));
      case 'fail':
        send({ id: open!.id, error: { code: -32603, message: 'not signed in' } });
        open = undefined;
        return;
      default:
        if (keepDenying) {
          return request('session/request_permission', {
            toolCall: { toolCallId: 'p2', name: 'run_command', args: { CommandLine: 'ls' } },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
          }, () => end('end_turn'));
        }
        return void setImmediate(() => answer(verb === 'reply' ? first! : 'ok'));
    }
  }

  function call(id: number, method: string, params: Json): Json | undefined {
    switch (method) {
      case 'initialize': return {};
      case 'session/new':
        session = randomUUID();
        settings.instructions = params._meta.antigravity.systemPrompt.append;
        save(session, []);
        return { sessionId: session };
      case 'session/resume':
        load(params.sessionId);
        session = params.sessionId;
        return {};
      case 'session/fork':
        session = randomUUID();
        save(session, load(params.sessionId));
        settings.at = params._meta?.jetbrains?.air.fork.messageId;
        if (params._meta?.antigravity?.systemPrompt?.append) settings.instructions = params._meta.antigravity.systemPrompt.append;
        return { sessionId: session };
      case 'session/set_config_option':
        if (params.configId === 'thought_level' && !['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(params.value)) {
          throw new Error(`Thinking level "${params.value}" is not offered`);
        }
        settings[params.configId] = params.value;
        return {};
      case 'session/set_mode': settings.mode = params.modeId; return {};
      case 'session/prompt': return void prompt(id, params.prompt[0].text);
      default: throw new Error(`unknown method ${method}`);
    }
  }

  input.on('line', (line) => {
    const { id, method, params, result } = JSON.parse(line) as Json;
    if (method === 'session/cancel') return end('cancelled');
    if (method === undefined) return open?.answered?.(result);
    try {
      const reply = call(id, method, params);
      if (reply) send({ id, result: reply });
    } catch (error) {
      send({ id, error: { code: -32603, message: (error as Error).message } });
    }
  }).on('close', () => process.exit(0));

  process.on('SIGTERM', () => {
    if (open) send({ id: open.id, error: { code: -32603, message: 'context canceled' } });
    setTimeout(() => process.exit(0), 20);
  });
}
