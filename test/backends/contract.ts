// What every backend must do, whatever CLI is behind it. The same tests run
// against the fake, against stand-ins that speak a CLI's protocol, and by hand
// against the real CLIs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Agent } from '../../src/core/agent.ts';
import type { Answer, Backend } from '../../src/core/backend.ts';
import { failOnce, person, relay, temporary, until, type Relay } from '../support/agent.ts';

export interface Harness {
  backend: Backend;
  /** Words that make this CLI do something. */
  say: {
    reply(word: string): string;
    /** Say `word`, too, next to other things. */
    also(word: string): string;
    /** Run a tool for `ms`, then say `word`. */
    work(ms: number, word: string): string;
    /** Ask one question: red or blue. Then name the choice. */
    ask(): string;
  };
  /** Kill the CLI as a crash would. */
  crash(agent: Agent): Promise<void>;
  /** Type in the agent's shared terminal and press Enter. */
  type?(agent: Agent, text: string): Promise<void>;
  /** Whether the command of `work(ms)` runs on the machine. */
  running?(ms: number): boolean;
  /** Directory the CLI works in; the test's own if absent. */
  cwd?: string;
  model?: string;
  close(): Promise<void>;
}

export interface ContractOptions {
  /** How long one step may take. */
  patience?: number;
  /** Length of the work in which other things happen. */
  workMs?: number;
  /** Run only these tests (real CLIs with little quota). */
  only?: RegExp;
  /** Tests at the same time. */
  concurrency?: number;
}

export function contract(name: string, open: () => Promise<Harness>, { patience = 5000, workMs = 300, only, concurrency = 1 }: ContractOptions = {}): void {
  const test = (title: string, body: (h: Harness, r: Relay, fork: () => Promise<Relay>) => Promise<void>) =>
    it(title, { skip: only && !only.test(title) }, async () => {
      await using tmp = await temporary();
      const h = await open();
      const relays: Relay[] = [];
      try {
        const r = await relay(h.backend, tmp.dir, { cwd: h.cwd, record: { model: h.model } });
        const restarted = r.restarted.bind(r);
        r.restarted = async () => {
          const next = await restarted();
          relays.push(next);
          return next;
        };
        relays.push(r);
        await body(h, r, async () => {
          const fork = await relay(h.backend, join(tmp.dir, 'fork'), { cwd: h.cwd, record: { start: { type: 'fork', session: r.agent.record.session! } } });
          relays.push(fork);
          return fork;
        });
      } catch (error) {
        const { agent, shown } = relays.at(-1) ?? {};
        if (process.env.RELAY_TEST_LOG) {
          console.error(title, shown);
          if (agent?.ref) console.error(await readFile(join(agent.ref.dir, 'events.jsonl'), 'utf8').catch(() => 'no journal'));
        }
        throw error;
      } finally {
        await relays.at(-1)?.agent.stop();
        for (const r of relays) r.agent.detach();
        await h.close();
      }
    });
  const post = async ({ agent }: Relay, text: string) => {
    const id = randomUUID();
    await agent.post({ id, origin: person, text, files: [] });
    return id;
  };
  /** Also waits until everything up to there was shown. */
  const reaches = (r: Relay, id: string, state: string) => until(() => r.state(id) === state && !r.agent.record.outbox.length, `input to be ${state}; it is ${r.state(id)}`, patience);
  const works = (r: Relay) => until(() => r.shown.some((d) => d.type === 'tool'), 'a tool call', patience);
  const said = (r: Relay, word: string) => r.texts().filter((t) => t.includes(word)).length;

  describe(`${name}: contract`, { concurrency }, () => {
    test('a message posted before the start is read once and answered', async (h, r) => {
      const id = await post(r, h.say.reply('ALPHA'));
      assert.equal(r.state(id), 'queued');
      await r.agent.start();
      await reaches(r, id, 'done');
      await until(() => said(r, 'ALPHA') === 1, 'the answer', patience);
      assert.equal(r.agent.status, 'idle');
      assert.ok(r.agent.record.session);
      const states = () => r.shown.flatMap((d) => (d.type === 'input' ? [d.state.type] : []));
      await until(() => states().at(-1) === 'done', 'the last state to be shown', patience);
      assert.deepEqual(states(), ['queued', 'sending', 'read', 'done']);
    });

    test('a message sent during a turn is handled without cutting the tool short', async (h, r) => {
      await r.agent.start();
      const first = await post(r, h.say.work(workMs, 'BRAVO'));
      await works(r);
      const second = await post(r, h.say.reply('CHARLIE'));
      await reaches(r, first, 'done');
      await reaches(r, second, 'done');
      await until(() => said(r, 'CHARLIE'), 'the second answer', patience);
      const turns = () => r.shown.filter((d) => d.type === 'turn-end');
      await until(() => turns().length >= (h.backend.caps.steer ? 1 : 2), 'the end of each turn', patience);
      assert.ok(turns().every((d) => d.outcome === 'answered'));
    });

    test('a message sent during a turn can be taken back until the agent reads it', async (h, r) => {
      await r.agent.start();
      const first = await post(r, h.say.work(workMs, 'OSCAR'));
      await works(r);
      const second = await post(r, h.say.reply('PAPA'));
      const input = r.agent.record.inputs.find((i) => i.id === second)!;
      await until(() => input.state.type !== 'queued' || !h.backend.caps.steer, 'the hand-over', patience);
      // Not every CLI's side can hold a message back.
      if (input.state.type === 'queued' || (input.state.type === 'sending' && input.state.held)) {
        assert.equal(await r.agent.recall(second), true);
        await reaches(r, second, 'recalled');
      }
      await reaches(r, first, 'done');
      const third = await post(r, h.say.reply('QUEBEC'));
      await reaches(r, third, 'done');
      assert.equal(await r.agent.recall(third), false);
      if (r.state(second) === 'recalled') assert.equal(said(r, 'PAPA'), 0);
    });

    test('several messages sent during one step are read in order, those that were held all at its end', async (h, r) => {
      if (!h.backend.caps.steer) return;
      await r.agent.start();
      const first = await post(r, h.say.work(workMs, 'ROMEO'));
      await works(r);
      const words = ['SIERRA', 'TANGO', 'UNIFORM'];
      const ids: string[] = [];
      for (const word of words) ids.push(await post(r, h.say.also(word)));
      await until(() => r.state(ids[0]!) !== 'queued', 'the hand-over', patience);
      const { state } = r.agent.record.inputs.find((i) => i.id === ids[0])!;
      const held = state.type === 'sending' && !!state.held;
      for (const id of [first, ...ids]) await reaches(r, id, 'done');
      const read = () => r.shown.flatMap((d) => (d.type === 'input' && d.state.type === 'read' ? [[d.id, d.state.turn]] : []));
      await until(() => read().length === 4, 'the receipts', patience);
      assert.deepEqual(read().map(([id]) => id), [first, ...ids]);
      if (held) assert.equal(new Set(read().map(([, turn]) => turn)).size, 1);
      await until(() => words.every((word) => said(r, word)), 'the answers', patience);
    });

    test('messages that wait when a turn is interrupted are all handled, the hurried one first', async (h, r) => {
      await r.agent.start();
      const first = await post(r, h.say.work(patience - 2000, 'NEVER'));
      await works(r);
      const words = ['VICTOR', 'WHISKEY', 'XRAY'];
      const ids: string[] = [];
      for (const word of words) ids.push(await post(r, h.say.also(word)));
      const waits = () => r.agent.record.inputs.slice(-3).every((i) => (i.state.type === 'sending' && i.state.held) || i.state.type === 'queued');
      if (!waits()) return; // this CLI reads them at once
      if (h.backend.caps.steer) await until(() => ids.every((id) => r.state(id) === 'sending'), 'the hand-over', patience);
      assert.equal(await r.agent.hurry(ids[1]!), true);
      await reaches(r, first, 'interrupted');
      for (const id of ids) await reaches(r, id, 'done');
      assert.equal(await r.agent.hurry(ids[0]!), false);
      const read = r.shown.flatMap((d) => (d.type === 'input' && d.state.type === 'read' && d.id !== first ? [d.id] : []));
      assert.deepEqual(read, [ids[1], ids[0], ids[2]]);
      await until(() => words.every((word) => said(r, word)), 'the answers', patience);
    });

    test('an interrupt ends the turn and its command; the queue goes on', async (h, r) => {
      await r.agent.start();
      const ms = patience - 2000;
      const first = await post(r, h.say.work(ms, 'NEVER'));
      await works(r);
      if (h.backend.caps.receipt) await reaches(r, first, 'read');
      if (h.running) await until(() => h.running!(ms), 'the command', patience);
      await r.agent.interrupt();
      await reaches(r, first, 'interrupted');
      if (h.running) await until(() => !h.running!(ms), 'the end of the command');
      const second = await post(r, h.say.reply('DELTA'));
      await reaches(r, second, 'done');
      assert.equal(said(r, 'NEVER'), 0);
    });

    test('a question is answered from outside the terminal, once', async (h, r) => {
      await r.agent.start();
      const id = await post(r, h.say.ask());
      const request = await until(() => r.agent.record.requests[0], 'the question', patience);
      assert.equal(request.type, 'question');
      assert.equal(r.agent.status, 'waiting');
      const question = request.type === 'question' ? request.questions[0]! : assert.fail();
      const blue = question.options.find((o) => /blue/i.test(o.label))!;
      const answer: Answer = { type: 'answers', answers: { [question.id]: { options: [blue.id] } } };
      assert.equal(await r.agent.answer(request.id, answer), true);
      await reaches(r, id, 'done');
      assert.ok(r.texts().some((t) => /blue/i.test(t)));
      assert.equal(await r.agent.answer(request.id, answer), false);
      assert.ok(r.shown.some((d) => d.type === 'request-closed' && d.by === 'relay'));
    });

    test('a relay restart during a turn loses and repeats nothing', async (h, r) => {
      await r.agent.start();
      const first = await post(r, h.say.work(workMs, 'ECHO'));
      await works(r);
      const next = await r.restarted();
      await reaches(next, first, 'done');
      await until(() => said(next, 'ECHO') === 1, 'the answer', patience);
      const second = await post(next, h.say.reply('FOXTROT'));
      await reaches(next, second, 'done');
      assert.equal(said(r, 'ECHO') + said(next, 'ECHO'), 1);
    });

    test('a crash ends the running turn; the session resumes with waiting messages', async (h, r) => {
      await r.agent.start();
      const first = await post(r, h.say.work(patience, 'NEVER'));
      await works(r);
      await h.crash(r.agent);
      await until(() => r.agent.status === 'stopped', 'the end of the process', patience);
      assert.ok(['interrupted', 'unknown'].includes(r.state(first)!), r.state(first));
      if (r.state(first) === 'unknown') await r.agent.resolve(first, 'drop');
      const second = await post(r, h.say.reply('GOLF'));
      assert.equal(r.state(second), 'queued');
      const { session } = r.agent.record;
      await r.agent.start();
      await reaches(r, second, 'done');
      assert.equal(r.agent.record.session, session);
    });

    for (const at of ['sending', 'read'] as const) {
      test(`a crash while an input is ${at} never leaves it both delivered and queued`, async (h, r) => {
        if (at === 'read' && !h.backend.caps.receipt) return;
        await r.agent.start();
        await until(() => r.agent.status === 'idle', 'the start', patience);
        const id = await post(r, h.say.reply('HOTEL'));
        await until(() => r.shown.some((d) => d.type === 'input' && d.id === id && d.state.type === at), at, patience);
        await h.crash(r.agent);
        await until(() => r.agent.status === 'stopped', 'the end of the process', patience);
        const state = r.state(id)!;
        assert.ok(['queued', 'interrupted', 'unknown', 'done'].includes(state), state);
        await r.agent.start();
        if (state === 'unknown') await r.agent.resolve(id, 'again');
        if (state === 'queued' || state === 'unknown') await reaches(r, id, 'done');
        else assert.equal(r.state(id), state);
      });
    }

    test('/restart recovers an agent whose event stream failed', async (h, r) => {
      failOnce(h.backend, 'turn-start');
      await r.agent.start();
      const first = await post(r, h.say.work(patience, 'NEVER'));
      await until(() => r.agent.status === 'detached', 'the failure', patience);
      const second = await post(r, h.say.reply('NOVEMBER'));
      assert.equal(r.state(second), 'queued');
      await r.agent.restart();
      assert.ok(['interrupted', 'unknown'].includes(r.state(first)!), r.state(first));
      if (r.state(first) === 'unknown') await r.agent.resolve(first, 'drop');
      await reaches(r, second, 'done');
      assert.equal(said(r, 'NOVEMBER'), 1);
    });

    test('a second process on the same session is refused', async (h, r) => {
      const id = await post(r, h.say.reply('INDIA'));
      await r.agent.start();
      await reaches(r, id, 'done');
      const { name, cwd, profile, session } = r.agent.record;
      const run = { ...r.agent.ref!, id: 'second', dir: `${r.agent.ref!.dir}-second`, tmux: `${r.agent.ref!.tmux}-second` };
      await assert.rejects(
        h.backend.launch({ run, start: { type: 'resume', session: session! }, name, cwd, profile, instructions: '', mcp: [], directory: '' }),
        /open/,
      );
      const second = await post(r, h.say.reply('JULIET'));
      await reaches(r, second, 'done');
    });

    test('stopping keeps the queue, and a fork is a session of its own', async (h, r, open) => {
      const id = await post(r, h.say.reply('KILO'));
      await r.agent.start();
      await reaches(r, id, 'done');
      await r.agent.stop();
      assert.equal(r.agent.status, 'stopped');
      const fork = await open();
      const second = await post(fork, h.say.reply('LIMA'));
      await fork.agent.start();
      await reaches(fork, second, 'done');
      assert.notEqual(fork.agent.record.session, r.agent.record.session);
    });

    test('what a person types in a shared terminal is reported', async (h, r) => {
      if (!h.type) return;
      await r.agent.start();
      await until(() => r.agent.status === 'idle', 'the start', patience);
      const text = h.say.reply('MIKE');
      await h.type(r.agent, text);
      await until(() => r.shown.some((d) => d.type === 'terminal-input' && d.text === text), 'the typed text', patience);
      await until(() => said(r, 'MIKE') === 1, 'the answer', patience);
      assert.equal(r.agent.record.inputs.length, 0);
    });
  });
}
