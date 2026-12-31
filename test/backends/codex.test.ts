// The Codex backend against a stand-in for the `codex` binary.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Commands } from '../../src/backends/codex/commands.ts';
import { CodexBackend, splitModel } from '../../src/backends/codex/codex.ts';
import { contextReport, readCodexCatalogWindow, readCodexLocalConfig, resolveCodexWindow } from '../../src/backends/codex/protocol.ts';
import { Tmux } from '../../src/host/tmux.ts';
import { copied, person, relay, temporary, until, type Relay } from '../support/agent.ts';
import { standIn } from '../support/binary.ts';
import { killCli } from '../support/crash.ts';
import { contract, type Harness } from './contract.ts';

let count = 0;

async function open(configure?: (tmux: Tmux) => void): Promise<Harness> {
  const socket = `relay-codex-${process.pid}-${count++}`;
  const tmux = new Tmux({ socket });
  configure?.(tmux);
  const { command, remove } = standIn('codex');
  return {
    backend: new CodexBackend(tmux, { command, args: [] }),
    say: { reply: (word) => `reply ${word}`, also: (word) => `reply ${word}`, work: (ms, word) => `sleep ${ms} ${word}`, ask: () => 'ask' },
    crash: killCli,
    type: async (agent, text) => {
      // The stand-in's TUI reads lines; they wait in the terminal until it is up.
      await tmux.sendKeys(agent.ref!.tmux, ['-l', text]);
      await tmux.sendKeys(agent.ref!.tmux, ['Enter']);
    },
    close: async () => {
      execFileSync('sh', ['-c', `tmux -L ${socket} kill-server 2>/dev/null || true`]);
      remove();
    },
  };
}

contract('Codex stand-in', open, { patience: 10_000, workMs: 1000, concurrency: 4 });

it('a workspace with dots and spaces attaches the remote terminal without overriding project trust', async () => {
  await using tmp = await temporary('relay-.vscode-work tree-');
  let args: string[] = [];
  const h = await open((tmux) => {
    const add = tmux.addWindow.bind(tmux);
    tmux.addWindow = async (name, window) => {
      args = window.command;
      await add(name, window);
    };
  });
  const r = await relay(h.backend, tmp.dir);
  try {
    await r.agent.start();
    assert.deepEqual(args.slice(args.indexOf('--remote')), ['--remote', 'unix://app.sock']);
    await until(() => r.agent.status === 'idle', 'Codex startup');
    assert.ok(!r.shown.some((d) => d.type === 'warning'));
  } finally {
    await r.agent.stop();
    r.agent.detach();
    await h.close();
  }
});

it('a dotted model name starts a private agent and delivers the first task even without a TUI', async () => {
  await using tmp = await temporary();
  const h = await open((tmux) => {
    tmux.addWindow = async () => { throw new Error('terminal unavailable'); };
  });
  const r = await relay(h.backend, tmp.dir, { record: { owner: 'parent', name: 'gpt-6.3-astra-1', model: 'gpt-6.3-astra' } });
  try {
    await r.agent.post({ id: 'first', origin: { type: 'owner', id: 'parent', name: 'parent' }, text: 'reply delivered', files: [] });
    const run = await until(() => r.agent.record.run, 'run');
    assert.equal(run.tmux, `relay-${run.id}`);
    await until(() => r.state('first') === 'done' && !r.agent.record.outbox.length, 'first task', 10_000);
    assert.equal(r.shown.filter((d) => d.type === 'warning' && d.text.includes('terminal')).length, 1);
    // The stand-in answers a wrapped owner prompt with 'ok'.
    assert.deepEqual(r.texts(), ['ok']);
  } finally {
    await r.agent.stop();
    r.agent.detach();
    await h.close();
  }
});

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

  test('a lost connection is no refusal: the agent ends, and what became of the message is looked up', async (r, send) => {
    const id = await send('hang up');
    await until(() => r.agent.status === 'stopped', 'the end');
    assert.equal(r.state(id), 'queued');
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

  test('an interrupt ends the command that the agent waits for, not one it put in the background', async (r, send) => {
    const first = await send('both');
    await until(() => r.shown.filter((d) => d.type === 'tool').length === 2, 'both commands');
    await r.agent.interrupt();
    await reaches(r, first, 'interrupted');
    const left = () => r.shown.flatMap((d) => (d.type === 'still-running' ? [d.command] : []));
    await until(() => left().length, 'the report');
    await reaches(r, await send('reply A'), 'done');
    assert.deepEqual(left(), ['server']);
  });

  test('/compact waits for the running turn and is an input like any other', async (r, send) => {
    const first = await send('sleep 500 A');
    await reaches(r, first, 'read');
    const compact = await send('/compact');
    await reaches(r, compact, 'done');
    assert.deepEqual(r.shown.filter((d) => d.type === 'compacting' || d.type === 'compacted').map((d) => ({ ...d })), [{ type: 'compacting' }, { type: 'compacted' }]);
  });

  test('a /compact at the terminal is not taken for an automatic one', async (r, _, h) => {
    await until(() => r.agent.status === 'idle', 'the start');
    await h.type!(r.agent, '/compact');
    const compacted = await until(() => r.shown.find((d) => d.type === 'compacted'), 'the compaction', 10_000);
    assert.deepEqual({ ...compacted }, { type: 'compacted' });
  });

  test('context, a side question, a fork at a point and the models', async (r, send, h) => {
    await reaches(r, await send('reply A'), 'done');
    const { point } = r.shown.find((d) => d.type === 'turn-end')!;
    await reaches(r, await send('reply B'), 'done');
    assert.deepEqual(await r.agent.context(), { model: 'stand-in', used: 50, total: 1000, categories: [], limits: ['7-day limit: 5% used'] });
    assert.deepEqual(await h.backend.accountLimits!(), ['7-day limit: 5% used']);
    const session = r.agent.record.session!;
    const answer = await h.backend.ask({ ...copied, session, cwd: '/' }, 'reply C');
    assert.equal(answer.text, 'C');
    assert.notEqual(answer.session, session);
    assert.deepEqual(await h.backend.models(), [{ value: 'stand-in', label: 'Stand-in — none', efforts: ['low', 'medium', 'high'] }]);
    await using tmp = await temporary();
    const fork = await relay(h.backend, tmp.dir, { told: { note: 'You are a fork.' }, record: { start: { type: 'fork', session, at: point! } } });
    await fork.agent.start();
    await until(() => fork.agent.status === 'idle', 'the fork');
    await fork.agent.post({ id: 'injected', origin: person, text: 'injected', files: [] });
    await reaches(fork, 'injected', 'done');
    assert.equal(fork.texts().at(-1), '["developer: You are a fork."]');
    assert.match((await h.backend.ask({ ...copied, session, cwd: '/' }, 'injected')).text, /^\["developer: You are a copy\."\]$/);
    assert.notEqual(fork.agent.record.session, session);
    await assert.rejects(h.backend.ask({ ...copied, session, cwd: '/', signal: AbortSignal.timeout(500) }, 'sleep 60000 D'), /ended before it had answered/);
    await fork.agent.stop();
    fork.agent.detach();
  });

  test('live changes and legacy model:effort splitting', async (r, send, h) => {
    await until(() => r.agent.status === 'idle', 'the start');
    assert.deepEqual(splitModel('gpt-6.3-astra:xhigh', undefined), { model: 'gpt-6.3-astra', effort: 'xhigh' });
    assert.deepEqual(splitModel('gpt-6.3-astra:xhigh', 'low'), { model: 'gpt-6.3-astra', effort: 'low' });
    assert.deepEqual(splitModel('gpt-6.3-astra', 'high'), { model: 'gpt-6.3-astra', effort: 'high' });

    await assert.rejects(r.agent.configure({ effort: 'ultra' }), /not supported/);
    assert.equal(await r.agent.configure({ effort: 'high' }), 'next-turn');
    assert.equal(r.agent.record.effort, 'high');
    await reaches(r, await send('settings'), 'done');
    assert.deepEqual(JSON.parse(r.texts().at(-1)!), { model: 'stand-in', effort: 'high' });

    // Codex keeps it for later turns. The model can be changed without it.
    assert.equal(await r.agent.configure({ model: 'other' }), 'next-turn');
    await reaches(r, await send('settings'), 'done');
    assert.deepEqual(JSON.parse(r.texts().at(-1)!), { model: 'other', effort: 'high' });

    // Legacy "model:effort" on launch splits cleanly into model + effort.
    await using tmp = await temporary();
    const legacy = await relay(h.backend, tmp.dir, { record: { model: 'stand-in:low' } });
    try {
      await legacy.agent.start();
      const id = 'legacy-1';
      await legacy.agent.post({ id, origin: person, text: 'settings', files: [] });
      await reaches(legacy, id, 'done');
      assert.deepEqual(JSON.parse(legacy.texts().at(-1)!), { model: 'stand-in', effort: 'low' });
    } finally {
      await legacy.agent.stop();
      legacy.agent.detach();
    }
  });
});

it('knows which commands the agent waits for', () => {
  const command = (id: string) => ({ type: 'commandExecution', id });
  const ids = (commands: Commands) => {
    const { foreground, background } = commands.take();
    return [foreground, background].map((items) => items.map((i) => i.id).join());
  };
  const cases: [string, (c: Commands) => void, string[]][] = [
    ['side by side', (c) => { c.started(command('a')); c.started(command('b')); }, ['a,b', '']],
    ['still waiting in the next step', (c) => { c.started(command('a')); c.stepEnded(); }, ['a', '']],
    ['another one in the next step', (c) => { c.started(command('a')); c.stepEnded(); c.started(command('b')); }, ['b', 'a']],
    ['it speaks and goes on', (c) => { c.started(command('a')); c.stepEnded(); c.started({ type: 'agentMessage', id: 'm' }); }, ['', 'a']],
    ['it speaks between two waits', (c) => { c.started(command('a')); c.stepEnded(); c.awaited('a'); c.stepEnded(); c.started({ type: 'agentMessage', id: 'm' }); }, ['a', '']],
    ['it looked at it once, then works on', (c) => { c.started(command('a')); c.stepEnded(); c.awaited('a'); c.stepEnded(); c.started({ type: 'fileChange', id: 'f' }); }, ['', 'a']],
    ['finished', (c) => { c.started(command('a')); c.completed('a'); }, ['', '']],
  ];
  for (const [what, happens, expected] of cases) {
    const commands = new Commands();
    happens(commands);
    assert.deepEqual(ids(commands), expected, what);
  }
});

it('computes Codex raw context window and autocompact buffer from config and model catalog', async () => {
  // Configured 400k window (380k usable): Codex compacts at 90% of it, not at the usable 95%.
  assert.deepEqual(
    resolveCodexWindow(380_000, { modelContextWindow: 400_000, autoCompactTokenLimit: null }, { contextWindow: 272_000, effectivePercent: 95 }),
    { total: 400_000, buffer: 40_000 },
  );
  // Explicit model_auto_compact_token_limit below effective window widens the buffer.
  assert.deepEqual(
    resolveCodexWindow(380_000, { modelContextWindow: 400_000, autoCompactTokenLimit: 300_000 }, { contextWindow: 272_000, effectivePercent: 95 }),
    { total: 400_000, buffer: 100_000 },
  );
  // A limit above 90% of the window does not delay compaction.
  assert.deepEqual(
    resolveCodexWindow(380_000, { modelContextWindow: 400_000, autoCompactTokenLimit: 390_000 }, { effectivePercent: 95 }),
    { total: 400_000, buffer: 40_000 },
  );
  // Unconfigured window falls back to matching model catalog entry.
  assert.deepEqual(
    resolveCodexWindow(258_400, { modelContextWindow: null, autoCompactTokenLimit: null }, { contextWindow: 272_000, effectivePercent: 95 }),
    { total: 272_000, buffer: 27_200 },
  );
  // Host-file fallback (requireMatch=true) ignores mismatched windows (e.g. stand-in tests).
  assert.deepEqual(
    resolveCodexWindow(1000, { modelContextWindow: 400_000, autoCompactTokenLimit: 300_000 }, undefined, true),
    { total: 1000 },
  );
  assert.deepEqual(
    resolveCodexWindow(380_000, { modelContextWindow: 400_000 }, { effectivePercent: 95 }, true),
    { total: 400_000, buffer: 40_000 },
  );

  // contextReport attaches Autocompact buffer when resolved.
  assert.deepEqual(
    contextReport('gpt-6.3-astra', { last: { totalTokens: 12_500 }, modelContextWindow: 380_000 }, {}, { modelContextWindow: 400_000 }),
    { model: 'gpt-6.3-astra', used: 12_500, total: 400_000, categories: [{ name: 'Autocompact buffer', tokens: 40_000 }], limits: [] },
  );

  // Local file readers parse top-level TOML keys (ignoring sections) and models_cache.json.
  await using tmp = await temporary();
  writeFileSync(join(tmp.dir, 'config.toml'), [
    'model = "gpt-6.3-astra"',
    'model_context_window = 400000 # comment',
    '[projects."/foo"]',
    'model_auto_compact_token_limit = 99999',
  ].join('\n'));
  writeFileSync(join(tmp.dir, 'models_cache.json'), JSON.stringify({
    models: [{ slug: 'gpt-6.3-astra', context_window: 272000, effective_context_window_percent: 95 }],
  }));
  assert.deepEqual(readCodexLocalConfig(tmp.dir), { modelContextWindow: 400_000 });
  assert.deepEqual(readCodexCatalogWindow('gpt-6.3-astra', tmp.dir), { contextWindow: 272_000, effectivePercent: 95 });
});
