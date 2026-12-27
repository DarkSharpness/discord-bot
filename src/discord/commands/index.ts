// Every command and every button, by name.
import type { ButtonInteraction, ModalSubmitInteraction, StringSelectMenuInteraction } from 'discord.js';
import { UserError } from '../../core/errors.ts';
import type { Verdict } from '../../core/input.ts';
import { showSteps } from '../activity.ts';
import { showMessage, showSource } from '../folded.ts';
import { isHelpTopic } from '../help.ts';
import { parseComponentId, PRIVATE } from '../ui.ts';
import { avatar, close, effort, interrupt, kill, listen, rename, restart } from './agent.ts';
import { here, type Command, type Context } from './context.ts';
import { ask, continueCopy, create, fork } from './create.ts';
import { context, file, help, helpFor, keys, listCard, prefs, screen, screenButton, status, terminalCommand, subagentCard, subagents } from './look.ts';
import { peers } from './peers.ts';
import { dropNoted, todo, todoButton } from './todo.ts';
import { usage, usageButton } from './usage.ts';

export const COMMANDS: Record<string, Command> = {
  new: create, ask, fork,
  interrupt, restart, effort, kill, close, rename, avatar, listen,
  status, subagents, todo, screen, keys, context, usage, file, help, prefs,
  peers,
};

const RESOLVED: Record<Verdict, string> = { arrived: 'it arrived', again: 'it is sent again', drop: 'it is dropped' };

export async function component(c: Context, i: ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction): Promise<unknown> {
  const parsed = parseComponentId(i.customId);
  if (!parsed) return;
  const { action, argument } = parsed;
  if (action === 'help' && i.isButton()) {
    const topic = isHelpTopic(argument) && (argument !== 'owner' || c.access.isOwner(i.user.id)) ? argument : 'start';
    return i.update(await helpFor(c, i, topic));
  }
  if (action === 'usage' && i.isButton()) return usageButton(c, i, argument);
  if (action === 'status' && i.isButton()) return i.update(await listCard(c, i.guildId, i.user.id, Number(argument)));
  const thread = here(c, i);
  const { agent } = thread;
  const active = new Set(['answer', 'pick', 'write', 'resolve', 'restart', 'terminal', 'key', 'todo', 'todo-drop', 'stop-subagent']);
  if (active.has(action)) await thread.noteHuman();
  if (action === 'answer' || action === 'pick' || action === 'write') return thread.requests.interact(i, action, argument);
  if (action === 'todo' && !i.isModalSubmit()) return todoButton(c, i, argument);
  if (!i.isButton()) return;
  switch (action) {
    case 'steps': return showSteps(i, argument, thread.stepsDir, agent.record.cwd);
    case 'message': return showMessage(i, argument, thread.messagesDir, agent.record.cwd);
    case 'source': return showSource(i, argument, thread.messagesDir);
    case 'screen': return screenButton(c, i);
    case 'look': return screen(c, i);
    case 'terminal': return terminalCommand(c, i);
    case 'key': return screenButton(c, i, argument);
    case 'resolve': {
      const [, verdict, id] = argument.match(/^(arrived|again|drop)\.(.+)$/) ?? [];
      const done = await agent.resolve(id ?? '', verdict as Verdict);
      const how = done ? `${RESOLVED[verdict as Verdict]} (<@${i.user.id}>)` : 'already decided';
      return i.update({ content: `${i.message.content}\n-# ${how}`, components: [], allowedMentions: { parse: [] } });
    }
    case 'restart':
      c.access.mustManage(thread, i.user.id, 'restart');
      await i.deferUpdate();
      // If it does not start, the button is needed again.
      await agent.start();
      await i.editReply({ components: [] });
      return thread.notice(`-# ▶️ **${agent.record.name}** resumed by <@${i.user.id}>`);
    case 'fork': {
      await i.deferReply(PRIVATE);
      const made = await continueCopy(c, thread, argument, i.user.id);
      await i.message.edit({ components: [] }).catch(() => {});
      return i.editReply(`🔀 Continuing in <#${made.id}>.`);
    }
    case 'todo-drop': return dropNoted(c, i, Number(argument));
    case 'subagents': return i.update(subagentCard(c, thread));
    case 'stop-subagent': {
      const subagent = c.fleet.subagentsOf(agent.record.id).find((s) => s.record.id === argument);
      if (!subagent) throw new UserError('That subagent no longer exists.');
      await i.deferUpdate();
      await subagent.halt();
      return i.editReply(subagentCard(c, thread));
    }
  }
}
