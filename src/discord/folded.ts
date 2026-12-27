// Text behind a button: long messages between agents, and what a picture stands for.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { escapeMarkdown, type ButtonInteraction, type Message } from 'discord.js';
import { convertFileLinks, convertTables, splitMessage } from '../format/markdown.ts';
import type { Post } from './poster.ts';
import { button, parseComponentId, PRIVATE, rows, type Row } from './ui.ts';

/** What is longer than either of these is folded. */
const SHORT_CHARS = 300;
const SHORT_LINES = 4;
const TITLE_CHARS = 100;
const PAGE_CHARS = 1800;
const GONE = 'That text is no longer available.';

export const isLong = (text: string): boolean => text.length > SHORT_CHARS || text.split('\n').length > SHORT_LINES;

/** One line that says what the message is about: the sender's summary, or how the message begins. */
function titleOf(text: string): string {
  const line = text.replace(/\*\*|`/g, '').split('\n').map((l) => l.replace(/^[\s#>*-]+/, '').trim()).find(Boolean) ?? '…';
  const letters = [...line];
  return escapeMarkdown(letters.length > TITLE_CHARS ? `${letters.slice(0, TITLE_CHARS).join('').trimEnd()}…` : line);
}

/** Keep a text in `dir` for the button that opens it. Returns its id. */
export async function keep(dir: string, text: string): Promise<string> {
  // Named by its content: posting it again after a failure makes no second file.
  const id = createHash('sha256').update(text).digest('hex').slice(0, 16);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, `${id}.md`), text, { mode: 0o600 });
  return id;
}

/** The button under a picture. It gives the text as a file, which Discord's desktop client renders. */
export const sourceButton = async (dir: string, { name, text }: { name: string; text: string }): Promise<Row[]> =>
  rows([button('source', `${await keep(dir, text)}.${name}`, 'Show text')]);

/** One line instead of the text. `direction` says whose message it is, if its author's name does not. */
export async function fold(dir: string, text: string, { direction, summary }: { direction?: string; summary?: string }): Promise<Post> {
  return {
    content: [direction, titleOf(summary ?? text), `${text.length.toLocaleString('en-US')} characters`].filter(Boolean).join(' · '),
    components: rows([button('message', await keep(dir, text), 'Show message')]),
  };
}

const load = async (dir: string, id: string): Promise<string | undefined> =>
  /^[0-9a-f]+$/.test(id) ? readFile(join(dir, `${id}.md`), 'utf8').catch(() => undefined) : undefined;

/** The text behind a message of the relay, if there is one. */
export async function unfold(message: Message, dir: string): Promise<string | undefined> {
  for (const row of message.components) {
    for (const component of 'components' in row ? row.components : []) {
      const parsed = parseComponentId(('customId' in component && component.customId) || '');
      if (parsed?.action === 'message' || parsed?.action === 'source') return load(dir, parsed.argument.split('.')[0]!);
    }
  }
  return undefined;
}

/** `argument`: `<file>.<name for the person>`. */
export async function showSource(i: ButtonInteraction, argument: string, dir: string): Promise<void> {
  const [, id = '', name = ''] = argument.match(/^(\w+)\.(.+)$/) ?? [];
  const text = await load(dir, id);
  if (!text) return void (await i.reply({ content: GONE, ...PRIVATE }));
  await i.reply({ content: `-# [↩ Back to message](${i.message.url})`, files: [{ attachment: Buffer.from(text), name }], ...PRIVATE });
}

/** The button that opens a text, and the buttons of the private pages it opens. `argument`: `<file>[.<page>]`. */
export async function showMessage(i: ButtonInteraction, argument: string, dir: string, cwd: string): Promise<void> {
  const [id = '', wanted] = argument.split('.');
  const text = await load(dir, id);
  if (!text) return void (await i.reply({ content: GONE, ...PRIVATE }));
  const pages = splitMessage(convertFileLinks(convertTables(text), cwd), PAGE_CHARS);
  const page = Math.min(Math.max(Number(wanted) || 0, 0), pages.length - 1);
  // The pages lead back to the message in the thread, which the first of them was opened from.
  const source = wanted === undefined ? i.message.url : i.message.content.match(/^.*?\((https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+)\)/)?.[1];
  const head = [source && `[↩ Back to message](${source})`, pages.length > 1 && `page ${page + 1} of ${pages.length}`].filter(Boolean).join(' · ');
  const card = {
    content: `-# ${head}\n${pages[page]}`,
    components: pages.length > 1
      ? rows([
          button('message', `${id}.${page - 1}`, '◀ Prev').setDisabled(page === 0),
          button('message', `${id}.${page + 1}`, 'Next ▶').setDisabled(page === pages.length - 1),
        ])
      : [],
    allowedMentions: { parse: [] },
  };
  await (wanted === undefined ? i.reply({ ...card, ...PRIVATE }) : i.update(card));
}
