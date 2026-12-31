import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { convertFileLinks, convertTables, dedentFences, displayWidth, splitMessage } from '../src/format/markdown.ts';
import { renderReply } from '../src/format/render.ts';

test('short text is one message', () => {
  assert.deepEqual(splitMessage('hello\nworld'), ['hello\nworld']);
});

test('every chunk fits the limit', () => {
  const text = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(i % 50)}`).join('\n');
  const parts = splitMessage(text, 500);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(p.length <= 500, `chunk of ${p.length}`);
});

test('a code block split across messages is closed and reopened with its language', () => {
  const code = Array.from({ length: 120 }, (_, i) => `print(${i})`).join('\n');
  const parts = splitMessage(`Intro\n\n\`\`\`python\n${code}\n\`\`\`\nOutro`, 400);
  assert.ok(parts.length > 2);
  for (const p of parts) {
    const fences = p.split('\n').filter((l) => l.startsWith('```')).length;
    assert.equal(fences % 2, 0, `unbalanced fences in:\n${p}`);
  }
  assert.ok(parts[1]!.startsWith('```python'));
  assert.ok(parts.at(-1)!.endsWith('Outro'));
});

test('prefers breaking at a blank line', () => {
  const para = (c: string) => Array.from({ length: 8 }, () => c.repeat(40)).join('\n');
  const parts = splitMessage(`${para('a')}\n\n${para('b')}`, 500);
  assert.equal(parts.length, 2);
  assert.ok(parts[0]!.endsWith('a'));
  assert.ok(parts[1]!.startsWith('b'));
});

test('over-long single lines are hard-wrapped', () => {
  const parts = splitMessage('y'.repeat(5000), 1000);
  assert.ok(parts.every((p) => p.length <= 1000));
  assert.equal(parts.join('').length, 5000);
});

test('tables become aligned code blocks, CJK-aware', () => {
  const out = convertTables('Before\n\n| Name | 值 |\n|---|---:|\n| a | 中文 |\n| long name | 1 |\n\nAfter');
  assert.match(out, /^Before\n\n```\nName/);
  const rows = out.split('\n').filter((l) => l.includes('│'));
  const widths = rows.map((r) => displayWidth(r.slice(0, r.indexOf('│'))));
  assert.equal(new Set(widths).size, 1, 'first column aligned');
  assert.match(out, /After$/);
});

test('tables accept GFM short alignment separators and require matching column counts', () => {
  const short = '| A | B | C |\n|---|:-:|:-|\n| 1 | 2 | 3 |';
  assert.match(convertTables(short), /^```\nA │ B │ C/);
  const single = '| A | B |\n|-|-|\n| 1 | 2 |';
  assert.match(convertTables(single), /^```\nA │ B/);
  const mismatched = '| A | B |\n|---|\n| 1 | 2 |';
  assert.equal(convertTables(mismatched), mismatched);
});

test('tables inside code fences are left alone', () => {
  const text = '```\n| a | b |\n|---|---|\n| 1 | 2 |\n```';
  assert.equal(convertTables(text), text);
});

test('indented fenced code blocks are dedented to column 0 for Discord while keeping inner indentation', async () => {
  const input = [
    '2. **Rule page**',
    '   - Example:',
    '     ```markdown',
    '     # M77',
    '       nested line',
    '',
    '     | a | b |',
    '     |---|---|',
    '     | 1 | 2 |',
    '     ```',
    '   - After with `###` code.',
  ].join('\n');
  const expected = [
    '2. **Rule page**',
    '   - Example:',
    '```markdown',
    '# M77',
    '  nested line',
    '',
    '| a | b |',
    '|---|---|',
    '| 1 | 2 |',
    '```',
    '   - After with `###` code.',
  ].join('\n');
  assert.equal(dedentFences(input), expected);

  // Nested 4-backtick block keeps inner 3-backtick fences intact.
  const nested = '   ````md\n   ```ts\n     const x = 1;\n   ```\n   ````';
  assert.equal(dedentFences(nested), '````md\n```ts\n  const x = 1;\n```\n````');

  // Through renderReply: Discord message has column-0 fence and raw inner table, while reply.md keeps original text on overflow.
  const [rendered] = await renderReply(input, { cwd: '/', maxParts: 4, maxUploadBytes: 1000 });
  assert.equal(rendered!.content, expected);
});

test('fences on bullet lines, blockquotes, one-line inline triple-backticks, and unclosed indented fences do not corrupt following text', async () => {
  // 1. Opening fence on bullet line: closing fence must not be mistaken for an opener.
  const bulletFence = '- run:\n- ```sh\n  ls\n  ```\n- a\n  - nested b\n    - nested c\n';
  assert.equal(dedentFences(bulletFence), bulletFence);
  const [bulletOut] = await renderReply(bulletFence, { cwd: '/', maxParts: 4, maxUploadBytes: 1000 });
  assert.equal(bulletOut!.content, bulletFence.trimEnd());
  assert.match(convertTables('- ```sh\n  ls\n  ```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n'), /a │ b/);

  // 2. One-line triple-backtick inline code (backticks in info string) is not a fence opener.
  const oneLine = '- a\n  ```npm i```\n  - b\n    - c';
  assert.equal(dedentFences(oneLine), oneLine);
  assert.match(convertTables('```npm i```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n'), /a │ b/);
  assert.equal(
    dedentFences('```x``` is code\n- item\n  ```sh\n  ls\n  ```\n  - nested'),
    '```x``` is code\n- item\n```sh\nls\n```\n  - nested',
  );

  // 3. Blockquote code fence opens and closes cleanly, and leaving a blockquote closes an unclosed fence.
  const quoted = '> ```sh\n> ls\n> ```\n- a\n  - b';
  assert.equal(dedentFences(quoted), quoted);
  assert.match(convertTables('> ```sh\n> ls\n> ```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n'), /a │ b/);
  assert.match(convertTables('> ```sh\n> ls\n\n| a | b |\n|---|---|\n| 1 | 2 |\n'), /a │ b/);
  const splitQuoted = splitMessage('> ```sh\n' + '> echo 1234567890\n'.repeat(10) + '> ```', 100);
  assert.ok(splitQuoted.length >= 2);
  assert.ok(splitQuoted[0]!.endsWith('> ```'));
  assert.ok(splitQuoted[1]!.startsWith('> ```sh\n'));

  // 4. Unclosed indented fence is left untouched rather than stripping indentation from the rest of the reply.
  const unclosed = '- a\n  ```sh\n  ls\n- b\n  - c';
  assert.equal(dedentFences(unclosed), unclosed);
});

test('file links become inline code relative to cwd', () => {
  assert.equal(convertFileLinks('see [main.ts](file:///repo/src/main.ts#L3-L9)', '/repo'), 'see `src/main.ts:3-9`');
  assert.equal(convertFileLinks('[the entry](file:///x/y.ts)'), 'the entry (`/x/y.ts`)');
});

test('local image embeds are uploaded; missing files and URLs are left as text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-test-'));
  await writeFile(join(dir, 'plot.png'), 'png');
  await writeFile(join(dir, 'arch.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
  const [message] = await renderReply('Result:\n![arch](arch.svg)\n![loss curve](plot.png)\n![x](/nope.png)\n![web](https://e.com/a.png)', {
    cwd: dir,
    maxParts: 4,
    maxUploadBytes: 1000,
  });
  assert.deepEqual(message!.files.map((f) => f.name), ['arch.png', 'plot.png'], 'svg embeds are rasterized');
  assert.match(message!.content, /📎 loss curve/);
  assert.match(message!.content, /!\[x\]\(\/nope\.png\)/);
  assert.match(message!.content, /https:\/\/e\.com/);
});

test('very long replies collapse into a preview plus reply.md', async () => {
  const text = 'word '.repeat(5000);
  const messages = await renderReply(text, { cwd: '/', maxParts: 3, maxUploadBytes: 1000 });
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.files[0]!.name, 'reply.md');
  assert.ok(messages[0]!.content.length <= 2000);
});
