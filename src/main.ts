import { loadConfig } from './config.ts';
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
