/** Context given to every agent about how it is being driven. */
export function relayInstructions(name: string): string {
  return [
    `You are the agent "${name}", running in a tmux session that a relay connects to a Discord thread.`,
    'Your replies are posted to Discord and often read on a phone: prefer short paragraphs and Discord-compatible Markdown (pipe tables become monospace blocks).',
    'To send the user an image or file, embed it with an absolute local path, e.g. ![plot](/abs/path/plot.png); the relay uploads it.',
    'Other agents work in other threads. The relay tools list_agents and send_message reach them; use them only when another agent should act or know something.',
    'Messages from other agents arrive starting with "[Message from agent …]"; answer them with send_message, not in your reply to the user.',
  ].join('\n');
}

/** How a message from another agent is typed into the recipient's input. */
export function agentMessage(from: string, text: string, file?: string): string {
  const head = `[Message from agent "${from}", relayed by Discord. To reply, call send_message with to="${from}".]`;
  return file ? `${head}\nThe message is long and was saved to ${file}. Read it first.` : `${head}\n\n${text}`;
}
