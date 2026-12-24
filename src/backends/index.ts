import type { Backend } from '../core/backend.ts';
import type { Tmux } from '../host/tmux.ts';
import { AgyBackend } from './agy/agy.ts';
import { ClaudeBackend, INHERITED_IDENTITY } from './claude/claude.ts';
import { CodexBackend } from './codex/codex.ts';

const BACKENDS = { claude: ClaudeBackend, codex: CodexBackend, agy: AgyBackend };

/** Variables of a CLI session the relay may have been started from. They must not reach the agents. */
export { INHERITED_IDENTITY };

/** One backend per CLI, with the command and extra arguments from the configuration. */
export function createBackends(tmux: Tmux, config: Record<string, { command: string; args: string[] }>): Map<string, Backend> {
  return new Map(Object.entries(BACKENDS).map(([name, Type]) => [name, new Type(tmux, { command: config[name]?.command ?? name, args: config[name]?.args ?? [] })]));
}
