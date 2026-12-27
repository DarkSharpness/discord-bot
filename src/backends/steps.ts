import { relative, isAbsolute } from 'node:path';

const clip = (s: string, n = 120) => {
  const line = s.split('\n').find((l) => l.trim()) ?? '';
  const more = s.trim().includes('\n') || line.length > n;
  return (line.length > n ? line.slice(0, n - 1) : line).trim() + (more ? '…' : '');
};

const shortPath = (p: string, cwd: string) => {
  if (!isAbsolute(p)) return p;
  const r = relative(cwd, p);
  return r && !r.startsWith('..') ? r : p;
};

/** One-line, human-readable description of a tool call. */
export function summarizeTool(name: string, input: unknown, cwd: string): string {
  const detail = toolDetail(input, cwd);
  return detail ? `${name} · ${clip(detail)}` : name;
}

/** A tool call's main argument in full (command, path, pattern, …), for the expanded activity view. */
export function toolDetail(input: unknown, cwd: string, max = 1500): string | undefined {
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const str = (key: string) => (typeof args[key] === 'string' ? (args[key] as string) : undefined);
  const cmd = str('command') ?? str('cmd') ?? (Array.isArray(args.command) ? args.command.join(' ') : undefined);
  const path = str('file_path') ?? str('path') ?? str('notebook_path');
  const detail =
    cmd ??
    (path && shortPath(path, cwd)) ??
    str('pattern') ??
    str('url') ??
    str('query') ??
    str('description') ??
    str('prompt') ??
    str('message') ??
    str('task') ??
    (typeof input === 'string' ? input : undefined);
  return detail?.trim() ? detail.trim().slice(0, max) : undefined;
}

/** A tool call as the relay shows it. `max`: a person who has to allow it must be able to see all of it. */
export function stepOf(name: string, input: unknown, cwd: string, max?: number): { summary: string; detail?: string; description?: string } {
  const detail = toolDetail(input, cwd, max);
  const description = (input as { description?: unknown } | null)?.description;
  return {
    summary: summarizeTool(name, input, cwd),
    ...(detail && { detail }),
    ...(typeof description === 'string' && description.trim() && { description: description.trim() }),
  };
}
