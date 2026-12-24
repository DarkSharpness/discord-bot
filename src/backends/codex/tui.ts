// The window a person uses: the TUI on the agent's thread. Quitting it does not
// stop the agent, so it can be opened again.
//
//   node tui.ts <run directory> <codex command…>
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline/promises';
import { follow } from '../../host/journal.ts';
import { eventsFile } from '../../host/keeper.ts';

const [dir, binary, ...args] = process.argv.slice(2) as [string, string, ...string[]];
process.chdir(dir);
process.on('SIGINT', () => {}); // for the TUI

async function session(): Promise<string | undefined> {
  for await (const { record } of follow(eventsFile(dir), 0, new AbortController().signal)) {
    if (record.type === 'ready') return String(record.session);
    if (record.type === 'exited') return undefined;
  }
}

const thread = await session();
while (thread) {
  await once(spawn(binary, [...args, 'resume', thread], { stdio: 'inherit' }), 'exit');
  const input = createInterface({ input: process.stdin, output: process.stdout });
  await input.question('\nThe agent keeps running. Press Enter to open its terminal again. ');
  input.close();
}
