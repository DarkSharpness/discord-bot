// Local CLI token & cost usage collected via `ccusage` (vendor-agnostic).
import { runToEnd } from './process.ts';

const USAGE_TIMEOUT_MS = 60_000;
const TRAILING_UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export interface UsageBreakdown {
  name: string;
  cost: number;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface UsageDay {
  date: string;
  cost: number;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  byAgent: UsageBreakdown[];
  byModel: UsageBreakdown[];
}

export interface UsageSession {
  agent: string;
  period: string;
  sessionId?: string;
  cost: number;
  tokens: number;
  models: string[];
  lastActivity?: string;
}

export interface UsageData {
  today: string;
  since: string;
  days: number;
  timezone: string;
  fetchedAt: number;
  daily: UsageDay[];
  sessions: UsageSession[];
  unpricedModels: string[];
}

export type UsageResult = { ok: true; data: UsageData } | { ok: false; error: string };

export interface ReadUsageOptions {
  since: string;
  today: string;
  days: number;
  timezone: string;
  binary?: string;
  timeoutMs?: number;
  now?: number;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function parseBreakdown(raw: Record<string, unknown>, nameKey: 'agent' | 'modelName', costKey: 'totalCost' | 'cost'): UsageBreakdown | undefined {
  const name = str(raw[nameKey]);
  if (!name) return undefined;
  const inputTokens = num(raw.inputTokens);
  const outputTokens = num(raw.outputTokens);
  const cacheReadTokens = num(raw.cacheReadTokens);
  const cacheCreationTokens = num(raw.cacheCreationTokens);
  const tokens = num(raw.totalTokens) || (inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens);
  return {
    name,
    cost: num(raw[costKey]),
    tokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
  };
}

/** Parse `ccusage daily --sections daily,session --by-agent --json` stdout into normalized UsageData. */
export function parseCcusage(
  stdout: string,
  meta: Pick<UsageData, 'today' | 'since' | 'days' | 'timezone' | 'fetchedAt'>,
): UsageData {
  const start = stdout.indexOf('{');
  if (start < 0) throw new Error('ccusage returned no JSON output');
  const parsed = JSON.parse(stdout.slice(start)) as Record<string, unknown>;
  const rawDaily = Array.isArray(parsed.daily) ? parsed.daily : [];
  const rawSessions = Array.isArray(parsed.session) ? parsed.session : [];
  const unpriced = new Set<string>();
  const totals = (parsed.totals && typeof parsed.totals === 'object' ? parsed.totals : {}) as Record<string, unknown>;
  if (Array.isArray(totals.unpricedModels)) {
    for (const m of totals.unpricedModels) if (typeof m === 'string' && m.trim()) unpriced.add(m.trim());
  }

  const daily: UsageDay[] = [];
  for (const item of rawDaily) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const date = str(row.period) ?? str(row.date);
    if (!date || date < meta.since || date > meta.today) continue;
    const byAgent = (Array.isArray(row.agents) ? row.agents : [])
      .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object')
      .map((a) => parseBreakdown(a, 'agent', 'totalCost'))
      .filter((a): a is UsageBreakdown => !!a)
      .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
    const byModel = (Array.isArray(row.modelBreakdowns) ? row.modelBreakdowns : [])
      .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
      .map((m) => {
        if (m.missingPricing && typeof m.modelName === 'string') unpriced.add(m.modelName);
        return parseBreakdown(m, 'modelName', 'cost');
      })
      .filter((m): m is UsageBreakdown => !!m)
      .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
    daily.push({
      date,
      cost: num(row.totalCost),
      tokens: num(row.totalTokens),
      inputTokens: num(row.inputTokens),
      outputTokens: num(row.outputTokens),
      cacheReadTokens: num(row.cacheReadTokens),
      cacheCreationTokens: num(row.cacheCreationTokens),
      byAgent,
      byModel,
    });
  }
  daily.sort((a, b) => a.date.localeCompare(b.date));

  const sessions: UsageSession[] = [];
  for (const item of rawSessions) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const agent = str(row.agent);
    const period = str(row.period);
    if (!agent || !period) continue;
    const metadata = (row.metadata && typeof row.metadata === 'object' ? row.metadata : {}) as Record<string, unknown>;
    const sessionId = TRAILING_UUID.exec(period)?.[1]?.toLowerCase();
    const models = (Array.isArray(row.modelsUsed) ? row.modelsUsed : []).filter((m): m is string => typeof m === 'string' && !!m.trim());
    sessions.push({
      agent,
      period,
      ...(sessionId && { sessionId }),
      cost: num(row.totalCost),
      tokens: num(row.totalTokens),
      models,
      ...(str(metadata.lastActivity) && { lastActivity: str(metadata.lastActivity) }),
    });
  }
  sessions.sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);

  return {
    ...meta,
    daily,
    sessions: sessions.slice(0, 20),
    unpricedModels: [...unpriced].sort(),
  };
}

/** Run local `ccusage` for the requested date range and timezone. Never throws; returns a UsageResult. */
export async function readUsage(options: ReadUsageOptions): Promise<UsageResult> {
  const binary = options.binary ?? 'ccusage';
  const argv = [
    'daily',
    '--sections', 'daily,session',
    '--by-agent',
    '--since', options.since,
    '--until', options.today,
    '--timezone', options.timezone,
    '--json',
  ];
  try {
    const { stdout, stderr, code } = await runToEnd(binary, argv, {
      cwd: '/',
      input: '',
      timeoutMs: options.timeoutMs ?? USAGE_TIMEOUT_MS,
    });
    if (code !== 0) {
      const detail = stderr.trim().split('\n').at(-1) || `exit code ${code}`;
      return { ok: false, error: `ccusage failed (${detail})` };
    }
    return {
      ok: true,
      data: parseCcusage(stdout, {
        today: options.today,
        since: options.since,
        days: options.days,
        timezone: options.timezone,
        fetchedAt: options.now ?? Date.now(),
      }),
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      return { ok: false, error: '`ccusage` is not installed on this host (run `pnpm add -g ccusage`).' };
    }
    return { ok: false, error: `ccusage failed: ${err.message}` };
  }
}
