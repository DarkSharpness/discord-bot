// Instructions at the end of a conversation. Claude Code records its system prompt with the first request and sends
// that record until the conversation is compacted, in forks too: other text given at a later launch is ignored.
// What a hook adds to a prompt is read at once, and leaves the cached conversation before it as it is.

export const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** What a hook prints to add `note`. */
export const noteOutput = (note: string): object => ({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: note } });

export const onPrompt = (command: string): object => ({ UserPromptSubmit: [{ hooks: [{ type: 'command', command, timeout: 10 }] }] });

/** Prints the file, but only for the first who asks. */
export const sayOnce = (file: string): string => `mv ${quote(file)} ${quote(`${file}.said`)} 2>/dev/null && cat ${quote(`${file}.said`)} || true`;
