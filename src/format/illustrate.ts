// Finds what a reply should show as a picture: wide tables, tables with
// formulas, and formulas that stand alone. What cannot be drawn stays text.
import { findFormulas, type Formula } from './formulas.ts';
import { blocks, tableBlock, tableWidth, type Block } from './markdown.ts';
import { drawFormulas, drawTable, fits, hasFont, Unreadable } from './picture.ts';
import type { OutFile, Picture, Section } from './render.ts';
import { typeset, type Typeset, type Typesetter } from './typeset.ts';

/** Wider tables wrap on a phone. */
const WIDE_TABLE = 45;
/** More of them would flood the thread. */
const MAX_PICTURES = 6;
const MAX_FORMULAS = 100;

export interface IllustrateOptions {
  maxBytes: number;
  /** Told why something was not drawn. */
  log(message: string): void;
  typeset?: Typesetter;
}

/** As Discord's desktop client reads it in a `.md` file: it knows formulas only between dollars. */
const inDollars = ({ tex, display, source }: Formula, known: boolean): string =>
  !known ? source : display ? `$$${tex.trim()}$$` : `$${tex.trim()}$`;

const code = (text: string, language = '') => `\`\`\`${language}\n${text.replaceAll('```', 'ˋˋˋ')}\n\`\`\``;
/** So that Discord shows the characters themselves. */
const literally = (text: string) => text.replace(/[\\*_~`|]/g, '\\$&');

export async function illustrate(text: string, { maxBytes, log, typeset: convert = typeset }: IllustrateOptions): Promise<Section[]> {
  // Tables first: a formula cannot reach over the border of a cell.
  const parts: (string | { source: string; rows: (string | Formula)[][][]; aligned: Block['aligned'] })[] = [];
  let lines: string[] = [];
  const flush = () => { parts.push(lines.join('\n')); lines = []; };
  for (const { source, rows, aligned } of blocks(text)) {
    if (!rows) { lines.push(source); continue; }
    flush();
    parts.push({ source, rows: rows.map((row) => row.map(findFormulas)), aligned });
  }
  flush();
  const content = parts.map((part) => (typeof part === 'string' ? findFormulas(part) : part));

  const known = new Map<Formula, Typeset>();
  const formulas = content.flatMap((part) => (Array.isArray(part) ? part : part.rows.flat(2))).filter((p) => typeof p !== 'string').slice(0, MAX_FORMULAS);
  if (formulas.length) {
    const results = await convert(formulas).catch((error: Error) => { log(`formulas not typeset: ${error.message}`); return []; });
    for (const [i, result] of results.entries()) if (result) known.set(formulas[i]!, result);
  }

  const sections: Section[] = [];
  let before = '';
  const picture = (files: OutFile[], source: Picture['source'], plain: string): boolean => {
    if (files.reduce((n, { attachment }) => n + attachment.length, 0) > maxBytes) return false;
    sections.push({ text: before, picture: { files, source, plain } });
    before = '';
    return true;
  };

  /** Display formulas that wait for their image, and the space between and after them. */
  let group: { formula: Formula; shape: Typeset }[] = [];
  let space = '';
  const drawGroup = async () => {
    if (!group.length) return;
    const plain = code(group.map(({ formula }) => formula.source).join('\n\n'), 'latex');
    const source = { name: 'formula.md', text: group.map(({ formula }) => inDollars(formula, true)).join('\n\n') };
    const png = sections.length < MAX_PICTURES
      ? await drawFormulas(group.map(({ shape }) => shape)).catch((error: Error) => log(`formula not drawn: ${error.message}`)) : undefined;
    if (!png || !picture([{ attachment: png, name: 'formula.png' }], source, plain)) before += `\n${plain}\n`;
    before += space;
    [group, space] = [[], ''];
  };

  const addText = async (pieces: readonly (string | Formula)[]) => {
    for (const piece of pieces) {
      if (typeof piece === 'string') {
        if (group.length && !piece.trim()) { space += piece; continue; }
        await drawGroup();
        // What follows a picture on the same line begins a message.
        before += before || !sections.length ? piece : piece.replace(/^[ \t]+/, '');
        continue;
      }
      const shape = known.get(piece);
      if (shape && piece.display && fits(shape)) {
        space = '';
        group.push({ formula: piece, shape });
        continue;
      }
      await drawGroup();
      // Not LaTeX, or too much of it: as it was written.
      if (!shape) before += piece.source;
      else if (piece.display) before += `\n${code(piece.source, 'latex')}\n`;
      else before += shape.plain ? literally(shape.plain) : `\`${piece.tex}\``;
    }
    await drawGroup();
  };

  const addTable = async ({ source, rows, aligned }: Exclude<(typeof parts)[number], string>) => {
    const inWords = (part: string | Formula) => (typeof part === 'string' ? part : known.get(part)?.plain ?? part.source);
    const words = rows.map((row) => row.map((cell) => cell.map(inWords).join('')));
    const needed = tableWidth(words) > WIDE_TABLE || rows.flat(2).some((part) => typeof part !== 'string' && known.has(part) && !known.get(part)!.plain);
    // Only what is a formula in its cell.
    const forFile = rows.flat(2).reduce<string>((text, part) => (typeof part === 'string' ? text : text.replace(part.source, () => inDollars(part, known.has(part)))), source);
    const files = needed && sections.length < MAX_PICTURES ? await tableFiles() : undefined;
    if (!files || !picture(files, { name: 'table.md', text: forFile }, tableBlock(words))) before += tableBlock(words);

    async function tableFiles(): Promise<OutFile[] | undefined> {
      try {
        if (!(await hasFont())) return undefined;
        const pages = await drawTable(rows.map((row) => row.map((cell) => cell.map((part) => (typeof part === 'string' ? part : known.get(part) ?? part.source)))), aligned);
        return pages.map((attachment, n) => ({ attachment, name: pages.length > 1 ? `table-${n + 1}.png` : 'table.png' }));
      } catch (error) {
        if (error instanceof Unreadable) return [{ attachment: Buffer.from(forFile), name: 'table.md' }];
        log(`table not drawn: ${(error as Error).message}`);
        return undefined;
      }
    }
  };

  for (const [n, part] of content.entries()) {
    if (n) before += '\n';
    if (Array.isArray(part)) await addText(part);
    else await addTable(part);
  }
  return [...sections, { text: before }];
}
