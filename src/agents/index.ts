import { agy } from './agy.ts';
import { claude } from './claude.ts';
import { codex } from './codex.ts';
import type { AgentAdapter } from './types.ts';

/** Register new agents here; everything else is agent-agnostic. */
export const adapters: Record<string, AgentAdapter> = { claude, codex, agy };

export function adapterFor(kind: string): AgentAdapter {
  const adapter = adapters[kind];
  if (!adapter) throw new Error(`Unknown agent kind "${kind}". Known: ${Object.keys(adapters).join(', ')}`);
  return adapter;
}

export type { AgentAdapter } from './types.ts';
