import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { agentMessage } from '../src/instructions.ts';
import { parseRunOutput, runCommand, subagentEnvironment, subagentLabel, SubagentManager, subagentReport, type RunOutput, type Subagent } from '../src/subagents.ts';

const lines = (...records: object[]) => records.map((r) => JSON.stringify(r)).join('\n') + '\n{"half';

test('steps, session and answer are read from each CLI stream', () => {
  const claude = parseRunOutput('claude', lines(
    { type: 'system', subtype: 'init', session_id: 'c1' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls', description: 'List files' } }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'started' },
    { type: 'result', subtype: 'success', is_error: false, result: 'all good\n' }, // woken by its own subagent
  ), '/p');
  assert.deepEqual([claude.steps.map((s) => s.summary), claude.sessionId, claude.result], [['Bash · ls'], 'c1', 'all good']);
  assert.equal(parseRunOutput('claude', lines({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in' }), '/p').error, 'Not logged in');

  const codex = parseRunOutput('codex', lines(
    { type: 'thread.started', thread_id: 'x1' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'I will look', phase: 'commentary' } },
    { type: 'item.started', item: { type: 'command_execution', command: 'cat a.py' } },
    { type: 'error', message: 'Reconnecting' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'a bug', phase: 'final_answer' } },
    { type: 'turn.completed' },
  ), '/p');
  assert.deepEqual([codex.steps.map((s) => s.summary), codex.sessionId, codex.result, codex.error], [['exec_command · cat a.py'], 'x1', 'a bug', undefined]);

  const agy = parseRunOutput('agy', lines(
    { event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file', tool_info: { parameters: { Path: '/p/b.py' } } } },
    { event: 'result', result: { conversation_id: 'g1', status: 'SUCCESS', response: 'fine\n' } },
  ), '/p');
  assert.deepEqual([agy.steps.map((s) => s.summary), agy.sessionId, agy.result], [['read_file · b.py'], 'g1', 'fine']);
});

test('command lines: permissions follow the mode, later rounds resume the session', () => {
  const line = (sub: Partial<Subagent>, resume = false) => runCommand({ kind: 'claude', ...sub }, 'cli', 'do it', resume).join(' ');
  assert.match(line({ sessionId: 'u', mode: 'auto' }), /--session-id u --permission-mode auto/);
  assert.match(line({ sessionId: 'u' }, true), /--resume u/);
  assert.match(line({ directoryFile: '/d.json' }), /"SendMessage".*guard\.ts.*\/d\.json/);
  assert.match(line({ kind: 'codex', mode: 'bypass', model: 'gpt-x:high' }), /exec --json .*--dangerously-bypass-approvals-and-sandbox -m gpt-x -c model_reasoning_effort="high" -$/);
  assert.match(line({ kind: 'codex', sessionId: 'u' }, true), /exec resume --json --skip-git-repo-check u -$/);
  assert.match(line({ kind: 'agy', mode: 'bypass', sessionId: 'u' }, true), /--no-server --dangerously-skip-permissions --conversation u --print do it$/);
  assert.deepEqual(subagentEnvironment({ PATH: '/bin', DISCORD_TOKEN: 'x', RELAY_OUTBOX: 'y', TMUX: 'z', GH_TOKEN: 'g', OPENAI_API_KEY: 'k' }), { PATH: '/bin', OPENAI_API_KEY: 'k' });
});

test('ids start with a recognizable model', () => {
  assert.deepEqual([['claude', 'claude-opus-5-6'], ['codex', 'gpt-6.3-astra:high'], ['agy', 'Gemini 3 Pro (High)'], ['codex', undefined]].map(([k, m]) => subagentLabel(k!, m)),
    ['opus-5-6', 'gpt-6.3-astra-high', 'gemini-3-pro-high', 'codex']);
});

test('the answer is marked as a subagent\'s, not the user\'s', () => {
  assert.match(agentMessage('codex-0001', 'done', undefined, 'subagent'), /^<agent-message from="codex-0001"[\s\S]*not typed by your user[\s\S]*send_message with its id/);
  assert.match(agentMessage('bob', 'hi'), /call send_message with to="bob"/);
});

/** A manager whose "claude" is the shell script `script`; `$p` holds the prompt. */
async function setup(t: TestContext, script: string, limits = { running: 2, minutes: 1 }) {
  const root = await mkdtemp(join(tmpdir(), 'relay-subs-'));
  const [dataDir, dir, command] = [join(root, 'data'), join(root, 'project'), join(root, 'cli')];
  await mkdir(dataDir);
  await mkdir(dir);
  await writeFile(command, `#!/bin/sh\np=$(cat | tail -n 1)\nanswer() { echo '{"type":"result","subtype":"success","is_error":false,"result":"'"$1"'"}'; }\n${script}\n`);
  await chmod(command, 0o755);
  const reports: [Subagent, RunOutput][] = [];
  const resumed: string[] = [];
  const make = () => new SubagentManager({
    dataDir, command: () => command, limits: () => limits, log: () => {},
    resumed: (s) => void resumed.push(s.id), finished: async (s, o) => void reports.push([{ ...s }, o]),
  });
  const manager = make();
  let n = 0;
  const spawn = (task = 'x', more: object = {}) => manager.spawn({ owner: 'a', id: `m-${++n}`, kind: 'claude', task, dir, ...more });
  const settle = (count: number, m = manager) => until(async () => (await m.poll(), reports.length >= count));
  t.after(async () => {
    for (const s of manager.all.values()) await manager.stop(s, true);
    await sleep(50);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { root, dataDir, dir, reports, resumed, make, manager, spawn, settle, limits };
}

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 160; i++) {
    if (await check()) return;
    await sleep(50);
  }
  assert.fail('timed out');
}

const ANSWER = 'answer "$1 $p"';

test('each round is reported once; a message continues the same session', async (t) => {
  const { manager, spawn, settle, reports } = await setup(t, 'case "$*" in *--resume*) answer "again: $p";; *) answer "first: $p";; esac');
  const sub = await spawn('What is `it`?');
  assert.equal(sub.title, 'What is it ?');
  await settle(1);
  await manager.poll();
  assert.equal(reports.length, 1);
  assert.match(subagentReport(...reports[0]!), /^Subagent m-1 \("What is it \?"\), round 1: done[\s\S]*\n\nfirst: What is `it`\?$/);
  assert.equal(await manager.message(sub, 'more'), true);
  await settle(2);
  assert.deepEqual([reports[1]![0].round, reports[1]![1].result], [2, 'again: more']);
  assert.equal((await manager.output(sub, 1)).result, 'first: What is `it`?');
});

test('messages to a busy one wait: the current answer comes first', async (t) => {
  const { manager, spawn, settle, reports, resumed } = await setup(t, 'case "$*" in *--resume*) ;; *) sleep 0.4;; esac; answer "$p"');
  const sub = await spawn('one');
  assert.equal(await manager.message(sub, 'two'), false);
  assert.equal(await manager.message(sub, 'three'), false);
  await settle(2);
  assert.deepEqual(reports.map(([, o]) => o.result), ['one', 'three']);
  assert.match(await readFile(join(manager['o'].dataDir, 'subagents', sub.key, 'r2/prompt'), 'utf8'), /^two\n\nthree$/);
  assert.deepEqual(resumed, ['m-1']);
});

test('work that outlives the relay is picked up by the next one, with its queue', async (t) => {
  const { make, manager, spawn, settle, reports } = await setup(t, 'sleep 0.3; answer "$p"');
  const { id } = await spawn('one');
  await manager.message(manager.find('a', id)!, 'two');
  const next = make();
  await next.load();
  assert.equal(next.find('a', id)!.status, 'running');
  await settle(2, next);
  assert.deepEqual(reports.map(([, o]) => o.result), ['one', 'two']);
});

test('failures and time limits are told apart, with the reason', async (t) => {
  const bad = await setup(t, 'echo "no login" >&2; exit 1');
  await bad.spawn();
  await bad.settle(1);
  assert.deepEqual([bad.reports[0]![0].status, bad.reports[0]![1].error], ['failed', 'no login']);
  const slow = await setup(t, 'exec sleep 30', { running: 1, minutes: 1 / 60 });
  const sub = await slow.spawn();
  await slow.settle(1);
  assert.equal(slow.reports[0]![0].status, 'timeout');
  assert.equal(slow.manager.find('a', sub.id), sub);
});

test('stopping ends every process of the run, keeps the conversation and drops queued messages', async (t) => {
  // A child in a session of its own, as CLIs start their shells.
  const { dir, manager, spawn, settle, reports } = await setup(t, 'case "$*" in *--resume*) answer "$p";; *) setsid sleep 30 & echo $! > child; sleep 30;; esac');
  const sub = await spawn();
  await until(() => existsSync(join(dir, 'child')));
  const child = (await readFile(join(dir, 'child'), 'utf8')).trim();
  await manager.message(sub, 'queued');
  assert.equal(await manager.stop(sub), true);
  assert.equal(await manager.stop(sub), false);
  await until(() => !existsSync(`/proc/${sub.pid}`) && !existsSync(`/proc/${child}`));
  await settle(1);
  assert.equal(reports[0]![0].status, 'stopped');
  await manager.message(sub, 'go on');
  await settle(2);
  assert.deepEqual([reports[1]![0].status, reports[1]![1].result], ['done', 'go on']);
});

test('dropping a conversation stops all rounds and rejects further messages', async t => {
  const { manager, spawn } = await setup(t, 'sleep 30');
  const sub = await spawn('slow');
  const { saved } = manager.drop('a');
  assert.deepEqual(manager.of('a'), []);
  await saved;
  assert.equal(sub.status, 'stopped');
  await assert.rejects(manager.message(sub, 'hi'), /no longer exists/);
});

test('the limit holds back spawns and queues messages', async (t) => {
  const { manager, spawn, settle, limits, reports } = await setup(t, 'case "$p" in slow*) sleep 30;; esac; answer "$p"', { running: 1, minutes: 1 });
  const done = await spawn('quick');
  await settle(1);
  const slow = await spawn('slow');
  await assert.rejects(spawn(), /already running/);
  assert.equal(await manager.message(done, 'later'), false);
  await manager.stop(slow, true);
  await settle(2);
  assert.equal(reports[1]![1].result, 'later');
  limits.running = 0;
  await assert.rejects(spawn(), /turned off/);
});

test('an answer that arrived just before a stop is still delivered', async (t) => {
  const { dataDir, manager, spawn, settle, reports } = await setup(t, ANSWER);
  const sub = await spawn();
  await until(() => existsSync(join(dataDir, 'subagents', sub.key, 'r1/exit')));
  assert.equal(await manager.stop(sub, true), false);
  await settle(1);
  assert.equal(reports[0]![0].status, 'done');
});

test('a round that cannot start is reported; bad requests are refused before anything runs', async (t) => {
  const { dir, manager, spawn, settle, reports } = await setup(t, ANSWER);
  await assert.rejects(spawn('x', { kind: 'gpt' }), /agent must be/);
  await assert.rejects(spawn('x', { dir: join(dir, 'missing') }), /Not a directory/);
  await assert.rejects(spawn('x', { effort: 'huge' }), /effort/);
  await assert.rejects(spawn('x', { model: '--foo' }), /model/);
  assert.equal(manager.all.size, 0);
  const sub = await spawn();
  await settle(1);
  await rm(dir, { recursive: true });
  await manager.message(sub, 'hi');
  await settle(2);
  assert.equal(reports[1]![0].status, 'failed');
  assert.ok(reports[1]![1].error);
});

test('a run whose pid was never saved is recognized, not declared dead and doubled', async (t) => {
  const { dataDir, make, manager, spawn, settle, reports } = await setup(t, 'sleep 0.5; answer "$p"');
  const sub = await spawn('one');
  const file = join(dataDir, 'subagents', sub.key, 'subagent.json');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  delete saved.pid; // the relay died right after the start
  await writeFile(file, JSON.stringify(saved));
  const next = make();
  await next.load();
  await next.poll();
  assert.equal(next.find('a', sub.id)!.status, 'running');
  await settle(1, next);
  assert.deepEqual([reports[0]![0].status, reports[0]![1].result], ['done', 'one']);
  await manager.poll().catch(() => {});
});

test('a stop while a round is being prepared prevents it', async (t) => {
  const { dir, manager, spawn, settle } = await setup(t, 'echo run >> runs; answer "$p"');
  const sub = await spawn();
  await settle(1);
  const sending = manager.message(sub, 'more');
  while (sub.round < 2) await new Promise((r) => setImmediate(r));
  assert.equal(await manager.stop(sub, true), true);
  await sending;
  await sleep(200);
  await manager.poll();
  assert.equal(sub.status, 'stopped');
  assert.equal(await readFile(join(dir, 'runs'), 'utf8'), 'run\n');
});

test('a CLI that chooses its own session can be continued after a silent stop', async (t) => {
  const { dir, manager, spawn, settle, reports } = await setup(t,
    'case "$*" in *resume*own-1*) echo \'{"type":"item.completed","item":{"type":"agent_message","text":"back"}}\';; *) echo \'{"type":"thread.started","thread_id":"own-1"}\'; touch up; sleep 30;; esac');
  const sub = await spawn('x', { kind: 'codex' });
  await until(() => existsSync(join(dir, 'up')));
  await manager.stop(sub, true);
  assert.equal(sub.sessionId, 'own-1');
  await manager.message(sub, 'go on');
  await settle(1);
  assert.equal(reports[0]![1].result, 'back');
});

test('a process that ignores a polite stop is killed, also by a later relay', async (t) => {
  const { dir, make, manager, spawn } = await setup(t, 'trap "" TERM; echo $$ > pid; while :; do sleep 0.1; done');
  const sub = await spawn();
  await until(() => existsSync(join(dir, 'pid')));
  const pid = (await readFile(join(dir, 'pid'), 'utf8')).trim();
  await manager.stop(sub, true);
  assert.equal(sub.reaping, true);
  assert.equal(await manager.message(sub, 'more'), false); // not next to the old process
  sub.queue = [];
  sub.endedAt = Date.now() - 6000;
  await manager['save'](sub);
  const next = make();
  await next.load();
  await until(async () => (await next.poll(), !existsSync(`/proc/${pid}`)));
  await until(async () => (await next.poll(), !next.find('a', sub.id)!.reaping));
});

test('length is counted in bytes', async (t) => {
  const { spawn } = await setup(t, ANSWER);
  await assert.rejects(spawn('字'.repeat(50_000)), /Too long \(150000 bytes/);
});
