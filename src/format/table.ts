// How a table fits into an image: where its cells break, and how wide its
// columns are. Widths are counted in halves of a CJK character, heights in lines.
import { displayWidth } from './markdown.ts';

export type Style = 'plain' | 'bold' | 'code';
/** One character as a person counts them. "\n" ends a line. */
export interface Glyph {
  char: string;
  style: Style;
  /** Extra room at the ends of a piece of code, for the edge of its box. */
  before?: number;
  after?: number;
}
/** What stays together on a line: a word, a part of a path, one CJK character with its punctuation. */
export interface Piece {
  glyphs: Glyph[];
  width: number;
  /** Width of the spaces after it, which are dropped at the end of a line. */
  gap: number;
  /** The line ends here in any case. */
  ends?: true;
}
export type Line = Piece[];
/** Width of one character. */
export type Measure = (char: string, style: Style) => number;

/** A cell up to this width is never broken. */
const SHORT = 12;

const CLOSING = /^[,.;:!?%)\]}»”’、。，．；：！？）】」』〉》〕…]/u;
const OPENING = /^[([{«“‘（【「『〈《〔]/u;
const isWide = (char: string) => displayWidth(char) >= 2;
const isSpace = (char: string | undefined) => char === undefined || /^\s/.test(char);

/** Whether a line may end after `a`. `before` is the character before it. */
function mayBreak(before: string | undefined, a: string, b: string): boolean {
  if (isSpace(b) || CLOSING.test(b)) return false;
  if (isSpace(a)) return true;
  if (OPENING.test(a)) return false;
  // After a slash within a path. One that begins a word stays with it, as in "/compact".
  if (a === '/') return b !== '/' && !isSpace(before) && !isWide(before!);
  return isWide(a) || isWide(b);
}

const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);

export const glyphWidth = ({ char, style, before = 0, after = 0 }: Glyph, measure: Measure): number => measure(char, style) + before + after;

function piece(all: Glyph[], measure: Measure): Piece {
  const end = all.findLastIndex(({ char }) => !isSpace(char)) + 1;
  const [glyphs, spaces] = [all.slice(0, end), all.slice(end)];
  const width = (list: Glyph[]) => sum(list.map((g) => glyphWidth(g, measure)));
  const ends = spaces.some(({ char }) => char === '\n');
  return { glyphs, width: width(glyphs), gap: ends ? 0 : width(spaces), ...(ends && { ends }) };
}

export const characters = (text: string): string[] => [...new Intl.Segmenter().segment(text)].map((s) => s.segment);

export function pieces(glyphs: readonly Glyph[], measure: Measure): Piece[] {
  const out: Piece[] = [];
  let start = 0;
  for (let i = 1; i <= glyphs.length; i++) {
    const [before, a, b] = [glyphs[i - 2]?.char, glyphs[i - 1]!.char, glyphs[i]?.char];
    if (b !== undefined && a !== '\n' && !mayBreak(before, a, b)) continue;
    out.push(piece(glyphs.slice(start, i), measure));
    start = i;
  }
  return out;
}

/** Text in one style. */
export const glyphsOf = (text: string, style: Style = 'plain'): Glyph[] => characters(text).map((char) => ({ char, style }));

/** Break a word that is wider than a whole line. */
function cut({ glyphs, gap, ends }: Piece, max: number, measure: Measure): Piece[] {
  const out: Piece[] = [];
  let part: Glyph[] = [];
  for (const glyph of glyphs) {
    if (part.length && sum([...part, glyph].map((g) => glyphWidth(g, measure))) > max) {
      const kept = part.length > 1 && CLOSING.test(glyph.char) ? [part.pop()!] : [];
      out.push(piece(part, measure));
      part = kept;
    }
    part.push(glyph);
  }
  return [...out, { ...piece(part, measure), gap, ...(ends && { ends }) }];
}

export const lineWidth = (line: Line): number => (line.length ? sum(line.map((p) => p.width + p.gap)) - line.at(-1)!.gap : 0);

export function wrap(cell: readonly Piece[], max: number, measure: Measure): Line[] {
  const lines: Line[] = [[]];
  for (const next of cell.flatMap((p) => (p.width > max + 1e-6 ? cut(p, max, measure) : [p]))) {
    if (lines.at(-1)!.at(-1)?.ends || (lines.at(-1)!.length && lineWidth([...lines.at(-1)!, next]) > max + 1e-6)) lines.push([]);
    lines.at(-1)!.push(next);
  }
  return lines;
}

export interface Layout {
  columns: number[];
  /** By row and column. */
  cells: Line[][][];
}

export interface LayoutOptions {
  /** Widths to try for all columns together, narrowest first. */
  rooms: readonly number[];
  measure: Measure;
  /** Height of a line with something tall in it. */
  lineHeight?: (line: Line) => number;
  /** What a row is higher than its lines. */
  rowPadding?: number;
  /** How small the text of a table of this size is shown; 1 is good enough. */
  shrinks?: (width: number, height: number) => number;
}

/**
 * Lay out a table in the one of these widths in which no word has to be cut and its text is shown largest.
 * Undefined if it has too many columns even for the widest.
 */
export function layOut(rows: readonly (readonly Piece[])[][], { rooms, measure, lineHeight = () => 1, rowPadding = 0, shrinks = () => 1 }: LayoutOptions): Layout | undefined {
  const indexes = rows[0]!.map((_, i) => i);
  const widest = (of: (cell: Line) => number) => indexes.map((i) => Math.max(1, ...rows.map((row) => of(row[i] as Line))));
  /** Of the lines that it has in any case. */
  const longest = (cell: Line) => Math.max(...wrap(cell, Infinity, measure).map(lineWidth));
  const full = widest(longest);
  const uncut = widest((cell) => (longest(cell) <= SHORT ? longest(cell) : Math.max(...cell.map((p) => p.width))));
  // A single character cannot be cut, and some are wide: formulas.
  const least = widest((cell) => (longest(cell) <= SHORT ? longest(cell) : Math.max(...cell.flatMap((p) => [Math.min(p.width, SHORT), ...p.glyphs.map((g) => glyphWidth(g, measure))]))));

  const memo = new Map<string, Line[][]>();
  const wrapped = (i: number, width: number): Line[][] => {
    const key = `${i} ${width}`;
    let cells = memo.get(key);
    if (!cells) memo.set(key, (cells = rows.map((row) => wrap(row[i]!, width, measure))));
    return cells;
  };
  const heights = new Map<Line[], number>();
  const heightOf = (cell: Line[]): number => {
    if (!heights.has(cell)) heights.set(cell, sum(cell.map(lineHeight)));
    return heights.get(cell)!;
  };
  const height = (columns: readonly number[]): number => {
    const cells = columns.map((width, i) => wrapped(i, width));
    return sum(rows.map((_, r) => Math.max(...cells.map((column) => heightOf(column[r]!))) + rowPadding));
  };
  /** Take width away where it costs the fewest lines, and of those from the widest column. */
  const shrink = (from: readonly number[], floor: readonly number[], room: number): number[] => {
    // No column can be wider than what the others leave.
    let columns = from.map((width, i) => Math.min(width, Math.max(floor[i]!, room - sum(floor) + floor[i]!)));
    while (sum(columns) > room) {
      const narrower = indexes.filter((i) => columns[i]! > floor[i]!).map((i) => {
        const next = columns.with(i, Math.max(floor[i]!, columns[i]! - 1));
        return { next, height: height(next), width: columns[i]! };
      });
      columns = narrower.reduce((a, b) => (b.height < a.height || (b.height === a.height && b.width > a.width) ? b : a)).next;
    }
    return columns;
  };

  /** Lines rarely fill their column to the end. What that leaves goes where it saves lines. */
  const settle = (columns: number[], room: number): number[] => {
    const used = (i: number, width: number) => Math.max(1, ...wrapped(i, width).flat().map(lineWidth));
    let best = columns.map((width, i) => used(i, width));
    for (;;) {
      const spare = room - sum(best);
      const next = indexes.map((i) => best.with(i, used(i, best[i]! + spare))).reduce((a, b) => (height(b) < height(a) ? b : a));
      if (height(next) >= height(best)) return best;
      best = next;
    }
  };

  let best: { columns: number[]; whole: boolean; small: number } | undefined;
  for (const room of rooms) {
    if (sum(least) > room) continue;
    const whole = sum(uncut) <= room;
    const columns = settle(whole ? shrink(full, uncut, room) : shrink(uncut, least, room), room);
    const small = Math.max(1, shrinks(sum(columns), height(columns)));
    if (!best || (whole && !best.whole) || (whole === best.whole && small < best.small - 1e-6)) best = { columns, whole, small };
  }
  if (!best) return undefined;
  const { columns } = best;
  return { columns, cells: rows.map((_, r) => columns.map((width, i) => wrapped(i, width)[r]!)) };
}
