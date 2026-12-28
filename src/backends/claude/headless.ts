// One-shot runs of Claude Code on a copy of a session.
import { randomUUID } from 'node:crypto';
import { ASK_INSTRUCTIONS, type Point, type SessionId, type SessionRef } from '../../core/backend.ts';
import { runToEnd } from '../../host/process.ts';
import { noteOutput, onPrompt, quote } from './note.ts';

const TIMEOUT_MS = 10 * 60_000;

/** What a side question may use: look, never change. */
const READ_ONLY_TOOLS = [
  'Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch',
  ...['git log', 'git diff', 'git show', 'git status', 'git blame', 'ls', 'cat', 'head', 'tail', 'wc', 'rg'].map((c) => `Bash(${c}:*)`),
];

/** Continue a copy of the session with one prompt. It may use only `tools` and never asks. */
async function continueCopy(binary: string, { session, cwd, model, effort }: SessionRef, prompt: string, tools: string[], extra: string[] = []): Promise<{ text: string; session: SessionId }> {
  const copy = randomUUID();
  const argv = [
    '-p', '--resume', session, '--fork-session', '--session-id', copy, '--output-format', 'json',
    '--permission-mode', 'dontAsk', ...(tools.length ? ['--allowedTools', tools.join(',')] : []),
    ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), ...extra,
  ];
  const { stdout, stderr, code } = await runToEnd(binary, argv, { cwd, input: prompt, timeoutMs: TIMEOUT_MS });
  let result: { result?: unknown; is_error?: boolean };
  try {
    result = JSON.parse(stdout);
  } catch {
    throw new Error((stderr || stdout).trim().slice(0, 500) || `claude exited with ${code}`);
  }
  if (result.is_error || typeof result.result !== 'string') throw new Error(String(result.result ?? 'no answer').slice(0, 500));
  return { text: result.result, session: copy };
}

export const askCopy = (binary: string, ref: SessionRef, question: string) =>
  continueCopy(binary, ref, question, READ_ONLY_TOOLS, ['--settings', JSON.stringify({ hooks: onPrompt(`printf %s ${quote(JSON.stringify(noteOutput(ASK_INSTRUCTIONS)))}`) })]);

/**
 * A copy that ends at `at`. The interactive CLI ignores --resume-session-at [T
 * 2.1.358], so the copy is made in print mode, which needs one short turn.
 */
export async function copyUpTo(binary: string, ref: SessionRef, at: Point): Promise<SessionId> {
  const marker = '[relay] This conversation was forked here from an earlier point. What came after this point in the original is not part of this one. Reply only: ok';
  return (await continueCopy(binary, ref, marker, [], ['--resume-session-at', at])).session;
}
