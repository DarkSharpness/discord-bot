// Commands that start agents or continue a copy of one.
import type { ChatInputCommandInteraction, GuildTextBasedChannel, MessageContextMenuCommandInteraction } from 'discord.js';
import { UserError } from '../../core/errors.ts';
import type { Profile } from '../../core/backend.ts';
import { renderReply } from '../../format/render.ts';
import { profileOf } from '../../profiles.ts';
import { promptDenial } from '../routing.ts';
import type { AgentThread } from '../thread.ts';
import { modelFor } from '../tool-host.ts';
import { button, discreet, duration, PRIVATE, quote, rows } from '../ui.ts';
import { here, text, type Command, type Context } from './context.ts';

/** Queue the first message, if any, and start. A failure is shown in the thread, where /restart tries again. */
async function begin(thread: AgentThread, prompt: string | undefined, user: string): Promise<void> {
  const { agent } = thread;
  if (prompt) await agent.post({ id: `prompt-${agent.record.id}`, origin: { type: 'person', user }, text: prompt, files: [] });
  await agent.start().catch((error: Error) => thread.notice(`⚠️ **${agent.record.name}** did not start: ${discreet(error.message)}\nUse /restart to try again.`));
}

function profileFor({ config }: Context, backend: string, typed: string | undefined): Profile {
  // The configuration may name one of the CLI's own modes.
  const mode = config.agents[backend]?.mode ?? 'trusted';
  const profile = typed ?? (mode === 'plan' || mode === 'trusted' ? mode : profileOf({ kind: backend, mode }));
  if (profile !== 'plan' && profile !== 'trusted') throw new UserError(`The configured mode "${mode}" is neither plan nor trusted. Choose one with \`mode:\`.`);
  return profile;
}

/** Names from "a, b". Discord may submit the label of a suggestion, "a — description". */
export function chosenMcps(typed: string | undefined, known: readonly string[]): string[] {
  const names = (typed ?? '').split(',').map((part) => part.replace(/\s+[—–-]\s.*$/, '').trim()).filter(Boolean);
  const found = names.map((name) => known.find((k) => k.toLowerCase() === name.toLowerCase()));
  const unknown = names.filter((_, n) => !found[n]);
  if (unknown.length) throw new UserError(`Unknown MCP servers: ${unknown.join(', ')}. Available: ${known.join(', ') || 'none'}.`);
  return [...new Set(found as string[])];
}

export const create: Command = async (c, i) => {
  if (!i.channel || !i.inGuild()) throw new UserError('Use /new in a server channel.');
  if (c.threads.in(i.channelId)) throw new UserError('This thread already has an agent. Run /new in a channel to start another.');
  const user = i.user.id;
  const backend = text(i, 'agent') ?? c.config.defaultAgent;
  c.fleet.backend(backend);
  const profile = profileFor(c, backend, text(i, 'mode'));
  const mcps = chosenMcps(text(i, 'mcps'), Object.keys(c.config.mcps));
  const prompt = text(i, 'prompt');
  const denial = prompt && promptDenial(prompt, true, backend);
  if (denial) throw new UserError(denial);
  const name = c.threads.freeName(i.guildId, text(i, 'name'), backend);
  await i.deferReply();
  const thread = await c.threads.open({
    channel: i.channel as GuildTextBasedChannel, name, backend, profile, mcps, user, manager: user,
    cwd: await c.folders.forAgent(text(i, 'dir')!, user),
    model: await modelFor(c.fleet, c.config, backend, text(i, 'model')),
    listen: c.settings.data.userPrefs?.[user]?.listen,
  });
  await begin(thread, prompt, user);
  return i.editReply(thread.id === i.channelId ? `Started **${name}**.` : `Started **${name}** in <#${thread.id}>.`);
};

export const fork: Command = async (c, i) => {
  const source = here(c, i);
  const { session, name } = source.agent.record;
  if (!session) throw new UserError(`${name} has no conversation to fork yet.`);
  const user = i.user.id;
  const prompt = text(i, 'prompt');
  const denial = prompt && c.access.denial(source, user, prompt);
  if (denial) throw new UserError(denial);
  await i.deferReply(PRIVATE);
  const made = await c.threads.fork(source, { type: 'fork', session }, { user, name: text(i, 'name'), to: text(i, 'channel') });
  await begin(made, prompt, user);
  return i.editReply(`🔀 Forked **${name}** → <#${made.id}>`);
};

/** Message menu: fork at the end of the turn a reply belongs to. */
export async function forkHere(c: Context, i: MessageContextMenuCommandInteraction): Promise<unknown> {
  const source = here(c, i);
  const at = source.record.points.find((p) => p.messages.includes(i.targetId));
  if (!at) throw new UserError("Select one of the agent's replies in a finished turn. Not every CLI can fork at an earlier point.");
  await i.deferReply(PRIVATE);
  const made = await c.threads.fork(source, { type: 'fork', session: at.session, at: at.point }, { user: i.user.id });
  await begin(made, undefined, i.user.id);
  return i.editReply(`🔀 Forked **${source.agent.record.name}** at [this reply](${i.targetMessage.url}) → <#${made.id}>`);
}

/** Under an /ask answer: go on with the copy that gave it. */
export async function continueCopy(c: Context, source: AgentThread, session: string, user: string): Promise<AgentThread> {
  const made = await c.threads.fork(source, { type: 'fork', session }, { user });
  await begin(made, undefined, user);
  return made;
}

export const ask: Command = async (c, i: ChatInputCommandInteraction) => {
  const { agent } = here(c, i);
  const { session, name, cwd, model } = agent.record;
  if (!session) throw new UserError(`${name} has no conversation yet.`);
  const reply = i.options.getBoolean('private') ? PRIVATE : {};
  await i.deferReply(reply);
  const [question, started] = [text(i, 'question')!, Date.now()];
  const answer = await agent.backend.ask({ session, cwd, model }, question);
  const parts = await renderReply(answer.text, {
    cwd, maxParts: c.config.maxReplyParts, maxUploadBytes: c.config.maxUploadBytes,
    header: `-# 🔀 side question to **${name}**, answered by a copy · ${duration(Date.now() - started)}\n${quote(question)}\n`,
    allowEmbed: async (path) => !(await c.folders.within(path, [c.config.dataDir])),
  });
  const last = parts.length - 1;
  for (const [n, { content, files }] of parts.entries()) {
    const part = { content: content || undefined, files, components: n === last ? rows([button('fork', answer.session, '🔀 Continue in a thread')]) : [] };
    await (n === 0 ? i.editReply(part) : i.followUp({ ...part, ...reply }));
  }
};
