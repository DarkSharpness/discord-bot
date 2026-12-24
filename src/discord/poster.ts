import {
  ChannelType,
  type Client,
  type Message,
  type MessageCreateOptions,
  type SendableChannels,
  type Webhook,
  type WebhookType,
} from 'discord.js';
import type { OutFile } from '../format/render.ts';

export interface Identity {
  name: string;
  avatarURL?: string;
}

export interface Post {
  content: string;
  files?: OutFile[];
  components?: MessageCreateOptions['components'];
  /** User ids allowed to be pinged by this message. */
  ping?: string[];
}

/** Without a webhook the bot posts, and the text says for whom. */
export const withName = (content: string, as?: Identity): string => (as ? `**${as.name}**\n${content}`.slice(0, 2000) : content);

const WEBHOOK_NAME = 'Agent Relay';

/**
 * Sends messages either as the bot or, for agent output, through a channel
 * webhook so each agent shows up under its own name. Falls back to the bot
 * (with a name header) when webhooks are unavailable.
 */
export class Poster {
  private readonly webhooks = new Map<string, Promise<Webhook<WebhookType.Incoming> | null>>();
  private readonly client: Client;
  private readonly useWebhooks: boolean;

  constructor(client: Client, useWebhooks: boolean) {
    this.client = client;
    this.useWebhooks = useWebhooks;
  }

  async send(channel: SendableChannels, post: Post, as?: Identity): Promise<Message> {
    const allowedMentions = { parse: [] as never[], users: post.ping ?? [] };
    const hook = as && (await this.webhookFor(channel));
    if (hook && as) {
      return hook.send({
        content: post.content || undefined,
        files: post.files,
        components: post.components,
        username: as.name,
        avatarURL: as.avatarURL,
        threadId: channel.isThread() ? channel.id : undefined,
        allowedMentions,
      });
    }
    const content = withName(post.content, as);
    return channel.send({ content: content || undefined, files: post.files, components: post.components, allowedMentions });
  }

  async edit(channel: SendableChannels, message: Message, content: string, components?: Post['components']): Promise<void> {
    if (message.webhookId) {
      const hook = await this.webhookFor(channel);
      await hook?.editMessage(message, { content, components, threadId: channel.isThread() ? channel.id : undefined });
    } else {
      await message.edit({ content, components });
    }
  }

  /** The bot may delete only its own messages, a webhook those that it has posted. */
  async remove(channel: SendableChannels, message: Message): Promise<void> {
    if (message.webhookId) await (await this.webhookFor(channel))?.deleteMessage(message, channel.isThread() ? channel.id : undefined);
    else await message.delete();
  }

  /** The relay's webhook on the channel (or a thread's parent), created on first use. */
  private webhookFor(channel: SendableChannels): Promise<Webhook<WebhookType.Incoming> | null> {
    if (!this.useWebhooks) return Promise.resolve(null);
    const parent = channel.isThread() ? channel.parent : channel;
    if (!parent || !('fetchWebhooks' in parent) || parent.type === ChannelType.GuildVoice) return Promise.resolve(null);
    let pending = this.webhooks.get(parent.id);
    if (!pending) {
      pending = (async () => {
        try {
          const existing = (await parent.fetchWebhooks()).find(
            (w) => w.owner?.id === this.client.user?.id && w.name === WEBHOOK_NAME && w.token,
          );
          return (existing ?? (await parent.createWebhook({ name: WEBHOOK_NAME }))) as Webhook<WebhookType.Incoming>;
        } catch {
          return null; // no Manage Webhooks permission: fall back to the bot
        }
      })();
      this.webhooks.set(parent.id, pending);
    }
    return pending;
  }
}
