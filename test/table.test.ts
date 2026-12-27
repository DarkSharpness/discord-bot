import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { convertTables, displayWidth } from '../src/format/markdown.ts';
import { illustrate, type IllustrateOptions } from '../src/format/illustrate.ts';
import { drawTable, hasFont, measure, Unreadable } from '../src/format/picture.ts';
import { renderReply, type OutMessage } from '../src/format/render.ts';
import { glyphsOf, layOut, pieces, wrap, type Line } from '../src/format/table.ts';
import { typeset } from '../src/format/typeset.ts';

const textOf = (line: Line) => line.map((p) => p.glyphs.map((g) => g.char).join('') + ' '.repeat(p.gap)).join('').trimEnd();
const wrapped = (text: string, width: number) => wrap(pieces(glyphsOf(text), displayWidth), width, displayWidth).map(textOf);
const laidOut = (rows: string[][], rooms: number[], shrinks?: (width: number, height: number) => number) => {
  const layout = layOut(rows.map((row) => row.map((cell) => pieces(glyphsOf(cell), displayWidth))), { rooms, measure: displayWidth, shrinks });
  return layout && { columns: layout.columns, cells: layout.cells.map((row) => row.map((lines) => lines.map(textOf))) };
};

test('lines break at spaces, in paths after a slash, and between CJK characters', () => {
  assert.deepEqual(wrapped('the quick brown fox', 10), ['the quick', 'brown fox']);
  assert.deepEqual(wrapped('src/backends/codex/protocol.ts', 14), ['src/backends/', 'codex/', 'protocol.ts']);
  assert.deepEqual(wrapped('https://example.com/a', 12), ['https://', 'example.com/', 'a']);
  assert.deepEqual(wrapped('正在跑测试', 6), ['正在跑', '测试']);
  assert.deepEqual(wrapped('共有384个测试', 7), ['共有384', '个测试']);
  assert.deepEqual(wrapped('', 5), ['']);
  assert.deepEqual(wrapped('one\ntwo three', 20), ['one', 'two three']);
});

test('a leading slash stays with its word', () => {
  assert.deepEqual(wrapped('只有 /compact 可用', 9), ['只有', '/compact', '可用']);
  assert.deepEqual(wrapped('用/compact', 8), ['用', '/compact']);
  assert.deepEqual(wrapped('/root/project', 7), ['/root/', 'project']);
});

test('closing punctuation never begins a line, and opening punctuation never ends one', () => {
  assert.deepEqual(wrapped('一二三，四五', 6), ['一二', '三，四', '五']);
  assert.deepEqual(wrapped('一二「三」四', 6), ['一二', '「三」', '四']);
  assert.deepEqual(wrapped('ab (cd) ef', 4), ['ab', '(cd)', 'ef']);
  assert.deepEqual(wrapped('abcdef.', 6), ['abcde', 'f.']);
});

test('a word that is wider than the line is cut, and nothing is lost', () => {
  const word = `${'x'.repeat(20)}é中`;
  const lines = wrapped(`a ${word} b`, 8);
  assert.ok(lines.every((line) => displayWidth(line) <= 8));
  assert.equal(lines.join('').replaceAll(' ', ''), `a${word}b`);
});

test('width is taken where it costs the fewest lines; short cells are not broken', () => {
  const rows = [['Name', 'Says'], ['a b c d e f', 'one two three four five six seven eight nine ten']];
  assert.deepEqual(laidOut(rows, [60])!.columns, [11, 48]);
  const narrow = laidOut(rows, [40])!;
  assert.deepEqual(narrow.cells[1], [['a b c d e f'], ['one two three four five six', 'seven eight nine ten']]);
  // No wider than its longest line.
  assert.deepEqual(narrow.columns, [11, 27]);
});

test('of several widths, the one is used in which the text is shown largest', () => {
  const rows = [['x', 'one two three four five six seven eight nine ten']];
  const columns = (shrinks?: (width: number, height: number) => number) => laidOut(rows, [26, 40, 60], shrinks)!.columns;
  assert.deepEqual(columns(), [1, 24]); // all are good enough
  assert.deepEqual(columns((_, height) => height), [1, 48]);
  assert.deepEqual(columns((width, height) => Math.max(width / 28, height)), [1, 48]);
  assert.deepEqual(columns((width, height) => Math.max(width / 25, height / 2)), [1, 24]);
});

test('a wider image is used to keep words whole, and there is an end to columns', () => {
  const word = 'w'.repeat(24);
  assert.deepEqual(laidOut([['a', word]], [20, 30, 40])!.columns, [1, 24]);
  assert.deepEqual(laidOut([['a', word]], [10, 20])!.cells[0]![1], ['w'.repeat(19), 'w'.repeat(5)]);
  assert.equal(laidOut([Array(5).fill('0123456789')], [40]), undefined);
});

// ---- in a reply ----------------------------------------------------------------------

const wide = `| Name | Text |\n|---|---|\n| a | ${'long '.repeat(12)}|`;
const small = '| a | b |\n|---|---|\n| 1 | 2 |';
const options = { cwd: '/', maxParts: 4, maxUploadBytes: 1e6 };
const drawn = { skip: !(await hasFont()) };
const logged: string[] = [];
const pictures = (o: Partial<IllustrateOptions> = {}) => ({ ...options, illustrate: (text: string) => illustrate(text, { maxBytes: 1e6, log: (message) => logged.push(message), ...o }) });
const outline = (messages: OutMessage[]) => messages.map((m) => [m.content, ...m.files.map((f) => f.name)]);

test('a wide table is a picture at its place; a small one stays a block', drawn, async () => {
  const text = `Before\n\n${small}\n\n${wide}\n\nBetween\n${wide}\n\n${wide}\nAfter`;
  const parts = await renderReply(text, { ...pictures(), header: '-# from' });
  assert.deepEqual(outline(parts), [[`-# from\nBefore\n\n${convertTables(small)}`, 'table.png'], ['Between', 'table.png'], ['', 'table.png'], ['After']]);
  assert.deepEqual(parts[0]!.picture!.source, { name: 'table.md', text: wide });
  assert.equal(parts[0]!.picture!.plain, convertTables(wide));

  // Short GFM alignment cells like `:-:` must also be recognised and drawn as wide tables.
  const shortSep = `| Source | Items | A | B |\n|---|---|:-:|:-:|\n| local | ${'item, '.repeat(12)} | ✅ | ❌ |`;
  assert.deepEqual(outline(await renderReply(shortSep, pictures())), [['', 'table.png']]);
});

test('without pictures, or if there is no room for one, tables are blocks', async () => {
  const text = `Before\n${wide}\nAfter`;
  const plain = [{ content: `Before\n${convertTables(wide)}\nAfter`, files: [] }];
  assert.deepEqual(await renderReply(text, options), plain);
  assert.deepEqual(await renderReply(text, pictures({ maxBytes: 10 })), plain);
  assert.deepEqual(outline(await renderReply(`\`\`\`\n${wide}\n\`\`\``, pictures())), [[`\`\`\`\n${wide}\n\`\`\``]]);
});

test('a reply with too much text is a preview and a file, tables included', async () => {
  const parts = await renderReply(`${'word '.repeat(2000)}\n${wide}`, pictures());
  assert.equal(parts.length, 1);
  assert.ok(String(parts[0]!.files[0]!.attachment).endsWith(wide));
});

test('drawn: measured widths, escaped text, pages, limits', drawn, async () => {
  const width = await measure([...glyphsOf('iw中→💤'), ...glyphsOf('i', 'bold'), ...glyphsOf('iw', 'code')]);
  assert.deepEqual(['中', '→', '💤'].map((c) => Math.round(width(c, 'plain') * 10) / 10), [2, 2, 2]);
  assert.ok(width('i', 'plain') < width('i', 'bold') && width('i', 'plain') * 2 < width('w', 'plain'));
  assert.ok(Math.abs(width('i', 'code') - width('w', 'code')) < 0.02);
  const cells = (rows: string[][]) => rows.map((row) => row.map((cell) => [cell]));
  const [png, ...more] = await drawTable(cells([['<b>&"', 'x\u0000\u0008\uE000'], ['</text><image href="file:///etc/passwd"/>', '✅ ok'], ['only one']]));
  const { format, width: w, height: h } = await sharp(png).metadata();
  assert.deepEqual([format, w! <= 2400, h! > 150, more.length], ['png', true, true, 0]);
  const rows = (n: number) => cells(Array.from({ length: n }, (_, i) => [`${i}`, 'b']));
  assert.equal((await drawTable(rows(100))).length, 3);
  await assert.rejects(drawTable(rows(400)), Unreadable);
  await assert.rejects(drawTable(cells([Array(20).fill('0123456789')])), Unreadable);
  await assert.rejects(drawTable(cells([['a'], ['word '.repeat(2000)]])), Unreadable);
});

test('drawn: code, bold parts, line breaks and the side that a column is aligned to', drawn, async () => {
  const draw = async (cell: string, rule = '---') => {
    const [message] = await renderReply(`| ${'Head '.repeat(12)} |\n|${rule}|\n| ${cell} |`, pictures());
    const { data, info } = await sharp(message!.files[0]!.attachment as Buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    /** First and last column with a bright pixel, below the head. */
    let [from, to] = [info.width, 0];
    for (let y = 90; y < info.height; y++) {
      for (let x = 4; x < info.width - 4; x++) if (data[(y * info.width + x) * 3]! > 150) [from, to] = [Math.min(from, x), Math.max(to, x)];
    }
    return { from, to, width: info.width, height: info.height };
  };
  const plain = await draw('word');
  assert.ok(plain.from < 40);
  const right = await draw('word', '--:');
  assert.ok(right.width - right.to < 40);
  const middle = await draw('word', ':-:');
  assert.ok(Math.abs(middle.from + middle.to - middle.width) < 8);
  assert.ok((await draw('word<br>word')).height > plain.height + 40);
  assert.ok((await draw('**word**')).to > plain.to);
  assert.ok((await draw('`word`')).from > plain.from + 5);
  // No marks of bold text.
  assert.ok((await draw('a__word__b')).to > (await draw('awordb')).to + 40);
  assert.ok((await draw('2 ** word')).to > (await draw('2 word')).to + 15);
});

// ---- formulas ------------------------------------------------------------------------

test('formulas in a line become Unicode, or code if that cannot say everything', async () => {
  const text = 'With $x_i^2 \\le \\alpha$, \\(\\frac{a}{b}\\) and $\\nonsense$; $5 or `$y$`, $a*b*c$.';
  assert.deepEqual(outline(await renderReply(text, pictures())), [['With xᵢ² ≤ α, `\\frac{a}{b}` and $\\nonsense$; $5 or `$y$`, a ∗ b ∗ c.']]);
});

test('display formulas are images, neighbours in one; what cannot be drawn stays as it is', async () => {
  const parts = await renderReply('First\n$$\nE = mc^2\n$$\n\n\\[x_i\\]\nthen $$y$$ after\n$$\\nonsense$$', pictures());
  assert.deepEqual(outline(parts), [['First', 'formula.png'], ['then', 'formula.png'], ['after\n$$\\nonsense$$']]);
  // Discord's desktop client knows formulas in a file only between dollars.
  assert.deepEqual(parts[0]!.picture!.source, { name: 'formula.md', text: '$$E = mc^2$$\n\n$$x_i$$' });
  const wide = Array.from({ length: 60 }, (_, i) => `x_{${i}}`).join('+');
  assert.deepEqual(outline(await renderReply(`a\n$$${wide}$$\nb`, pictures())), [[`a\n\n\`\`\`latex\n$$${wide}$$\n\`\`\`\n\nb`]]);
});

test('a table with a formula that needs drawing is an image, however small', drawn, async () => {
  const table = (cell: string) => `| a | b |\n|---|---|\n| ${cell} | $ |`;
  assert.deepEqual(outline(await renderReply(table('$x_i$'), pictures())), [[convertTables(table('xᵢ'))]]);
  const [message] = await renderReply(table('$\\frac{1}{2}$'), pictures());
  assert.deepEqual(outline([message!]), [['', 'table.png']]);
  assert.match(message!.picture!.plain, /\$\\frac\{1\}\{2\}\$/);
  const [other] = await renderReply(table('\\( \\frac{1}{2} \\) and \\(\\nonsense\\)'), pictures());
  assert.equal(other!.picture!.source.text, table('$\\frac{1}{2}$ and \\(\\nonsense\\)'));
});

test('if the typesetter fails, formulas stay as they are', async () => {
  const text = 'a $x_i$\n$$y$$\nb';
  assert.deepEqual(outline(await renderReply(text, pictures({ typeset: async () => { throw new Error('too slow'); } }))), [[text]]);
  assert.match(logged.join(), /not typeset: too slow/);
});

test('the typesetter allows no macros, links or files', async () => {
  const bad = ['\\def\\a{\\a\\a}\\a', '\\href{file:///etc/passwd}{x}', '\\require{html}', '\\input{x}', '\\newcommand{\\a}{b}', '\\frac{1}{'];
  const results = await typeset([...bad, 'x<y \\text{<image href="x"/>}'].map((tex) => ({ tex, display: true, source: tex })));
  assert.deepEqual(results.slice(0, -1), bad.map(() => null));
  assert.doesNotMatch(results.at(-1)?.shapes ?? '', /<image/);
});

test('what has a plain form', async () => {
  const cases = Object.entries({
    'x_{i+1}': 'xᵢ₊₁', 'n\\log n': 'n log n', 'O(n^2)': 'O(n²)', "f'(x)": 'f′(x)', '10^{-6}': '10⁻⁶', '90^\\circ': '90°', 'x \\in \\mathbb{R}^n': 'x ∈ ℝⁿ',
    '\\mathcal{L}(\\theta)': 'ℒ(θ)', '\\sum_{i=1}^n x_i': '∑ᵢ₌₁ⁿ xᵢ', 'a=-1': 'a = −1', '\\text{if } a': 'if a', '\\sqrt2': '√2', '(a+b)^2': '(a + b)²',
    '{ab}^2': undefined, 'x^{2^n}': undefined, 'x_y': undefined, '\\hat x': undefined, '\\sqrt{x+1}': undefined, '\\frac12': undefined, 'a \\\\ b': undefined,
  });
  const results = await typeset(cases.map(([tex]) => ({ tex, display: false, source: tex })));
  assert.deepEqual(cases.map(([tex], i) => [tex, results[i]?.plain]), cases);
});
