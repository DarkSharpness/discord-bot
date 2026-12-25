// What a person and an agent put off in their conversation, so that it is not forgotten.
import type { Agent } from './agent.ts';
import { UserError } from './errors.ts';

export const TODO_STATUSES = ['pending', 'done', 'dropped'] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];

export interface Todo {
  id: number;
  /** What to do, on one line. */
  text: string;
  /** What helps whoever takes it up later. */
  note?: string;
  status: TodoStatus;
  at: number;
  /** Names the request: repeated, it adds nothing. */
  key: string;
  /** The message it came from. */
  ref?: string;
}

export type TodoChange = Partial<Pick<Todo, 'text' | 'note' | 'status'>>;

export const MAX_TEXT = 200;
export const MAX_NOTE = 2000;
const MAX_PENDING = 100;
const KEEP_SETTLED = 100;

export const todosOf = (agent: Agent): readonly Todo[] => agent.record.todos ?? [];
export const pendingTodos = (agent: Agent): Todo[] => todosOf(agent).filter((t) => t.status === 'pending');

export function findTodo(agent: Agent, id: number): Todo {
  const todo = todosOf(agent).find((t) => t.id === id);
  if (!todo) throw new UserError(`There is no todo #${id}.`);
  return todo;
}

/** `by`: the person who did it, if it was not the agent. */
export async function addTodo(agent: Agent, { text, note, key, ref }: Pick<Todo, 'text' | 'note' | 'key' | 'ref'>, by?: string): Promise<Todo> {
  const known = todosOf(agent).find((t) => t.key === key);
  if (known) return known;
  if (pendingTodos(agent).length >= MAX_PENDING) throw new UserError(`${MAX_PENDING} todos are pending already, which is the limit. Settle some first.`);
  const clean = checked({ text, note });
  const todo: Todo = {
    id: Math.max(0, ...todosOf(agent).map((t) => t.id)) + 1,
    text: clean.text!, status: 'pending', at: Date.now(), key,
    ...(clean.note && { note: clean.note }), ...(ref && { ref }),
  };
  agent.record.todos = prune([...todosOf(agent), todo]);
  await agent.announce({ type: 'todo', id: todo.id, what: 'added', text: todo.text, by });
  return todo;
}

/** An empty note removes it. What stays the same is not mentioned in the thread. */
export async function changeTodo(agent: Agent, id: number, change: TodoChange, by?: string): Promise<Todo> {
  const todo = findTodo(agent, id);
  const before = { ...todo };
  Object.assign(todo, checked(change));
  if (!todo.note) delete todo.note;
  if (todo.status !== before.status) await agent.announce({ type: 'todo', id, what: todo.status, text: todo.text, by });
  else if (todo.text !== before.text || todo.note !== before.note) await agent.announce({ type: 'todo', id, what: 'changed', text: todo.text, by });
  return todo;
}

function checked(change: TodoChange): TodoChange {
  const out: TodoChange = {};
  if (change.status !== undefined) out.status = change.status;
  if (change.text !== undefined) {
    out.text = change.text.replace(/\s+/g, ' ').trim();
    if (!out.text) throw new UserError('The text must not be empty.');
    if (out.text.length > MAX_TEXT) throw new UserError(`The text has ${out.text.length} characters, but at most ${MAX_TEXT} are allowed. Say what to do in one line and put the rest into the note.`);
  }
  if (change.note !== undefined) {
    out.note = change.note.trim();
    if (out.note.length > MAX_NOTE) throw new UserError(`The note has ${out.note.length} characters, but at most ${MAX_NOTE} are allowed. Shorten it, or write the details to a file and name its path.`);
  }
  return out;
}

/** Settled ones are kept for a while, to look up why something was left. */
function prune(todos: Todo[]): Todo[] {
  let extra = todos.filter((t) => t.status !== 'pending').length - KEEP_SETTLED;
  return todos.filter((t) => t.status === 'pending' || extra-- <= 0);
}
