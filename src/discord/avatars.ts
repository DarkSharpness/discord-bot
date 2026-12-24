import type { Client } from 'discord.js';
import type { Config } from '../config.ts';
import type { Agent } from '../core/agent.ts';
import type { Identity } from './poster.ts';
import type { AgentThread, Avatar } from './thread.ts';

const EXPIRES_SOON_MS = 60 * 60_000;

/** When a signed Discord link stops working. */
export function expiryOf(url: string): number | undefined {
  const seconds = URL.canParse(url) ? new URL(url).searchParams.get('ex') : undefined;
  return seconds && /^[0-9a-f]+$/i.test(seconds) ? parseInt(seconds, 16) * 1000 : undefined;
}

/** Name and picture under which an agent's messages appear. */
export async function identityOf(client: Client, config: Config, agent: Agent, thread: AgentThread | undefined): Promise<Identity> {
  const { name, backend } = agent.record;
  const avatar = thread?.record.avatar;
  if (avatar && (expiryOf(avatar.url) ?? Infinity) < Date.now() + EXPIRES_SOON_MS) await renew(client, avatar);
  const url = avatar?.url ?? config.agents[backend]?.avatarURL;
  return { name, ...(url?.startsWith('https://') && { avatarURL: url }) };
}

/** Discord signs the link anew each time the message is read. */
async function renew(client: Client, avatar: Avatar): Promise<void> {
  if (!avatar.channelId || !avatar.messageId) return;
  const channel = await client.channels.fetch(avatar.channelId).catch(() => null);
  const message = channel?.isTextBased() ? await channel.messages.fetch(avatar.messageId).catch(() => undefined) : undefined;
  avatar.url = message?.attachments.first()?.url ?? avatar.url;
}
