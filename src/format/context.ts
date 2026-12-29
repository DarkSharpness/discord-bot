// How full an agent's context is: a bar like the one in Claude's app, and a table.
import type { ContextReport } from '../core/backend.ts';

export const formatTokens = (n: number) =>
  n >= 1e6 ? `${+(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : String(n);

type Group = 'system' | 'messages' | 'buffer' | 'free' | 'deferred';
const SQUARE: Record<Exclude<Group, 'deferred'>, string> = { system: '🟦', messages: '🟩', buffer: '🟧', free: '⬜' };

function group(name: string): Group {
  if (/deferred/i.test(name)) return 'deferred'; // listed, but not loaded into the context
  if (/^messages$/i.test(name)) return 'messages';
  if (/autocompact/i.test(name)) return 'buffer';
  if (/^free/i.test(name)) return 'free';
  return 'system';
}

/** A Discord message: header, a 20-cell bar, a legend, and the categories as a table. */
export function renderContext(u: ContextReport & { total: number }, agent: string, cells = 20): string {
  const sums: Record<Group, number> = { system: 0, messages: 0, buffer: 0, free: 0, deferred: 0 };
  for (const c of u.categories) sums[group(c.name)] += c.tokens;
  const hasBreakdown = sums.system + sums.messages > 0;
  const fit = (entries: [Exclude<Group, 'deferred' | 'free'>, number][]): Map<Exclude<Group, 'deferred' | 'free'>, number> => {
    const counts: [Exclude<Group, 'deferred' | 'free'>, number][] = entries.map(([g, tokens]) => [
      g, tokens > 0 ? Math.max(1, Math.round((tokens / u.total) * cells)) : 0,
    ]);
    let taken = counts.reduce((a, [, n]) => a + n, 0);
    while (taken > cells) {
      const largest = counts.reduce((best, cur) => (cur[1] > best[1] ? cur : best));
      if (largest[1] <= 0) break;
      largest[1]--;
      taken--;
    }
    return new Map(counts);
  };
  let bar: string;
  let legend: string;
  if (hasBreakdown) {
    const c = fit([['system', sums.system], ['messages', sums.messages], ['buffer', sums.buffer]]);
    const free = Math.max(0, cells - (c.get('system')! + c.get('messages')! + c.get('buffer')!));
    bar = SQUARE.system.repeat(c.get('system')!) + SQUARE.messages.repeat(c.get('messages')!) + SQUARE.free.repeat(free) + SQUARE.buffer.repeat(c.get('buffer')!);
    legend = [
      ...(sums.system ? [`${SQUARE.system} system ${formatTokens(sums.system)}`] : []),
      ...(sums.messages ? [`${SQUARE.messages} messages ${formatTokens(sums.messages)}`] : []),
      `${SQUARE.free} free ${formatTokens(Math.max(0, u.total - u.used - sums.buffer))}`,
      ...(sums.buffer ? [`${SQUARE.buffer} autocompact buffer ${formatTokens(sums.buffer)}`] : []),
    ].join(' · ');
  } else {
    const c = fit([['messages', u.used], ['buffer', sums.buffer]]);
    const free = Math.max(0, cells - (c.get('messages')! + c.get('buffer')!));
    bar = SQUARE.messages.repeat(c.get('messages')!) + SQUARE.free.repeat(free) + SQUARE.buffer.repeat(c.get('buffer')!);
    legend = [
      ...(u.used > 0 ? [`${SQUARE.messages} used ${formatTokens(u.used)}`] : []),
      `${SQUARE.free} free ${formatTokens(Math.max(0, u.total - u.used - sums.buffer))}`,
      ...(sums.buffer ? [`${SQUARE.buffer} autocompact buffer ${formatTokens(sums.buffer)}`] : []),
    ].join(' · ');
  }
  const pct = (n: number) => `${((n / u.total) * 100).toFixed(n / u.total < 0.1 ? 1 : 0)}%`;
  const width = Math.max(...u.categories.map((c) => c.name.length), 8);
  const rows = hasBreakdown
    ? u.categories
      .filter((c) => c.tokens > 0 && group(c.name) !== 'free')
      .map((c) => `${c.name.padEnd(width)}  ${formatTokens(c.tokens).padStart(7)}${group(c.name) === 'deferred' ? '  (not loaded)' : `  ${pct(c.tokens).padStart(5)}`}`)
    : [];
  return [
    `🧠 **${agent}** · context${u.model ? ` · ${u.model}` : ''}`,
    `${bar}  **${formatTokens(u.used)}** / ${formatTokens(u.total)} (${pct(u.used)})`,
    `-# ${legend}`,
    ...(rows.length ? ['```', ...rows, '```'] : []),
    ...(u.limits.length ? [`-# Usage limits: ${u.limits.join(' · ')}`] : []),
  ].join('\n');
}
