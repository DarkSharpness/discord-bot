import { ChannelType, type AutocompleteInteraction, type Guild } from 'discord.js';
import { resolve } from 'node:path';
import { findModel } from '../../core/backend.ts';
import { timeZoneChoices } from '../../format/timezone.ts';
import { defaultAgent, defaultModel, given } from '../defaults.ts';
import { expandHome } from '../folders.ts';
import { resumable } from './agent.ts';
import type { Context } from './context.ts';
import { directoriesIn, fileBase } from './look.ts';
import { peerChoices } from './peers.ts';

type Choice = { name: string; value: string };

/** Discord accepts at most 25 choices of 100 characters. */
export async function autocomplete(c: Context, i: AutocompleteInteraction): Promise<void> {
  const allowed = c.access.isAllowed(i.user.id, i.guildId);
  const { name, value } = i.options.getFocused(true);
  const choices = allowed && i.inGuild() ? await (SOURCES[name]?.(c, i, String(value)) ?? []) : [];
  await i.respond(choices.filter((choice) => choice.value.length <= 100).slice(0, 25).map((choice) => ({ name: choice.name.slice(0, 100) || '…', value: choice.value })));
}

/** /config and /prefs can go back to the default. */
const reset = (i: AutocompleteInteraction): string[] => (i.commandName === 'config' || i.commandName === 'prefs' ? ['default'] : []);

const plain = (values: string[]): Choice[] => values.map((value) => ({ name: value.length > 100 ? `…${value.slice(-99)}` : value, value }));

/** The CLI that model and effort are chosen for, and the model that it has now. */
function target(c: Context, i: AutocompleteInteraction): { backend: string; model?: string } {
  const { backend, model } = (i.commandName === 'config' && c.threads.in(i.channelId)?.agent.record) || { backend: i.options.getString('agent') ?? defaultAgent(c, i.user.id) };
  return { backend, model: model ?? defaultModel(c, i.user.id, backend) };
}

async function effortChoices(c: Context, i: AutocompleteInteraction, typed: string): Promise<Choice[]> {
  const { backend, model } = target(c, i);
  const models = await c.fleet.backend(backend).models().catch(() => []);
  const wanted = given(i.options.getString('model') ?? undefined) ?? model;
  const match = findModel(models, wanted);
  const list = match?.efforts?.length ? match.efforts : [...new Set(models.flatMap((m) => m.efforts ?? []))];
  const found = [...list, ...reset(i)].filter((e) => e.toLowerCase().includes(typed.toLowerCase())).map((e) => ({ name: e, value: e }));
  return typed && !found.length ? [{ name: typed, value: typed }] : found;
}

const SOURCES: Record<string, (c: Context, i: AutocompleteInteraction, typed: string) => Choice[] | Promise<Choice[]>> = {
  dir: async (c, i, typed) => plain(await c.folders.completeDirectory(typed, i.user.id, directoriesIn(c, i.guildId))),

  path: async (c, i, typed) => {
    const base = fileBase(c, i.channelId);
    const found = await c.folders.completeFile(typed, base, i.user.id, directoriesIn(c, i.guildId));
    return found.map((path) => ({ name: path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path, value: path }));
  },

  system_prompt_files: async (c, i, typed) => {
    const dir = i.options.getString('dir')?.trim();
    const base = dir ? resolve(expandHome(dir)) : fileBase(c, i.channelId);
    const chosen = typed.split(',').map((part) => part.trim());
    const last = chosen.pop()!;
    const found = await c.folders.completeFile(last, base, i.user.id, [base, ...directoriesIn(c, i.guildId)]);
    return found.map((path) => {
      const shown = path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path;
      const value = [...chosen.filter(Boolean), shown].join(', ');
      return { name: value, value };
    });
  },

  /** A comma-separated list: complete its last item. */
  mcps: ({ config }, _, typed) => {
    const chosen = typed.split(',').map((part) => part.trim());
    const last = chosen.pop()!.toLowerCase();
    return Object.entries(config.mcps)
      .filter(([name, { description = '' }]) => !chosen.includes(name) && `${name} ${description}`.toLowerCase().includes(last))
      .map(([name, { description }]) => {
        const value = [...chosen.filter(Boolean), name].join(', ');
        return { name: description ? `${value} — ${description}` : value, value };
      });
  },

  model: async (c, i, typed) => {
    const { backend } = target(c, i);
    const models = await c.fleet.backend(backend).models().catch(() => []);
    const found = [...models, ...reset(i).map((value) => ({ value, label: value }))].filter((m) => `${m.value} ${m.label}`.toLowerCase().includes(typed.toLowerCase())).map((m) => ({ name: m.label, value: m.value }));
    // The CLI may know more names than it lists.
    return typed && !found.some((m) => m.value === typed) ? [...found.slice(0, 24), { name: typed, value: typed }] : found;
  },

  effort: effortChoices,

  agent: (c, i, typed) => resumable(c, i.guildId!, i.user.id).filter((choice) => choice.name.toLowerCase().includes(typed.toLowerCase())),

  timezone: (c, i, typed) => {
    if (i.commandName === 'usage' && !c.access.isOwner(i.user.id)) return [];
    return timeZoneChoices(typed, Date.now(), i.commandName === 'prefs');
  },

  session: (c, i, typed) => {
    if (!c.access.isOwner(i.user.id)) return [];
    return peerChoices(c, i.guildId!, i.options.getSubcommand(), i.channelId).filter((choice) => choice.name.toLowerCase().includes(typed.toLowerCase()));
  },

  channel: (c, i, typed) => {
    const owner = c.access.isOwner(i.user.id);
    const scope = c.access.scope(i.channelId);
    const guilds = [...c.client.guilds.cache.values()].filter((g) => g.id === i.guildId || (owner && c.access.serves(g.id)));
    const here = (g: Guild) => g.id === i.guildId;
    return guilds.sort((a, b) => Number(here(b)) - Number(here(a))).flatMap((guild) =>
      [...guild.channels.cache.values()]
        .filter((channel) => channel.type === ChannelType.GuildText || (channel.type === ChannelType.GuildAnnouncement && !scope.privateThreadId))
        .filter((channel) => owner || (channel.permissionsFor(i.user.id)?.has(['ViewChannel', 'SendMessagesInThreads']) && (!scope.isPrivate || channel.id === scope.parentId)))
        .map((channel) => ({ name: `${here(guild) ? '' : `${c.access.guildLabel(guild.id)} / `}#${channel.name}`, value: channel.id }))
        .filter((choice) => choice.name.toLowerCase().includes(typed.toLowerCase()))
        .sort((a, b) => a.name.localeCompare(b.name)));
  },
};
