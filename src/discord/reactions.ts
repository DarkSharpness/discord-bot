// The relay's emojis on a message to an agent. Discord changes one emoji per request and lets few of them through,
// so a state that will be over in a moment is not shown at all.
import { isSettled, isWaiting, type Input, type InputState } from '../core/input.ts';
import type { Chat } from './chat.ts';

/** ↩️ takes it back; ⏩ puts it before the running turn. */
const BUTTONS = ['↩️', '⏩'];
const REACTION: Record<Exclude<InputState['type'], 'queued'>, string[]> = {
  sending: ['📬'],
  read: ['👀'],
  done: ['✅'],
  interrupted: ['⏹️'],
  recalled: ['🗑️'],
  failed: ['❌'],
  unknown: ['❓'],
};

/** How long a message may stay without an emoji when the agent should read it at once. */
export const PATIENCE_MS = 3000;

export interface ReactionsOptions {
  chat: Pick<Chat, 'reactions' | 'react' | 'unreact'>;
  /** Whether the agent should read it in a moment, because nothing is in its way. */
  soon(input: Input): boolean;
  canHurry(): boolean;
  /** Messages whose emojis may not be right yet. Stored, so that a restart does not leave them so. */
  open(refs: string[]): void;
  log(message: string): void;
}

/** The next request on the way from the emojis that are there to those that should be. */
export function nextChange(there: ReadonlySet<string>, wanted: readonly string[]): { add: string } | { remove: string } | undefined {
  const stale = [...there].filter((emoji) => !wanted.includes(emoji));
  // A button that does nothing any more goes first.
  const button = stale.find((emoji) => BUTTONS.includes(emoji));
  if (button) return { remove: button };
  const missing = wanted.find((emoji) => !there.has(emoji));
  if (missing) return { add: missing };
  return stale[0] ? { remove: stale[0] } : undefined;
}

export class Reactions {
  private readonly o: ReactionsOptions;
  /** What is on each message. Discord's own reports of it come late. */
  private readonly there = new Map<string, Set<string>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** Expected to be read at once, but were not. */
  private readonly late = new Set<string>();
  private readonly painting = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(options: ReactionsOptions) {
    this.o = options;
  }

  /** Call this whenever the state of an input may have changed. Nothing waits for its emojis. */
  update(input: Input): void {
    const ref = input.ref!;
    if (this.stopped) return;
    if (!this.o.soon(input)) {
      this.late.delete(ref);
      clearTimeout(this.timers.get(ref));
      this.timers.delete(ref);
    } else if (!this.late.has(ref)) {
      if (this.timers.has(ref)) return;
      this.timers.set(ref, setTimeout(() => {
        this.timers.delete(ref);
        this.late.add(ref);
        this.update(input);
      }, PATIENCE_MS).unref());
      return this.changed();
    }
    // One at a time for each message; what is under way looks at the state before every request.
    if (this.painting.has(ref)) return;
    this.painting.set(ref, this.paint(input, ref).finally(() => {
      this.painting.delete(ref);
      this.changed();
      const [there, wanted] = [this.there.get(ref), this.wanted(input)];
      // The state may have changed after the last look.
      if (there && wanted && nextChange(there, wanted)) this.update(input);
      else if (isSettled(input)) this.there.delete(ref);
    }));
    this.changed();
  }

  /** Resolves once everything that is under way has been changed. */
  async done(): Promise<void> {
    while (this.painting.size) await Promise.all(this.painting.values());
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
  }

  private changed(): void {
    if (!this.stopped) this.o.open([...new Set([...this.timers.keys(), ...this.painting.keys()])]);
  }

  /** Undefined: leave it as it is for now. */
  private wanted(input: Input): string[] | undefined {
    if (this.stopped || (this.o.soon(input) && !this.late.has(input.ref!))) return undefined;
    if (isWaiting(input) || input.state.type === 'queued') return ['⏳', '↩️', ...(this.o.canHurry() ? ['⏩'] : [])];
    return REACTION[input.state.type];
  }

  private async paint(input: Input, ref: string): Promise<void> {
    const { chat } = this.o;
    try {
      const there = this.there.get(ref) ?? new Set(await chat.reactions(ref));
      this.there.set(ref, there);
      for (;;) {
        const wanted = this.wanted(input);
        const change = wanted && nextChange(there, wanted);
        if (!change) return;
        if ('add' in change) {
          await chat.react(ref, change.add);
          there.add(change.add);
        } else {
          await chat.unreact(ref, change.remove);
          there.delete(change.remove);
        }
      }
    } catch (error) {
      // The message may have been deleted, and nothing depends on a reaction.
      this.there.delete(ref);
      this.o.log(`no reaction: ${(error as Error).message}`);
    }
  }
}
