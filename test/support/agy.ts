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
// "wake", "background MS", "history", "settings", "fail". Anything else is answered with "ok".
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
  let open: { id: number; injected: string[]; timer?: NodeJS.Timeout; answered?: (result: Json) => unknown } | undefined;

  const update = (sessionUpdate: string, content: Json) => send({ method: 'session/update', params: { sessionId: session, update: { sessionUpdate, ...content } } });
  const tool = (name: string, toolArgs: Json) => update('tool_call', { toolCallId: randomUUID(), name, args: toolArgs, status: 'in_progress' });
  /** In two pieces, as a model streams. */
  const say = (text: string) => {
    const messageId = `step-${++steps}`;
    for (const piece of [text.slice(0, 2), text.slice(2)]) update('agent_message_chunk', { content: { type: 'text', text: piece }, messageId });
    update('usage_update', { used: 50, size: 1000 });
  };
  const end = (stopReason: string) => {
    if (!open) return;
    clearTimeout(open.timer);
    send({ id: open.id, result: { stopReason } });
    open = undefined;
  };
  /** Resolves with what the hooks want to say; what they return after the end of the turn is dropped. */
  const beforeModel = async (): Promise<void> => {
    const turn = open!;
    const hooks = existsSync(join(state, 'hooks.json')) ? Object.values(JSON.parse(readFileSync(join(state, 'hooks.json'), 'utf8')) as Json) : [];
    for (const { command } of hooks.flatMap((h) => h.PreInvocation ?? [])) {
      const child = spawn('sh', ['-c', command], { stdio: ['pipe', 'pipe', 'inherit'] });
      child.stdin.on('error', () => {}).end(JSON.stringify({ hookEventName: 'PreInvocation', conversationId: session, rootConversationId: session }));
      const out = await text(child.stdout);
      if (open !== turn) return;
      for (const { userMessage } of out ? JSON.parse(out).injectSteps : []) {
        save(session, [...load(session), userMessage]);
        update('user_message_chunk', { content: { type: 'text', text: userMessage } });
        turn.injected.push(userMessage);
      }
    }
  };
  /** The tool has ended: the model reads on. */
  const answer = async (words: string): Promise<void> => {
    const turn = open;
    await beforeModel();
    if (open !== turn) return;
    say(words);
    const next = turn!.injected.shift();
    if (next) act(next);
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
    open = { id, injected: [] };
    save(session, [...load(session), text]);
    act(text);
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
      case 'mcp': return permission('call_mcp_tool', { ServerName: first, ToolName: 'do', Arguments: {} });
      case 'plan':
        tool('write_file', { TargetFile: '/plan.md', Content: '# The plan', ArtifactMetadata: { UserFacing: true } });
        return void answer('Please review it.');
      case 'wake':
        void answer('started');
        setTimeout(() => say('finished'), 300);
        return;
      case 'background':
        say('started');
        open!.timer = setTimeout(() => answer('finished'), Number(first));
        return;
      case 'history': return void answer(load(session).join('|'));
      case 'think': return; // nothing is heard of it
      case 'settings': return void answer(JSON.stringify({ ...settings, flags: args.slice(2) }));
      case 'fail':
        send({ id: open!.id, error: { code: -32603, message: 'not signed in' } });
        open = undefined;
        return;
      default: return void setImmediate(() => answer(verb === 'reply' ? first! : 'ok'));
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
        return { sessionId: session };
      case 'session/set_config_option': settings[params.configId] = params.value; return {};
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
