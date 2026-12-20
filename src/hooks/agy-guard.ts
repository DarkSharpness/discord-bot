// PreToolUse hook on agy's native send_message, for agents the relay runs.
// Native send_message takes a conversationId UUID; this keeps a relay agent
// inside its Discord server:
//   - own subagents (tracked in <RELAY_STATE>/children.json) and parent/root: allowed
//   - agents of the same server (directory.agents[].sessionId): allowed
//   - local non-relay agy sessions whitelisted with /peers allow (directory.peers): allowed
//   - cross-server relay agents and any other conversation: denied (cross-server
//     relay agents are reached only through the relay MCP send_message tool).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';

export interface AgyGuardInput {
  conversationId?: string;
  rootConversationId?: string;
  toolCall?: { name?: string; args?: Record<string, unknown> };
}

export interface AgyGuardDirectory {
  agents?: { name: string; sessionId?: string }[];
  peers?: { sessionId: string; name: string; kind?: string }[];
}

export function decideAgy(input: AgyGuardInput, directory: AgyGuardDirectory | null, children: ReadonlySet<string>): string | null {
  if (input.toolCall?.name !== 'send_message') return null;
  const args = input.toolCall.args ?? {};
  const recipient = String(args.Recipient ?? args.recipient ?? '').trim();
  if (!recipient) return null;
  if (recipient === input.conversationId || (input.rootConversationId && recipient === input.rootConversationId)) return null;
  if (children.has(recipient)) return null;

  const allowed = new Set<string>([
    ...(directory?.agents ?? []).map((a) => a.sessionId).filter((s): s is string => !!s),
    ...(directory?.peers ?? []).filter((p) => !p.kind || p.kind === 'agy').map((p) => p.sessionId),
  ]);
  if (directory && allowed.has(recipient)) return null;

  const reachable = [
    ...(directory?.agents ?? []).map((a) => a.name),
    ...(directory?.peers ?? []).filter((p) => !p.kind || p.kind === 'agy').map((p) => p.name),
  ];
  return (
    `Conversation "${recipient}" is outside this Discord server. This agent may only use native send_message for ` +
    `its own subagents, agents of this server, or local agy sessions allowed with /peers allow` +
    `${reachable.length ? ` (${reachable.join(', ')})` : ''}. ` +
    'For cross-server relay agents, use the relay MCP send_message tool.'
  );
}

function readChildren(stateDir: string | undefined): Set<string> {
  if (!stateDir) return new Set();
  try {
    const arr = JSON.parse(readFileSync(join(stateDir, 'children.json'), 'utf8'));
    return new Set(Array.isArray(arr) ? arr.map(String) : []);
  } catch {
    return new Set();
  }
}

if (import.meta.main) {
  let reason: string | null;
  try {
    const input = JSON.parse(await text(process.stdin)) as AgyGuardInput;
    let directory: AgyGuardDirectory | null = null;
    try {
      const dirFile = process.argv[2] || process.env.RELAY_DIRECTORY || '';
      if (dirFile) directory = JSON.parse(readFileSync(dirFile, 'utf8'));
    } catch {
      directory = null;
    }
    reason = decideAgy(input, directory, readChildren(process.env.RELAY_STATE));
  } catch (error) {
    reason = `The relay could not check this message (${(error as Error).message}); it was not sent.`;
  }
  if (reason) {
    process.stdout.write(`${JSON.stringify({ decision: 'deny', reason })}\n`);
  }
}
