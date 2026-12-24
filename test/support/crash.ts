import { readdirSync, readFileSync } from 'node:fs';
import type { Agent } from '../../src/core/agent.ts';
import { keeperOf } from '../../src/host/run.ts';

/** SIGKILL the CLI under the agent's keeper, not the keeper itself. */
export async function killCli(agent: Agent): Promise<void> {
  const keeper = await keeperOf(agent.ref!);
  for (const pid of readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
    try {
      const parent = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]!.split(' ')[1];
      if (Number(parent) === keeper) process.kill(Number(pid), 'SIGKILL');
    } catch {
      // gone
    }
  }
}
