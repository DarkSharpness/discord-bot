// Finds LaTeX formulas in a text, by fixed rules: $$…$$ and \[…\] stand alone,
// \(…\) and $…$ are within a line. Code is left alone.
import { fencedLines } from './markdown.ts';

export interface Formula {
  tex: string;
  display: boolean;
  /** With its delimiters, as it was written. */
  source: string;
}

/** Longer ones are not worth the time to typeset them. */
const MAX_CHARS = 2000;

/** Where the text of a formula that begins at `from` ends; undefined if it does not. */
function endOf(text: string, from: number, close: string): number | undefined {
  for (let i = from; i < text.length && i - from <= MAX_CHARS; i++) {
    if (text.startsWith(close, i)) return i > from ? i : undefined;
    // Code comes first, and a blank line ends every formula.
    if (text[i] === '`' || /^\n[ \t]*\n/.test(text.slice(i, i + 100))) return undefined;
    if (text[i] === '\\') i++;
  }
  return undefined;
}

/**
 * $…$ follows Pandoc's rule: no space inside the dollars, no digit after them.
 * A letter, "{", "(" or "$" may not follow either, so that $HOME/$USER,
 * ${A}/${B} and $(a)/$(b) stay what they are.
 */
function inDollars(text: string, at: number): number | undefined {
  if (text[at - 1] === '$' || /\s/.test(text[at + 1] ?? ' ')) return undefined;
  const end = endOf(text, at + 1, '$');
  return end === undefined || /\s/.test(text[end - 1]!) || /[\w{($]/.test(text[end + 1] ?? '') ? undefined : end;
}

function formulaAt(text: string, at: number): Formula | undefined {
  const two = text.slice(at, at + 2);
  const open = two === '$$' || two === '\\[' || two === '\\(' ? two : text[at] === '$' ? '$' : undefined;
  if (!open) return undefined;
  const close = { '$$': '$$', '\\[': '\\]', '\\(': '\\)', '$': '$' }[open]!;
  const end = open === '$' ? inDollars(text, at) : endOf(text, at + open.length, close);
  if (end === undefined) return undefined;
  const tex = text.slice(at + open.length, end).trim();
  const display = open === '$$' || open === '\\[';
  return tex && (display || !tex.includes('\n')) ? { tex, display, source: text.slice(at, end + close.length) } : undefined;
}

function scan(text: string): (string | Formula)[] {
  const out: (string | Formula)[] = [];
  let plain = '';
  for (let i = 0; i < text.length; ) {
    const formula = formulaAt(text, i);
    if (formula) {
      if (plain) out.push(plain);
      plain = '';
      out.push(formula);
      i += formula.source.length;
      continue;
    }
    let length = 1;
    if (text[i] === '\\') length = 2; // an escaped character, such as \$
    if (text[i] === '`') {
      // A code span ends with as many backticks as it began with.
      const ticks = text.slice(i).match(/^`+/)![0];
      const span = text.slice(i).match(new RegExp(`^${ticks}[^\`](?:(?!\\n[ \\t]*\\n)[\\s\\S])*?(?<!\`)${ticks}(?!\`)`));
      length = (span?.[0] ?? ticks).length;
    }
    plain += text.slice(i, i + length);
    i += length;
  }
  if (plain) out.push(plain);
  return out;
}

/** The text in order: formulas, and what is between them. */
export function findFormulas(text: string): (string | Formula)[] {
  if (!/\$|\\[([]/.test(text)) return text ? [text] : [];
  const out: (string | Formula)[] = [];
  let lines: string[] = [];
  let inFence = false;
  const flush = () => {
    const part = lines.join('\n');
    lines = [];
    const found = inFence ? [part] : scan(part);
    // The line break between two parts belongs to the first of them.
    if (out.length) out.push('\n');
    out.push(...found);
  };
  for (const { line, fenced } of fencedLines(text)) {
    if (lines.length && fenced !== inFence) flush();
    inFence = fenced;
    lines.push(line);
  }
  flush();
  return out;
}
