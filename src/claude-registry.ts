// Claude Code registers every running session in <config>/sessions/<pid>.json;
// that registry is how sessions find each other for native SendMessage.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface LocalSession {
  pid: number;
  sessionId: string;
  name: string;
  cwd: string;
  status?: string;
}

export const claudeConfigDir = () => process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');

/** Live Claude sessions on this machine (registry entries whose process still exists). */
export function localSessions(): LocalSession[] {
  const dir = join(claudeConfigDir(), 'sessions');
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return [];
  }
  const sessions: LocalSession[] = [];
  for (const name of names) {
    try {
      const s = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      const pid = Number(s.pid);
      if (!s.sessionId || !existsSync(`/proc/${pid}`)) continue;
      sessions.push({ pid, sessionId: String(s.sessionId), name: String(s.name ?? ''), cwd: String(s.cwd ?? ''), status: s.status });
    } catch {
      // A registry file being rewritten: skip it.
    }
  }
  return sessions;
}

/** The name part of a SendMessage target: `worker [3fa9c1]` → `worker`. */
export const targetName = (to: string) => to.replace(/\s*\[[^\]]*\]\s*$/, '').trim();
