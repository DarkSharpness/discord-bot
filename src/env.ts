/**
 * Identity a Claude Code session hands to its children. If the relay (or the
 * tmux server, which snapshots the environment of whoever started it) carries
 * these, every agent it launches believes it is a child of that session: it
 * takes its name, shares its Remote Control session (renaming one renames
 * both) and its messaging socket. Agents must be sessions of their own.
 */
const INHERITED = /^(CLAUDECODE|CLAUDE_CODE_\w+|CLAUDE_PID|CLAUDE_JOB_DIR|CLAUDE_EFFORT|AI_AGENT)$/;

/** Whether `name` is session identity that must not be inherited. CLAUDE_CONFIG_DIR and the like are kept. */
export const isInheritedIdentity = (name: string): boolean => INHERITED.test(name);

/** Drop inherited session identity from this process, so nothing it spawns gets it. */
export function scrubEnvironment(env: NodeJS.ProcessEnv = process.env): string[] {
  const removed = Object.keys(env).filter(isInheritedIdentity);
  for (const name of removed) delete env[name];
  return removed;
}

/** `env -u …` prefix that drops `names` (plus whatever is in this process) from a command's environment. */
export function unsetPrefix(names: Iterable<string>, keep: Iterable<string> = []): string[] {
  const kept = new Set(keep);
  const all = new Set([...names, ...Object.keys(process.env)].filter((n) => isInheritedIdentity(n) && !kept.has(n)));
  return all.size ? ['env', ...[...all].sort().flatMap((n) => ['-u', n])] : [];
}
