// Decides about agy's native send_message, for agents the relay runs. It takes a
// conversation id; this keeps a relay agent inside its Discord server:
//   - own subagents and parent/root: allowed
//   - agents of the same server (directory.agents[].sessionId): allowed
//   - local non-relay agy sessions whitelisted with /peers allow (directory.peers): allowed
//   - any other conversation: denied (relay agents of other servers are reached
//     only through the relay's MCP tool send_message).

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
