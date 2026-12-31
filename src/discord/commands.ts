import { ApplicationCommandType, ContextMenuCommandBuilder, SlashCommandBuilder } from 'discord.js';
import { PROFILES } from '../core/backend.ts';
import { MAX_TEXT } from '../core/todo.ts';

/** Message context-menu commands (right click / long press → Apps). */
export const FORK_HERE = '🔀 Fork from here';

export function commandDefinitions(kinds: string[]) {
  return [
    new SlashCommandBuilder()
      .setName('new')
      .setDescription('Start an agent in a new thread')
      .addStringOption((o) => o.setName('dir').setDescription('Working directory').setAutocomplete(true).setRequired(true))
      .addStringOption((o) =>
        o.setName('agent').setDescription('Which CLI to run').addChoices(...kinds.map((k) => ({ name: k, value: k }))),
      )
      .addStringOption((o) => o.setName('name').setDescription('Agent name, unique in this server (default: the CLI name)'))
      .addStringOption((o) => o.setName('prompt').setDescription('First message to send'))
      .addStringOption((o) =>
        o.setName('system_prompt').setDescription('Persistent instructions appended to the system prompt (survives compaction)').setMaxLength(6000),
      )
      .addStringOption((o) =>
        o.setName('system_prompt_files')
          .setDescription('Text files to snapshot into the system prompt (comma-separated, relative to dir or absolute)')
          .setAutocomplete(true),
      )
      .addStringOption((o) => o.setName('model').setDescription('Model (alias or full name)').setAutocomplete(true))
      .addStringOption((o) => o.setName('effort').setDescription('Reasoning effort').setAutocomplete(true))
      .addStringOption((o) => o.setName('mode').setDescription('Permission profile').addChoices(...PROFILES.map(value => ({ name: value, value }))))
      .addStringOption((o) =>
        o.setName('mcps').setDescription('Optional MCPs to enable (comma-separated, e.g. discord-reader)').setAutocomplete(true),
      ),
    new SlashCommandBuilder()
      .setName('status')
      .setDescription("This thread's agent, or every agent in the server (only you see it)")
      .addBooleanOption((o) => o.setName('all').setDescription('Every agent in the server, also from within a thread')),
    new SlashCommandBuilder().setName('subagents').setDescription("View running and recent subagents for this thread's agent (only you see it)"),
    new SlashCommandBuilder()
      .setName('todo')
      .setDescription('What was put off in this thread (only you see it)')
      .addStringOption((o) => o.setName('add').setDescription('Note something for later').setMaxLength(MAX_TEXT))
      .addBooleanOption((o) => o.setName('all').setDescription('Of every agent in the server')),
    new SlashCommandBuilder().setName('screen').setDescription("Show the agent's terminal with control buttons (not needed in normal use)"),
    new SlashCommandBuilder()
      .setName('keys')
      .setDescription('Send tmux keys, e.g. "Escape", "C-c", "Down Enter"')
      .addStringOption((o) => o.setName('keys').setDescription('Space-separated tmux key names').setRequired(true)),
    new SlashCommandBuilder().setName('interrupt').setDescription('End the current turn'),
    new SlashCommandBuilder().setName('stop').setDescription("Stop the agent's process (the conversation is kept, /resume goes on)"),
    new SlashCommandBuilder()
      .setName('resume')
      .setDescription('Go on with a stopped agent, or bring a closed one back into its thread')
      .addStringOption((o) => o.setName('agent').setDescription('Which one (default: the one of this thread)').setAutocomplete(true)),
    new SlashCommandBuilder().setName('restart').setDescription("End the agent's process now, with its running turn, and start it again"),
    new SlashCommandBuilder()
      .setName('config')
      .setDescription("View or change this agent's model and effort, from its next turn on")
      .addStringOption((o) => o.setName('model').setDescription('New model (alias or full name; "default" to reset)').setAutocomplete(true))
      .addStringOption((o) => o.setName('effort').setDescription('New reasoning effort ("default" to reset)').setAutocomplete(true)),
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
    new SlashCommandBuilder().setName('close').setDescription('Stop the agent and archive its thread (/resume brings it back)'),
    new SlashCommandBuilder()
      .setName('listen')
      .setDescription('Whether every message in this thread goes to the agent, without @mentioning the bot')
      .addBooleanOption((o) => o.setName('on').setDescription('True: listen to every message (// opts out); False: only @mentions').setRequired(true)),
    new SlashCommandBuilder()
      .setName('prefs')
      .setDescription('View or set your personal defaults (only you see it)')
      .addStringOption((o) => o.setName('agent').setDescription('The CLI that model and effort are for').addChoices(...kinds.map((k) => ({ name: k, value: k }))))
      .addStringOption((o) => o.setName('model').setDescription('Your model on that CLI; with effort: the model to set the effort of ("default" to reset)').setAutocomplete(true))
      .addStringOption((o) => o.setName('effort').setDescription('Your effort for model, or else for your model on that CLI ("default" to reset)').setAutocomplete(true))
      .addStringOption((o) => o.setName('default_agent').setDescription('The CLI of /new without agent').addChoices(...[...kinds, 'default'].map((k) => ({ name: k, value: k }))))
      .addBooleanOption((o) => o.setName('listen').setDescription('Default /listen state for new agents you create'))
      .addStringOption((o) => o.setName('timezone').setDescription('IANA timezone for /usage (e.g. Asia/Shanghai; "default" to clear)').setAutocomplete(true)),
    new SlashCommandBuilder()
      .setName('context')
      .setDescription("How full this agent's context is, by category")
      .addBooleanOption((o) => o.setName('private').setDescription('Only you can see it')),
    new SlashCommandBuilder()
      .setName('usage')
      .setDescription('Owner only: live account limits and recent token/cost usage')
      .addIntegerOption((o) => o.setName('days').setDescription('Number of days to summarize (1-90, default 7)').setMinValue(1).setMaxValue(90))
      .addStringOption((o) => o.setName('timezone').setDescription('IANA timezone for daily grouping (default: /prefs or server timezone)').setAutocomplete(true))
      .addBooleanOption((o) => o.setName('private').setDescription('Only you can see it (default: true)')),
    new SlashCommandBuilder().setName('help').setDescription('使用说明 / How to use this bot (only you see it)'),
    new SlashCommandBuilder()
      .setName('ask')
      .setDescription("Side question to this thread's agent, answered by a fork; its conversation is not touched")
      .addStringOption((o) => o.setName('question').setDescription('The question').setRequired(true))
      .addBooleanOption((o) => o.setName('private').setDescription('Only you can see the answer')),
    new SlashCommandBuilder()
      .setName('fork')
      .setDescription("Start a new agent in its own thread from a copy of this agent's conversation")
      // Required, as Discord drops text typed right after a command that has only optional parameters.
      .addStringOption((o) => o.setName('name').setDescription('Name for the fork, unique in this server').setRequired(true))
      .addStringOption((o) => o.setName('prompt').setDescription('First message for the fork'))
      .addStringOption((o) => o.setName('channel').setDescription('Target channel for the fork thread (default: this channel)').setAutocomplete(true))
      .addBooleanOption((o) => o.setName('native').setDescription('Do not tell the fork that it is one (default: false)')),
    new SlashCommandBuilder()
      .setName('peers')
      .setDescription('Owner only: link agents across servers or private threads, and allow local sessions')
      .addSubcommand((s) => s.setName('list').setDescription('List the links between agents and the local sessions allowed for this server'))
      .addSubcommand((s) =>
        s
          .setName('allow')
          .setDescription("Link this thread's agent to one of another server or a private thread, or allow a local session")
          .addStringOption((o) => o.setName('session').setDescription('Agent or local session id').setRequired(true).setAutocomplete(true))
          .addBooleanOption((o) => o.setName('bidirectional').setDescription('Between agents: allow both to message each other')),
      )
      .addSubcommand((s) =>
        s
          .setName('revoke')
          .setDescription('Revoke a link between agents or the access to a local session')
          .addStringOption((o) => o.setName('session').setDescription('Agent or local session id').setRequired(true).setAutocomplete(true))
          .addBooleanOption((o) => o.setName('bidirectional').setDescription('Between agents: also revoke the reverse direction')),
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
