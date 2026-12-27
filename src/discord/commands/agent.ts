// Commands that change the agent of a thread.
import { UserError } from '../../core/errors.ts';
import { checkEffort, type Profile } from '../../core/backend.ts';
import { pendingTodos } from '../../core/todo.ts';
import { modelFor } from '../tool-host.ts';
import { cutLines, PRIVATE } from '../ui.ts';
import { here, text, type Command } from './context.ts';

export const interrupt: Command = async (c, i) => {
  const thread = here(c, i);
  const { agent } = thread;
  await thread.noteHuman();
  await i.deferReply(PRIVATE);
  await agent.interrupt();
  const { waiting } = agent;
  return i.editReply(`Interrupted ${agent.record.name}.${waiting ? ` It goes on with ${waiting === 1 ? 'the message that waits' : `the ${waiting} messages that wait`}.` : ''}`);
};

/** As an option of /restart: what a new agent of this kind would get. */
const isDefault = (typed: string) => typed.toLowerCase() === 'default';

export const restart: Command = async (c, i) => {
  const thread = here(c, i);
  const { agent } = thread;
  c.access.mustManage(thread, i.user.id, 'restart');
  await thread.noteHuman();
  await i.deferReply(PRIVATE);
  const profile = (text(i, 'mode') as Profile | undefined) ?? agent.record.profile;
  const { backend } = agent.record;
  const [typed, level] = [text(i, 'model'), text(i, 'effort')];
  const model = !typed ? agent.record.model : isDefault(typed) ? c.config.agents[backend]?.model : await modelFor(c.fleet, c.config, backend, typed);
  const effort = !level ? agent.record.effort : isDefault(level) ? c.config.agents[backend]?.effort : level;
  // Before the process is stopped for it.
  if (level && effort) await checkEffort(agent.backend, model, effort);
  await c.fleet.restart(agent, { profile, model, effort });
  const facts = [profile, model, effort].filter(Boolean).join(' · ');
  await thread.notice(`-# 🔄 **${agent.record.name}** restarted (${facts})`);
  return i.editReply(`Restarted ${agent.record.name} (${facts}).`);
};

export const effort: Command = async (c, i) => {
  const thread = here(c, i);
  const { agent } = thread;
  const level = text(i, 'level');
  if (!level) {
    const { name, model, effort: current } = agent.record;
    return i.reply({
      content: `🧠 **${name}**${model ? ` (${model})` : ''} · effort: **${current ?? 'default'}**. Use \`/effort level:…\` to change it.`,
      ...PRIVATE,
    });
  }
  c.access.mustManage(thread, i.user.id, 'change effort for');
  await thread.noteHuman();
  await i.deferReply(PRIVATE);
  const how = await c.fleet.setEffort(agent, level);
  if (how === 'live') {
    await thread.notice(`-# 🧠 **${agent.record.name}** effort → **${level}**`);
    return i.editReply(`Set reasoning effort of ${agent.record.name} to **${level}** (takes effect without restarting).`);
  }
  if (how === 'restarted') {
    await thread.notice(`-# 🔄 **${agent.record.name}** restarted (effort → **${level}**)`);
    return i.editReply(`Restarted ${agent.record.name} with reasoning effort **${level}**.`);
  }
  await thread.notice(`-# 🧠 **${agent.record.name}** effort → **${level}** (takes effect on next /restart)`);
  return i.editReply(`Saved reasoning effort **${level}** for ${agent.record.name} (it is stopped; takes effect on /restart).`);
};

export const kill: Command = async (c, i) => {
  const thread = here(c, i);
  const { agent } = thread;
  c.access.mustManage(thread, i.user.id, 'stop');
  if (!agent.record.run) throw new UserError(`${agent.record.name} is not running.`);
  await thread.noteHuman();
  await i.deferReply(PRIVATE);
  await c.fleet.stop(agent);
  return i.editReply(`Stopped ${agent.record.name}. Its conversation is kept; /restart resumes it.`);
};

export const close: Command = async (c, i) => {
  const thread = here(c, i);
  c.access.mustManage(thread, i.user.id, 'close');
  // The todos go with the agent, but the thread can still be read.
  const left = pendingTodos(thread.agent).map((t) => `- ${t.text}`);
  await i.reply(cutLines([`Closing: ${thread.agent.record.name} is stopped and this thread is archived.`, ...(left.length ? ['Still to do were:', ...left] : [])]));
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
