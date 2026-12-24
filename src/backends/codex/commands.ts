// Which running commands does the agent wait for, and which has it put in the
// background? Codex does not say, and an interrupt ends neither. It tells when a
// command starts, when a step of the agent is over, and when the agent has waited
// for a command once more (after that wait).
import type { Json } from '../journal-session.ts';

interface Running {
  item: Json;
  /** The step in which the agent started it or last waited for it. */
  step: number;
  /** The agent came back to wait for it. */
  awaited: boolean;
  background: boolean;
}

/** What the agent says or thinks between two waits. Everything else is another thing it does. */
const WORDS = new Set(['agentMessage', 'reasoning', 'userMessage']);

export class Commands {
  private readonly running = new Map<string, Running>();
  private step = 0;

  started(item: Json): void {
    for (const command of this.running.values()) {
      if (command.step === this.step) continue; // started side by side
      if (!WORDS.has(item.type) || !command.awaited) command.background = true;
    }
    if (item.type === 'commandExecution') this.running.set(item.id, { item, step: this.step, awaited: false, background: false });
  }

  completed(id: string): void {
    this.running.delete(id);
  }

  awaited(id: string): void {
    const command = this.running.get(id);
    if (command) Object.assign(command, { step: this.step, awaited: true, background: false });
  }

  stepEnded(): void {
    this.step++;
  }

  /** The turn is over: returns what still runs, and forgets it. */
  take(): { foreground: Json[]; background: Json[] } {
    const all = [...this.running.values()];
    this.running.clear();
    return { foreground: all.filter((c) => !c.background).map((c) => c.item), background: all.filter((c) => c.background).map((c) => c.item) };
  }
}
