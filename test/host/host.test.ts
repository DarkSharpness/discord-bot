// The host layer with real processes, in a tmux server of its own.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { RunRef } from '../../src/core/backend.ts';
import { LaunchUncertain } from '../../src/core/errors.ts';
import { append, follow, read } from '../../src/host/journal.ts';
import { eventsFile, pidFile } from '../../src/host/keeper.ts';
import { lockHolder } from '../../src/host/lock.ts';
import { followRun, keeperOf, kept, startRun, stopRun } from '../../src/host/run.ts';
import { Tmux } from '../../src/host/tmux.ts';
import { temporary, until } from '../support/agent.ts';

const socket = `relay-host-test-${process.pid}`;
const tmux = new Tmux({ socket, drop: /^SECRET_/ });
after(() => execFileSync('sh', ['-c', `tmux -L ${socket} kill-server 2>/dev/null || true`]));

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('journal', () => {
  it('returns complete records only, and repairs a line a crash cut short', async () => {
    await using tmp = await temporary();
    const file = join(tmp.dir, 'j.jsonl');
    append(file, { n: 1 });
    appendFileSync(file, '{"n": 2, "cut');
    const first = await read(file);
    assert.deepEqual(first.entries.map((e) => e.record.n), [1]);
    append(file, { n: 3 });
    assert.deepEqual((await read(file, first.entries[0]!.end)).entries.map((e) => e.record.n), [3]);
  });

  it('reads records larger than its buffer and characters split across reads', async () => {
    await using tmp = await temporary();
    const file = join(tmp.dir, 'j.jsonl');
    const text = '中文'.repeat(400_000);
    append(file, { text });
    for await (const { record } of follow(file, 0, new AbortController().signal, () => true)) assert.equal(record.text, text);
    assert.equal((await read(file, 1)).entries.length, 1);
  });

  it('follows a file that does not exist yet, until told to stop', async () => {
    await using tmp = await temporary();
    const file = join(tmp.dir, 'j.jsonl');
    const stop = new AbortController();
    const seen: unknown[] = [];
    const reading = (async () => {
      for await (const { record } of follow(file, 0, stop.signal)) seen.push(record.n);
    })();
    append(file, { n: 1 });
    await until(() => seen.length === 1, 'the first record');
    append(file, { n: 2 });
    await until(() => seen.length === 2, 'the second record');
    stop.abort();
    await reading;
  });
});

describe('run', () => {
  const setup = (dir: string, name: string): RunRef => ({ id: name, dir: join(dir, name), lock: join(dir, 'lock'), tmux: `host-${name}` });
  const start = (run: RunRef, script: string, env: Record<string, string> = {}) =>
    startRun(tmux, run, { name: 'main', cwd: '/', env, command: kept(run, ['sh', '-c', script]) });
  const collect = (run: RunRef) => {
    const seen: Record<string, unknown>[] = [];
    const done = (async () => {
      for await (const { record } of followRun(tmux, run, 0, new AbortController().signal)) seen.push(record);
    })();
    return { seen, done };
  };

  it('reports the exit code and frees the lock', async () => {
    await using tmp = await temporary();
    const run = setup(tmp.dir, 'exit');
    await start(run, 'sleep 0.2; exit 3');
    assert.equal(lockHolder(run.lock), await keeperOf(run));
    const { seen, done } = collect(run);
    await done;
    assert.deepEqual(seen.at(-1), { type: 'exited', code: 3 });
    await until(() => !lockHolder(run.lock), 'the lock');
  });

  it('recovers a keeper when new-session loses its reply', async () => {
    await using tmp = await temporary();
    const run = setup(tmp.dir, 'reply');
    const client = new Tmux({ socket });
    client.open = async (name, window) => {
      await tmux.open(name, window);
      throw new Error('client timed out');
    };
    await startRun(client, run, { name: 'main', cwd: '/', env: {}, command: kept(run, ['sleep', '30']) });
    assert.ok(await keeperOf(run));
    await stopRun(tmux, run);
  });

  it('distinguishes a failed probe from a confirmed failed launch', async () => {
    await using tmp = await temporary();
    const run = setup(tmp.dir, 'probe');
    const client = new Tmux({ socket });
    const launch = () => startRun(client, run, { name: 'main', cwd: '/', env: {}, command: kept(run, ['true']) });
    client.open = async () => { throw new Error('lost the reply'); };
    await assert.rejects(launch(), /ended before/);
    client.has = async () => { throw new Error('probe timed out'); };
    await assert.rejects(launch(), LaunchUncertain);
  });

  it('does not kill a terminal with no verified keeper', async () => {
    await using tmp = await temporary();
    const run = setup(tmp.dir, 'unverified');
    await tmux.open(run.tmux, { name: 'other', cwd: '/', env: {}, command: ['sleep', '30'] });
    try {
      await assert.rejects(stopRun(tmux, run), /Cannot verify/);
      assert.ok(await tmux.has(run.tmux));
    } finally {
      await tmux.kill(run.tmux);
    }
  });

  it('refuses a second process while the first lives', async () => {
    await using tmp = await temporary();
    const [first, second] = [setup(tmp.dir, 'first'), setup(tmp.dir, 'second')];
    await start(first, 'sleep 30');
    await assert.rejects(start(second, 'sleep 30'), /open/);
    await stopRun(tmux, first);
    assert.equal(lockHolder(first.lock), undefined);
    await start(second, 'sleep 30');
    await stopRun(tmux, second);
  });

  it('does not pass the lock on to commands that outlive the CLI', async () => {
    await using tmp = await temporary();
    const run = setup(tmp.dir, 'child');
    const pid = join(tmp.dir, 'child-pid');
    await start(run, `setsid sleep 30 & echo $! > ${pid}; sleep 0.2`);
    await collect(run).done;
    const child = Number(readFileSync(pid, 'utf8'));
    assert.ok(alive(child));
    await until(() => !lockHolder(run.lock), 'the lock');
    process.kill(child);
  });

  it('a killed keeper takes the CLI with it, and the end is still reported', async () => {
    await using tmp = await temporary();
    const run = setup(tmp.dir, 'killed');
    const pid = join(tmp.dir, 'cli-pid');
    await start(run, `echo $$ > ${pid}; exec sleep 30`);
    const { seen, done } = collect(run);
    const cli = await until(() => { try { return Number(readFileSync(pid, 'utf8')); } catch { return 0; } }, 'the CLI');
    process.kill((await keeperOf(run))!, 'SIGKILL');
    await done;
    assert.deepEqual(seen.at(-1), { type: 'exited', code: null });
    await until(() => !alive(cli), 'the CLI to die');
  });

  it('reports the end only once the lock is free', async () => {
    await using tmp = await temporary();
    const run = setup(tmp.dir, 'leaving');
    mkdirSync(run.dir, { recursive: true });
    // Stands in for a keeper that has written its last record but still lives.
    const keeper = spawn('flock', ['-n', '--no-fork', run.lock, 'sleep', '30'], { stdio: 'ignore' });
    await until(() => lockHolder(run.lock) === keeper.pid, 'the lock');
    writeFileSync(pidFile(run.dir), String(keeper.pid));
    append(eventsFile(run.dir), { type: 'exited', code: 0 });
    const { seen, done } = collect(run);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(seen, []);
    keeper.kill('SIGKILL');
    await done;
    assert.deepEqual(seen, [{ type: 'exited', code: 0 }]);
  });

  it('ends a run that never started', async () => {
    await using tmp = await temporary();
    const { seen, done } = collect(setup(tmp.dir, 'never'));
    await done;
    assert.deepEqual(seen, [{ type: 'exited', code: null }]);
  });

  it('keeps chosen variables from the process, unless they are set for it', async () => {
    await using tmp = await temporary();
    const run = setup(tmp.dir, 'env');
    const out = join(tmp.dir, 'env.txt');
    process.env.SECRET_A = 'a';
    writeFileSync(out, '');
    await start(run, `env > ${out}; sleep 0.1`, { SECRET_B: 'b', PLAIN: 'x y' });
    delete process.env.SECRET_A;
    await collect(run).done;
    const env = readFileSync(out, 'utf8');
    assert.doesNotMatch(env, /SECRET_A/);
    assert.match(env, /SECRET_B=b\n/);
    assert.match(env, /PLAIN=x y\n/);
  });
});
