// Turn Claude Code's /context report (Markdown) into a compact Discord view:
// a usage bar like the app's context grid, and the category table.

export interface ContextUsage {
  model: string;
  used: number;
  total: number;
  categories: { name: string; tokens: number }[];
  /** Lines of a "Rate limits" section, if the CLI reports one. */
  limits: string[];
}

/** "3.5k" → 3500, "1m" → 1000000, "649" → 649. */
export function parseTokens(s: string): number {
  const m = s.trim().toLowerCase().replace(/,/g, '').match(/^([\d.]+)\s*([km]?)$/);
  if (!m) return NaN;
  return Math.round(Number(m[1]) * (m[2] === 'k' ? 1e3 : m[2] === 'm' ? 1e6 : 1));
}

export function parseContext(markdown: string): ContextUsage | null {
  const tokens = markdown.match(/\*\*Tokens:\*\*\s*([\d.,]+[km]?)\s*\/\s*([\d.,]+[km]?)/i);
  if (!tokens) return null;
  const model = markdown.match(/\*\*Model:\*\*\s*(\S+)/)?.[1] ?? '';
  const section = markdown.split(/^###\s+/m).find((s) => /^Estimated usage by category/i.test(s)) ?? '';
  const categories = [];
  for (const line of section.split('\n')) {
    const cells = line.split('|').map((c) => c.trim()).filter(Boolean);
    if (cells.length < 2 || /^-+$/.test(cells[0]!) || cells[0] === 'Category') continue;
    const n = parseTokens(cells[1]!);
    if (Number.isFinite(n)) categories.push({ name: cells[0]!, tokens: n });
  }
  const limitSection = markdown.split(/^###\s+/m).find((s) => /^Rate limits/i.test(s)) ?? '';
  const limits = limitSection.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
  return { model, used: parseTokens(tokens[1]!), total: parseTokens(tokens[2]!), categories, limits };
}

export const formatTokens = (n: number) =>
  n >= 1e6 ? `${+(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : String(n);

type Group = 'system' | 'messages' | 'buffer' | 'free' | 'deferred';
const SQUARE: Record<Exclude<Group, 'deferred'>, string> = { system: '🟦', messages: '🟩', buffer: '🟧', free: '⬜' };

function group(name: string): Group {
  if (/deferred/i.test(name)) return 'deferred'; // listed, but not loaded into the context
  if (/^messages$|^context used$|^user messages$|^agent responses$|^tool calls$/i.test(name)) return 'messages';
  if (/autocompact/i.test(name)) return 'buffer';
  if (/^free/i.test(name)) return 'free';
  return 'system';
}

/** A Discord message: header, a 20-cell bar, a legend, and the categories as a table. */
export function renderContext(u: ContextUsage, agent: string, cells = 20): string {
  const sums: Record<Group, number> = { system: 0, messages: 0, buffer: 0, free: 0, deferred: 0 };
  for (const c of u.categories) sums[group(c.name)] += c.tokens;
  // Cells per group, at least one for anything present, the rest free.
  const shown = (['system', 'messages', 'buffer'] as const).map((g) => [g, sums[g] ? Math.max(1, Math.round((sums[g] / u.total) * cells)) : 0] as const);
  const taken = shown.reduce((a, [, n]) => a + n, 0);
  const bar = shown.map(([g, n]) => SQUARE[g].repeat(n)).join('') + SQUARE.free.repeat(Math.max(0, cells - taken));
  const pct = (n: number) => `${((n / u.total) * 100).toFixed(n / u.total < 0.1 ? 1 : 0)}%`;
  const legend = (['system', 'messages', 'buffer'] as const)
    .filter((g) => sums[g])
    .map((g) => `${SQUARE[g]} ${g === 'buffer' ? 'autocompact buffer' : g === 'messages' && u.categories.some((c) => /^context used$/i.test(c.name)) ? 'used' : g} ${formatTokens(sums[g])}`)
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
