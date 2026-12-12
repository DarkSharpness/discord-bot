import { SlashCommandBuilder, type SlashCommandStringOption } from 'discord.js';

const agentKind = (o: SlashCommandStringOption, kinds: string[]) =>
  o.setName('agent').setDescription('Which CLI to run').addChoices(...kinds.map((k) => ({ name: k, value: k })));
const dir = (o: SlashCommandStringOption) => o.setName('dir').setDescription('Working directory').setAutocomplete(true);
const name = (o: SlashCommandStringOption) => o.setName('name').setDescription('Handle used to address it, e.g. reviewer');
const model = (o: SlashCommandStringOption) => o.setName('model').setDescription('Model (alias or full name)').setAutocomplete(true);
const mode = (o: SlashCommandStringOption) => o.setName('mode').setDescription('Permission / approval mode').setAutocomplete(true);
const resume = (o: SlashCommandStringOption) => o.setName('resume').setDescription('Resume a previous session in that directory').setAutocomplete(true);
const target = (o: SlashCommandStringOption) => o.setName('to').setDescription('Agent in this thread (default: the thread default)').setAutocomplete(true);

export function commandDefinitions(kinds: string[]) {
  return [
    new SlashCommandBuilder()
      .setName('new')
      .setDescription('Start an agent in a new thread')
      .addStringOption((o) => dir(o).setRequired(true))
      .addStringOption((o) => agentKind(o, kinds))
      .addStringOption(name)
      .addStringOption((o) => o.setName('prompt').setDescription('First message to send'))
      .addStringOption(model)
      .addStringOption(mode)
      .addStringOption(resume),
    new SlashCommandBuilder()
      .setName('add')
      .setDescription('Add another agent to this thread')
      .addStringOption((o) => agentKind(o, kinds))
      .addStringOption(dir)
      .addStringOption(name)
      .addStringOption(model)
      .addStringOption(mode)
      .addStringOption(resume),
    new SlashCommandBuilder().setName('status').setDescription('Agents in this thread, or all threads'),
    new SlashCommandBuilder().setName('screen').setDescription("Show an agent's terminal with control buttons").addStringOption(target),
    new SlashCommandBuilder()
      .setName('keys')
      .setDescription('Send tmux keys, e.g. "Escape", "C-c", "Down Enter"')
      .addStringOption((o) => o.setName('keys').setDescription('Space-separated tmux key names').setRequired(true))
      .addStringOption(target),
    new SlashCommandBuilder().setName('interrupt').setDescription('Press Escape in an agent (stops the current turn)').addStringOption(target),
    new SlashCommandBuilder().setName('restart').setDescription('Resume an exited agent').addStringOption(target),
    new SlashCommandBuilder().setName('kill').setDescription("Stop an agent's tmux session").addStringOption(target),
    new SlashCommandBuilder()
      .setName('default')
      .setDescription('Set which agent gets messages that name no agent')
      .addStringOption((o) => target(o).setRequired(true)),
    new SlashCommandBuilder().setName('close').setDescription('Stop every agent in this thread and archive it'),
    new SlashCommandBuilder()
      .setName('file')
      .setDescription('Show a local file or directory (images, Markdown, code)')
      .addStringOption((o) =>
        o.setName('path').setDescription("Absolute, or relative to this thread's agent directory").setRequired(true).setAutocomplete(true),
      )
      .addBooleanOption((o) => o.setName('private').setDescription('Only you can see the result')),
  ].map((c) => c.toJSON());
}
