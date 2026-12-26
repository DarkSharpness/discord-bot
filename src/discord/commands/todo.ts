// The todo list of an agent, for people. The agent has its own way to it: tools/todo.ts.
import { ActionRowBuilder, ButtonStyle, StringSelectMenuBuilder, type ButtonInteraction, type MessageActionRowComponentBuilder, type StringSelectMenuInteraction } from 'discord.js';
import { UserError } from '../../core/errors.ts';
import { addTodo, changeTodo, findTodo, pendingTodos, type Todo } from '../../core/todo.ts';
import type { AgentThread } from '../thread.ts';
import { button, componentId, cutLines, PRIVATE, rows } from '../ui.ts';
import { here, text, type Command, type Context } from './context.ts';

/** As many as fit into a message with the longest texts. */
const PAGE = 8;

const short = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export const todo: Command = async (c, i) => {
  const add = text(i, 'add');
  if (add) {
    const thread = here(c, i);
    await thread.noteHuman();
    const { agent } = thread;
    const { id } = await addTodo(agent, { text: add, key: i.id }, i.user.id);
    return i.reply({ content: `Noted as #${id}. ${agent.record.name} is not told; it can look at the list.`, ...PRIVATE });
  }
  const thread = i.options.getBoolean('all') ? undefined : c.threads.in(i.channelId);
  return i.reply({ ...(thread ? listCard(thread) : { content: await everywhere(c, i.guildId, i.user.id) }), ...PRIVATE });
};

/** What is pending in the threads that `user` may see. */
async function everywhere({ threads, access }: Context, guild: string | null, user: string): Promise<string> {
  const all = threads.inGuild(guild).filter((t) => pendingTodos(t.agent).length);
  const visible = await Promise.all(all.map((thread) => access.canView(thread, user)));
  const lines = all.filter((_, n) => visible[n]).flatMap(({ id, agent }) => [`<#${id}>`, ...pendingTodos(agent).map((t) => `- \`#${t.id}\` ${short(t.text, 100)}`)]);
  return lines.length ? cutLines(lines) : 'Nothing is pending in this server.';
}

function listCard({ agent }: AgentThread, wanted = 0) {
  const pending = pendingTodos(agent);
  const pages = Math.max(1, Math.ceil(pending.length / PAGE));
  const page = Math.min(Math.max(0, wanted), pages - 1);
  const shown = pending.slice(page * PAGE, (page + 1) * PAGE);
  const title = `📌 **Todos of ${agent.record.name}**`;
  if (!shown.length) return { content: `${title}\nNothing is pending. \`/todo add:…\` notes something for later.`, components: [] };
  const menu = new StringSelectMenuBuilder().setCustomId(componentId('todo', 'pick')).setPlaceholder('Open one…')
    .addOptions(shown.map((t) => ({ label: short(`#${t.id} ${t.text}`, 100), value: String(t.id) })));
  return {
    content: [`${title} · ${pending.length} pending`, ...shown.map((t) => `- \`#${t.id}\` ${t.text}`)].join('\n'),
    components: [
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(menu),
      ...(pages > 1 ? rows([button('todo', `page.${page - 1}`, '◀').setDisabled(!page), button('todo', `page.${page + 1}`, '▶').setDisabled(page === pages - 1)]) : []),
    ],
  };
}

function card(thread: AgentThread, { id, text, note, status, at, ref }: Todo) {
  const from = ref ? ` · [the message](${thread.link(ref)})` : '';
  return {
    content: `📌 **#${id}** ${text}\n-# ${status} · added <t:${Math.floor(at / 1000)}:d>${from}${note ? `\n${note}` : ''}`.slice(0, 2000),
    components: rows([
      ...(status === 'pending' ? [button('todo', `now.${id}`, 'Do it now', ButtonStyle.Primary), button('todo', `done.${id}`, 'Done', ButtonStyle.Success), button('todo', `dropped.${id}`, 'Drop')] : []),
      button('todo', 'page.0', 'Back'),
    ]),
  };
}

/** The menu and the buttons of the list. */
export async function todoButton(c: Context, i: ButtonInteraction | StringSelectMenuInteraction, argument: string): Promise<unknown> {
  const thread = here(c, i);
  const { agent } = thread;
  if (i.isStringSelectMenu()) return i.update(card(thread, findTodo(agent, Number(i.values[0]))));
  const [what, of] = argument.split('.');
  const id = Number(of);
  switch (what) {
    case 'done': case 'dropped':
      await changeTodo(agent, stillPending(thread, id).id, { status: what }, i.user.id);
      break;
    case 'now': {
      const { text, note } = stillPending(thread, id);
      await agent.post({
        id: i.id, origin: { type: 'person', user: i.user.id }, summary: `Todo #${id}`, files: [],
        text: `Do todo #${id} now: ${text}${note ? `\n\nIts note:\n${note}` : ''}`,
      });
      return i.update({ content: `**${agent.record.name}** has todo #${id} as a message now.`, components: [] });
    }
  }
  return i.update(listCard(thread, what === 'page' ? id : 0));
}

/** The list may have been on the screen for long. */
function stillPending({ agent }: AgentThread, id: number): Todo {
  const todo = findTodo(agent, id);
  if (todo.status !== 'pending') throw new UserError(`Todo #${id} is ${todo.status} already.`);
  return todo;
}

/** The button under the line that says it was noted. */
export async function dropNoted(c: Context, i: ButtonInteraction, id: number): Promise<unknown> {
  const thread = here(c, i);
  const todo = findTodo(thread.agent, id);
  if (todo.status === 'pending') await changeTodo(thread.agent, id, { status: 'dropped' }, i.user.id);
  return i.update({ components: [] });
}
