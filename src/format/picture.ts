// Draws a table as an image for Discord's dark theme.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { displayWidth, plainCell } from './markdown.ts';
import { characters, layOut, pieces, type Measure, type Piece } from './table.ts';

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
/** Fits a phone. The others are for tables in which a word would be cut otherwise. */
const WIDTHS = [800, 900, 1000];
const MAX_HEIGHT = 3200;
/** More text than this is not worth laying out. */
const MAX_CHARS = 20_000;
/** Pixels per unit, as dots per inch; 72 is one. */
const DENSITY = 108;

const COLOR = { head: '#3a3d46', odd: '#2b2d31', even: '#313338', rule: '#4a4d55', title: '#ffffff', text: '#dbdee1' };

/** The image would be too large or too crowded to read. */
export class Unreadable extends Error {}

const run = promisify(execFile);
let font: Promise<boolean> | undefined;
/** Whether the font is installed; another one would not fit its cells. */
export const hasFont = (): Promise<boolean> => (font ??= run('fc-list', [FONT, 'family']).then(({ stdout }) => !!stdout.trim(), () => false));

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

// ---- drawing ------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escape = (text: string) => text.replace(/[&<>"]/g, (char) => ENTITIES[char]!);

/** What a cell says, without what XML cannot contain. A link is its label: the image cannot be clicked. */
const cellText = (cell: string) => plainCell(cell)
  .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')
  .replace(/\s+/g, ' ')
  .replace(/[^\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD');

/** One piece at (x, y), where y is the foot of its letters. */
async function drawPiece({ chars }: Piece, x: number, y: number, style: string, width: Measure): Promise<string> {
  let out = '';
  let text = '';
  let [start, at] = [x, x];
  const flush = () => {
    if (text) out += `<text xml:space="preserve" x="${start}" y="${y}" ${style}>${escape(text)}</text>`;
    text = '';
  };
  for (const char of chars) {
    if (isEmoji(char)) {
      flush();
      out += `<image x="${at}" y="${y - SIZE + 4}" width="${SIZE}" height="${SIZE}" href="${await emoji(char)}"/>`;
    } else {
      if (!text) start = at;
      text += char;
    }
    at += width(char) * HALF;
  }
  flush();
  return out;
}

/** A PNG of a table whose first row is its head. Throws `Unreadable` if that would be of no use. */
export async function drawTable(rows: readonly (readonly string[])[]): Promise<Buffer> {
  const count = Math.max(...rows.map((row) => row.length));
  const texts = rows.map((row) => Array.from({ length: count }, (_, i) => cellText(row[i] ?? '')));
  if (texts.flat().join('').length > MAX_CHARS) throw new Unreadable('too much text');
  const width = await measure(texts.flat());
  const rooms = WIDTHS.map((w) => (w - count * 2 * PAD_X) / HALF);
  const layout = layOut(texts.map((row) => row.map((text) => pieces(text, width))), rooms, width);
  if (!layout) throw new Unreadable('too many columns');

  const columns = layout.columns.map((w) => w * HALF + 2 * PAD_X);
  const total = Math.ceil(columns.reduce((a, b) => a + b, 0));
  const heights = layout.cells.map((row) => Math.max(...row.map((lines) => lines.length)) * LINE + 2 * PAD_Y);
  const height = heights.reduce((a, b) => a + b, 0);
  if (height > MAX_HEIGHT) throw new Unreadable('too many rows');

  let [body, top] = ['', 0];
  for (const [r, row] of layout.cells.entries()) {
    const style = r ? `fill="${COLOR.text}"` : `fill="${COLOR.title}" font-weight="700"`;
    body += `<rect y="${top}" width="${total}" height="${heights[r]!}" fill="${r ? (r % 2 ? COLOR.odd : COLOR.even) : COLOR.head}"/>`;
    let left = 0;
    for (const [i, lines] of row.entries()) {
      for (const [n, line] of lines.entries()) {
        let x = left + PAD_X;
        for (const piece of line) {
          body += await drawPiece(piece, x, top + PAD_Y + n * LINE + BASE, style, width);
          x += (piece.width + piece.gap) * HALF;
        }
      }
      left += columns[i]!;
    }
    top += heights[r]!;
    body += `<rect y="${top - 1}" width="${total}" height="1" fill="${COLOR.rule}"/>`;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${height}" font-family="'${FONT}'" font-size="${SIZE}">${body}</svg>`;
  return sharp(Buffer.from(svg), { density: DENSITY }).png({ palette: true }).toBuffer();
}
