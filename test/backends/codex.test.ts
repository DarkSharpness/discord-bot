// The Codex backend against a stand-in for the `codex` binary.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { CodexBackend } from '../../src/backends/codex/codex.ts';
import { Tmux } from '../../src/host/tmux.ts';
import { person, relay, temporary, until, type Relay } from '../support/agent.ts';
import { killCli } from '../support/crash.ts';
import { contract, type Harness } from './contract.ts';

let count = 0;

async function open(): Promise<Harness & { tmux: Tmux }> {
  const socket = `relay-codex-${process.pid}-${count++}`;
  const tmux = new Tmux({ socket });
  const state = mkdtempSync(join(tmpdir(), 'relay-codex-'));
  const command = join(state, 'codex');
  writeFileSync(command, `#!/bin/sh\nexec '${process.execPath}' '${resolve(import.meta.dirname, '../support/codex.ts')}' '${state}' "$@"\n`);
  chmodSync(command, 0o700);
  return {
    tmux,
    backend: new CodexBackend(tmux, { command, args: [] }),
    say: { reply: (word) => `reply ${word}`, work: (ms, word) => `sleep ${ms} ${word}`, ask: () => 'ask' },
    crash: killCli,
    type: async (agent, text) => {
      // The stand-in's TUI reads lines; they wait in the terminal until it is up.
      await tmux.sendKeys(agent.ref!.tmux, ['-l', text]);
      await tmux.sendKeys(agent.ref!.tmux, ['Enter']);
    },
    close: async () => {
      execFileSync('sh', ['-c', `tmux -L ${socket} kill-server 2>/dev/null || true`]);
      rmSync(state, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

contract('Codex stand-in', open, { patience: 10_000, workMs: 1000, concurrency: 4 });

describe('Codex: its own features', { concurrency: 4 }, () => {
  const test = (title: string, body: (r: Relay, send: (text: string) => Promise<string>, h: Harness) => Promise<void>) => it(title, async () => {
    await using tmp = await temporary();
    const h = await open();
    const r = await relay(h.backend, tmp.dir);
    try {
      await r.agent.start();
      await body(r, async (text) => {
        const id = `i${count++}`;
        await r.agent.post({ id, origin: person, text, files: [] });
        return id;
      }, h);
    } finally {
      await r.agent.stop();
      r.agent.detach();
      await h.close();
    }
  });
  const reaches = (r: Relay, id: string, state: string) => until(() => r.state(id) === state && !r.agent.record.outbox.length, `${state}; it is ${r.state(id)}`, 10_000);

  test('a message that was accepted but never read goes back to the queue and is sent again', async (r, send) => {
    const first = await send('lose 1000 A');
    await reaches(r, first, 'read');
    const second = await send('reply B');
    await reaches(r, second, 'done');
    assert.deepEqual(r.texts(), ['A', 'B']);
  });

  test('a failed turn says why', async (r, send) => {
    await reaches(r, await send('fail'), 'interrupted');
    const end = r.shown.find((d) => d.type === 'turn-end');
    assert.deepEqual([end?.outcome, end?.error], ['error', 'usage limit']);
  });

  test('an approval is answered from outside', async (r, send) => {
    const id = await send('allow');
    const request = await until(() => r.agent.record.requests[0], 'the approval');
    assert.ok(request.type === 'approval');
    assert.deepEqual([request.title, request.detail], ['Shell · rm x', 'outside the sandbox\nrm x']);
    await r.agent.answer(request.id, { type: 'choice', choice: 'decline' });
    await reaches(r, id, 'done');
    assert.deepEqual(r.texts(), ['decline']);
  });

  test('/compact waits for the running turn and is an input like any other', async (r, send) => {
    const first = await send('sleep 500 A');
    await reaches(r, first, 'read');
    const compact = await send('/compact');
    await reaches(r, compact, 'done');
    assert.deepEqual(r.shown.filter((d) => d.type === 'compacting' || d.type === 'compacted').map((d) => ({ ...d })), [{ type: 'compacting' }, { type: 'compacted', auto: false }]);
  });

  test('context, a side question, a fork at a point and the models', async (r, send, h) => {
    await reaches(r, await send('reply A'), 'done');
    const { point } = r.shown.find((d) => d.type === 'turn-end')!;
    await reaches(r, await send('reply B'), 'done');
    assert.deepEqual(await r.agent.context(), { model: 'stand-in', used: 50, total: 1000, categories: [], limits: ['7-day limit: 5% used'] });
    const session = r.agent.record.session!;
    const answer = await h.backend.ask({ session, cwd: '/' }, 'reply C');
    assert.equal(answer.text, 'C');
    assert.notEqual(answer.session, session);
    assert.deepEqual(await h.backend.models(), [{ value: 'stand-in', label: 'Stand-in — none', efforts: ['low'] }]);
    await using tmp = await temporary();
    const fork = await relay(h.backend, tmp.dir, { record: { start: { type: 'fork', session, at: point! } } });
    await fork.agent.start();
    await until(() => fork.agent.status === 'idle', 'the fork');
    assert.notEqual(fork.agent.record.session, session);
    await fork.agent.stop();
    fork.agent.detach();
  });
});
