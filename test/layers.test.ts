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

// The files of the old relay code, which step 7 deletes, are left out.
const OLD = ['bot.ts', 'room.ts', 'panels.ts', 'move.ts', 'help.ts', 'commands.ts'];

it('discord/ names no vendor and uses backends only through the interface', () => {
  const own = files('discord').filter((file) => !OLD.includes(relative(join(src, 'discord'), file)));
  for (const file of own) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /claude|codex|\bagy\b|antigravity|gemini/i, relative(src, file));
    assert.doesNotMatch(text, /from '[./]*(backends|agents|mcp|hooks)\/|agent-session|\/room\.ts|\/bot\.ts/, relative(src, file));
  }
});

for (const layer of ['core', 'host', 'tools']) {
  it(`${layer}/ names no vendor`, () => {
    for (const file of files(layer)) assert.doesNotMatch(readFileSync(file, 'utf8'), /claude|codex|\bagy\b|antigravity|gemini/i, relative(src, file));
  });
}
