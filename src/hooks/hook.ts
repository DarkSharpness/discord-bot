// Hook entry point run by the agent CLI: append the payload (stdin) as one
// JSON line to the event log given as argv[2]. The relay tails that file, so
// events survive a relay restart. Never fail the agent's hook.
import { appendFileSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { agyInjection, recordAgyChild } from './inject.ts';

const file = process.argv[2];
try {
  const body = (await text(process.stdin)).trim();
  if (file && body) {
    const event = { ...JSON.parse(body), relay_received_at: Date.now() };
    appendFileSync(file, JSON.stringify(event) + '\n', { mode: 0o600 });
    recordAgyChild(event, process.env.RELAY_STATE);
    const out = agyInjection(event, process.env.RELAY_STATE);
    if (out) process.stdout.write(`${out}\n`);
  }
} catch {
  // Swallow everything: a broken relay must never block the agent.
}
