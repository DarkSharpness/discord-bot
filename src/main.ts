import { INHERITED_IDENTITY } from './backends/index.ts';
import { loadConfig } from './config.ts';
import { Relay } from './discord/relay.ts';

// The relay may have been started from a CLI session. Nothing it starts itself may take itself for a part of that.
for (const name of Object.keys(process.env)) if (INHERITED_IDENTITY.test(name)) delete process.env[name];

const relay = await Relay.open(await loadConfig());

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    console.log(`${signal}: detaching (agents keep running in tmux)`);
    await relay.stop().catch(() => {});
    process.exit(0);
  });
}

await relay.start();
