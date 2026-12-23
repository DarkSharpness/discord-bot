import { UserError } from './agent-session.ts';

// Persist the CLI mode only. Old records must launch exactly as they did before.
type Launch = { kind: string; mode?: string };
export const profiles = ['plan', 'trusted'] as const;

export function nativeMode(kind: string, profile: string): string {
  if (profile === 'plan') return kind === 'codex' ? 'read-only' : 'plan';
  if (profile === 'trusted') return kind === 'claude' ? 'auto' : 'bypass';
  throw new UserError('Choose plan or trusted.');
}

export function profileOf({ kind, mode }: Launch) {
  // Both interactive adapters historically launched with bypass when unset.
  const effective = mode ?? (kind === 'claude' ? undefined : 'bypass');
  return profiles.find(p => nativeMode(kind, p) === effective);
}

export function modeLabel(agent: Launch): string {
  const mode = agent.mode ?? (agent.kind === 'claude' ? 'CLI default' : 'bypass');
  const profile = profileOf(agent) ?? 'legacy';
  return profile === mode ? profile : `${profile} (${mode})`;
}

export function childMode(parent: Launch, kind: string, unattended = false): string | undefined {
  const profile = profileOf(parent);
  if (profile) return nativeMode(kind, profile);
  if (!unattended && kind === parent.kind) return parent.mode;
  throw new UserError('Select plan or trusted with /restart before spawning from a legacy mode.');
}

export function canContinue(parent: Launch | undefined, child: Launch): boolean {
  // An old non-interactive command without a mode used local CLI defaults.
  if (!parent || !child.mode) return false;
  const profile = profileOf(parent);
  const required = profileOf(child);
  return !!profile && (required === 'plan' || (profile === 'trusted' && required === 'trusted'));
}
