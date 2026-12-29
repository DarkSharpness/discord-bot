// One Discord thread, reduced to what showing an agent in it needs.
import { DiscordAPIError, type Client, type Message, type SendableChannels, type ThreadChannel } from 'discord.js';
import type { Identity, Post, Poster } from './poster.ts';

export interface Chat {
  /** Returns the id of the new message. */
  post(post: Post, as?: Identity): Promise<string>;
  edit(message: string, post: Pick<Post, 'content' | 'components'>): Promise<void>;
  /** Remove a message of the relay's. */
  remove(message: string): Promise<void>;
  /** Change a piece of a message's text. */
  replace(message: string, old: string, by: string): Promise<void>;
  /** The relay's own reactions on a message. */
  reactions(message: string): Promise<string[]>;
  react(message: string, emoji: string): Promise<void>;
  unreact(message: string, emoji: string): Promise<void>;
  typing(): Promise<void>;
  /** What the relay posted after this message. */
  after(message: string): Promise<{ id: string; content: string }[]>;
}

/** Repeating the call cannot help: the message or its thread is gone, or Discord does not accept the content. */
export function isHopeless(error: unknown): boolean {
  return error instanceof DiscordAPIError && [400, 404, 413].includes(error.status);
}

/** Discord understood the request and did not allow it, for example because the bot may not attach files. */
export const isRefused = (error: unknown): boolean => error instanceof DiscordAPIError && [400, 403, 413].includes(error.status);

export class DiscordChat implements Chat {
  private readonly client: Client;
  private readonly poster: Poster;
  private readonly id: string;

  constructor(client: Client, poster: Poster, id: string) {
    this.client = client;
    this.poster = poster;
    this.id = id;
  }

  private async thread(): Promise<ThreadChannel & SendableChannels> {
    const channel = await this.client.channels.fetch(this.id);
    if (!channel?.isThread() || !channel.isSendable()) throw new Error(`Thread ${this.id} is not available`);
    if (channel.archived) await channel.setArchived(false);
    return channel;
  }

  private async message(id: string): Promise<Message> {
    return (await this.thread()).messages.fetch(id);
  }

  async post(post: Post, as?: Identity): Promise<string> {
    return (await this.poster.send(await this.thread(), post, as)).id;
  }

  async edit(id: string, { content, components }: Pick<Post, 'content' | 'components'>): Promise<void> {
    await this.poster.edit(await this.thread(), await this.message(id), content, components);
  }

  async remove(id: string): Promise<void> {
    await this.poster.remove(await this.thread(), await this.message(id));
  }

  async replace(id: string, old: string, by: string): Promise<void> {
    const message = await this.message(id);
    await this.poster.edit(await this.thread(), message, message.content.replace(old, by));
  }

  async reactions(id: string): Promise<string[]> {
    return [...(await this.message(id)).reactions.cache.filter((r) => r.me).values()].map((r) => r.emoji.name!);
  }

  async react(id: string, emoji: string): Promise<void> {
    await (await this.message(id)).react(emoji);
  }

  async unreact(id: string, emoji: string): Promise<void> {
    const reaction = (await this.message(id)).reactions.cache.find((r) => r.emoji.name === emoji);
    await reaction?.users.remove(this.client.user!.id);
  }

  async typing(): Promise<void> {
    await (await this.thread()).sendTyping();
  }

  async after(id: string): Promise<{ id: string; content: string }[]> {
    const found = await (await this.thread()).messages.fetch({ after: id, limit: 100 });
    return [...found.values()].filter((m) => m.author.bot).map(({ id, content }) => ({ id, content }));
  }
}
