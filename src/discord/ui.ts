// Buttons and other small pieces of messages. A component's id is
// `agent:<action>:<argument>`; it belongs to the agent of the thread it is in.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type MessageActionRowComponentBuilder } from 'discord.js';

/** Only the person who asked sees the reply. */
export const PRIVATE = { flags: MessageFlags.Ephemeral } as const;

export type Row = ActionRowBuilder<MessageActionRowComponentBuilder>;

export type Action =
  | 'answer' | 'pick' | 'write' // a question, see requests.ts
  | 'resolve' // an input whose fate is unknown
  | 'message' | 'source' // a text behind a button, see folded.ts
  | 'steps' | 'subagents' | 'stop-subagent'
  | 'todo' // the list of /todo, see commands/todo.ts
  | 'todo-drop' // under the line that says it was noted
  | 'screen' | 'key'
  | 'look' // opens the screen from a notice
  | 'terminal' // the command that opens a stopped agent in a terminal
  | 'resume' | 'restart' // the second one is the name it had in older messages
  | 'fork' | 'help' | 'usage'
  | 'ask-cancel' // under a side question that waits for its answer
  | 'fork-at' // the name for a fork from a reply
  | 'status'; // the pages of /status in a channel

export const componentId = (action: Action, argument: string | number = ''): string => `agent:${action}:${argument}`;

export function parseComponentId(id: string): { action: Action; argument: string } | undefined {
  const [, action, argument] = id.match(/^agent:([a-z-]+):(.*)$/s) ?? [];
  return action ? { action: action as Action, argument: argument! } : undefined;
}

export function button(action: Action, argument: string | number, label: string, style = ButtonStyle.Secondary): ButtonBuilder {
  return new ButtonBuilder().setCustomId(componentId(action, argument)).setLabel(label.slice(0, 80) || '…').setStyle(style);
}

/** Up to five buttons per row. */
export function rows(buttons: MessageActionRowComponentBuilder[]): Row[] {
  const out: Row[] = [];
  for (let i = 0; i < buttons.length; i += 5) out.push(new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(buttons.slice(i, i + 5)));
  return out;
}

/** For everybody's eyes: a message from a program, without paths and session ids of this machine. */
export const discreet = (text: string): string => text
  .replace(/(?<=^|[\s'"`(=[])~?\/[^\s'"`):,\]/]+\/[^\s'"`):,\]]*/g, '…')
  .replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, '…');

export const quote = (text: string, max = 300): string => (text.length > max ? `${text.slice(0, max)}…` : text).split('\n').map((line) => `> ${line}`).join('\n');

/** Whole lines, as many as one message holds. */
export function cutLines(lines: readonly string[], max = 1900): string {
  let [n, room] = [0, max];
  while (n < lines.length && (room -= lines[n]!.length + 1) >= 0) n++;
  return [...lines.slice(0, n), ...(n < lines.length ? [`-# … and ${lines.length - n} more`] : [])].join('\n');
}

export function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}
