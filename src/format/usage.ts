// Pure renderers for the owner-only /usage card (mobile-friendly Discord Markdown).
import type { UsageBreakdown, UsageData, UsageResult, UsageSession } from '../host/usage.ts';
import { utcOffsetLabel } from './timezone.ts';

export const USAGE_VIEWS = ['overview', 'daily', 'models', 'sessions'] as const;
export type UsageView = (typeof USAGE_VIEWS)[number];

export interface LiveLimit {
  backend: string;
  limits: string[];
}

export interface SessionLabel {
  name: string;
  archived?: boolean;
  ownerName?: string;
}

export interface RenderUsageOptions {
  view: UsageView;
  days: number;
  timezone: string;
  fetchedAt: number;
  limits: readonly LiveLimit[];
  usage: UsageResult;
  resolveSession?: (sessionId: string) => SessionLabel | undefined;
}

const MAX_CHARS = 1980;

export function formatUsd(n: number): string {
  const safe = Number.isFinite(n) ? Math.max(0, n) : 0;
  return `$${safe.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatCompactTokens(n: number): string {
  const safe = Number.isFinite(n) ? Math.max(0, n) : 0;
  if (safe >= 1e9) return `${+(safe / 1e9).toFixed(2)}B`;
  if (safe >= 1e6) return `${+(safe / 1e6).toFixed(1)}M`;
  if (safe >= 1e3) return `${+(safe / 1e3).toFixed(1)}k`;
  return String(Math.round(safe));
}

function mergeBreakdowns(lists: readonly (readonly UsageBreakdown[])[]): UsageBreakdown[] {
  const map = new Map<string, UsageBreakdown>();
  for (const list of lists) {
    for (const item of list) {
      const existing = map.get(item.name);
      if (existing) {
        existing.cost += item.cost;
        existing.tokens += item.tokens;
        existing.inputTokens += item.inputTokens;
        existing.outputTokens += item.outputTokens;
        existing.cacheReadTokens += item.cacheReadTokens;
        existing.cacheCreationTokens += item.cacheCreationTokens;
      } else {
        map.set(item.name, { ...item });
      }
    }
  }
  return [...map.values()].sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
}

function cacheShare(b: UsageBreakdown): string {
  if (b.tokens <= 0 || b.cacheReadTokens <= 0) return '';
  const pct = Math.round((b.cacheReadTokens / b.tokens) * 100);
  return pct > 0 ? ` (${pct}% cache)` : '';
}

function trimLines(lines: readonly string[], footer: readonly string[] = []): string {
  const tail = footer.length ? `\n${footer.join('\n')}` : '';
  const budget = MAX_CHARS - tail.length;
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    const need = line.length + (out.length ? 1 : 0);
    if (used + need > budget) {
      out.push('-# … truncated');
      break;
    }
    out.push(line);
    used += need;
  }
  return `${out.join('\n')}${tail}`.slice(0, 2000);
}

function renderOverview(data: UsageData, limits: readonly LiveLimit[]): { body: string[]; footer: string[] } {
  const body: string[] = [];
  const activeLimits = limits.filter((l) => l.limits.length > 0);
  if (activeLimits.length) {
    body.push('**Live limits**');
    for (const entry of activeLimits) body.push(`• **${entry.backend}**: ${entry.limits.join(' · ')}`);
    body.push('');
  }

  const todayRow = data.daily.find((d) => d.date === data.today);
  const periodByAgent = mergeBreakdowns(data.daily.map((d) => d.byAgent));
  const todayByAgent = new Map((todayRow?.byAgent ?? []).map((a) => [a.name, a]));

  const periodCost = data.daily.reduce((sum, d) => sum + d.cost, 0);
  const periodTokens = data.daily.reduce((sum, d) => sum + d.tokens, 0);
  const todayCost = todayRow?.cost ?? 0;
  const todayTokens = todayRow?.tokens ?? 0;

  body.push(`**Spend & tokens** (today \`${data.today}\` vs last ${data.days}d)`);
  if (!periodByAgent.length) {
    body.push('No local CLI usage recorded in this window.');
  } else {
    for (const agent of periodByAgent) {
      const t = todayByAgent.get(agent.name);
      const todayPart = t ? `**${formatUsd(t.cost)}** (${formatCompactTokens(t.tokens)})` : '$0.00';
      const periodPart = `**${formatUsd(agent.cost)}** (${formatCompactTokens(agent.tokens)})`;
      body.push(`• **${agent.name}** — today ${todayPart} · ${data.days}d ${periodPart}`);
    }
    body.push(`• **Total** — today **${formatUsd(todayCost)}** (${formatCompactTokens(todayTokens)}) · ${data.days}d **${formatUsd(periodCost)}** (${formatCompactTokens(periodTokens)})`);
  }

  const topModels = (todayRow?.byModel.length ? todayRow.byModel : mergeBreakdowns(data.daily.map((d) => d.byModel))).slice(0, 5);
  const modelScope = todayRow?.byModel.length ? 'today' : `last ${data.days}d`;
  if (topModels.length) {
    body.push('');
    body.push(`**Top models (${modelScope})**`);
    for (const m of topModels) {
      body.push(`• \`${m.name}\` — **${formatUsd(m.cost)}** · ${formatCompactTokens(m.tokens)}${cacheShare(m)}`);
    }
  }

  const footer = ['-# Estimated USD from local CLI logs via ccusage; subscription accounts follow Live limits above.'];
  if (data.unpricedModels.length) footer.push(`-# Unpriced models ($0): ${data.unpricedModels.join(', ')}`);
  return { body, footer };
}

function renderDaily(data: UsageData): { body: string[]; footer: string[] } {
  const body = [`**Daily breakdown (last ${data.days}d, newest first)**`];
  if (!data.daily.length) {
    body.push('No local CLI usage recorded in this window.');
  } else {
    for (const day of [...data.daily].reverse()) {
      const agents = day.byAgent.map((a) => `${a.name} ${formatUsd(a.cost)}`).join(' · ');
      body.push(`• **${day.date}** — **${formatUsd(day.cost)}** (${formatCompactTokens(day.tokens)})${agents ? ` · ${agents}` : ''}`);
    }
    const totalCost = data.daily.reduce((sum, d) => sum + d.cost, 0);
    const totalTokens = data.daily.reduce((sum, d) => sum + d.tokens, 0);
    body.push('');
    body.push(`**Total (${data.daily.length} active days)**: **${formatUsd(totalCost)}** (${formatCompactTokens(totalTokens)} tokens)`);
  }
  const footer = data.unpricedModels.length ? [`-# Unpriced models ($0): ${data.unpricedModels.join(', ')}`] : [];
  return { body, footer };
}

function renderModels(data: UsageData): { body: string[]; footer: string[] } {
  const models = mergeBreakdowns(data.daily.map((d) => d.byModel));
  const body = [`**Models (last ${data.days}d)**`];
  if (!models.length) {
    body.push('No model usage recorded in this window.');
  } else {
    for (const [idx, m] of models.slice(0, 12).entries()) {
      const cache = m.cacheReadTokens + m.cacheCreationTokens;
      const split = `in ${formatCompactTokens(m.inputTokens)} · cache ${formatCompactTokens(cache)} · out ${formatCompactTokens(m.outputTokens)}`;
      body.push(`${idx + 1}. \`${m.name}\` — **${formatUsd(m.cost)}** · ${formatCompactTokens(m.tokens)} (${split})`);
    }
    if (models.length > 12) body.push(`-# … and ${models.length - 12} more models`);
  }
  const footer = data.unpricedModels.length ? [`-# Unpriced models ($0): ${data.unpricedModels.join(', ')}`] : [];
  return { body, footer };
}

function sessionTitle(session: UsageSession, resolveSession?: (id: string) => SessionLabel | undefined): string {
  const resolved = session.sessionId ? resolveSession?.(session.sessionId) : undefined;
  if (resolved) {
    const suffix = resolved.ownerName ? ` (subagent of ${resolved.ownerName})` : resolved.archived ? ' (archived)' : '';
    return `**${resolved.name}**${suffix}`;
  }
  const short = session.sessionId ? `${session.sessionId.slice(0, 8)}…` : session.period.slice(-16);
  return `\`${short}\``;
}

function renderSessions(data: UsageData, resolveSession?: (id: string) => SessionLabel | undefined): { body: string[]; footer: string[] } {
  const body = [`**Top sessions (last ${data.days}d)**`];
  if (!data.sessions.length) {
    body.push('No sessions recorded in this window.');
  } else {
    for (const [idx, s] of data.sessions.slice(0, 10).entries()) {
      const models = s.models.slice(0, 2).map((m) => `\`${m}\``).join(', ');
      const extra = s.models.length > 2 ? ` +${s.models.length - 2}` : '';
      body.push(`${idx + 1}. ${sessionTitle(s, resolveSession)} (\`${s.agent}\`) — **${formatUsd(s.cost)}** · ${formatCompactTokens(s.tokens)}${models ? ` · ${models}${extra}` : ''}`);
    }
  }
  const footer = ['-# Matched against live & archived relay agents when session IDs align; others are local CLI sessions.'];
  return { body, footer };
}

/** Render the complete Discord message text for a /usage view. */
export function renderUsage(o: RenderUsageOptions): string {
  const offset = utcOffsetLabel(o.timezone, o.fetchedAt);
  const header = `💳 **Usage** · last ${o.days}d · \`${o.timezone}\` (${offset}) · <t:${Math.floor(o.fetchedAt / 1000)}:R>`;
  if (!o.usage.ok) {
    const lines = [header, ''];
    const activeLimits = o.limits.filter((l) => l.limits.length > 0);
    if (activeLimits.length) {
      lines.push('**Live limits**');
      for (const entry of activeLimits) lines.push(`• **${entry.backend}**: ${entry.limits.join(' · ')}`);
      lines.push('');
    }
    lines.push(`⚠️ Local token/cost summary unavailable: ${o.usage.error}`);
    return trimLines(lines);
  }
  const { data } = o.usage;
  const rendered = o.view === 'daily'
    ? renderDaily(data)
    : o.view === 'models'
      ? renderModels(data)
      : o.view === 'sessions'
        ? renderSessions(data, o.resolveSession)
        : renderOverview(data, o.limits);
  return trimLines([header, '', ...rendered.body], rendered.footer);
}
