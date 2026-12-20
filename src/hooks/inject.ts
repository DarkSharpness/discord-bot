import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Record subagent conversation IDs for this agent so agy-guard allows parent -> subagent native send_message. */
export function recordAgyChild(event: Record<string, unknown>, stateDir: string | undefined): void {
  if (!stateDir) return;
  const conversationId = typeof event.conversationId === 'string' ? event.conversationId : '';
  const rootId = typeof event.rootConversationId === 'string' ? event.rootConversationId : '';
  if (!conversationId || !rootId || conversationId === rootId) return;
  const file = join(stateDir, 'children.json');
  let list: string[] = [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) list = parsed.map(String);
  } catch {}
  if (list.includes(conversationId)) return;
  list.push(conversationId);
  if (list.length > 500) list = list.slice(-500);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(list)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * For agy's PreInvocation hook: inject `<stateDir>/instructions.txt` as a
 * SYSTEM_MESSAGE step once per (conversationId, instructions hash), ignoring
 * subagents and non-zero invocations.
 */
export function agyInjection(event: Record<string, unknown>, stateDir: string | undefined): string | null {
  if (!stateDir || event.hookEventName !== 'PreInvocation' || event.invocationNum !== 0) return null;
  const conversationId = typeof event.conversationId === 'string' ? event.conversationId : '';
  const rootId = typeof event.rootConversationId === 'string' ? event.rootConversationId : '';
  if (!conversationId || (rootId && conversationId !== rootId)) return null;

  let instructions = '';
  try {
    instructions = readFileSync(join(stateDir, 'instructions.txt'), 'utf8').trim();
  } catch {
    return null;
  }
  if (!instructions) return null;

  const hash = createHash('sha256').update(instructions).digest('hex').slice(0, 16);
  const stateFile = join(stateDir, 'injected.json');
  let injected: Record<string, string> = {};
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (parsed && typeof parsed === 'object') injected = parsed as Record<string, string>;
  } catch {}
  if (injected[conversationId] === hash) return null;

  injected[conversationId] = hash;
  const tmp = `${stateFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(injected, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, stateFile);
  return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: instructions } }] });
}
