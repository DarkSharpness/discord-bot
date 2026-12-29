import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatTokens, renderContext } from '../src/format/context.ts';

test('token amounts', () => {
  assert.deepEqual([649, 3500, 1_000_000].map(formatTokens), ['649', '3.5k', '1M']);
});

test('20-cell bar, legend, deferred marked as not loaded, limits', () => {
  const text = renderContext({
    model: 'claude-haiku-5-5', used: 31_300, total: 1_000_000,
    categories: [
      { name: 'System prompt', tokens: 3500 }, { name: 'System tools', tokens: 4600 }, { name: 'MCP tools (deferred)', tokens: 23_800 },
      { name: 'Messages', tokens: 11_900 }, { name: 'Free space', tokens: 935_700 }, { name: 'Autocompact buffer', tokens: 33_000 },
    ],
    limits: ['5-hour limit: 1% used', '7-day limit: 11% used'],
  }, 'arisa');
  assert.equal([...text.split('\n')[1]!.split('  ')[0]!].length, 20);
  assert.match(text, /\*\*31\.3k\*\* \/ 1M \(3\.1%\)/);
  assert.match(text, /MCP tools \(deferred\)\s+23\.8k\s+\(not loaded\)/);
  assert.ok(!/Free space/.test(text.split('```')[1]!));
  assert.match(text, /Usage limits: 5-hour limit: 1% used · 7-day limit: 11% used/);
});

test('falls back to total used when backend reports no category breakdown', () => {
  const text = renderContext({
    model: 'gemini-4-neon',
    used: 298_800,
    total: 512_000,
    categories: [],
    limits: [],
  }, 'LEAD-worker');
  const bar = text.split('\n')[1]!.split('  ')[0]!;
  assert.equal([...bar].length, 20);
  // 298_800 / 512_000 = 58.4% -> 12 filled cells, 8 free cells.
  assert.equal(bar, '🟩'.repeat(12) + '⬜'.repeat(8));
  assert.match(text, /\*\*298\.8k\*\* \/ 512k \(58%\)/);
  assert.match(text, /🟩 used 298\.8k · ⬜ free 213\.2k/);
  assert.ok(!text.includes('```'));
});

test('draws used and right-aligned autocompact buffer without breakdown table', () => {
  const text = renderContext({
    model: 'gpt-6.3-astra',
    used: 40_000,
    total: 400_000,
    categories: [{ name: 'Autocompact buffer', tokens: 20_000 }],
    limits: [],
  }, 'codex-agent');
  const bar = text.split('\n')[1]!.split('  ')[0]!;
  assert.equal([...bar].length, 20);
  // 40k / 400k = 2 green, 20k / 400k = 1 orange at the right edge, 17 free in between.
  assert.equal(bar, '🟩'.repeat(2) + '⬜'.repeat(17) + '🟧');
  assert.match(text, /\*\*40k\*\* \/ 400k \(10%\)/);
  assert.match(text, /🟩 used 40k · ⬜ free 340k · 🟧 autocompact buffer 20k/);
  assert.ok(!text.includes('```'));
});

test('clamps breakdown bar to exact cell width even when full', () => {
  const text = renderContext({
    used: 100_000,
    total: 100_000,
    categories: [
      { name: 'System prompt', tokens: 2000 },
      { name: 'Messages', tokens: 96_000 },
      { name: 'Autocompact buffer', tokens: 2000 },
    ],
    limits: [],
  }, 'full');
  const bar = text.split('\n')[1]!.split('  ')[0]!;
  assert.equal([...bar].length, 20);
});
