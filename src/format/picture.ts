// Draws tables and formulas as images for Discord's dark theme.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { displayWidth, plainCell } from './markdown.ts';
import { characters, layOut, pieces, type Line, type Measure, type Piece } from './table.ts';
import type { Typeset } from './typeset.ts';

/** Its half-width characters are exactly half as wide as its CJK characters. */
const FONT = 'Noto Sans Mono CJK SC';
const EMOJI_FONT = 'Noto Color Emoji';
const SIZE = 26;
const HALF = SIZE / 2;
const LINE = 36;
/** From the top of a line to the foot of its letters. */
const BASE = 27;
const PAD_X = 14;
const PAD_Y = 12;
/** The first fits a phone, the others are for tables that gain much by them (see layOut). */
const WIDTHS = [800, 1000, 1200];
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

const COLOR = { head: '#3a3d46', odd: '#2b2d31', even: '#313338', rule: '#4a4d55', title: '#ffffff', text: '#dbdee1' };

/** The image would be too large or too crowded to read. */
export class Unreadable extends Error {}

const run = promisify(execFile);
let font: Promise<boolean> | undefined;
/** Whether the font of tables is installed; another one would not fit its cells. */
export const hasFont = (): Promise<boolean> => (font ??= run('fc-list', [FONT, 'family']).then(({ stdout }) => !!stdout.trim(), () => false));

const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);

/** Whole pixels at `DENSITY`, or the edge would shine through. */
const even = (length: number) => Math.ceil(length / 2) * 2;
const toPng = (body: string, width: number, height: number): Promise<Buffer> =>
  sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${even(width)}" height="${even(height)}" font-family="'${FONT}'" font-size="${SIZE}">${body}</svg>`), { density: DENSITY })
    .png({ palette: true }).toBuffer();

// ---- characters ---------------------------------------------------------------------

const isEmoji = (char: string) => /\p{Emoji_Presentation}|\uFE0F|\p{Regional_Indicator}{2}/u.test(char);
/** Everything the font has in full or half width. Other characters come from other fonts, or are wider than a terminal shows them. */
const isRegular = (char: string) => /^[\x20-\x7E\u3000-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7A3\uFF01-\uFF60]$/.test(char);

const measured = new Map<string, number>();

async function drawnWidth(text: string): Promise<number> {
  const { info } = await sharp({ text: { text: escape(text), font: `${FONT} ${SIZE}`, dpi: 72 } }).png().toBuffer({ resolveWithObject: true });
  return info.width;
}

/** Look at the characters whose width is not known, before a layout. */
export async function measure(texts: readonly string[]): Promise<Measure> {
  const unknown = new Set(texts.flatMap(characters).filter((char) => !isRegular(char) && !isEmoji(char) && !measured.has(char)));
  const between = unknown.size ? await drawnWidth('||') : 0;
  await Promise.all([...unknown].map(async (char) => measured.set(char, Math.max(0, (await drawnWidth(`|${char.repeat(10)}|`)) - between) / 10 / HALF)));
  return (char) => (isEmoji(char) ? 2 : measured.get(char) ?? displayWidth(char));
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

/** What a cell says, without what XML cannot contain. A link is its label: the image cannot be clicked. */
const cellText = (text: string) => plainCell(text)
  .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')
  .replace(/\s+/g, ' ')
  .replace(/[^\x20-\uD7FF\uF900-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD');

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
  const shape = shapeOf(formula, DISPLAY_MATH, WIDTHS[0]! - 2 * DISPLAY_PAD);
  return !!shape && shape.up + shape.down <= PAGE_HEIGHT;
};

/** One image with formulas below each other, each of which `fits`. */
export function drawFormulas(formulas: readonly Typeset[]): Promise<Buffer> {
  const shapes = formulas.map((formula) => shapeOf(formula, DISPLAY_MATH, WIDTHS[0]! - 2 * DISPLAY_PAD)!);
  let [body, y] = ['', DISPLAY_PAD];
  for (const shape of shapes) {
    body += place(shape, DISPLAY_PAD, y + shape.up, COLOR.text);
    y += shape.up + shape.down + DISPLAY_PAD;
  }
  const width = Math.max(...shapes.map((s) => s.width)) + 2 * DISPLAY_PAD;
  return toPng(`<rect width="100%" height="100%" fill="${COLOR.odd}"/>${body}`, width, y);
}

// ---- tables -------------------------------------------------------------------------

/** Text and formulas in their order. */
export type Cell = readonly (string | Typeset)[];

/** PNGs of a table whose first row is its head; it is repeated in each. Throws `Unreadable` if they would be of no use. */
export async function drawTable(rows: readonly (readonly Cell[])[]): Promise<Buffer[]> {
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
  const texts = rows.map((row) => Array.from({ length: count }, (_, i) => (row[i] ?? []).map((part) => (typeof part === 'string' ? cellText(part) : character(part))).join('')));
  if (texts.flat().join('').length > MAX_CHARS) throw new Unreadable('too much text');

  const widthOf = await measure(texts.flat().map((text) => text.replace(/[\uE000-\uF8FF]/g, '')));
  const width: Measure = (char) => (formulas.has(char) ? formulas.get(char)!.width / HALF : widthOf(char));
  /** Room above and below the foot of the letters. */
  const extent = (line: Line) => {
    const shapes = line.flatMap((p) => p.chars.flatMap((char) => formulas.get(char) ?? []));
    return { up: Math.max(BASE, ...shapes.map((s) => s.up + 6)), down: Math.max(LINE - BASE, ...shapes.map((s) => s.down + 6)) };
  };
  const lineHeight = (line: Line) => extent(line).up + extent(line).down;
  const layout = layOut(texts.map((row) => row.map((text) => pieces(text, width))), {
    rooms: WIDTHS.map((w) => (w - count * 2 * PAD_X) / HALF), measure: width, lineHeight: (line) => lineHeight(line) / LINE, rowPadding: 2 * PAD_Y / LINE,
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

  /** One piece at (x, base). */
  const drawPiece = async ({ chars }: Piece, x: number, base: number, color: string, style: string): Promise<string> => {
    let out = '';
    let text = '';
    let [start, at] = [x, x];
    const flush = () => {
      if (text) out += `<text xml:space="preserve" x="${start}" y="${base}" fill="${color}"${style}>${escape(text)}</text>`;
      text = '';
    };
    for (const char of chars) {
      const formula = formulas.get(char);
      if (formula || isEmoji(char)) {
        flush();
        out += formula ? place(formula, at, base, color) : `<image x="${at}" y="${base - SIZE + 4}" width="${SIZE}" height="${SIZE}" href="${await emoji(char)}"/>`;
      } else {
        if (!text) start = at;
        text += char;
      }
      at += width(char) * HALF;
    }
    flush();
    return out;
  };

  const total = sum(columns);
  const drawRow = async (r: number, top: number): Promise<string> => {
    const [color, style] = r ? [COLOR.text, ''] : [COLOR.title, ' font-weight="700"'];
    let out = `<rect y="${top}" width="100%" height="${heights[r]!}" fill="${r ? (r % 2 ? COLOR.odd : COLOR.even) : COLOR.head}"/>`;
    let left = PAD_X;
    for (const [i, lines] of layout.cells[r]!.entries()) {
      let y = top + PAD_Y;
      for (const line of lines) {
        let x = left;
        for (const piece of line) {
          out += await drawPiece(piece, x, y + extent(line).up, color, style);
          x += (piece.width + piece.gap) * HALF;
        }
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
    return toPng(body, total, top);
  }));
}
