import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatCompactTokens, formatUsd, renderUsage } from '../../src/format/usage.ts';
import type { UsageData } from '../../src/host/usage.ts';

const SAMPLE: UsageData = {
  today: '2026-12-27',
  since: '2026-12-21',
  days: 7,
  timezone: 'Asia/Shanghai',
  fetchedAt: Date.UTC(2026, 11, 26, 17, 30, 0),
  unpricedModels: [],
  daily: [
    {
      date: '2026-12-26',
      cost: 1200.5,
      tokens: 2_100_000_000,
      inputTokens: 100_000_000,
      outputTokens: 10_000_000,
      cacheReadTokens: 1_990_000_000,
      cacheCreationTokens: 0,
      byAgent: [
        { name: 'alpha', cost: 900.5, tokens: 1_600_000_000, inputTokens: 80_000_000, outputTokens: 8_000_000, cacheReadTokens: 1_512_000_000, cacheCreationTokens: 0 },
        { name: 'beta', cost: 300, tokens: 500_000_000, inputTokens: 20_000_000, outputTokens: 2_000_000, cacheReadTokens: 478_000_000, cacheCreationTokens: 0 },
      ],
      byModel: [
        { name: 'model-a', cost: 900.5, tokens: 1_600_000_000, inputTokens: 80_000_000, outputTokens: 8_000_000, cacheReadTokens: 1_512_000_000, cacheCreationTokens: 0 },
        { name: 'model-b', cost: 300, tokens: 500_000_000, inputTokens: 20_000_000, outputTokens: 2_000_000, cacheReadTokens: 478_000_000, cacheCreationTokens: 0 },
      ],
    },
    {
      date: '2026-12-27',
      cost: 291.29,
      tokens: 474_500_000,
      inputTokens: 27_000_000,
      outputTokens: 2_800_000,
      cacheReadTokens: 444_700_000,
      cacheCreationTokens: 0,
      byAgent: [
        { name: 'alpha', cost: 200.68, tokens: 358_400_000, inputTokens: 25_700_000, outputTokens: 2_600_000, cacheReadTokens: 330_100_000, cacheCreationTokens: 0 },
        { name: 'beta', cost: 90.61, tokens: 116_100_000, inputTokens: 1_300_000, outputTokens: 200_000, cacheReadTokens: 114_600_000, cacheCreationTokens: 0 },
      ],
      byModel: [
        { name: 'model-a', cost: 200.68, tokens: 358_400_000, inputTokens: 25_700_000, outputTokens: 2_600_000, cacheReadTokens: 330_100_000, cacheCreationTokens: 0 },
        { name: 'model-b', cost: 90.61, tokens: 116_100_000, inputTokens: 1_300_000, outputTokens: 200_000, cacheReadTokens: 114_600_000, cacheCreationTokens: 0 },
      ],
    },
  ],
  sessions: [
    { agent: 'beta', period: '01a2afa8-2a52-7c53-a71b-e5d5e602e0cc', sessionId: '01a2afa8-2a52-7c53-a71b-e5d5e602e0cc', cost: 390.61, tokens: 616_100_000, models: ['model-b'] },
    { agent: 'alpha', period: '6940dfb0-231d-44ba-82f5-288d1feb1bb2', sessionId: '6940dfb0-231d-44ba-82f5-288d1feb1bb2', cost: 110.2, tokens: 100_000_000, models: ['model-a'] },
    { agent: 'alpha', period: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', cost: 50, tokens: 50_000_000, models: ['model-a'] },
  ],
};

describe('usage card rendering', () => {
  it('formats USD and compact tokens cleanly', () => {
    assert.equal(formatUsd(1234.5), '$1,234.50');
    assert.equal(formatCompactTokens(2_100_000_000), '2.1B');
    assert.equal(formatCompactTokens(474_500_000), '474.5M');
    assert.equal(formatCompactTokens(5200), '5.2k');
  });

  it('renders overview, daily, models, and sessions views', () => {
    const base = {
      days: 7,
      timezone: 'Asia/Shanghai',
      fetchedAt: SAMPLE.fetchedAt,
      limits: [{ backend: 'beta', limits: ['7-day limit: 51% used'] }],
      usage: { ok: true as const, data: SAMPLE },
      resolveSession: (id: string) =>
        id === '01a2afa8-2a52-7c53-a71b-e5d5e602e0cc'
          ? { name: 'watcher' }
          : id === '6940dfb0-231d-44ba-82f5-288d1feb1bb2'
            ? { name: 'old-lead', archived: true }
            : undefined,
    };

    const overview = renderUsage({ ...base, view: 'overview' });
    assert.match(overview, /Asia\/Shanghai.*\(UTC\+8\)/);
    assert.match(overview, /\*\*beta\*\*: 7-day limit: 51% used/);
    assert.match(overview, /\*\*alpha\*\* — today \*\*\$200\.68\*\* \(358\.4M\) · 7d \*\*\$1,101\.18\*\* \(1\.96B\)/);
    assert.match(overview, /`model-a` — \*\*\$200\.68\*\*.*92% cache/);

    const daily = renderUsage({ ...base, view: 'daily' });
    assert.ok(daily.indexOf('2026-12-27') < daily.indexOf('2026-12-26'));
    assert.match(daily, /Total \(2 active days\).*\$1,491\.79/);

    const models = renderUsage({ ...base, view: 'models' });
    assert.match(models, /1\. `model-a` — \*\*\$1,101\.18\*\*/);
    assert.match(models, /in 105\.7M · cache 1\.84B · out 10\.6M/);

    const sessions = renderUsage({ ...base, view: 'sessions' });
    assert.match(sessions, /\*\*watcher\*\* \(`beta`\)/);
    assert.match(sessions, /\*\*old-lead\*\* \(archived\) \(`alpha`\)/);
    assert.match(sessions, /`aaaaaaaa…` \(`alpha`\)/);
  });

  it('still shows live limits when local ccusage fails', () => {
    const out = renderUsage({
      view: 'overview',
      days: 7,
      timezone: 'UTC',
      fetchedAt: SAMPLE.fetchedAt,
      limits: [{ backend: 'beta', limits: ['7-day limit: 51% used'] }],
      usage: { ok: false, error: 'ccusage is not installed' },
    });
    assert.match(out, /\*\*beta\*\*: 7-day limit: 51% used/);
    assert.match(out, /ccusage is not installed/);
  });
});
