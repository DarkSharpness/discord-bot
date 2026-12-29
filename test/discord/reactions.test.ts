import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import type { Input, InputState } from '../../src/core/input.ts';
import { nextChange, PATIENCE_MS, Reactions } from '../../src/discord/reactions.ts';

/** A message whose emojis are changed by requests that this test lets through one by one. */
function message(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests: string[] = [];
  const waiting: (() => void)[] = [];
  const asked = (what: string) => new Promise<void>((resolve) => { requests.push(what); waiting.push(resolve); });
  const input: Input = { id: 'a', ref: 'm', origin: { type: 'person', user: 'u' }, text: '', files: [], at: 0, state: { type: 'queued' } };
  const now = { idle: false, hurry: false, open: [] as string[] };
  const reactions = new Reactions({
    chat: { reactions: async () => [], react: (_, emoji) => asked(`+${emoji}`), unreact: (_, emoji) => asked(`-${emoji}`) },
    soon: ({ state }) => state.type === 'sending' || (state.type === 'queued' && now.idle),
    canHurry: () => now.hurry,
    open: (refs) => { now.open = refs; },
    log: assert.fail,
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return {
    now, requests, reactions,
    async becomes(state: InputState) { input.state = state; reactions.update(input); await settle(); },
    /** Answer the oldest open request. */
    async answer() { waiting.shift()!(); await settle(); },
    async all() { while (waiting.length) await this.answer(); },
  };
}

it('buttons that do nothing any more go first, the old state last', () => {
  assert.deepEqual(nextChange(new Set(['⏳', '↩️']), ['👀']), { remove: '↩️' });
  assert.deepEqual(nextChange(new Set(['⏳']), ['👀']), { add: '👀' });
  assert.deepEqual(nextChange(new Set(['⏳', '👀']), ['👀']), { remove: '⏳' });
  assert.equal(nextChange(new Set(['👀']), ['👀']), undefined);
  assert.equal(nextChange(new Set(['⏩', '⏳', '↩️']), ['⏳', '↩️', '⏩']), undefined);
});

it('a message that an idle agent reads at once never looks as if it waited', async (t) => {
  const m = message(t);
  m.now.idle = true;
  await m.becomes({ type: 'queued' });
  await m.becomes({ type: 'sending' });
  assert.deepEqual([m.requests, m.now.open], [[], ['m']]);
  await m.becomes({ type: 'read', turn: 't' });
  t.mock.timers.tick(PATIENCE_MS);
  await m.all();
  assert.deepEqual([m.requests, m.now.open], [['+👀'], []]);
});

it('one that is not read after all shows that it waits', async (t) => {
  const m = message(t);
  m.now.idle = true;
  await m.becomes({ type: 'queued' });
  t.mock.timers.tick(PATIENCE_MS - 1);
  assert.deepEqual(m.requests, []);
  t.mock.timers.tick(1);
  await m.all();
  await new Promise((resolve) => setImmediate(resolve));
  await m.all();
  assert.deepEqual(m.requests, ['+⏳', '+↩️']);
});

it('a change of state in between leaves nothing behind and skips what is out of date', async (t) => {
  const m = message(t);
  m.now.hurry = true;
  await m.becomes({ type: 'queued' });
  assert.deepEqual(m.requests, ['+⏳']);
  await m.becomes({ type: 'read', turn: 't' }); // while ⏳ is on its way
  assert.deepEqual(m.requests, ['+⏳']);
  await m.answer();
  await m.becomes({ type: 'done' }); // while 👀 is
  await m.all();
  await m.reactions.done();
  assert.deepEqual(m.requests, ['+⏳', '+👀', '+✅', '-⏳', '-👀']);
  assert.deepEqual(m.now.open, []);
});
