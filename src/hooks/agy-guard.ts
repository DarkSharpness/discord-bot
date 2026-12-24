// PreToolUse hook on agy's native send_message, for agents of the old relay. The
// decision itself moved; own subagents are listed in <RELAY_STATE>/children.json.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { decideAgy, type AgyGuardDirectory, type AgyGuardInput } from '../backends/agy/guard.ts';

export { decideAgy } from '../backends/agy/guard.ts';

function readChildren(stateDir: string | undefined): Set<string> {
  if (!stateDir) return new Set();
  try {
    const arr = JSON.parse(readFileSync(join(stateDir, 'children.json'), 'utf8'));
    return new Set(Array.isArray(arr) ? arr.map(String) : []);
  } catch {
    return new Set();
  }
}

if (import.meta.main) {
  let reason: string | null;
  try {
    const input = JSON.parse(await text(process.stdin)) as AgyGuardInput;
    let directory: AgyGuardDirectory | null = null;
    try {
      const dirFile = process.argv[2] || process.env.RELAY_DIRECTORY || '';
      if (dirFile) directory = JSON.parse(readFileSync(dirFile, 'utf8'));
    } catch {
      directory = null;
    }
    reason = decideAgy(input, directory, readChildren(process.env.RELAY_STATE));
  } catch (error) {
    reason = `The relay could not check this message (${(error as Error).message}); it was not sent.`;
  }
  if (reason) {
    process.stdout.write(`${JSON.stringify({ decision: 'deny', reason })}\n`);
  }
}
