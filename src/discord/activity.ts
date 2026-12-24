// The tool calls between two replies: one message that is edited as they come,
// with the steps behind a button.
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ButtonStyle, type ButtonInteraction } from 'discord.js';
import type { Config } from '../config.ts';
import type { Step } from '../core/backend.ts';
import { activityLine, paginateActivity, stepKind, stepLabel } from '../format/activity.ts';
import { append, read } from '../host/journal.ts';
import type { Post } from './poster.ts';
import { button, PRIVATE, rows, type Row } from './ui.ts';

const EDIT_MS = 1200;
const FULL_CHARS = 1900;

/** A step has the beginning of a long message. */
const sends = (step: Step, message: string): boolean => stepKind(step) === 'message' && !!step.detail && message.trim().startsWith(step.detail);

/** The steps of one message, kept on disk for its button. */
export class StepFile {
  readonly id = randomBytes(6).toString('hex');
  readonly steps: Step[] = [];
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async add(step: Step): Promise<void> {
    if (!this.steps.length) await mkdir(this.dir, { recursive: true, mode: 0o700 });
    this.steps.push(step);
    append(join(this.dir, `${this.id}.jsonl`), step);
  }

  /** Remove the latest step that sent this message. */
  async removeSent(message: string): Promise<boolean> {
    const at = this.steps.findLastIndex((step) => sends(step, message));
    if (at < 0) return false;
    this.steps.splice(at, 1);
    await writeFile(join(this.dir, `${this.id}.jsonl`), this.steps.map((step) => `${JSON.stringify(step)}\n`).join(''));
    return true;
  }

  get button(): Row[] {
    const n = this.steps.length;
    return n ? rows([button('steps', this.id, n === 1 ? 'Show step' : `Show ${n} steps`)]) : [];
  }
}

export interface ActivityOptions {
  dir: string;
  mode(): Config['showTools'];
  post(post: Post): Promise<string>;
  edit(message: string, post: Post): Promise<void>;
  log(message: string): void;
}

export class Activity {
  private readonly o: ActivityOptions;
  private file: StepFile | undefined;
  private message: string | undefined;
  private shown = '';
  private timer: NodeJS.Timeout | undefined;
  private showing: Promise<void> = Promise.resolve();
  /** Messages that were shown before the step that sent them has come. */
  private readonly omitted = new Set<string>();

  constructor(options: ActivityOptions) {
    this.o = options;
  }

  async add(step: Step): Promise<void> {
    const mode = this.o.mode();
    if (mode === 'off') return;
    const shown = [...this.omitted].find((message) => sends(step, message));
    if (shown !== undefined) return void this.omitted.delete(shown);
    if (mode === 'full' && this.lines([...(this.file?.steps ?? []), step]).length > FULL_CHARS) await this.close();
    this.file ??= new StepFile(this.o.dir);
    await this.file.add(step);
    this.timer ??= setTimeout(() => void this.show(false), EDIT_MS);
  }

  /** This message has a post of its own, so the step that sent it is not shown. The step may have come already or follow. */
  async omit(message: string): Promise<void> {
    if (!(await this.file?.removeSent(message))) return void this.omitted.add(message);
    if (this.file!.steps.length || this.message) return;
    clearTimeout(this.timer);
    this.timer = this.file = undefined;
  }

  /** The turn is over: what has not come by now does not come any more. */
  async endTurn(): Promise<void> {
    await this.close();
    this.omitted.clear();
  }

  /** Whatever is shown next comes below; later steps start a new message. */
  async close(): Promise<void> {
    if (!this.file?.steps.length) return this.showing;
    await this.show(true);
  }

  private lines(steps: readonly Step[]): string {
    return steps.map((step) => `-# 🔧 ${stepLabel(step)}`).join('\n');
  }

  private show(done: boolean): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const file = this.file!;
    if (done) this.file = undefined;
    // This is decoration: a failure must not hold up the replies.
    this.showing = this.showing.then(() => this.draw(file, done)).catch((error: Error) => this.o.log(`tool calls not shown: ${error.message}`));
    return this.showing;
  }

  private async draw(file: StepFile, done: boolean): Promise<void> {
    const full = this.o.mode() === 'full';
    const content = (full ? this.lines(file.steps) : activityLine(file.steps, done)).slice(0, 2000);
    const post = { content, components: full ? [] : file.button };
    if (content !== this.shown) {
      if (this.message) await this.o.edit(this.message, post);
      else this.message = await this.o.post(post);
      this.shown = content;
    }
    if (done) [this.message, this.shown] = [undefined, ''];
  }
}

/** The "Show steps" button, and the buttons in the private card it opens. `argument`: `<file>[.<s|d>.<page>]`. */
export async function showSteps(i: ButtonInteraction, argument: string, dir: string, cwd: string): Promise<void> {
  const [id = '', view, page = '0'] = argument.split('.');
  const { entries } = /^[0-9a-f]+$/.test(id) ? await read(join(dir, `${id}.jsonl`)) : { entries: [] };
  const steps = entries.map((e) => e.record as unknown as Step);
  if (!steps.length) return void (await i.reply({ content: 'Those steps are no longer available.', ...PRIVATE }));
  const details = view === 'd';
  const source = view ? i.message.content.match(/https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+/)?.[0] : i.message.url;
  const shown = paginateActivity(steps, details ? 'details' : 'summary', Number(page) || 0, cwd, undefined, source);
  const at = (p: number) => `${id}.${details ? 'd' : 's'}.${p}`;
  const card = {
    content: shown.content,
    components: rows([
      ...(shown.totalPages > 1
        ? [
            button('steps', at(shown.page - 1), '◀ Prev').setDisabled(shown.page === 0),
            button('steps', at(shown.page + 1), 'Next ▶').setDisabled(shown.page >= shown.totalPages - 1),
          ]
        : []),
      button('steps', `${id}.${details ? 's' : 'd'}.0`, details ? '📋 Summary' : '🔍 View details', details ? ButtonStyle.Secondary : ButtonStyle.Primary),
    ]),
    allowedMentions: { parse: [] },
  };
  await (view ? i.update(card) : i.reply({ ...card, ...PRIVATE }));
}
