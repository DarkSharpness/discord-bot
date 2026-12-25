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
  // Cells per group, at least one for anything present, the rest free.
  const shown = (['system', 'messages', 'buffer'] as const).map((g) => [g, sums[g] ? Math.max(1, Math.round((sums[g] / u.total) * cells)) : 0] as const);
  const taken = shown.reduce((a, [, n]) => a + n, 0);
  const bar = shown.map(([g, n]) => SQUARE[g].repeat(n)).join('') + SQUARE.free.repeat(Math.max(0, cells - taken));
  const pct = (n: number) => `${((n / u.total) * 100).toFixed(n / u.total < 0.1 ? 1 : 0)}%`;
  const legend = (['system', 'messages', 'buffer'] as const)
    .filter((g) => sums[g])
    .map((g) => `${SQUARE[g]} ${g === 'buffer' ? 'autocompact buffer' : g} ${formatTokens(sums[g])}`)
    .concat(`${SQUARE.free} free ${formatTokens(Math.max(0, u.total - u.used - sums.buffer))}`)
    .join(' · ');
  const width = Math.max(...u.categories.map((c) => c.name.length), 8);
  const rows = u.categories
    .filter((c) => c.tokens > 0 && group(c.name) !== 'free')
    .map((c) => `${c.name.padEnd(width)}  ${formatTokens(c.tokens).padStart(7)}${group(c.name) === 'deferred' ? '  (not loaded)' : `  ${pct(c.tokens).padStart(5)}`}`);
  return [
    `🧠 **${agent}** · context${u.model ? ` · ${u.model}` : ''}`,
    `${bar}  **${formatTokens(u.used)}** / ${formatTokens(u.total)} (${pct(u.used)})`,
    `-# ${legend}`,
    '```',
    ...rows,
    '```',
    ...(u.limits.length ? [`-# Usage limits: ${u.limits.join(' · ')}`] : []),
  ].join('\n');
}
