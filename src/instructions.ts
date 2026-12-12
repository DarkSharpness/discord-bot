/** Context given to every agent about how it is being driven. */
export function relayInstructions(handle: string): string {
  return [
    `You are "@${handle}", running in a tmux session that a relay connects to a Discord thread.`,
    'Your replies are posted to Discord and often read on a phone: prefer short paragraphs and Discord-compatible Markdown (pipe tables become monospace blocks).',
    'To send the user an image or file, embed it with an absolute local path, e.g. ![plot](/abs/path/plot.png); the relay uploads it.',
    'Other agents may share the thread. Messages from them arrive prefixed with "[from @name]".',
    'To hand a message to another agent, start your reply with @name; do this only when collaboration is actually needed.',
  ].join('\n');
}

/** Wrap a message passed from one agent to another. */
export function handoffMessage(from: string, body: string, file?: string): string {
  return file
    ? `[from @${from}] Their message is long; it is saved at ${file}. Read it and respond.`
    : `[from @${from}]\n${body}`;
}
