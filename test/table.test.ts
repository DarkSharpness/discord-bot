import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { convertTables, displayWidth } from '../src/format/markdown.ts';
import { drawTable, hasFont, measure, Unreadable } from '../src/format/picture.ts';
import { renderReply } from '../src/format/render.ts';
import { layOut, lineWidth, pieces, wrap, type Line } from '../src/format/table.ts';

const textOf = (line: Line) => line.map((p) => p.chars.join('') + ' '.repeat(p.gap)).join('').trimEnd();
const wrapped = (text: string, width: number) => wrap(pieces(text, displayWidth), width, displayWidth).map(textOf);
const laidOut = (rows: string[][], ...rooms: number[]) => {
  const layout = layOut(rows.map((row) => row.map((cell) => pieces(cell, displayWidth))), rooms, displayWidth);
  return layout && { columns: layout.columns, cells: layout.cells.map((row) => row.map((lines) => lines.map(textOf))) };
};

test('lines break at spaces, in paths after a slash, and between CJK characters', () => {
  assert.deepEqual(wrapped('the quick brown fox', 10), ['the quick', 'brown fox']);
  assert.deepEqual(wrapped('src/backends/codex/protocol.ts', 14), ['src/backends/', 'codex/', 'protocol.ts']);
  assert.deepEqual(wrapped('https://example.com/a', 12), ['https://', 'example.com/', 'a']);
  assert.deepEqual(wrapped('正在跑测试', 6), ['正在跑', '测试']);
  assert.deepEqual(wrapped('共有384个测试', 7), ['共有384', '个测试']);
  assert.deepEqual(wrapped('', 5), ['']);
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
  assert.deepEqual(laidOut(rows, 60)!.columns, [11, 48]);
  const narrow = laidOut(rows, 40)!;
  assert.deepEqual(narrow.cells[1], [['a b c d e f'], ['one two three four five six', 'seven eight nine ten']]);
  // No wider than its longest line.
  assert.deepEqual(narrow.columns, [11, 27]);
});

test('a wider image is used only to keep words whole, and there is an end to columns', () => {
  const word = 'w'.repeat(24);
  assert.deepEqual(laidOut([['a', word]], 20, 30, 40)!.columns, [1, 24]);
  assert.equal(laidOut([['a a a a a a a a a a a', 'b']], 15, 40)!.columns.reduce((a, b) => a + b) <= 15, true);
  assert.deepEqual(laidOut([['a', word]], 10, 20)!.cells[0]![1], ['w'.repeat(19), 'w'.repeat(5)]);
  assert.equal(laidOut([Array(5).fill('0123456789')], 40), undefined);
});

// ---- in a reply ----------------------------------------------------------------------

const wide = `| Name | Text |\n|---|---|\n| a | ${'long '.repeat(12)}|`;
const small = '| a | b |\n|---|---|\n| 1 | 2 |';
const options = { cwd: '/', maxParts: 4, maxUploadBytes: 1e6 };
const picture = async (rows: string[][]) => ({ attachment: Buffer.from(rows[0]![0]!), name: 'table.png' });

test('a wide table is a picture at its place; a small one stays a block', async () => {
  const text = `Before\n\n${small}\n\n${wide}\n\nBetween\n${wide}\n\n${wide.replace('Name', 'Next')}\nAfter`;
  const parts = await renderReply(text, { ...options, header: '-# from', picture });
  assert.deepEqual(parts.map((p) => [p.content, p.files.map((f) => String(f.attachment)), p.source !== undefined]), [
    [`-# from\nBefore\n\n${convertTables(small)}`, ['Name'], true],
    ['Between', ['Name'], true],
    ['', ['Next'], true],
    ['After', [], false],
  ]);
  assert.equal(parts[0]!.source, wide);
});

test('without pictures, or if one cannot be made, tables are blocks', async () => {
  const text = `Before\n${wide}\nAfter`;
  const plain = await renderReply(text, options);
  assert.deepEqual(plain, [{ content: `Before\n${convertTables(wide)}\nAfter`, files: [] }]);
  assert.deepEqual(await renderReply(text, { ...options, picture: async () => undefined }), plain);
  assert.deepEqual(await renderReply(`\`\`\`\n${wide}\n\`\`\``, { ...options, picture }), [{ content: `\`\`\`\n${wide}\n\`\`\``, files: [] }]);
});

test('a reply with too much text is a preview and a file, tables included', async () => {
  const parts = await renderReply(`${'word '.repeat(2000)}\n${wide}`, { ...options, picture });
  assert.equal(parts.length, 1);
  assert.ok(String(parts[0]!.files[0]!.attachment).endsWith(wide));
});

test('drawn: measured widths, escaped text, limits', { skip: !(await hasFont()) }, async () => {
  const width = await measure(['a中→α💤']);
  assert.deepEqual(['a', '中', '→', '💤'].map((c) => Math.round(width(c) * 10) / 10), [1, 2, 2, 2]);
  assert.ok(width('α') > 1.05); // another font
  assert.ok(lineWidth(pieces('→→', width)) > 3.9);
  const png = await sharp(await drawTable([['<b>&"', 'x\u0000\u0008'], ['</text><image href="file:///etc/passwd"/>', '✅ ok'], ['only one']])).metadata();
  assert.equal(png.format, 'png');
  assert.ok(png.width! <= 1500 && png.height! > 150);
  await assert.rejects(drawTable([Array(20).fill('0123456789')]), Unreadable);
  await assert.rejects(drawTable(Array.from({ length: 200 }, () => ['a', 'b'])), Unreadable);
});
