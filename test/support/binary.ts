import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** An executable that runs a stand-in (`codex.ts`, `agy.ts`) with a state directory of its own. */
export function standIn(name: string): { command: string; remove(): void } {
  const state = mkdtempSync(join(tmpdir(), `relay-${name}-`));
  const command = join(state, name);
  writeFileSync(command, `#!/bin/sh\nexec '${process.execPath}' '${resolve(import.meta.dirname, `${name}.ts`)}' '${state}' "$@"\n`);
  chmodSync(command, 0o700);
  return { command, remove: () => rmSync(state, { recursive: true, force: true, maxRetries: 5 }) };
}
