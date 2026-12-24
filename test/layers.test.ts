// The layers of docs/design.md, section 3: each uses only those below it, and
// no vendor is named outside backends/.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { it } from 'node:test';

const src = resolve(import.meta.dirname, '../src');
const files = (dir: string) => readdirSync(join(src, dir), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => join(src, dir, f));

const BELOW: Record<string, string[]> = {
  core: [],
  // The host layer knows what a run is, nothing else.
  host: ['core/backend.ts', 'core/errors.ts'],
  backends: ['core', 'host'],
  tools: ['core', 'host'],
};

for (const [layer, allowed] of Object.entries(BELOW)) {
  it(`${layer}/ uses only the layers below it`, () => {
    for (const file of files(layer)) {
      for (const [, target] of readFileSync(file, 'utf8').matchAll(/from '(\.[^']+)'/g)) {
        const path = relative(src, resolve(file, '..', target!));
        assert.ok([layer, ...allowed].some((a) => path === a || path.startsWith(`${a}/`)), `${relative(src, file)} uses ${path}`);
      }
    }
  });
}

for (const layer of ['core', 'host', 'tools']) {
  it(`${layer}/ names no vendor`, () => {
    for (const file of files(layer)) assert.doesNotMatch(readFileSync(file, 'utf8'), /claude|codex|\bagy\b|antigravity|gemini/i, relative(src, file));
  });
}
