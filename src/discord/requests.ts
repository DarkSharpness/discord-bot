// What an agent asks a person: questions, permission prompts and plans, as a
// message with buttons. Several questions are asked one after the other.
import {
  ActionRowBuilder, ButtonStyle, ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
  type ButtonInteraction, type ModalSubmitInteraction, type StringSelectMenuInteraction,
} from 'discord.js';
import type { Agent } from '../core/agent.ts';
import type { Answer, Choice, Question, Request, RequestId } from '../core/backend.ts';
import { isHopeless } from './chat.ts';
import type { Post } from './poster.ts';
import { button, componentId, PRIVATE, rows } from './ui.ts';

/** A request that is shown, by its message. */
export interface OpenRequest {
  message: string;
  content: string;
  /** Since when it is shown. */
  at: number;
  /** Who was mentioned. */
  person?: string;
  /** People were reminded of it. */
  reminded?: true;
}

const REMIND_MS = 10 * 60_000;

const WHAT: Record<Request['type'], string> = { question: 'a question', approval: 'a permission prompt', plan: 'a plan' };

type Given = { options: string[]; text?: string };
type Interaction = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction;

export interface RequestsOptions {
  agent: Agent;
  /** Part of the thread's record. */
  open: Record<RequestId, OpenRequest>;
  post(post: Post): Promise<string>;
  edit(message: string, post: Post): Promise<void>;
  link(message: string): string;
  /** Store `open`. */
  save(): Promise<void>;
}

export class Requests {
  private readonly o: RequestsOptions;
  /** Answers to the first questions of a request. Lost with the relay; they are asked again then. */
  private readonly given = new Map<RequestId, Given[]>();
  /** Who answered what, until the CLI confirms it. */
  private readonly notes = new Map<RequestId, string>();

  constructor(options: RequestsOptions) {
    this.o = options;
  }

  async show(request: Request, ping: string | undefined): Promise<void> {
    if (this.o.open[request.id]) return;
    const { content, components } = face(request, 0);
    const text = `${ping ? `<@${ping}> ` : ''}${content}`.slice(0, 2000);
    this.o.open[request.id] = { message: await this.o.post({ content: text, components, ping: ping ? [ping] : [] }), content: text, at: Date.now(), ...(ping && { person: ping }) };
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
      const { person } = open;
      try {
        await this.o.post({ content: `⏰ ${person ? `<@${person}> ` : ''}**${this.o.agent.record.name}** still waits for an answer to ${link}.`, ping: person ? [person] : [] });
      } catch (error) {
        if (!isHopeless(error)) delete open.reminded; // next time
        throw error;
      }
    }
  }

  async close(id: RequestId, by: 'terminal' | 'relay' | 'gone'): Promise<void> {
    const open = this.o.open[id];
    const note = this.notes.get(id);
    this.given.delete(id);
    this.notes.delete(id);
    if (!open) return;
    delete this.o.open[id];
    const how = { terminal: '🖥️ Answered at the terminal', relay: `✅ ${note ?? 'Answered'}`, gone: '⌛ No longer open' }[by];
    await this.o.edit(open.message, { content: `${open.content.slice(0, 1700)}\n-# ${how}`, components: [] });
  }

  /** A button, a menu or the text form under a request. */
  async interact(i: Interaction, action: 'answer' | 'pick' | 'write', argument: string): Promise<void> {
    const { agent } = this.o;
    const id = Object.entries(this.o.open).find(([, open]) => open.message === i.message?.id)?.[0];
    const request = agent.record.requests.find((r) => r.id === id);
    if (!id || !request) return expired(i);
    if (request.type !== 'question') {
      const choice = request.choices[Number(argument)];
      if (choice) await this.send(i, id, { type: 'choice', choice: choice.id }, choice.label);
      return;
    }

    const given = this.given.get(id) ?? [];
    const question = request.questions[given.length];
    const [step, option] = argument.split('.').map(Number);
    if (!question || step !== given.length) return expired(i);
    if (action === 'write' && i.isButton()) return i.showModal(form(question, step));
    given.push(
      i.isModalSubmit() ? { options: [], text: i.fields.getTextInputValue('text') }
        : { options: (i.isStringSelectMenu() ? i.values.map(Number) : [option!]).map((n) => question.options[n]!.id) });
    this.given.set(id, given);
    const next = request.questions[given.length];
    if (next) {
      const { content, components } = face(request, given.length);
      await i.deferUpdate();
      return this.o.edit(this.o.open[id]!.message, { content, components });
    }
    const labels = request.questions.map((q, n) => given[n]!.text ?? given[n]!.options.map((o) => q.options.find((c) => c.id === o)?.label ?? o).join(', '));
    await this.send(i, id, { type: 'answers', answers: Object.fromEntries(request.questions.map((q, n) => [q.id, given[n]!])) }, labels.join(' · '));
  }

  private async send(i: Interaction, id: RequestId, answer: Answer, label: string): Promise<void> {
    await i.deferUpdate();
    this.notes.set(id, `${label.slice(0, 200)} (<@${i.user.id}>)`);
    if (!(await this.o.agent.answer(id, answer))) await i.followUp({ content: 'That was already answered.', ...PRIVATE });
  }
}

const expired = async (i: Interaction): Promise<void> => void (await i.reply({ content: 'That is no longer open.', ...PRIVATE }));

/** The message for a request; for questions, the one at `step`. */
function face(request: Request, step: number): Required<Pick<Post, 'content' | 'components'>> {
  switch (request.type) {
    case 'plan': return { content: '📋 **Go on with this plan?**', components: choices(request.choices) };
    case 'approval': return {
      content: `🔐 **${request.title}**${request.detail ? `\n\`\`\`\n${request.detail.replaceAll('```', 'ˋˋˋ').slice(0, 1500)}\n\`\`\`` : ''}`,
      components: choices(request.choices),
    };
    case 'question': {
      const question = request.questions[step]!;
      const { text, options, multiple, freeText } = question;
      const count = request.questions.length > 1 ? ` (${step + 1}/${request.questions.length})` : '';
      const described = options.filter((o) => o.description).map((o) => `- **${o.label}**: ${o.description}`);
      const own = freeText || !options.length ? [button('write', step, '✏️ Own answer')] : [];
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
