// What an agent asks a person: questions, permission prompts and plans, as a
// message with buttons. Several questions are asked one after the other.
import {
  ActionRowBuilder, ButtonStyle, ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
  type ButtonInteraction, type ModalSubmitInteraction, type StringSelectMenuInteraction,
} from 'discord.js';
import type { Agent } from '../core/agent.ts';
import type { Answer, Choice, Question, Request, RequestId } from '../core/backend.ts';
import { isHopeless } from './chat.ts';
import { keep } from './folded.ts';
import type { Post } from './poster.ts';
import { button, componentId, PRIVATE, rows } from './ui.ts';

/** A request that is shown, by its message. */
export interface OpenRequest {
  message: string;
  content: string;
  /** Since when it is shown. */
  at: number;
  /** Who was mentioned. */
  people?: string[];
  /** The same in records of older versions. */
  person?: string;
  /** People were reminded of it. */
  reminded?: true;
  /** Answers to the first of several questions. */
  given?: Given[];
  /** Its whole text, if the message shows only part of it, for the button that opens it. */
  full?: string;
}

type Given = { options: string[]; text?: string };

const REMIND_MS = 10 * 60_000;
/** What is shown of the thing a person has to allow. The rest is behind a button. */
const [DETAIL_CHARS, DETAIL_END] = [1400, 400];

const WHAT: Record<Request['type'], string> = { question: 'a question', approval: 'a permission prompt', plan: 'a plan' };

type Interaction = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction;

export interface RequestsOptions {
  agent: Agent;
  /** Part of the thread's record. */
  open: Record<RequestId, OpenRequest>;
  post(post: Post): Promise<string>;
  edit(message: string, post: Post): Promise<void>;
  link(message: string): string;
  /** Where the texts behind buttons are kept. */
  dir: string;
  /** Store `open`. */
  save(): Promise<void>;
}

export class Requests {
  private readonly o: RequestsOptions;
  /** Who answered what, until the CLI confirms it. */
  private readonly notes = new Map<RequestId, string>();

  constructor(options: RequestsOptions) {
    this.o = options;
  }

  async show(request: Request, people: string[]): Promise<void> {
    if (this.o.open[request.id]) return;
    const long = request.type === 'approval' && (request.detail?.length ?? 0) > DETAIL_CHARS;
    const full = long ? await keep(this.o.dir, block(request.detail!)) : undefined;
    const { content, components } = face(request, 0, full);
    const text = `${mentions(people)}${content}`.slice(0, 2000);
    this.o.open[request.id] = { message: await this.o.post({ content: text, components, ping: people }), content: text, at: Date.now(), ...(people.length && { people }), ...(full && { full }) };
  }

  /** What the agent waits for now, longest first, as links. */
  private waiting(): { id: RequestId; open: OpenRequest; link: string }[] {
    const { agent, open, link } = this.o;
    if (agent.status !== 'waiting') return [];
    return agent.record.requests.flatMap(({ id, type }) => (open[id] ? [{ id, open: open[id], link: `[${WHAT[type]}](${link(open[id].message)})` }] : []));
  }

  /** What the agent has been waiting for longest, as a link. */
  get first(): string | undefined {
    return this.waiting()[0]?.link;
  }

  /** Once per request, if nobody has answered it for a while. */
  async remind(now: number): Promise<void> {
    for (const { id, open, link } of this.waiting()) {
      if (open.reminded || now - open.at < REMIND_MS || this.notes.has(id)) continue;
      // Stored first: rather none than two.
      open.reminded = true;
      await this.o.save();
      const people = open.people ?? (open.person ? [open.person] : []);
      try {
        await this.o.post({ content: `⏰ ${mentions(people)}**${this.o.agent.record.name}** still waits for an answer to ${link}.`, ping: people });
      } catch (error) {
        if (!isHopeless(error)) delete open.reminded; // next time
        throw error;
      }
    }
  }

  async close(id: RequestId, by: 'terminal' | 'relay' | 'gone'): Promise<void> {
    const open = this.o.open[id];
    const note = this.notes.get(id);
    this.notes.delete(id);
    if (!open) return;
    delete this.o.open[id];
    const how = { terminal: '🖥️ Answered at the terminal', relay: `✅ ${note ?? 'Answered'}`, gone: '⌛ No longer open' }[by];
    await this.o.edit(open.message, { content: `${open.content.slice(0, 1700)}\n-# ${how}`, components: open.full ? rows([wholeButton(open.full)]) : [] });
  }

  /** A button, a menu or the text form under a request. */
  async interact(i: Interaction, action: 'answer' | 'pick' | 'write', argument: string): Promise<void> {
    const { agent } = this.o;
    const id = this.at(i.message?.id);
    const request = agent.record.requests.find((r) => r.id === id);
    if (!id || !request) return expired(i);
    // The CLI takes the first answer; a later one must not look as if it counted.
    const note = this.notes.get(id);
    if (note) return void (await i.reply({ content: `Already answered: ${note}`, ...PRIVATE, allowedMentions: { parse: [] } }));

    let settled: Promise<boolean>;
    if (request.type === 'question') {
      const { given = [] } = this.o.open[id]!;
      const question = request.questions[given.length];
      const [step, option] = argument.split('.').map(Number);
      if (!question || step !== given.length) return expired(i);
      if (action === 'write' && i.isButton()) return i.showModal(form(question, step));
      settled = this.take(id, request, i.isModalSubmit() ? { options: [], text: i.fields.getTextInputValue('text') }
        : { options: (i.isStringSelectMenu() ? i.values.map(Number) : [option!]).map((n) => question.options[n]!.id) }, i.user.id);
    } else {
      const choice = request.choices[Number(argument)];
      if (!choice) return expired(i);
      settled = this.send(id, { type: 'choice', choice: choice.id }, choice.label, i.user.id);
    }
    const [taken] = await Promise.all([settled, i.deferUpdate()]);
    if (!taken) await i.followUp({ content: 'That was already answered.', ...PRIVATE });
  }

  /** A message that replies to a request. 'buttons': it can only be answered with those. */
  async reply(message: string, text: string, user: string): Promise<'taken' | 'buttons' | undefined> {
    const id = this.at(message);
    const request = this.o.agent.record.requests.find((r) => r.id === id);
    if (!id || !request || this.notes.has(id)) return undefined;
    if (request.type !== 'question') return 'buttons';
    const question = request.questions[this.o.open[id]!.given?.length ?? 0];
    if (!question || !acceptsText(question)) return 'buttons';
    return (await this.take(id, request, { options: [], text }, user)) ? 'taken' : undefined;
  }

  /** The request that is shown in this message. */
  private at(message: string | undefined): RequestId | undefined {
    return Object.entries(this.o.open).find(([, open]) => open.message === message)?.[0];
  }

  /** The answer to the question that is open now. Then the next one is asked, or all answers are sent. */
  private async take(id: RequestId, request: Request & { type: 'question' }, answer: Given, user: string): Promise<boolean> {
    const open = this.o.open[id]!;
    const given = (open.given = [...(open.given ?? []), answer]);
    if (request.questions[given.length]) {
      await this.o.save();
      await this.o.edit(open.message, face(request, given.length));
      return true;
    }
    const labels = request.questions.map((q, n) => given[n]!.text ?? given[n]!.options.map((o) => q.options.find((c) => c.id === o)?.label ?? o).join(', '));
    const sent = await this.send(id, { type: 'answers', answers: Object.fromEntries(request.questions.map((q, n) => [q.id, given[n]!])) }, labels.join(' · '), user);
    if (!sent) open.given = given.slice(0, -1);
    return sent;
  }

  /** False if somebody was faster. */
  private async send(id: RequestId, answer: Answer, label: string, user: string): Promise<boolean> {
    this.notes.set(id, `${label.slice(0, 200)} (<@${user}>)`);
    const sent = await this.o.agent.answer(id, answer);
    if (!sent) this.notes.delete(id);
    return sent;
  }
}

const expired = async (i: Interaction): Promise<void> => void (await i.reply({ content: 'That is no longer open.', ...PRIVATE }));

const mentions = (people: string[]): string => people.map((id) => `<@${id}> `).join('');

const acceptsText = ({ freeText, options }: Question): boolean => freeText || !options.length;
const block = (text: string): string => `\`\`\`\n${text.replaceAll('```', 'ˋˋˋ')}\n\`\`\``;
const wholeButton = (id: string) => button('message', id, 'Show all of it');

/** The end of a command matters as much as its beginning. */
function shortened(text: string): string {
  if (text.length <= DETAIL_CHARS) return text;
  const start = DETAIL_CHARS - DETAIL_END;
  return `${text.slice(0, start)}\n[… ${(text.length - DETAIL_CHARS).toLocaleString('en-US')} characters not shown …]\n${text.slice(-DETAIL_END)}`;
}

/** The message for a request; for questions, the one at `step`. */
function face(request: Request, step: number, full?: string): Required<Pick<Post, 'content' | 'components'>> {
  switch (request.type) {
    case 'plan': return { content: '📋 **Go on with this plan?**', components: choices(request.choices) };
    case 'approval': return {
      content: `🔐 **${request.title}**${request.detail ? `\n${block(shortened(request.detail))}` : ''}`,
      components: [...choices(request.choices), ...(full ? rows([wholeButton(full)]) : [])],
    };
    case 'question': {
      const question = request.questions[step]!;
      const { text, options, multiple } = question;
      const count = request.questions.length > 1 ? ` (${step + 1}/${request.questions.length})` : '';
      const described = options.filter((o) => o.description).map((o) => `- **${o.label}**: ${o.description}`);
      const own = acceptsText(question) ? [button('write', step, '✏️ Own answer')] : [];
      const menu = new StringSelectMenuBuilder().setCustomId(componentId('pick', step)).setPlaceholder('Choose any number').setMinValues(1).setMaxValues(Math.max(1, Math.min(25, options.length)))
        .addOptions(options.slice(0, 25).map((o, n) => ({ label: o.label.slice(0, 100) || '…', value: String(n) })));
      return {
        content: [`❓ **${text}**${count}`, ...described].join('\n').slice(0, 1900),
        components: multiple && options.length
          ? [...rows([menu]), ...rows(own)]
          : rows([...options.slice(0, 24).map((o, n) => button('answer', `${step}.${n}`, o.label, ButtonStyle.Primary)), ...own]),
      };
    }
  }
}

const choices = (list: Choice[]) => rows(list.slice(0, 25).map((choice, n) => button('answer', n, choice.label, n === 0 ? ButtonStyle.Primary : ButtonStyle.Secondary)));

function form({ text }: Question, step: number): ModalBuilder {
  const input = new TextInputBuilder().setCustomId('text').setLabel('Your answer').setStyle(TextInputStyle.Paragraph).setRequired(true);
  return new ModalBuilder().setCustomId(componentId('write', step)).setTitle(text.slice(0, 45) || 'Answer')
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
}
