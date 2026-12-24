import { profiles } from '../profiles.ts';
import { ApplicationCommandType, ContextMenuCommandBuilder, SlashCommandBuilder } from 'discord.js';

/** Message context-menu commands (right click / long press → Apps). */
export const FORK_HERE = '🔀 Fork from here';

/** Only while old and new relay code exist side by side, see move.ts. */
const MOVE = new SlashCommandBuilder()
  .setName('move')
  .setDescription('Owner only: move this agent to the rewritten relay, or back')
  .addBooleanOption((o) => o.setName('confirm').setDescription('Do it (without this, only say what would happen)'))
  .addStringOption((o) => o.setName('mode').setDescription('Permission profile, if the agent has none').addChoices(...profiles.map(value => ({ name: value, value }))));

export function commandDefinitions(kinds: string[], { rewrite = false } = {}) {
  return [
    ...(rewrite ? [MOVE] : []),
    new SlashCommandBuilder()
      .setName('new')
      .setDescription('Start an agent in a new thread')
      .addStringOption((o) => o.setName('dir').setDescription('Working directory').setAutocomplete(true).setRequired(true))
      .addStringOption((o) =>
        o.setName('agent').setDescription('Which CLI to run').addChoices(...kinds.map((k) => ({ name: k, value: k }))),
      )
      .addStringOption((o) => o.setName('name').setDescription('Agent name, unique in this server (default: the CLI name)'))
      .addStringOption((o) => o.setName('prompt').setDescription('First message to send'))
      .addStringOption((o) => o.setName('model').setDescription('Model (alias or full name)').setAutocomplete(true))
      .addStringOption((o) => o.setName('mode').setDescription('Permission profile').addChoices(...profiles.map(value => ({ name: value, value }))))
      .addStringOption((o) =>
        o.setName('mcps').setDescription('Optional MCPs to enable (comma-separated, e.g. discord-reader)').setAutocomplete(true),
      ),
    new SlashCommandBuilder().setName('status').setDescription("This thread's agent, or every agent in the server"),
    new SlashCommandBuilder().setName('subagents').setDescription("View running and recent subagents for this thread's agent (only you see it)"),
    new SlashCommandBuilder().setName('screen').setDescription("Show the agent's terminal with control buttons"),
    new SlashCommandBuilder()
      .setName('keys')
      .setDescription('Send tmux keys, e.g. "Escape", "C-c", "Down Enter"')
      .addStringOption((o) => o.setName('keys').setDescription('Space-separated tmux key names').setRequired(true)),
    new SlashCommandBuilder().setName('interrupt').setDescription('Press Escape (stops the current turn)'),
    new SlashCommandBuilder()
      .setName('restart')
      .setDescription('Resume a stopped agent, or restart it with a new mode/model')
      .addStringOption((o) => o.setName('mode').setDescription('New permission profile').addChoices(...profiles.map(value => ({ name: value, value }))))
      .addStringOption((o) => o.setName('model').setDescription('New model (alias or full name)').setAutocomplete(true)),
    new SlashCommandBuilder().setName('kill').setDescription("Stop the agent's process (the conversation is kept)"),
    new SlashCommandBuilder()
      .setName('rename')
      .setDescription('Rename the agent (and its thread)')
      .addStringOption((o) => o.setName('name').setDescription('New name, unique in this server').setRequired(true)),
    new SlashCommandBuilder()
      .setName('avatar')
      .setDescription("Set or clear this thread's agent avatar (inherited on fork)")
      .addAttachmentOption((o) => o.setName('image').setDescription('Upload an image (PNG, JPG, WEBP, GIF)'))
      .addStringOption((o) => o.setName('url').setDescription('Or paste a permanent https:// image URL'))
      .addBooleanOption((o) => o.setName('clear').setDescription('Reset to the default icon for this agent kind')),
    new SlashCommandBuilder().setName('close').setDescription('Stop the agent and archive its thread'),
    new SlashCommandBuilder()
      .setName('listen')
      .setDescription('Whether every message in this thread goes to the agent, without @mentioning the bot')
      .addBooleanOption((o) => o.setName('on').setDescription('True: listen to every message (// opts out); False: only @mentions').setRequired(true)),
    new SlashCommandBuilder()
      .setName('prefs')
      .setDescription('View or set your personal defaults for new agents (only you see it)')
      .addBooleanOption((o) => o.setName('listen').setDescription('Default /listen state for new agents you create')),
    new SlashCommandBuilder()
      .setName('context')
      .setDescription("How full this agent's context is, by category")
      .addBooleanOption((o) => o.setName('private').setDescription('Only you can see it')),
    new SlashCommandBuilder().setName('help').setDescription('使用说明 / How to use this bot (only you see it)'),
    new SlashCommandBuilder()
      .setName('ask')
      .setDescription("Side question to this thread's agent, answered by a fork; its conversation is not touched")
      .addStringOption((o) => o.setName('question').setDescription('The question').setRequired(true))
      .addBooleanOption((o) => o.setName('private').setDescription('Only you can see the answer')),
    new SlashCommandBuilder()
      .setName('fork')
      .setDescription("Start a new agent in its own thread from a copy of this agent's conversation")
      .addStringOption((o) => o.setName('name').setDescription('Name for the fork (default: <name>-fork)'))
      .addStringOption((o) => o.setName('prompt').setDescription('First message for the fork'))
      .addStringOption((o) => o.setName('channel').setDescription('Target channel for the fork thread (default: this channel)').setAutocomplete(true)),
    new SlashCommandBuilder()
      .setName('peers')
      .setDescription('Owner only: manage cross-server relay peers (MCP) and local sessions (native)')
      .addSubcommand((s) => s.setName('list').setDescription('List cross-server relay agents and local sessions allowed for this server'))
      .addSubcommand((s) =>
        s
          .setName('allow')
          .setDescription('Allow this server to message a cross-server relay agent (MCP) or local session (native)')
          .addStringOption((o) => o.setName('session').setDescription('Cross-server agent or local session id').setRequired(true).setAutocomplete(true))
          .addBooleanOption((o) => o.setName('bidirectional').setDescription('For cross-server relay agents: also allow the other server to reply back')),
      )
      .addSubcommand((s) =>
        s
          .setName('revoke')
          .setDescription('Revoke access to a cross-server relay agent or local session')
          .addStringOption((o) => o.setName('session').setDescription('Cross-server agent or local session id').setRequired(true).setAutocomplete(true))
          .addBooleanOption((o) => o.setName('bidirectional').setDescription('For cross-server relay agents: also revoke the reverse direction')),
      ),
    new SlashCommandBuilder()
      .setName('file')
      .setDescription('Show a local file or directory (images, Markdown, code)')
      .addStringOption((o) =>
        o.setName('path').setDescription("Absolute, or relative to this thread's agent directory").setRequired(true).setAutocomplete(true),
      )
      .addBooleanOption((o) => o.setName('private').setDescription('Only you can see the result')),
    new ContextMenuCommandBuilder().setName(FORK_HERE).setType(ApplicationCommandType.Message),
  ].map((c) => c.toJSON());
}
