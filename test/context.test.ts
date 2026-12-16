import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseContext, parseTokens, renderContext } from '../src/format/context.ts';

// Shape of Claude Code's /context report (trimmed).
export const REPORT = `## Context Usage

**Model:** claude-haiku-5-5  
**Tokens:** 31.3k / 1m (3%)

### Estimated usage by category

| Category | Tokens | Percentage |
|----------|--------|------------|
| System prompt | 3.5k | 0.3% |
| System tools | 4.6k | 0.5% |
| MCP tools | 649 | 0.1% |
| MCP tools (deferred) | 23.8k | 2.4% |
| Memory files | 1.9k | 0.2% |
| Messages | 11.9k | 1.2% |
| Free space | 935.7k | 93.6% |
| Autocompact buffer | 33k | 3.3% |

### MCP Tools

| Tool | Server | Tokens |
|------|--------|--------|
| mcp__x__y | x | 1k |
`;

test('token amounts', () => {
  assert.equal(parseTokens('3.5k'), 3500);
  assert.equal(parseTokens('1m'), 1_000_000);
  assert.equal(parseTokens('649'), 649);
  assert.ok(Number.isNaN(parseTokens('n/a')));
});

test('the /context report is parsed by category, not by tool', () => {
  const u = parseContext(REPORT)!;
  assert.equal(u.model, 'claude-haiku-5-5');
  assert.deepEqual([u.used, u.total], [31_300, 1_000_000]);
  assert.equal(u.categories.length, 8);
  assert.ok(!u.categories.some((c) => c.name.startsWith('mcp__')));
  assert.equal(parseContext('no report'), null);
});

test('rendered view: 20-cell bar, legend, deferred marked as not loaded', () => {
  const text = renderContext(parseContext(REPORT)!, 'arisa');
  const bar = text.split('\n')[1]!.split('  ')[0]!;
  assert.equal([...bar].length, 20);
  assert.match(text, /\*\*31\.3k\*\* \/ 1M \(3\.1%\)/);
  assert.match(text, /MCP tools \(deferred\)\s+23\.8k\s+\(not loaded\)/);
  assert.ok(!/Free space/.test(text.split('```')[1]!));
  assert.ok(text.length < 2000);
});

test('a report without categories but with usage limits (Codex)', () => {
  const md = '**Model:** gpt-6.2-sol\n**Tokens:** 16200 / 475000 (3.4%)\n\n### Estimated usage by category\n\n| Category | Tokens | Percentage |\n|---|---|---|\n| Context used | 16200 | 3.4% |\n| Free space | 458800 | 96.6% |\n\n### Rate limits\n\n- 5-hour limit: 1% used\n- 7-day limit: 11% used\n';
  const u = parseContext(md)!;
  assert.deepEqual(u.limits, ['5-hour limit: 1% used', '7-day limit: 11% used']);
  const text = renderContext(u, 'cx');
  assert.match(text, /🟩 used 16\.2k/);
  assert.match(text, /Usage limits: 5-hour limit: 1% used · 7-day limit: 11% used/);
});

test("Claude's /usage limit lines", async () => {
  const { usageLimits } = await import('../src/agents/claude.ts');
  const report = 'You are currently using your subscription\n\nCurrent session: 13% used · 4h 30m of 5h · resets Dec 16, 9:50am (America/Los_Angeles)\nCurrent week (all models): 5% used · day 1 of 7 · resets Dec 22, 10pm (America/Los_Angeles)\nCurrent week (Fable): 2% used · resets Dec 22, 10pm (America/Los_Angeles)\n\n  89%  Start fresh when you switch tasks';
  assert.deepEqual(usageLimits(report, Date.UTC(2026, 11, 16, 13, 20)), [
    '5-hour limit: 13% used, resets <t:1797443400:R>',
    '7-day limit: 5% used, resets <t:1798005600:R>',
    '7-day (Fable) limit: 2% used, resets <t:1798005600:R>',
  ]);
  // An unreadable reset time is shown as written.
  assert.deepEqual(usageLimits('Current session: 1% used · resets soon'), ['5-hour limit: 1% used, resets soon']);
});
