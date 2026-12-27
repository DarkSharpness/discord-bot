import type { Event } from '../core/backend.ts';
import { JournalSession, type Json } from './journal-session.ts';

/** Records that are only for the link itself. */
const INTERNAL = new Set(['started', 'context', 'model', 'effort', 'failed']);

/** A session behind a host process of ours (see hosted.ts), which reports events as they are. */
export abstract class HostedSession extends JournalSession {
  protected translator() {
    return (record: Json): Event | undefined => {
      if (record.type === 'taken') return { type: 'input-taken', input: record.id };
      return INTERNAL.has(record.type) ? undefined : (record as Event);
    };
  }
}
