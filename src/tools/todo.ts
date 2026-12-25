import { UserError } from '../core/errors.ts';
import { addTodo, changeTodo, findTodo, MAX_NOTE, MAX_TEXT, TODO_STATUSES, todosOf, type Todo, type TodoStatus } from '../core/todo.ts';
import { asked, required, type Arguments, type Tool } from './tool.ts';

const line = ({ id, status, text, note }: Todo, details = false) => `#${id} ${status} · ${text}${note && !details ? ' (has note)' : ''}`;

function idFrom(args: Arguments): number {
  const id = Number(String(args.id).replace(/^#/, ''));
  if (!Number.isInteger(id) || id < 1) throw new UserError('id must be the number of a todo.');
  return id;
}

export const todoAdd: Tool = {
  name: 'todo_add',
  description:
    'Note something for later in the todo list of your thread, which outlives restarts and compactions. ' +
    'Use it only when the user puts something off or agrees to put it off. Not for the steps of what you are doing now, and not for ideas of your own that the user has not agreed to. ' +
    'It is no permission to do it later: the user decides when. The user sees that it was noted.',
  properties: {
    text: { type: 'string', maxLength: MAX_TEXT, description: 'What to do, in one line that is clear without the conversation' },
    note: { type: 'string', maxLength: MAX_NOTE, description: 'What helps to take it up later: why it was put off, when to do it, files, commits (optional)' },
  },
  required: ['text'],
  async run({ id, by }, args) {
    const todo = await addTodo(by, { text: required(args, 'text'), note: noteFrom(args), key: id, ref: asked(by)?.ref });
    return `Added #${todo.id}.`;
  },
};

export const todoList: Tool = {
  name: 'todo_list',
  description:
    'Show the todo list of your thread: what was put off. Look here when the user asks what is left, or before you take up something that was put off. ' +
    'Without id you get one line for each; with id, one of them with its note and the message it came from.',
  properties: {
    id: { type: 'integer', description: 'Show this one in full (optional)' },
    status: { type: 'string', enum: ['pending', 'all'], description: 'all: also those that are done or dropped (default pending)' },
  },
  async run({ by, host }, args) {
    if (args.id !== undefined) {
      const todo = findTodo(by, idFrom(args));
      const link = todo.ref && host.link(by, todo.ref);
      return [
        line(todo, true),
        ...(todo.note ? [`note: ${todo.note}`] : []),
        `added ${new Date(todo.at).toISOString().slice(0, 10)}${link ? `, ${link}` : ''}`,
      ].join('\n');
    }
    const shown = todosOf(by).filter((t) => args.status === 'all' || t.status === 'pending');
    return shown.length ? shown.map((t) => line(t)).join('\n') : 'Nothing is pending.';
  },
};

export const todoUpdate: Tool = {
  name: 'todo_update',
  description:
    'Change one entry of the todo list of your thread; only what you give is changed. ' +
    'Set done once it is done and checked, dropped only when the user no longer wants it.',
  properties: {
    id: { type: 'integer', description: 'Its number, as todo_list shows it' },
    status: { type: 'string', enum: TODO_STATUSES, description: 'New status (optional)' },
    text: { type: 'string', maxLength: MAX_TEXT, description: 'New text (optional)' },
    note: { type: 'string', maxLength: MAX_NOTE, description: 'New note, which replaces the old one; empty removes it (optional)' },
  },
  required: ['id'],
  async run({ by }, args) {
    const { status } = args;
    if (status !== undefined && !TODO_STATUSES.includes(status as TodoStatus)) throw new UserError(`status must be one of ${TODO_STATUSES.join(', ')}.`);
    const text = typeof args.text === 'string' ? args.text : undefined;
    const note = noteFrom(args);
    if (status === undefined && text === undefined && note === undefined) throw new UserError('Give a status, a text or a note to change.');
    const todo = await changeTodo(by, idFrom(args), { status: status as TodoStatus | undefined, text, note });
    return `#${todo.id} is ${todo.status}.`;
  },
};

const noteFrom = (args: Arguments): string | undefined => (typeof args.note === 'string' ? args.note : undefined);
