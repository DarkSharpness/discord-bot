// Draws tables and formulas as images for Discord's dark theme.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import type { Align } from './markdown.ts';
import { glyphsOf, layOut, lineWidth, pieces, type Glyph, type Line, type Measure, type Style } from './table.ts';
import type { Typeset } from './typeset.ts';

const FONT = 'Noto Sans CJK SC';
const CODE_FONT = 'Noto Sans Mono CJK SC';
const EMOJI_FONT = 'Noto Color Emoji';
const SIZE = 26;
const HALF = SIZE / 2;
const LINE = 38;
/** From the top of a line to the foot of its letters. */
const BASE = 28;
const PAD_X = 16;
const PAD_Y = 10;
/** Of the box around code: room beside its text, and size of its letters. */
const CODE_PAD = 7;
const CODE_EDGE = CODE_PAD + 1;
const CODE_SIZE = 23;
/** Widest formula of its own; it fits a phone. */
const FORMULA_WIDTH = 800;
/**
 * Discord's desktop client shows an image at most about 550 x 350 large. Up to this size the text of a table
 * is easy to read there, so that it needs no more line breaks. A larger one gets the shape that suits it best.
 */
const GOOD = { width: 1000, height: 636 };
const WIDTHS = [1000, 1100, 1200, 1300, 1400, 1500, 1600];
/** A taller table goes on in another image, up to so many. */
const PAGE_HEIGHT = 2400;
const MAX_PAGES = 4;
/** More text than this is not worth laying out. */
const MAX_CHARS = 20_000;
/** Pixels per unit, as dots per inch; 72 is one. */
const DENSITY = 108;

/** Size of a formula's letters: in a table, and in an image of its own. */
const CELL_MATH = 28;
const DISPLAY_MATH = 32;
/** A formula that would have to be smaller than this part of its size cannot be read. */
const MIN_SCALE = 0.6;
/** Columns that a formula in a table may take. */
const MAX_CELL_MATH = 40;
const DISPLAY_PAD = 28;

const COLOR = { back: '#1a1a1e', head: '#242429', rule: '#3a3a42', title: '#ffffff', text: '#e3e4e8', code: '#1f202c', codeRule: '#3b3c4c' };

/** The image would be too large or too crowded to read. */
export class Unreadable extends Error {}

const run = promisify(execFile);
let font: Promise<boolean> | undefined;
/** Whether the fonts of tables are installed; others would not fit their cells. */
export const hasFont = (): Promise<boolean> => (font ??= Promise.all([FONT, CODE_FONT].map((name) => run('fc-list', [name, 'family']))).then((found) => found.every(({ stdout }) => stdout.trim()), () => false));

const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);

/** Whole pixels at `DENSITY`, or the edge would shine through. */
const even = (length: number) => Math.ceil(length / 2) * 2;
const toPng = (body: string, width: number, height: number): Promise<Buffer> =>
  sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${even(width)}" height="${even(height)}" font-family="'${FONT}'" font-size="${SIZE}">${body}</svg>`), { density: DENSITY })
    .png({ palette: true }).toBuffer();

// ---- characters ---------------------------------------------------------------------

const isEmoji = (char: string) => /\p{Emoji_Presentation}|\uFE0F|\p{Regional_Indicator}{2}/u.test(char);
/** What every font has in full width. */
const isSquare = (char: string) => /^[\u3000-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uFF01-\uFF60]$/.test(char);

const FACES: Record<Style, { font: string; size: number; svg: string }> = {
  plain: { font: FONT, size: SIZE, svg: '' },
  bold: { font: `${FONT} Bold`, size: SIZE, svg: ' font-weight="700"' },
  code: { font: CODE_FONT, size: CODE_SIZE, svg: ` font-family="'${CODE_FONT}'" font-size="${CODE_SIZE}"` },
};

const measured = new Map<string, number>();

/** Letters are measured this much larger, since small ones are fitted to whole pixels. */
const ZOOM = 8;

async function drawnWidth(text: string, { font, size }: { font: string; size: number }): Promise<number> {
  const { info } = await sharp({ text: { text: escape(text), font: `${font} ${size * ZOOM}`, dpi: 72 } }).png().toBuffer({ resolveWithObject: true });
  return info.width / ZOOM;
}

/** Look at the characters whose width is not known, before a layout. */
export async function measure(glyphs: readonly Pick<Glyph, 'char' | 'style'>[]): Promise<Measure> {
  const key = (char: string, style: Style) => `${style} ${char}`;
  const unknown = new Map(glyphs.filter(({ char, style }) => char !== '\n' && !isSquare(char) && !isEmoji(char) && !measured.has(key(char, style))).map((g) => [key(g.char, g.style), g]));
  await Promise.all([...unknown].map(async ([key, { char, style }]) => {
    const [all, between] = await Promise.all([`|${char.repeat(10)}|`, '||'].map((text) => drawnWidth(text, FACES[style])));
    measured.set(key, Math.max(0, all! - between!) / 10 / HALF);
  }));
  return (char, style) => (char === '\n' ? 0 : isEmoji(char) ? 2 : measured.get(key(char, style)) ?? FACES[style].size / HALF);
}

const emojis = new Map<string, Promise<string>>();
/** In color. Within an SVG, the font would be drawn in one color. */
function emoji(char: string): Promise<string> {
  let image = emojis.get(char);
  if (!image) {
    image = sharp({ text: { text: char, font: EMOJI_FONT, rgba: true, dpi: 300 } }).png().toBuffer().then((png) => `data:image/png;base64,${png.toString('base64')}`);
    emojis.set(char, image);
  }
  return image;
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escape = (text: string) => text.replace(/[&<>"]/g, (char) => ENTITIES[char]!);

/** Without what XML cannot contain. */
const clean = (text: string) => text.replace(/\s+/g, ' ').replace(/[^\x20-\uD7FF\uF900-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD');

/** Bold begins before a word and ends after one. Within a word, "__" is part of a name. */
const MARK = /(`[^`]+`|<br\s*\/?>|\*\*(?=\S)|(?<=\S)\*\*|(?<![\p{L}\p{N}_])__(?=[^\s_])|(?<=[^\s_])__(?![\p{L}\p{N}_]))/iu;

/** A cell with bold parts, code and line breaks. A link is its label: the image cannot be clicked. */
function styled(cell: Cell, character: (formula: Typeset) => string): Glyph[] {
  const parts = cell.flatMap((part): (string | Typeset)[] => (typeof part === 'string' ? part.replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1').split(MARK) : [part]));
  let bold: string | undefined;
  return parts.flatMap((part, i): Glyph[] => {
    if (typeof part !== 'string') return glyphsOf(character(part));
    if ((part === '**' || part === '__') && (bold ? part === bold : parts.includes(part, i + 1))) {
      bold = bold ? undefined : part;
      return [];
    }
    if (/^<br/i.test(part)) return [{ char: '\n', style: 'plain' }];
    if (!/^`.+`$/.test(part)) return glyphsOf(clean(part.replaceAll('`', '')), bold ? 'bold' : 'plain');
    const code = glyphsOf(clean(part.slice(1, -1)), 'code');
    code[0]!.before = code.at(-1)!.after = CODE_EDGE / HALF;
    return code;
  });
}

/** Without spaces at the ends of its lines. */
const trimmed = (glyphs: Glyph[]): Glyph[] => glyphs.filter(({ char }, i) => char !== ' ' || (i > 0 && i < glyphs.length - 1 && glyphs[i - 1]!.char !== '\n' && glyphs[i + 1]!.char !== '\n'));

// ---- formulas -----------------------------------------------------------------------

/** A formula in some size. `up` and `down` count from the line on which letters stand. */
interface Shape {
  svg: string;
  width: number;
  up: number;
  down: number;
}

/** In letters of `size`, or smaller if it is wider than `room`. Undefined if that would be too small. */
function shapeOf({ shapes, left, top, width, height }: Typeset, size: number, room: number): Shape | undefined {
  const scale = Math.min(size, (room * 1000) / width) / 1000;
  if (scale * 1000 < size * MIN_SCALE) return undefined;
  return { svg: `<g transform="scale(${scale}) translate(${-left} 0)">${shapes}</g>`, width: width * scale, up: -top * scale, down: (height + top) * scale };
}

const place = ({ svg }: Shape, x: number, base: number, color: string) => `<g transform="translate(${x} ${base})" color="${color}">${svg}</g>`;

/** Whether an image of its own can show it. */
export const fits = (formula: Typeset): boolean => {
  const shape = shapeOf(formula, DISPLAY_MATH, FORMULA_WIDTH - 2 * DISPLAY_PAD);
  return !!shape && shape.up + shape.down <= PAGE_HEIGHT;
};

/** One image with formulas below each other, each of which `fits`. */
export function drawFormulas(formulas: readonly Typeset[]): Promise<Buffer> {
  const shapes = formulas.map((formula) => shapeOf(formula, DISPLAY_MATH, FORMULA_WIDTH - 2 * DISPLAY_PAD)!);
  let [body, y] = ['', DISPLAY_PAD];
  for (const shape of shapes) {
    body += place(shape, DISPLAY_PAD, y + shape.up, COLOR.text);
    y += shape.up + shape.down + DISPLAY_PAD;
  }
  const width = Math.max(...shapes.map((s) => s.width)) + 2 * DISPLAY_PAD;
  return toPng(`<rect width="100%" height="100%" fill="${COLOR.back}"/>${body}`, width, y);
}

// ---- tables -------------------------------------------------------------------------

/** Text and formulas in their order. */
export type Cell = readonly (string | Typeset)[];

/** PNGs of a table whose first row is its head; it is repeated in each. Throws `Unreadable` if they would be of no use. */
export async function drawTable(rows: readonly (readonly Cell[])[], aligned: readonly (Align | undefined)[] = []): Promise<Buffer[]> {
  // For the layout, a formula is one character, from an area that belongs to nobody.
  const formulas = new Map<string, Shape>();
  const character = (formula: Typeset): string => {
    const shape = shapeOf(formula, CELL_MATH, MAX_CELL_MATH * HALF);
    if (!shape || formulas.size >= 1000) throw new Unreadable('a formula is too wide');
    const char = String.fromCharCode(0xe000 + formulas.size);
    formulas.set(char, shape);
    return char;
  };
  const count = Math.max(...rows.map((row) => row.length));
  const cells = rows.map((row, r) => Array.from({ length: count }, (_, i) => {
    const glyphs = trimmed(styled(row[i] ?? [], character));
    return r ? glyphs : glyphs.map((g): Glyph => (g.style === 'plain' ? { ...g, style: 'bold' } : g));
  }));
  const all = cells.flat(2);
  if (all.length > MAX_CHARS) throw new Unreadable('too much text');

  const widthOf = await measure(all.filter(({ char }) => !formulas.has(char)));
  const width: Measure = (char, style) => (formulas.has(char) ? formulas.get(char)!.width / HALF : widthOf(char, style));
  /** Room above and below the foot of the letters. */
  const extent = (line: Line) => {
    const shapes = line.flatMap((p) => p.glyphs.flatMap(({ char }) => formulas.get(char) ?? []));
    return { up: Math.max(BASE, ...shapes.map((s) => s.up + 6)), down: Math.max(LINE - BASE, ...shapes.map((s) => s.down + 6)) };
  };
  const lineHeight = (line: Line) => extent(line).up + extent(line).down;
  const layout = layOut(cells.map((row) => row.map((cell) => pieces(cell, width))), {
    rooms: WIDTHS.map((w) => (w - count * 2 * PAD_X) / HALF), measure: width, lineHeight: (line) => lineHeight(line) / LINE, rowPadding: 2 * PAD_Y / LINE,
    shrinks: (w, h) => Math.max((w * HALF + count * 2 * PAD_X) / GOOD.width, Math.min(h * LINE, PAGE_HEIGHT) / GOOD.height),
  });
  if (!layout) throw new Unreadable('too many columns');

  const columns = layout.columns.map((w) => w * HALF + 2 * PAD_X);
  const heights = layout.cells.map((row) => Math.max(...row.map((lines) => sum(lines.map(lineHeight)))) + 2 * PAD_Y);
  const pages: number[][] = [[]];
  let used = heights[0]!;
  for (let r = 1; r < rows.length; r++) {
    if (heights[0]! + heights[r]! > PAGE_HEIGHT) throw new Unreadable('a row is too tall');
    if (used + heights[r]! > PAGE_HEIGHT) {
      pages.push([]);
      used = heights[0]!;
    }
    pages.at(-1)!.push(r);
    used += heights[r]!;
  }
  if (pages.length > MAX_PAGES || used > PAGE_HEIGHT) throw new Unreadable('too many rows');

  /** One line from x on. Neighbours of one style are drawn together, but each word at its own place. */
  const drawLine = async (line: Line, x: number, base: number, color: string): Promise<string> => {
    let [boxes, out] = ['', ''];
    let text = '';
    let [start, at] = [x, x];
    let style: Style = 'plain';
    const flush = () => {
      if (text) out += `<text xml:space="preserve" x="${start}" y="${base}" fill="${color}"${FACES[style].svg}>${escape(text)}</text>`;
      text = '';
    };
    let box: number | undefined;
    const closeBox = (end: number) => {
      if (box !== undefined) boxes += `<rect x="${box}" y="${base - 24}" width="${end - box}" height="32" rx="6" fill="${COLOR.code}" stroke="${COLOR.codeRule}"/>`;
      box = undefined;
    };
    // The rest of code that was broken gets a box of its own, for which the padding of the column has room.
    const first = line[0]?.glyphs[0];
    if (first?.style === 'code' && !first.before) {
      box = at + 1;
      at += CODE_EDGE;
    }
    for (const [n, { glyphs, gap }] of line.entries()) {
      for (const glyph of glyphs) {
        const { char, before = 0, after = 0 } = glyph;
        if (glyph.style !== style) flush();
        if (glyph.style !== 'code' || before) closeBox(at);
        style = glyph.style;
        if (before) box = at + 1;
        at += before * HALF;
        const formula = formulas.get(char);
        if (formula || isEmoji(char)) {
          flush();
          out += formula ? place(formula, at, base, color) : `<image x="${at}" y="${base - SIZE + 4}" width="${SIZE}" height="${SIZE}" href="${await emoji(char)}"/>`;
        } else {
          if (!text) start = at;
          text += char;
        }
        at += width(char, style) * HALF;
        if (after) {
          closeBox(at + CODE_PAD);
          flush();
        }
        at += after * HALF;
      }
      flush();
      if (n < line.length - 1) at += gap * HALF;
    }
    closeBox(at + CODE_PAD);
    return boxes + out;
  };

  const total = sum(columns);
  const drawRow = async (r: number, top: number): Promise<string> => {
    let out = r ? '' : `<rect y="${top}" width="100%" height="${heights[r]!}" fill="${COLOR.head}"/>`;
    let left = 0;
    for (const [i, lines] of layout.cells[r]!.entries()) {
      const align = aligned[i] ?? (r ? 'left' : 'center');
      let y = top + PAD_Y;
      for (const line of lines) {
        const spare = columns[i]! - 2 * PAD_X - lineWidth(line) * HALF;
        out += await drawLine(line, left + PAD_X + (align === 'left' ? 0 : align === 'right' ? spare : spare / 2), y + extent(line).up, r ? COLOR.text : COLOR.title);
        y += lineHeight(line);
      }
      left += columns[i]!;
    }
    return `${out}<rect y="${top + heights[r]! - 1}" width="100%" height="1" fill="${COLOR.rule}"/>`;
  };
  return Promise.all(pages.map(async (page) => {
    let [body, top] = ['', 0];
    for (const r of [0, ...page]) {
      body += await drawRow(r, top);
      top += heights[r]!;
    }
    const [w, h] = [even(total), even(top)];
    let edge = 0;
    const edges = [0, ...columns.map((width, i) => (i < count - 1 ? (edge += width) : w - 1))];
    const grid = edges.map((x) => `<rect x="${x}" width="1" height="${h}" fill="${COLOR.rule}"/>`).join('');
    return toPng(`<rect width="100%" height="100%" fill="${COLOR.back}"/>${body}<rect width="100%" height="1" fill="${COLOR.rule}"/><rect y="${h - 1}" width="100%" height="1" fill="${COLOR.rule}"/>${grid}`, total, top);
  }));
}
