import assert from 'node:assert/strict';
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { completePath, viewPath, withinRoots } from '../src/discord/files.ts';

const root = await mkdtemp(join(tmpdir(), 'relay-files-'));
const work = join(root, 'work');
const secret = join(root, 'secret');
await mkdir(join(work, 'docs'), { recursive: true });
await mkdir(secret);
await writeFile(join(secret, 'token'), 'TOKEN');
await writeFile(join(work, 'plot.png'), 'png-bytes');
await writeFile(join(work, 'chart.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><text y="15">图</text></svg>');
await writeFile(join(work, 'main.py'), 'print("hi")\n');
await writeFile(join(work, 'big.log'), 'line\n'.repeat(2000));
await writeFile(join(work, 'blob.bin'), Buffer.from([1, 0, 2, 3]));
await writeFile(join(work, 'docs', 'README.md'), '# Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n![plot](../plot.png)\n![leak](../../secret/token)\n');
await symlink(secret, join(work, 'escape'));

const roots = [work];
const denied = [secret];
const allowed = (p: string) => withinRoots(p, roots, denied);
const opts = { maxUploadBytes: 1_000_000, maxParts: 4, base: work, allowed };

test('permission check follows symlinks and honours denied dirs', async () => {
  assert.equal(await withinRoots(join(work, 'main.py'), roots, denied), true);
  assert.equal(await withinRoots(join(secret, 'token'), roots, denied), false);
  assert.equal(await withinRoots(join(secret, 'token'), [root], denied), false, 'denied wins over an allowed parent');
  assert.equal(await withinRoots(work + '-other', roots, denied), false, 'prefix of a sibling is not inside');
});

test('directory listing: folders first, sizes shown', async () => {
  const [m] = await viewPath(work, opts);
  assert.match(m!.content, /📁/);
  assert.ok(m!.content.indexOf('docs/') < m!.content.indexOf('main.py'));
  assert.match(m!.content, /chart\.svg/);
  assert.match(m!.content, /main\.py {2}12 B/);
});

test('image is attached', async () => {
  const [m] = await viewPath(join(work, 'plot.png'), opts);
  assert.equal(m!.files[0]!.name, 'plot.png');
});

test('svg is previewed as png, with the original attached', async () => {
  const [m] = await viewPath(join(work, 'chart.svg'), opts);
  assert.deepEqual(m!.files.map((f) => f.name), ['chart.png', 'chart.svg']);
  const png = m!.files[0]!.attachment as Buffer;
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
});

test('short code is shown inline with its language', async () => {
  const [m] = await viewPath(join(work, 'main.py'), opts);
  assert.match(m!.content, /```py\nprint\("hi"\)/);
  assert.equal(m!.files.length, 0);
});

test('long text shows a preview and attaches the file', async () => {
  const [m] = await viewPath(join(work, 'big.log'), opts);
  assert.ok(m!.content.length <= 2000);
  assert.match(m!.content, /2001 lines/);
  assert.equal(m!.files[0]!.name, 'big.log');
});

test('binary files are attached', async () => {
  const [m] = await viewPath(join(work, 'blob.bin'), opts);
  assert.equal(m!.files[0]!.name, 'blob.bin');
});

test('markdown is rendered; embeds resolve next to it but never outside the roots', async () => {
  const messages = await viewPath(join(work, 'docs', 'README.md'), opts);
  const all = messages.map((m) => m.content).join('\n');
  assert.match(all, /^📄 `docs\/README\.md`/);
  assert.match(all, /```\na │ b/, 'table converted');
  const files = messages.flatMap((m) => m.files.map((f) => f.name));
  assert.deepEqual(files, ['plot.png']);
  assert.match(all, /!\[leak\]/, 'the denied embed stays as text');
});

test('path completion', async () => {
  assert.deepEqual(await completePath('do', work), [join(work, 'docs') + '/']);
  assert.ok((await completePath('', work)).includes(join(work, 'main.py')));
  assert.deepEqual(await completePath('docs/', work), [join(work, 'docs', 'README.md')]);
});
