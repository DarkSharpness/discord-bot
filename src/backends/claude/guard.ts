// PreToolUse hook on Claude's native SendMessage, for agents the relay runs.
// Native SendMessage can reach every Claude session on this machine; this
// keeps a relay agent inside its Discord server:
//   - subagents, teammates and "main" (not in the session registry): allowed
//   - agents of the same server, and local sessions whitelisted for it with
//     /peers allow (exact session ids, from the directory file): allowed
//   - any other local session: denied, with the reason shown to Claude.
// argv[2] is the server's directory file (written by the relay).
import { readFileSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { localSessions, targetName } from './registry.ts';

interface Directory {
  agents?: { name: string; sessionId?: string }[];
  peers?: { sessionId: string; name: string; kind?: string }[];
}

export function decide(input: { session_id?: string; tool_name?: string; tool_input?: Record<string, unknown> }, directory: Directory | null): string | null {
  if (input.tool_name !== 'SendMessage') return null;
  const to = String(input.tool_input?.to ?? input.tool_input?.recipient ?? '');
  const name = targetName(to).toLowerCase();
  const matches = localSessions().filter((s) => s.sessionId !== input.session_id && s.name.toLowerCase() === name);
  if (!matches.length) return null; // a subagent, teammate or "main"
  const claudePeers = (directory?.peers ?? []).filter((p) => !p.kind || p.kind === 'claude');
  const allowed = new Set([
    ...(directory?.agents ?? []).map((a) => a.sessionId).filter(Boolean),
    ...claudePeers.map((p) => p.sessionId),
  ]);
  // Every session answering to that name must be allowed, so a same-named outsider cannot receive it.
  if (directory && matches.every((s) => allowed.has(s.sessionId))) return null;
  const reachable = [...(directory?.agents ?? []).map((a) => a.name), ...claudePeers.map((p) => p.name)];
  return (
    `"${targetName(to)}" is a Claude session outside this Discord server, and this agent may only message ` +
    `its own subagents and the agents of its server${reachable.length ? ` (${reachable.join(', ')})` : ''}. ` +
    'The relay owner can allow a specific local session with /peers allow.'
  );
}

export async function main(): Promise<void> {
  let reason: string | null;
  try {
    const input = JSON.parse(await text(process.stdin));
    let directory: Directory | null = null;
    try {
      directory = JSON.parse(readFileSync(process.argv[2] ?? '', 'utf8'));
    } catch {
      directory = null; // unreadable: only unregistered targets (subagents) pass
    }
    reason = decide(input, directory);
  } catch (error) {
    reason = `The relay could not check this message (${(error as Error).message}); it was not sent.`;
  }
  if (reason) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
  }
}

if (import.meta.main) await main();
