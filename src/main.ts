import { loadConfig } from './config.ts';
import { scrubEnvironment } from './env.ts';

// Before anything is spawned: the relay must not pass on the identity of a Claude session it was started from.
const scrubbed = scrubEnvironment();
if (scrubbed.length) console.log(`Dropped inherited Claude session variables: ${scrubbed.join(', ')}`);
import { Relay } from './discord/bot.ts';

const relay = new Relay(await loadConfig());

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    console.log(`${signal}: detaching (agents keep running in tmux)`);
    await relay.stop().catch(() => {});
    process.exit(0);
  });
}

await relay.start();
