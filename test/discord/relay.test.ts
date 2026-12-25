import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ChannelType } from 'discord.js';
import { loadDefaults } from '../../src/config.ts';
import { Relay } from '../../src/discord/relay.ts';
import { temporary } from '../support/agent.ts';
import { FakeChannel, FakeClient, FakeGuild, FakeThread } from '../support/discord.ts';

it('a mention where no agent lives is answered with how to start one, but not over and over', async () => {
  await using tmp = await temporary();
  const client = new FakeClient();
  const [served, other] = [new FakeGuild(client, 'Served'), new FakeGuild(client, 'Other')];
  const relay = await Relay.open({ ...(await loadDefaults()), dataDir: tmp.dir, token: '', owners: [], allowedUsers: ['ann'], guilds: [served.id] });
  Object.assign(relay['client'], { channels: client.channels, guilds: client.guilds, user: client.user });
  const thread = (guild: FakeGuild) => new FakeThread(new FakeChannel(guild, 'general'), 'talk', ChannelType.PublicThread);
  const hints = async (where: FakeThread, user: string, text: string) => {
    await relay['onMessage'](where.from(user, text));
    return where.log.filter((m) => /There is no agent in this thread\. Run `\/new dir:/.test(m.content)).length;
  };
  const talk = thread(served);
  assert.equal(await hints(talk, 'ann', 'hi'), 0);
  assert.equal(await hints(talk, 'ann', '<@bot> hi'), 1);
  assert.equal(await hints(talk, 'ann', '<@bot> hi again'), 1);
  assert.equal(await hints(thread(served), 'stranger', '<@bot> hi'), 0);
  assert.equal(await hints(thread(other), 'ann', '<@bot> hi'), 0);
});
