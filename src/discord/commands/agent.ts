// Commands that change the agent of a thread.
import type { ButtonInteraction } from 'discord.js';
import { UserError } from '../../core/errors.ts';
import { pendingTodos } from '../../core/todo.ts';
import type { ArchivedSession } from '../archive.ts';
import { choose, given } from '../defaults.ts';
import { resumeButton as resumeRow, type AgentThread } from '../thread.ts';
import { cutLines, PRIVATE } from '../ui.ts';
import { here, text, type Command, type Context } from './context.ts';
import { begin } from './create.ts';

export const interrupt: Command = async (c, i) => {
  const thread = here(c, i);
  const { agent } = thread;
  await thread.noteHuman();
  await i.deferReply(PRIVATE);
  await agent.interrupt();
  const { waiting } = agent;
  return i.editReply(`Interrupted ${agent.record.name}.${waiting ? ` It goes on with ${waiting === 1 ? 'the message that waits' : `the ${waiting} messages that wait`}.` : ''}`);
};

export const stop: Command = async (c, i) => {
  const thread = here(c, i);
  const { agent } = thread;
  c.access.mustManage(thread, i.user.id, 'stop');
  if (!agent.record.run) throw new UserError(`${agent.record.name} is not running.`);
  await thread.noteHuman();
  await i.deferReply(PRIVATE);
  await c.fleet.stop(agent);
  return i.editReply(`Stopped ${agent.record.name}. Its conversation is kept; /resume goes on with it.`);
};

/** End the process and start it again, now. */
export const restart: Command = async (c, i) => {
  const thread = here(c, i);
  const { agent } = thread;
  c.access.mustManage(thread, i.user.id, 'restart');
  await thread.noteHuman();
  await i.deferReply(PRIVATE);
  const { name, run } = agent.record;
  await c.fleet.restart(agent);
  const ended = run?.turn ? ' Its running turn was ended.' : '';
  await thread.notice(`-# 🔄 **${name}** restarted by <@${i.user.id}>.${ended}`);
  return i.editReply(`Restarted ${name}.${ended}`);
};

/** Start a stopped agent, or bring a closed one back. */
async function goOn(c: Context, thread: AgentThread | undefined, closed: ArchivedSession | undefined, user: string): Promise<AgentThread> {
  if (thread) {
    const { agent } = thread;
    c.access.mustManage(thread, user, 'resume');
    if (agent.record.run) throw new UserError(`${agent.record.name} is running already. /restart ends its process and starts it again.`);
    await thread.noteHuman();
    await agent.start();
    await thread.notice(`-# ▶️ **${agent.record.name}** resumed by <@${user}>`);
    return thread;
  }
  if (!closed) throw new UserError('There is no agent in this channel. Choose one with `/resume agent:…`, or use /new to start one.');
  if (!c.access.canManage({ record: closed }, user)) throw new UserError(`Only the ${closed.manager ? `manager of ${closed.name} (<@${closed.manager}>) or the ` : ''}relay owner can bring ${closed.name} back.`);
  const opened = await c.threads.reopen(closed, user);
  await begin(opened, undefined, user);
  return opened;
}

export const resume: Command = async (c, i) => {
  const wanted = text(i, 'agent');
  const [thread, closed] = wanted
    ? [c.threads.of(wanted), c.archive.get(wanted)]
    : [c.threads.in(i.channelId), c.archive.inThread(i.channelId)];
  if (wanted && (thread?.record ?? closed)?.guild !== i.guildId) throw new UserError('Choose one of the suggestions.');
  await i.deferReply(PRIVATE);
  const opened = await goOn(c, thread, closed, i.user.id);
  return i.editReply(`Resumed **${opened.agent.record.name}**${opened.id === i.channelId ? '' : ` in <#${opened.id}>`}.`);
};

/** The button under the line that says it was stopped or closed. */
export async function resumeButton(c: Context, i: ButtonInteraction): Promise<unknown> {
  const thread = c.threads.in(i.channelId);
  // An archived thread takes no changes before it is open again.
  await i.deferReply(PRIVATE);
  const opened = await goOn(c, thread, c.archive.inThread(i.channelId), i.user.id);
  await i.message.edit({ components: [] }).catch(() => {});
  return i.editReply(`Resumed **${opened.agent.record.name}**.`);
}

/** Agents that this person could resume, for the suggestions: stopped ones, then closed ones, the latest first. */
export function resumable(c: Context, guild: string, user: string): { name: string; value: string }[] {
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  return [
    ...c.threads.inGuild(guild).filter((t) => !t.agent.record.run && c.access.canManage(t, user)).map((t) => ({ name: `${t.agent.record.name} · stopped`, value: t.agent.record.id })),
    ...c.archive.inGuild(guild).filter((e) => c.access.canManage({ record: e }, user)).map((e) => ({ name: `${e.name} · closed ${day(e.closedAt)} · ${e.backend}`, value: e.id })),
  ];
}

export const config: Command = async (c, i) => {
  const thread = here(c, i);
  const { agent } = thread;
  const { name, backend } = agent.record;
  const [model, effort] = [text(i, 'model'), text(i, 'effort')];
  if (!model && !effort) {
    const { model: m, effort: e } = agent.record;
    return i.reply({ content: `⚙️ **${name}** · model **${m ?? 'default'}** · effort **${e ?? 'default'}**. Change them with \`/config model:… effort:…\`; \`default\` resets one.`, ...PRIVATE });
  }
  c.access.mustManage(thread, i.user.id, 'configure');
  await thread.noteHuman();
  await i.deferReply(PRIVATE);
  const chosen = await choose(c, i.user.id, backend, { model: model ? given(model) : agent.record.model, effort: given(effort) });
  // Another model comes with its own effort, if one is known.
  const alsoEffort = !!effort || (!!chosen.effort && chosen.model !== agent.record.model && chosen.effort !== agent.record.effort);
  const when = await agent.configure({
    ...(model && { model: chosen.model ?? null }),
    ...(alsoEffort && { effort: chosen.effort ?? null }),
  });
  const facts = [model && `model → **${agent.record.model ?? 'default'}**`, alsoEffort && `effort → **${agent.record.effort ?? 'default'}**`].filter(Boolean).join(' · ');
  const from = when === 'next-turn' ? 'from the next turn on' : agent.record.run ? 'after the next /restart' : 'once it is resumed';
  await thread.notice(`-# ⚙️ **${name}** ${facts}, ${from} (<@${i.user.id}>)`);
  const now = when === 'next-turn' && agent.record.run?.turn ? ' The running turn goes on as it is; /interrupt ends it.' : '';
  return i.editReply(`${name}: ${facts}, ${from}.${now}`);
};

export const close: Command = async (c, i) => {
  const thread = here(c, i);
  c.access.mustManage(thread, i.user.id, 'close');
  // The todos go with the agent, but the thread can still be read.
  const left = pendingTodos(thread.agent).map((t) => `- ${t.text}`);
  const { waiting } = thread.agent;
  await i.reply({
    content: cutLines([
      `Closing: ${thread.agent.record.name} is stopped and this thread is archived. /resume brings it back.`,
      ...(waiting ? [`${waiting === 1 ? 'The message that waited is' : `The ${waiting} messages that waited are`} dropped.`] : []),
      ...(left.length ? ['Still to do were:', ...left] : []),
    ]),
    components: resumeRow(),
  });
  return c.threads.close(thread);
};

export const rename: Command = async (c, i) => {
  const thread = here(c, i);
  c.access.mustManage(thread, i.user.id, 'rename');
  await thread.noteHuman();
  const old = thread.agent.record.name;
  await i.deferReply();
  const titled = await c.threads.rename(thread, text(i, 'name')!);
  return i.editReply(`Renamed **${old}** → **${thread.agent.record.name}**.${titled ? '' : ' Discord did not accept the new thread title for now; it allows two changes in ten minutes.'}`);
};

export const listen: Command = async (c, i) => {
  const thread = here(c, i);
  c.access.mustManage(thread, i.user.id, 'change listening for');
  await thread.noteHuman();
  const on = i.options.getBoolean('on', true);
  thread.record.listen = on;
  await thread.save();
  const { name } = thread.agent.record;
  return i.reply(on
    ? `👂 **${name}** is listening: every message here goes to it. Start a message with \`//\` to keep it from the agent; \`@${c.client.user!.username} /…\` sends the agent a slash command. \`/listen on:False\` stops this.`
    : `🔕 **${name}** is no longer listening: mention the bot to talk to it.`);
};

const MAX_AVATAR_BYTES = 8 << 20;

export const avatar: Command = async (c, i) => {
  const thread = here(c, i);
  c.access.mustManage(thread, i.user.id, 'change the avatar of');
  await thread.noteHuman();
  const { name, backend } = thread.agent.record;
  const image = i.options.getAttachment('image');
  const url = text(i, 'url');
  if (i.options.getBoolean('clear')) {
    delete thread.record.avatar;
    await i.reply(`🖼️ **${name}** has the ${backend} icon again.`);
  } else if (image) {
    if (!image.contentType?.startsWith('image/')) throw new UserError('Upload an image (PNG, JPG, WEBP or GIF).');
    if (image.size > MAX_AVATAR_BYTES) throw new UserError('An avatar may have at most 8 MiB.');
    await i.deferReply();
    const response = await fetch(image.url);
    if (!response.ok) throw new UserError('The image could not be downloaded from Discord.');
    // Uploads of a command disappear, those of a message stay.
    const reply = await i.editReply({ content: `🖼️ New avatar of **${name}**.`, files: [{ attachment: Buffer.from(await response.arrayBuffer()), name: image.name }] });
    thread.record.avatar = { url: reply.attachments.first()!.url, channelId: reply.channelId, messageId: reply.id };
  } else if (url) {
    if (!url.startsWith('https://')) throw new UserError('The URL must start with `https://`.');
    thread.record.avatar = { url };
    await i.reply(`🖼️ New avatar of **${name}**.`);
  } else {
    return i.reply({ content: `**${name}** has ${thread.record.avatar ? 'its own avatar' : `the ${backend} icon`}. Change it with \`/avatar image:…\`, \`url:https://…\` or \`clear:True\`.`, ...PRIVATE });
  }
  return thread.save();
};
