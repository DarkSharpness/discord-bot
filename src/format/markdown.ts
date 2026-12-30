// Markdown → Discord. Discord renders most Markdown, but not pipe tables or
// file:// links, and caps messages at 2000 characters.

const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;

interface Fence {
  marker: string;
  open: string;
}

/**
 * Workaround for a Discord client deficiency: Discord's Markdown parser does not
 * recognise fenced code blocks with leading spaces (e.g. nested inside list
 * items). It merges the opening fence inline with the preceding list text and
 * then pairs a trailing backtick of the closing fence with the next inline code
 * span, inverting backticks for the rest of the message.
 *
 * Move indented fences to column 0 and strip up to the opening fence's indent
 * from lines inside the block (preserving relative indentation). Safe to revert
 * if Discord ever fixes indented fenced code blocks.
 */
export function dedentFences(text: string): string {
  const out: string[] = [];
  let fence: { marker: string; indent: number } | null = null;
  for (const line of text.split('\n')) {
    const m = line.match(/^([ \t]*)(`{3,}|~{3,})(.*)$/);
    if (m && !fence) {
      fence = { marker: m[2]!, indent: m[1]!.length };
      out.push(m[2]! + m[3]!);
    } else if (m && fence && m[2]![0] === fence.marker[0] && m[2]!.length >= fence.marker.length && !m[3]!.trim()) {
      fence = null;
      out.push(m[2]!);
    } else if (fence?.indent) {
      let i = 0;
      while (i < fence.indent && (line[i] === ' ' || line[i] === '\t')) i++;
      out.push(line.slice(i));
    } else {
      out.push(line);
    }
  }
  return out.join('\n');
}

/** Walk lines, reporting whether each one is inside a fenced code block. */
export function* fencedLines(text: string): Generator<{ line: string; fenced: boolean }> {
  let fence: Fence | null = null;
  for (const line of text.split('\n')) {
    const m = line.match(FENCE);
    if (m && !fence) {
      fence = { marker: m[1]!, open: line.trim() };
      yield { line, fenced: true };
    } else if (m && fence && m[1]![0] === fence.marker[0] && m[1]!.length >= fence.marker.length && !m[2]!.trim()) {
      fence = null;
      yield { line, fenced: true };
    } else {
      yield { line, fenced: fence !== null };
    }
  }
}

/** Terminal display width (CJK and emoji count as two columns). */
export function displayWidth(s: string): number {
  let width = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (/\p{Mark}|[​-‏️]/u.test(ch)) continue;
    const wide =
      /\p{Extended_Pictographic}/u.test(ch) ||
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x3fffd);
    width += wide ? 2 : 1;
  }
  return width;
}

/** Split a pipe-table row into cells; null if the line is not a row. */
export function tableCells(line: string): string[] | null {
  const s = line.trim();
  if (!s.includes('|')) return null;
  const cells: string[] = [];
  let cell = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '\\' && s[i + 1] === '|') {
      cell += '|';
      i++;
    } else if (ch === '`') {
      inCode = !inCode;
      cell += ch;
    } else if (ch === '|' && !inCode) {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += ch;
    }
  }
  cells.push(cell.trim());
  if (s.startsWith('|')) cells.shift();
  if (s.endsWith('|') && !s.endsWith('\\|')) cells.pop();
  return cells;
}

const isSeparator = (cells: string[] | null, columns: number) =>
  !!cells?.length && cells.length === columns && cells.every((c) => /^:?-+:?$/.test(c));
/** A cell without its Markdown. */
export const plainCell = (s: string) => s.replace(/\*\*|__|`/g, '').replace(/<br\s*\/?>/gi, ' ');

/** A table as an aligned monospace block. */
export const tableBlock = (rows: string[][]): string => renderTable(rows).join('\n');

function renderTable(rows: string[][]): string[] {
  const columns = Math.max(...rows.map((r) => r.length));
  const cells = rows.map((r) => Array.from({ length: columns }, (_, i) => plainCell(r[i] ?? '')));
  const widths = Array.from({ length: columns }, (_, i) => Math.max(...cells.map((r) => displayWidth(r[i]!))));
  const line = (r: string[]) => r.map((c, i) => c + ' '.repeat(widths[i]! - displayWidth(c))).join(' │ ').trimEnd();
  const rule = widths.map((w) => '─'.repeat(w)).join('─┼─');
  const [head, ...body] = cells;
  return ['```', line(head!), rule, ...body.map(line), '```'];
}

/** Columns that a table needs as a monospace block. */
export const tableWidth = (rows: string[][]): number => Math.max(...renderTable(rows).map(displayWidth));

/** A pipe table outside code fences, or a line of anything else. `source` is what the author wrote. */
export type Block = { source: string; rows?: string[][]; aligned?: (Align | undefined)[] };

export type Align = 'left' | 'center' | 'right';
const alignOf = (rule: string): Align | undefined =>
  rule.endsWith(':') ? (rule.startsWith(':') ? 'center' : 'right') : rule.startsWith(':') ? 'left' : undefined;

export function blocks(text: string): Block[] {
  const lines = [...fencedLines(text)];
  const out: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    const { line, fenced } = lines[i]!;
    const header = fenced ? null : tableCells(line);
    const rules = tableCells(lines[i + 1]?.line ?? '');
    if (!header || !isSeparator(rules, header.length)) {
      out.push({ source: line });
      continue;
    }
    const rows = [header];
    let j = i + 2;
    for (; j < lines.length && !lines[j]!.fenced; j++) {
      const row = tableCells(lines[j]!.line);
      if (!row || !lines[j]!.line.trim()) break;
      rows.push(row);
    }
    out.push({ source: lines.slice(i, j).map((l) => l.line).join('\n'), rows, aligned: rules!.map(alignOf) });
    i = j - 1;
  }
  return out;
}

/** Replace pipe tables outside code fences with aligned monospace blocks. */
export const convertTables = (text: string): string =>
  blocks(text).map(({ source, rows }) => (rows ? tableBlock(rows) : source)).join('\n');

/** Malformed escapes in model output must stay literal, never trigger an upload. */
export function decodeLocalPath(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** `[label](file:///abs/path#L3-L9)` → label (`path:3-9`); Discord cannot open file links. */
export function convertFileLinks(text: string, cwd = ''): string {
  const base = cwd.replace(/\/+$/, '');
  return [...fencedLines(text)]
    .map(({ line, fenced }) =>
      fenced
        ? line
        : line.replace(/\[([^\]\n]*)\]\(file:\/\/([^)\s]+)\)/g, (original: string, label: string, url: string) => {
            const [raw = '', frag = ''] = url.split('#');
            let path = decodeLocalPath(raw);
            if (path === null) return original;
            if (base && path.startsWith(base + '/')) path = path.slice(base.length + 1);
            const lines = frag.match(/^L(\d+)(?:-L?(\d+))?$/);
            const loc = '`' + path + (lines ? `:${lines[1]}${lines[2] ? '-' + lines[2] : ''}` : '') + '`';
            const name = label.replace(/`/g, '').trim();
            return !name || path.endsWith(name) ? loc : `${label} (${loc})`;
          }),
    )
    .join('\n');
}

/** Hard-split one over-long line, preferring spaces. */
function wrapLine(line: string, limit: number): string[] {
  const out: string[] = [];
  let rest = line;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf(' ', limit);
    if (cut < limit / 2) cut = limit;
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1] ?? '')) cut--;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^ /, '');
  }
  out.push(rest);
  return out;
}

/**
 * Split text into Discord-sized messages. Breaks prefer blank lines; a code
 * block cut in two is closed and reopened (with its language) on each side.
 */
export function splitMessage(text: string, limit = 1900): string[] {
  const out: string[] = [];
  let lines: string[] = [];
  let size = 0;
  let fence: Fence | null = null;
  // Fence state at the start of each buffered line, to back off to a paragraph break.
  let fenceAt: (Fence | null)[] = [];

  const flush = (keep: number) => {
    const head = lines.slice(0, keep);
    const tail = lines.slice(keep);
    const tailFence = keep < lines.length ? fenceAt[keep]! : fence;
    const chunk = head.join('\n') + (tailFence ? '\n' + tailFence.marker : '');
    if (chunk.trim()) out.push(chunk.replace(/^\n+|\s+$/g, ''));
    lines = tailFence ? [tailFence.open, ...tail] : tail;
    fenceAt = tailFence ? [null, ...fenceAt.slice(keep)] : fenceAt.slice(keep);
    size = lines.reduce((n, l) => n + l.length + 1, 0);
  };

  for (const raw of text.split('\n')) {
    for (const line of wrapLine(raw, limit - 40)) {
      const reserve = (fence ? fence.marker.length + 1 : 0) + 1;
      if (lines.length && size + line.length + reserve > limit) {
        // Back off to the last blank line outside a fence, if it keeps the chunk reasonably full.
        let keep = lines.length;
        for (let i = lines.length - 1; i > lines.length / 2; i--) {
          if (!lines[i]!.trim() && !fenceAt[i]) {
            keep = i;
            break;
          }
        }
        flush(keep);
      }
      fenceAt.push(fence);
      lines.push(line);
      size += line.length + 1;
      const m = line.match(FENCE);
      if (m && !fence) fence = { marker: m[1]!, open: line.trim() };
      else if (m && fence && m[1]![0] === fence.marker[0] && m[1]!.length >= fence.marker.length && !m[2]!.trim()) fence = null;
    }
  }
  if (lines.length) {
    const chunk = lines.join('\n') + (fence ? '\n' + fence.marker : '');
    if (chunk.trim()) out.push(chunk.replace(/^\n+|\s+$/g, ''));
  }
  return out;
}
