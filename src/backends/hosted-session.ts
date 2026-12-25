import type { Event } from '../core/backend.ts';
import { UserError } from '../core/errors.ts';
import { JournalSession, type Json } from './journal-session.ts';

/** Records that are only for the link itself. */
const INTERNAL = new Set(['started', 'context', 'effort', 'failed']);
const EFFORT_MS = 15_000;

/** A session behind a host process of ours (see hosted.ts), which reports events as they are. */
export abstract class HostedSession extends JournalSession {
  async setEffort(effort: string): Promise<void> {
    const answer = await this.ask({ type: 'effort', effort }, EFFORT_MS);
    if (answer?.type === 'effort') return;
    throw new UserError(answer ? String(answer.reason) : 'The running process did not confirm the new effort (it may predate live /effort; use /restart once).');
  }

  protected translator() {
    return (record: Json): Event | undefined => {
      if (record.type === 'taken') return { type: 'input-taken', input: record.id };
      return INTERNAL.has(record.type) ? undefined : (record as Event);
    };
  }
}
