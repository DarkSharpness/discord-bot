import type { ChatInputCommandInteraction, Client } from 'discord.js';
import type { Config } from '../../config.ts';
import { UserError } from '../../core/errors.ts';
import type { Fleet } from '../../core/fleet.ts';
import type { BuildInfo } from '../../host/build.ts';
import type { Tmux } from '../../host/tmux.ts';
import type { ReadUsageOptions, UsageResult } from '../../host/usage.ts';
import type { Access } from '../access.ts';
import type { Archive } from '../archive.ts';
import type { Folders } from '../folders.ts';
import type { ServerSettings } from '../settings.ts';
import type { AgentThread } from '../thread.ts';
import type { Threads } from '../threads.ts';

/** What commands and buttons work with. */
export interface Context {
  client: Client;
  config: Config;
  fleet: Fleet;
  threads: Threads;
  archive: Archive;
  access: Access;
  folders: Folders;
  settings: ServerSettings;
  tmux: Tmux;
  build?: BuildInfo;
  readUsage(options: ReadUsageOptions): Promise<UsageResult>;
}

export type Command = (c: Context, i: ChatInputCommandInteraction) => Promise<unknown>;

/** The agent of the thread in which something was used. */
export function here({ threads, archive }: Pick<Context, 'threads' | 'archive'>, i: { channelId: string | null }): AgentThread {
  const thread = threads.in(i.channelId);
  const closed = !thread && archive.inThread(i.channelId);
  if (closed) throw new UserError(`${closed.name} was closed. /resume brings it back.`);
  if (!thread) throw new UserError('There is no agent in this channel. Use /new to start one.');
  return thread;
}

export const text = (i: ChatInputCommandInteraction, name: string): string | undefined => i.options.getString(name)?.trim() || undefined;
