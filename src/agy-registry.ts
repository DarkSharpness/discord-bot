// Local Antigravity CLI (`agy`) conversations on this machine.
// Reads only directory names and transcript mtimes under brain/<uuid>/ — never
// reads conversation content.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface LocalAgySession {
  sessionId: string;
  mtimeMs: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const agyBrainDir = () => join(homedir(), '.gemini', 'antigravity-cli', 'brain');

/** Recent local agy conversations sorted newest-first (by transcript mtime). */
export function localAgySessions(limit = 30): LocalAgySession[] {
  const dir = agyBrainDir();
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => UUID.test(n));
  } catch {
    return [];
  }
  const sessions: LocalAgySession[] = [];
  for (const id of names) {
    try {
      const t = join(dir, id, '.system_generated', 'logs', 'transcript_full.jsonl');
      if (!existsSync(t)) continue;
      sessions.push({ sessionId: id, mtimeMs: statSync(t).mtimeMs });
    } catch {}
  }
  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return limit > 0 ? sessions.slice(0, limit) : sessions;
}

/** True if `sessionId` is a valid local agy conversation on disk. */
export function hasAgySession(sessionId: string): boolean {
  if (!UUID.test(sessionId)) return false;
  return existsSync(join(agyBrainDir(), sessionId));
}
