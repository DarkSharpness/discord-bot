// Commands that start agents or continue a copy of one.
import {
  ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
  type ButtonInteraction, type ChatInputCommandInteraction, type GuildTextBasedChannel, type MessageContextMenuCommandInteraction, type ModalSubmitInteraction,
} from 'discord.js';
import { UserError } from '../../core/errors.ts';
import { checkEffort, type Profile } from '../../core/backend.ts';
import { buildSystemPrompt } from '../../core/record.ts';
import { agentInstructions, askNote } from '../../tools/instructions.ts';
import { renderReply } from '../../format/render.ts';
import { promptDenial } from '../routing.ts';
import type { AgentThread } from '../thread.ts';
import { modelFor } from '../tool-host.ts';
import { button, componentId, discreet, duration, PRIVATE, quote, rows } from '../ui.ts';
import { here, text, type Command, type Context } from './context.ts';

/** Queue the first message, if any, and start. A failure is shown in the thread, where /resume tries again. */
export async function begin(thread: AgentThread, prompt: string | undefined, user: string): Promise<void> {
  const { agent } = thread;
  if (prompt) await agent.post({ id: `prompt-${agent.record.id}`, origin: { type: 'person', user }, text: prompt, files: [] });
  await agent.start().catch((error: Error) => thread.notice(`⚠️ **${agent.record.name}** did not start: ${discreet(error.message)}\nUse /resume to try again.`));
}

function profileFor({ config }: Context, backend: string, typed: string | undefined): Profile {
  return (typed as Profile | undefined) ?? config.agents[backend]?.mode ?? 'trusted';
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
  const rawSystemPrompt = text(i, 'system_prompt');
  const filePaths = (text(i, 'system_prompt_files') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const denial = prompt && promptDenial(prompt, true);
  if (denial) throw new UserError(denial);
  const name = c.threads.freeName(i.guildId, text(i, 'name'), backend);
  await i.deferReply();
  const model = await modelFor(c.fleet, c.config, backend, text(i, 'model'));
  const effort = text(i, 'effort');
  if (effort) await checkEffort(c.fleet.backend(backend), model, effort);
  const cwd = await c.folders.forAgent(text(i, 'dir')!, user);
  const files = filePaths.length ? await c.folders.readPromptFiles(filePaths, cwd, user, [cwd]) : undefined;
  const systemPrompt = buildSystemPrompt({ text: rawSystemPrompt, files, maxChars: c.config.maxSystemPromptChars });
  const thread = await c.threads.open({
    channel: i.channel as GuildTextBasedChannel, name, backend, profile, mcps, user, manager: user,
    cwd,
    model,
    effort: effort ?? c.config.agents[backend]?.effort,
    ...(systemPrompt && { systemPrompt }),
    listen: c.settings.data.userPrefs[user]?.listen,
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
  const made = await c.threads.fork(source, { type: 'fork', session }, { user, name: text(i, 'name'), to: text(i, 'channel'), native: i.options.getBoolean('native') ?? false });
  await begin(made, prompt, user);
  return i.editReply(`🔀 Forked **${name}** → <#${made.id}>`);
};

/** The end of the turn that a reply belongs to. */
function pointOf(source: AgentThread, message: string) {
  const at = source.record.points.find((p) => p.messages.includes(message));
  if (!at) throw new UserError("Select one of the agent's replies in a finished turn. Not every CLI can fork at an earlier point.");
  return at;
}

/** Message menu: ask for a name, as such a command has no parameters. */
export async function forkHere(c: Context, i: MessageContextMenuCommandInteraction): Promise<unknown> {
  const source = here(c, i);
  pointOf(source, i.targetId);
  const name = new TextInputBuilder().setCustomId('name').setLabel('Name for the fork').setStyle(TextInputStyle.Short).setMaxLength(32).setRequired(true)
    .setValue(c.threads.freeName(source.record.guild, undefined, `${source.agent.record.name}-fork`));
  return i.showModal(new ModalBuilder().setCustomId(componentId('fork-at', i.targetId)).setTitle('Fork from here')
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(name)));
}

/** The name was given: fork at the end of the turn of that reply. */
export async function forkAt(c: Context, i: ModalSubmitInteraction, message: string): Promise<unknown> {
  const source = here(c, i);
  const at = pointOf(source, message);
  await i.deferReply(PRIVATE);
  const made = await c.threads.fork(source, { type: 'fork', session: at.session, at: at.point }, { user: i.user.id, name: i.fields.getTextInputValue('name').trim() });
  await begin(made, undefined, i.user.id);
  return i.editReply(`🔀 Forked **${source.agent.record.name}** at [this reply](https://discord.com/channels/${source.record.guild}/${source.id}/${message}) → <#${made.id}>`);
}

/** Under an /ask answer: go on with the copy that gave it. */
export async function continueCopy(c: Context, source: AgentThread, session: string, user: string): Promise<AgentThread> {
  const made = await c.threads.fork(source, { type: 'fork', session }, { user, aside: true });
  await begin(made, undefined, user);
  return made;
}

/** The side questions that wait for their answer, by the interaction that asked. */
const asking = new Map<string, AbortController>();

export const ask: Command = async (c, i: ChatInputCommandInteraction) => {
  const { agent } = here(c, i);
  const { session, name, cwd, model, effort, profile, fork, systemPrompt } = agent.record;
  if (!session) throw new UserError(`${name} has no conversation yet.`);
  const reply = i.options.getBoolean('private') ? PRIVATE : {};
  await i.deferReply(reply);
  const [question, started, stop] = [text(i, 'question')!, Date.now(), new AbortController()];
  const { signal } = stop;
  asking.set(i.id, stop);
  const head = (state: string) => `-# 🔀 side question to **${name}**, ${state}\n${quote(question)}\n`;
  let answer;
  try {
    await i.editReply({ content: head('a copy is answering…'), components: rows([button('ask-cancel', i.id, 'Cancel')]) });
    answer = await agent.backend.ask({ session, cwd, model, effort, profile, instructions: agentInstructions(name, fork, systemPrompt), note: askNote(name), signal }, question);
  } catch (error) {
    await i.editReply({ content: head(signal.aborted ? 'cancelled' : 'not answered'), components: [] });
    if (signal.aborted) return;
    throw error;
  } finally {
    asking.delete(i.id);
  }
  const answered = `answered by a copy · ${duration(Date.now() - started)}`;
  const parts = await renderReply(answer.text, {
    cwd, maxParts: c.config.maxReplyParts, maxUploadBytes: c.config.maxUploadBytes,
    header: head(answered),
    allowEmbed: async (path) => !(await c.folders.within(path, [c.config.dataDir])),
  });
  const last = parts.length - 1;
  for (const [n, { content, files }] of parts.entries()) {
    const part = { content: content || undefined, files, components: n === last ? rows([button('fork', answer.session, '🔀 Continue in a thread')]) : [] };
    if (!last) return i.editReply(part);
    // The agent may have written since the question: keep a long answer together, below that.
    const { url } = await i.followUp({ ...part, ...reply });
    if (n === 0) await i.editReply({ content: head(`${answered} → [below](${url})`), components: [] });
  }
};

/** Under a question that waits: what the copy has already done stays done. */
export async function cancelAsk(i: ButtonInteraction, id: string): Promise<void> {
  const stop = asking.get(id);
  if (!stop) throw new UserError('This question is not being answered any more.');
  await i.deferUpdate();
  stop.abort();
}
