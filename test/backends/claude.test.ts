// The Claude backend without Claude: its journals, bridge and hook script.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe, it } from 'node:test';
import { ClaudeBackend } from '../../src/backends/claude/claude.ts';
import { noteOutput, sayOnce } from '../../src/backends/claude/note.ts';
import { ClaudeSession } from '../../src/backends/claude/session.ts';
import type { Event, Request } from '../../src/core/backend.ts';
import type { Input } from '../../src/core/input.ts';
import { append, read } from '../../src/host/journal.ts';
import { Tmux } from '../../src/host/tmux.ts';
import { copied, person, temporary, until } from '../support/agent.ts';

const source = resolve(import.meta.dirname, '../../src/backends/claude');
const tmux = new Tmux({ socket: `relay-none-${process.pid}` });

/** A run whose process has ended, with these events in its journal. */
function ended(dir: string, events: object[]): ClaudeSession {
  mkdirSync(dir, { recursive: true });
  for (const event of events) append(join(dir, 'events.jsonl'), event);
  return new ClaudeSession(tmux, { id: 'r', dir, lock: join(dir, 'lock'), tmux: 'none' }, '/work');
}

const input: Input = { id: 'a', origin: person, text: 'hi', files: [], at: 0, state: { type: 'queued' } };
const own = { kind: 'plugin', name: 'discord-relay', asUser: true };

it('a note goes with the first prompt only, whatever it contains', async () => {
  await using tmp = await temporary("it's a run ");
  const file = join(tmp.dir, 'note.json');
  const note = `Don't "$(touch x)" \\ é`;
  writeFileSync(file, JSON.stringify(noteOutput(note)));
  const run = () => execFileSync('sh', ['-c', sayOnce(file)], { encoding: 'utf8' });
  assert.equal(JSON.parse(run()).hookSpecificOutput.additionalContext, note);
  assert.equal(run(), '');
});

it('starts with instructions that are too long for a tmux command', async () => {
  await using tmp = await temporary();
  const own = new Tmux({ socket: `relay-long-${process.pid}` });
  const command = join(tmp.dir, 'claude');
  writeFileSync(command, `#!/bin/sh\nfor a; do printf '%s\\0' "$a"; done > '${tmp.dir}/argv'\nexec sleep 30\n`);
  chmodSync(command, 0o700);
  const instructions = '规则。'.repeat(33_000);
  const run = { id: 'r', dir: join(tmp.dir, 'run'), lock: join(tmp.dir, 'lock'), tmux: 'long' };
  try {
    await new ClaudeBackend(own, { command, args: ['--last'] }).launch({
      run, name: 'tester', cwd: tmp.dir, profile: 'trusted', instructions, mcp: [], directory: join(tmp.dir, 'directory.json'), start: { type: 'new' },
    });
    const argv = () => { try { return readFileSync(join(tmp.dir, 'argv'), 'utf8').split('\0'); } catch { return undefined; } };
    const given = await until(() => argv()?.includes('--last') && argv(), 'the command line');
    assert.equal(readFileSync(given[given.indexOf('--append-system-prompt-file') + 1]!, 'utf8'), instructions);
  } finally {
    await own.kill('long');
  }
});

it('/ask can be cancelled', async () => {
  await using tmp = await temporary();
  const command = join(tmp.dir, 'claude');
  writeFileSync(command, `#!/bin/sh\necho $$ > '${tmp.dir}/pid'\nexec sleep 30\n`);
  chmodSync(command, 0o700);
  const pid = () => { try { return Number(readFileSync(join(tmp.dir, 'pid'), 'utf8')); } catch { return 0; } };
  const stop = new AbortController();
  const answer = new ClaudeBackend(tmux, { command, args: [] }).ask({ ...copied, session: 's', cwd: tmp.dir, signal: stop.signal }, 'why?');
  const rejected = assert.rejects(answer, /aborted/);
  await until(pid, 'the process');
  stop.abort();
  await rejected;
  await until(() => { try { return !process.kill(pid(), 0); } catch { return true; } }, 'its end');
});

describe('lookup after the process ended', () => {
  const history = (dir: string, rows: object[]) => {
    const file = join(dir, 'history.jsonl');
    writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n{"cut');
    return file;
  };
  const row = (seconds: number, origin: object = own) => ({ type: 'user', uuid: `row-${seconds}`, timestamp: new Date(seconds * 1000).toISOString(), origin });

  it('knows an input that was never handed over or never taken', async () => {
    await using tmp = await temporary();
    const session = ended(join(tmp.dir, 'run'), []);
    assert.deepEqual(await session.lookup('a'), { type: 'absent' });
    await session.submit(input, 'new-turn');
    assert.deepEqual(await session.lookup('a'), { type: 'absent' });
  });

  it('trusts the receipt in the journal', async () => {
    await using tmp = await temporary();
    const session = ended(join(tmp.dir, 'run'), [{ type: 'taken', id: 'a', at: 1 }, { type: 'input-read', input: 'a', turn: 't' }]);
    await session.submit(input, 'new-turn');
    assert.deepEqual(await session.lookup('a'), { type: 'read', turn: 't' });
  });

  it('otherwise finds a prompt of ours in the history that is newer than the hand-over', async () => {
    await using tmp = await temporary();
    const cases: [object[], object][] = [
      [[row(5), row(20, { kind: 'human' })], { type: 'absent' }],
      [[row(5), row(20)], { type: 'read', turn: 'row-20' }],
      [[{ type: 'attachment', uuid: 'x', timestamp: new Date(20_000).toISOString(), attachment: { type: 'queued_command', origin: own } }], { type: 'read', turn: 'x' }],
    ];
    for (const [n, [rows, expected]] of cases.entries()) {
      const session = ended(join(tmp.dir, `run-${n}`), [{ type: 'ready', session: 's', transcript: history(tmp.dir, rows) }, { type: 'taken', id: 'a', at: 10_000 }]);
      await session.submit(input, 'steer');
      assert.deepEqual(await session.lookup('a'), expected);
    }
  });
});

it('tells several inputs in doubt apart by their order', async () => {
  await using tmp = await temporary();
  const transcript = join(tmp.dir, 'history.jsonl');
  const rows = [5, 11, 12, 13].map((s) => ({ uuid: `row-${s}`, timestamp: new Date(s * 1000).toISOString(), origin: own }));
  writeFileSync(transcript, rows.map((r) => JSON.stringify(r)).join('\n'));
  const session = ended(join(tmp.dir, 'run'), [
    { type: 'ready', session: 's', transcript },
    { type: 'taken', id: 'before', at: 4000 }, { type: 'input-read', input: 'before', turn: 't' },
    ...['a', 'refused', 'recall', 'b', 'c', 'd'].map((id) => ({ type: 'taken', id, at: 10_000 })),
    { type: 'input-rejected', input: 'refused', reason: '' }, { type: 'input-read', input: 'b', turn: 't' },
  ]);
  for (const id of ['before', 'a', 'refused', 'b', 'c', 'd']) await session.submit({ ...input, id }, 'steer');
  assert.deepEqual(await Promise.all(['a', 'c', 'd'].map((id) => session.lookup(id))), [{ type: 'read', turn: 'row-11' }, { type: 'read', turn: 'row-13' }, { type: 'absent' }]);
});

it('asks the mod to give an input back, and believes only its answer', async () => {
  await using tmp = await temporary();
  const [commands, events] = ['commands.jsonl', 'events.jsonl'].map((f) => join(tmp.dir, 'run', f)) as [string, string];
  const session = ended(join(tmp.dir, 'run'), [{ type: 'ready', session: 's' }]);
  for (const answer of ['input-recalled', 'failed']) {
    const result = session.recall('a');
    const { id } = await until(() => { try { return readFileSync(commands, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1); } catch { return undefined; } }, 'the command');
    append(events, { type: 'taken', id, at: 1 });
    append(events, { type: answer, id, input: 'a' });
    assert.equal(await result, answer === 'input-recalled');
    writeFileSync(commands, '');
  }
});

it('translates the reports of the mod and the hooks into events', async () => {
  await using tmp = await temporary();
  const session = ended(join(tmp.dir, 'run'), [
    { type: 'started', pid: 1 },
    { type: 'prompt', text: 'typed', origin: { kind: 'composer' } },
    { type: 'prompt', text: 'hello', origin: { kind: 'peer', name: 'other' } },
    { type: 'prompt', text: '<task-notification>', origin: { kind: 'task-notification' } },
    { type: 'taken', id: 'a', at: 1 },
    { type: 'input-recalled', id: 'c', input: 'a' },
    { type: 'still-running', command: 'sleep 9' },
    { type: 'said', text: 'Hi' },
    { type: 'called', tool: 'Read', input: { file_path: '/work/a.ts' } },
    { type: 'called', agent: 'sub', tool: 'Bash', input: { command: 'ls', description: 'List' } },
    { type: 'subagent', id: 'sub', label: 'Explore', state: 'ended' },
    // Its report to the agent is not for people.
    { type: 'prompt', text: '<agent-message from="sub">\nreport', origin: { kind: 'peer' } },
    { type: 'prompt', text: '<agent-message from="stranger">\nhi', origin: { kind: 'peer' } },
    { type: 'state', status: 'waiting', waitingFor: 'permission prompt' },
    { type: 'state', status: 'waiting', waitingFor: 'dialog open' },
    { type: 'background', count: 2 },
    { type: 'turn-complete', turn: 't', reason: 'answer', point: 'p' },
    { type: 'turn-complete', turn: 'u', reason: 'error', answer: 'overloaded' },
    { type: 'exited', code: 0 },
  ]);
  const events: Event[] = [];
  for await (const { event } of session.events(undefined, new AbortController().signal)) events.push(event);
  assert.deepEqual(events, [
    { type: 'terminal-input', text: 'typed' },
    { type: 'terminal-input', text: 'hello', from: 'other' },
    { type: 'input-taken', input: 'a' },
    { type: 'input-recalled', id: 'c', input: 'a' } as Event,
    { type: 'still-running', command: 'sleep 9' },
    { type: 'text', text: 'Hi' },
    { type: 'tool', step: { summary: 'Read · a.ts', detail: 'a.ts' } },
    { type: 'subagent', id: 'sub', label: 'Explore', state: 'ended', steps: [{ summary: 'Bash · ls', detail: 'ls', description: 'List' }] },
    { type: 'terminal-input', text: '<agent-message from="stranger">\nhi', from: 'another session' },
    { type: 'menu', what: null },
    { type: 'menu', what: 'dialog open' },
    { type: 'turn-end', turn: 't', outcome: 'answered', background: 2, point: 'p' },
    { type: 'turn-end', turn: 'u', outcome: 'error', background: 2, error: 'overloaded' },
    { type: 'exited', code: 0 },
  ]);
});

describe('bridge', () => {
  const open = (dir: string) => spawn('sh', [join(source, 'mod/bridge.sh')], { env: { ...process.env, RELAY_RUN_DIR: dir }, stdio: ['pipe', 'pipe', 'inherit'] });

  it('repeats what was taken before the commands, and reports that the mod is gone', async () => {
    await using tmp = await temporary();
    append(join(tmp.dir, 'commands.jsonl'), { type: 'submit', id: 'a' });
    append(join(tmp.dir, 'events.jsonl'), { type: 'taken', id: 'a', at: 1 });
    append(join(tmp.dir, 'events.jsonl'), { type: 'said', text: 'x' });
    append(join(tmp.dir, 'events.jsonl'), { type: 'input-recalled', id: 'r', input: 'c' });
    const bridge = open(tmp.dir);
    let printed = '';
    bridge.stdout.on('data', (chunk) => (printed += chunk));
    await until(() => /submit/.test(printed), 'the command');
    append(join(tmp.dir, 'commands.jsonl'), { type: 'submit', id: 'b' });
    await until(() => /"b"/.test(printed), 'the second command');
    assert.deepEqual(printed.split('\n').filter(Boolean).map((l) => JSON.parse(l).type), ['taken', 'input-recalled', 'submit', 'submit']);
    bridge.stdin.end(`${JSON.stringify({ type: 'said', text: 'last' })}\n`);
    await once(bridge, 'exit');
    assert.deepEqual((await read(join(tmp.dir, 'events.jsonl'), 1)).entries.map((e) => e.record.type), ['taken', 'said', 'input-recalled', 'said', 'detached']);
  });

  it('stays silent if the mod was loaded again', async () => {
    await using tmp = await temporary();
    const first = open(tmp.dir);
    await until(() => { try { return readFileSync(join(tmp.dir, 'bridge'), 'utf8'); } catch { return ''; } }, 'the first bridge');
    const second = open(tmp.dir);
    await until(() => readFileSync(join(tmp.dir, 'bridge'), 'utf8').trim() === String(second.pid), 'the second bridge');
    first.stdin.end();
    await once(first, 'exit');
    assert.equal(readFileSync(join(tmp.dir, 'events.jsonl'), 'utf8').trim(), '');
    second.kill();
  });
});

describe('hook script', () => {
  const run = (dir: string, event: object) => {
    const child = spawn(process.execPath, [join(source, 'hooks.ts')], { env: { ...process.env, RELAY_RUN_DIR: dir }, stdio: ['pipe', 'pipe', 'inherit'] });
    child.stdin.end(JSON.stringify(event));
    return text(child.stdout);
  };
  const requested = (dir: string) => until(() => {
    try {
      return readFileSync(join(dir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === 'request')?.request as Request;
    } catch {
      return undefined;
    }
  }, 'the request');
  const questions = [{ question: 'Color?', header: 'C', multiSelect: true, options: [{ label: 'red', description: 'r' }, { label: 'blue', description: 'b' }] }];

  it('turns an answer from the relay into the tool\'s answers', async () => {
    await using tmp = await temporary();
    const output = run(tmp.dir, { hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: { questions } });
    const request = await requested(tmp.dir);
    append(join(tmp.dir, 'commands.jsonl'), { type: 'answer', request: request.id, answer: { type: 'answers', answers: { 0: { options: ['red', 'blue'], text: 'or none' } } } });
    assert.deepEqual(JSON.parse(await output).hookSpecificOutput.decision, { behavior: 'allow', updatedInput: { questions, answers: { 'Color?': 'red, blue, or none' } } });
  });

  it('reports compactions of the main conversation only', async () => {
    await using tmp = await temporary();
    await run(tmp.dir, { hook_event_name: 'PreCompact', trigger: 'auto', agent_id: 'sub' });
    for (const trigger of ['auto', 'manual']) {
      await run(tmp.dir, { hook_event_name: 'PreCompact', trigger });
      await run(tmp.dir, { hook_event_name: 'PostCompact', trigger, compact_summary: 's' });
    }
    assert.deepEqual((await read(join(tmp.dir, 'events.jsonl'))).entries.map((e) => e.record), [
      { type: 'compacting' }, { type: 'compacted', auto: true }, { type: 'compacting' }, { type: 'compacted', auto: false },
    ]);
  });

  it('ends without a decision once the terminal has answered', async () => {
    await using tmp = await temporary();
    const output = run(tmp.dir, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm x' } });
    const request = await requested(tmp.dir);
    assert.equal(request.type === 'approval' && request.title, 'Bash · rm x');
    append(join(tmp.dir, 'events.jsonl'), { type: 'state', status: 'busy' });
    assert.equal(await output, '');
    assert.deepEqual((await read(join(tmp.dir, 'events.jsonl'), 1)).entries.at(-1)!.record, { type: 'request-closed', id: request.id, by: 'terminal' });
  });

  it('counts what still runs when a turn ends', async () => {
    await using tmp = await temporary();
    await run(tmp.dir, { hook_event_name: 'Stop', background_tasks: [{ status: 'running' }, { status: 'completed' }], session_crons: [{}] });
    assert.deepEqual((await read(join(tmp.dir, 'events.jsonl'), 1)).entries[0]!.record, { type: 'background', count: 2 });

    // A final answer is added only if the mod did not report it.
    const events = join(tmp.dir, 'events.jsonl');
    const stop = async (answer: string, ...before: object[]) => {
      for (const event of before) append(events, event);
      const { length } = (await read(events)).entries;
      await run(tmp.dir, { hook_event_name: 'Stop', last_assistant_message: answer });
      return (await read(events)).entries.slice(length).map((e) => e.record.text ?? e.record.type);
    };
    assert.deepEqual(await stop('Done.', { type: 'turn-start', turn: 'a' }, { type: 'said', text: 'Done.\n' }), ['background']);
    assert.deepEqual(await stop('Done.', { type: 'turn-start', turn: 'b' }, { type: 'said', text: 'First' }, { type: 'said', agent: 'x', text: 'Done.' }), ['Done.', 'background']);
  });
});
