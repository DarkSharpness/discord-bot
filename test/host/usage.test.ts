import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseCcusage, readUsage } from '../../src/host/usage.ts';

describe('ccusage parser and runner', () => {
  it('parses unified daily + session JSON with per-agent and model breakdowns', () => {
    const raw = `npm notice some banner\n${JSON.stringify({
      daily: [
        {
          period: '2026-12-19', // outside [since, today]
          totalCost: 99,
          totalTokens: 1000,
          agents: [],
          modelBreakdowns: [],
        },
        {
          period: '2026-12-26',
          totalCost: 291.5,
          totalTokens: 470_000_000,
          inputTokens: 27_000_000,
          outputTokens: 3_000_000,
          cacheReadTokens: 440_000_000,
          cacheCreationTokens: 0,
          agents: [
            { agent: 'beta', totalCost: 91.5, totalTokens: 110_000_000, inputTokens: 1_000_000, outputTokens: 200_000, cacheReadTokens: 108_800_000, cacheCreationTokens: 0 },
            { agent: 'alpha', totalCost: 200, totalTokens: 360_000_000, inputTokens: 26_000_000, outputTokens: 2_800_000, cacheReadTokens: 331_200_000, cacheCreationTokens: 0 },
          ],
          modelBreakdowns: [
            { modelName: 'model-x', cost: 200, inputTokens: 26_000_000, outputTokens: 2_800_000, cacheReadTokens: 331_200_000, cacheCreationTokens: 0 },
            { modelName: 'model-y', cost: 0, missingPricing: true, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheCreationTokens: 0 },
          ],
        },
      ],
      session: [
        {
          agent: 'alpha',
          period: '6940dfb0-231d-44ba-82f5-288d1feb1bb2',
          totalCost: 10.5,
          totalTokens: 1_000_000,
          modelsUsed: ['model-x'],
          metadata: { lastActivity: '2026-12-26T10:00:00Z' },
        },
        {
          agent: 'beta',
          period: '2026/12/25/rollout-2026-12-25T16-02-43-01a2afa8-2a52-7c53-a71b-e5d5e602e0cc',
          totalCost: 504.25,
          totalTokens: 680_000_000,
          modelsUsed: ['model-y'],
          metadata: { lastActivity: '2026-12-26T12:00:00Z' },
        },
      ],
      totals: { unpricedModels: ['model-z'] },
    })}`;

    const data = parseCcusage(raw, {
      since: '2026-12-20',
      today: '2026-12-26',
      days: 7,
      timezone: 'Asia/Shanghai',
      fetchedAt: 1_700_000_000_000,
    });

    assert.equal(data.daily.length, 1);
    assert.equal(data.daily[0]!.date, '2026-12-26');
    assert.deepEqual(data.daily[0]!.byAgent.map((a) => a.name), ['alpha', 'beta']);
    assert.equal(data.daily[0]!.byModel[0]!.tokens, 360_000_000);
    assert.equal(data.sessions.length, 2);
    assert.equal(data.sessions[0]!.sessionId, '01a2afa8-2a52-7c53-a71b-e5d5e602e0cc');
    assert.equal(data.sessions[1]!.sessionId, '6940dfb0-231d-44ba-82f5-288d1feb1bb2');
    assert.deepEqual(data.unpricedModels, ['model-y', 'model-z']);
  });

  it('degrades gracefully when the ccusage binary is missing', async () => {
    const result = await readUsage({
      binary: 'definitely-not-a-real-ccusage-binary-xyz',
      since: '2026-12-20',
      today: '2026-12-26',
      days: 7,
      timezone: 'UTC',
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /not installed/);
  });
});
