// Commands that only show something.
import { realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { ButtonStyle, type ButtonInteraction, type ChatInputCommandInteraction } from 'discord.js';
import type { Agent } from '../../core/agent.ts';
import type { ContextReport } from '../../core/backend.ts';
import { UserError } from '../../core/errors.ts';
import { isWaiting } from '../../core/input.ts';
import type { Status } from '../../core/record.ts';
import { formatTokens, renderContext } from '../../format/context.ts';
import { screenExcerpt } from '../../format/screen.ts';
import { canonicalTimeZone, CLEAR_TIMEZONE, defaultTimeZone, utcOffsetLabel } from '../../format/timezone.ts';
import { choose, defaultAgent, given } from '../defaults.ts';
import { expandHome } from '../folders.ts';
import { viewPath } from '../files.ts';
import { helpCard, type HelpTopic } from '../help.ts';
import type { Prefs } from '../settings.ts';
import type { AgentThread } from '../thread.ts';
import { button, duration, PRIVATE, rows } from '../ui.ts';
import { here, text, type Command, type Context } from './context.ts';

const STATUS: Record<Status, string> = {
  stopped: '⏹️ stopped', starting: '🚀 starting', idle: '💤 idle', working: '⚙️ working', waiting: '✋ waiting for an answer', detached: '⚠️ out of reach',
};

const label = ({ record, status }: Agent) => [`**${record.name}**`, record.backend, record.model, record.effort, STATUS[status]].filter(Boolean).join(' · ');

const LIST_CHARS = 1700;

/** Blocked until a person does something in its thread. */
const needsPerson = ({ status, record }: Agent) => status === 'waiting' || status === 'detached' || record.inputs.some((i) => i.state.type === 'unknown');

function listLine({ id, agent, requests: { first } }: AgentThread): string {
  const undecided = agent.record.inputs.some((i) => i.state.type === 'unknown');
  return `<#${id}> ${label(agent)}${first ? ` to ${first}` : ''}${undecided ? ' · ❓ a message to decide about' : ''}${agent.waiting ? ` · ${agent.waiting} queued` : ''}`;
}

function relayFooter(c: Context, user: string): string | undefined {
  if (!c.build || !c.access.isOwner(user)) return undefined;
  return `-# relay \`${c.build.rev}\` · pid ${c.build.pid} · started <t:${Math.floor(c.build.startedAt / 1000)}:R>`;
}

/** The agents of a server that `user` may see; first those that need a person. */
export async function listCard(c: Context, guild: string | null, user: string, wanted = 0) {
  const { threads, access } = c;
  const footer = relayFooter(c, user);
  const all = threads.inGuild(guild);
  const visible = await Promise.all(all.map((thread) => access.canView(thread, user)));
  const shown = all.filter((_, n) => visible[n]);
  if (!shown.length) return { content: ['There are no agents in this server yet. Use /new.', ...(footer ? [footer] : [])].join('\n'), components: [] };
  const count = (is: (agent: Agent) => boolean) => shown.filter(({ agent }) => is(agent)).length;
  const counts = [[count(needsPerson), 'need a person'], [count((a) => a.status === 'working'), 'working'], [count((a) => a.status === 'stopped'), 'stopped']] as const;
  const pages: string[][] = [[]];
  for (const line of [...shown.filter((t) => needsPerson(t.agent)), ...shown.filter((t) => !needsPerson(t.agent))].map(listLine)) {
    if (pages.at(-1)!.join('\n').length + line.length > LIST_CHARS) pages.push([]);
    pages.at(-1)!.push(line);
  }
  const page = Math.min(Math.max(0, wanted || 0), pages.length - 1);
  const head = [`**${shown.length} agent${shown.length === 1 ? '' : 's'}**`, ...counts.filter(([n]) => n).map(([n, what]) => `${n} ${what}`), ...(pages.length > 1 ? [`page ${page + 1} of ${pages.length}`] : [])];
  return {
    content: [head.join(' · '), ...pages[page]!, ...(footer ? [footer] : [])].join('\n'),
    components: pages.length > 1 ? rows([button('status', page - 1, '◀').setDisabled(!page), button('status', page + 1, '▶').setDisabled(page === pages.length - 1)]) : [],
  };
}

export const status: Command = async (c, i) => {
  const thread = i.options.getBoolean('all') ? undefined : c.threads.in(i.channelId);
  if (!thread) return i.reply({ ...(await listCard(c, i.guildId, i.user.id)), ...PRIVATE });
  const { agent, record: { listen } } = thread;
  const { profile, mcps, cwd, session, run, inputs } = agent.record;
  const waiting = inputs.filter(isWaiting);
  // Session and tmux names are of use only on the machine itself.
  const local = c.access.isOwner(i.user.id)
    ? [run && agent.backend.caps.terminal === 'shared' && `\`tmux attach -t ${run.tmux}\``, session && `session \`${session}\``] : [];
  const footer = relayFooter(c, i.user.id);
  return i.reply({
    content: [
      [label(agent), profile, listen && '👂 listening', mcps.length && `🔌 ${mcps.join(', ')}`].filter(Boolean).join(' · '),
      `-# ${[await c.folders.shown(cwd, i.user.id), ...local].filter(Boolean).join(' · ')}`,
      ...(run?.background ? [`⏱️ ${run.background} background commands or wake-ups`] : []),
      ...(waiting.length ? [`📨 ${waiting.length} waiting, from ${[...new Set(waiting.map(({ origin }) => (origin.type === 'person' ? `<@${origin.user}>` : origin.name)))].join(', ')}`] : []),
      ...(inputs.some((input) => input.state.type === 'unknown') ? ['❓ The queue waits: decide above what became of a message.'] : []),
      ...(footer ? [footer] : []),
    ].join('\n').slice(0, 2000),
    ...PRIVATE,
  });
};

// ---- subagents ---------------------------------------------------------------------

export function subagentCard({ fleet }: Context, { agent, record }: AgentThread) {
  const mine = fleet.subagentsOf(agent.record.id);
  const running = mine.filter((s) => s.record.run);
  const recent = record.subagents.slice(-10).reverse();
  const lines = recent.map((s, n) => `${n + 1}. ${s.endedAt ? '✅' : '🟠'} **${s.label}** · ${s.endedAt ? 'done in' : 'started'} ${duration((s.endedAt ?? Date.now()) - s.startedAt)}${s.endedAt ? '' : ' ago'}`);
  return {
    content: [`**Subagents of ${agent.record.name}**`, ...(lines.length ? lines : ['There were none yet.'])].join('\n').slice(0, 2000),
    components: rows([
      ...recent.flatMap((s, n) => (s.steps ? [button('steps', s.steps, `Steps of ${n + 1}`)] : [])),
      ...running.slice(0, 5).map((s) => button('stop-subagent', s.record.id, `Stop ${s.record.name}`, ButtonStyle.Danger)),
      button('subagents', '', '🔄 Refresh'),
    ]),
  };
}

export const subagents: Command = (c, i) => i.reply({ ...subagentCard(c, here(c, i)), ...PRIVATE });

// ---- terminal ----------------------------------------------------------------------

/** The keys under a screen, by their tmux names. */
const KEYS: Record<string, string> = { Up: '↑', Down: '↓', Enter: 'Enter', Escape: 'Esc' };

/** The tmux session in which this agent's own terminal runs. */
function terminal({ agent }: AgentThread): string {
  const { name, run } = agent.record;
  if (agent.backend.caps.terminal !== 'shared') throw new UserError(`${name} has no terminal while the relay runs it. /stop stops it; the button under that notice shows its owner how to open one.`);
  if (!run) throw new UserError(`${name} is not running.`);
  return run.tmux;
}

async function screenCard({ tmux }: Context, thread: AgentThread) {
  const screen = await tmux.capture(terminal(thread));
  // Buttons of an earlier process must not press keys in this one.
  const run = thread.agent.record.run!.id;
  return {
    content: `🖥️ **${thread.agent.record.name}**\n\`\`\`\n${screenExcerpt(screen, 30, 1700) || ' '}\n\`\`\``,
    components: rows([...Object.entries(KEYS).map(([key, name]) => button('key', `${key}.${run}`, name)), button('screen', '', '⟳')]),
  };
}

export const screen = async (c: Context, i: ChatInputCommandInteraction | ButtonInteraction): Promise<unknown> =>
  i.reply({ ...(await screenCard(c, here(c, i))), ...PRIVATE });

/** How to open a stopped agent in the CLI's own terminal. The command names paths of this machine. */
export async function terminalCommand(c: Context, i: ButtonInteraction): Promise<unknown> {
  c.access.ownerOnly(i.user.id, 'Opening an agent in a terminal');
  const { agent } = here(c, i);
  const command = await agent.terminalCommand();
  if (!command) throw new UserError(`${agent.record.name} is not stopped any more. /stop stops it.`);
  return i.reply({ content: `To work with **${agent.record.name}** in a terminal, run this. Quit there before you resume it here.\n\`\`\`sh\n${command}\n\`\`\``, ...PRIVATE });
}

/** The buttons under a screen. */
export async function screenButton(c: Context, i: ButtonInteraction, pressed?: string): Promise<unknown> {
  const thread = here(c, i);
  if (pressed) {
    c.access.ownerOnly(i.user.id, 'Pressing keys in the terminal');
    const [key = '', run] = pressed.split('.');
    if (!(key in KEYS) || run !== thread.agent.record.run?.id) throw new UserError('This view is of an earlier process. Use /screen again.');
    await i.deferUpdate();
    await c.tmux.sendKeys(terminal(thread), [key]);
    // Only so that the picture shows the effect; nothing depends on it.
    await new Promise((resolve) => setTimeout(resolve, 700));
    return i.editReply(await screenCard(c, thread));
  }
  return i.update(await screenCard(c, thread));
}

export const keys: Command = async (c, i) => {
  c.access.ownerOnly(i.user.id, 'Pressing keys in the terminal');
  const thread = here(c, i);
  await thread.noteHuman();
  const typed = text(i, 'keys')!.split(/\s+/);
  await c.tmux.sendKeys(terminal(thread), typed);
  return i.reply({ content: `Pressed \`${typed.join(' ')}\` in the terminal of ${thread.agent.record.name}.`, ...PRIVATE });
};

// ---- context, files, help, preferences ----------------------------------------------

export function contextCard(name: string, report: ContextReport): string {
  const { model, used, total, limits } = report;
  if (total) return renderContext({ ...report, total }, name);
  return [`🧠 **${name}** · context${model ? ` · ${model}` : ''}`, `**${formatTokens(used)}** tokens used`, ...(limits.length ? [`-# Usage limits: ${limits.join(' · ')}`] : [])].join('\n');
}

export const context: Command = async (c, i) => {
  const { agent } = here(c, i);
  await i.deferReply(i.options.getBoolean('private') ? PRIVATE : {});
  return i.editReply(contextCard(agent.record.name, await agent.context()).slice(0, 2000));
};

/** Where relative paths start: the agent's directory, or the workspace. */
export const fileBase = ({ threads, folders }: Context, channel: string | null): string => threads.in(channel)?.agent.record.cwd ?? folders.roots[0] ?? '/';

export const directoriesIn = ({ threads }: Context, guild: string | null): string[] => threads.inGuild(guild).map((t) => t.agent.record.cwd);

export const file: Command = async (c, i) => {
  const typed = text(i, 'path')!;
  const base = fileBase(c, i.channelId);
  const { roots, allows } = c.folders.viewer(i.user.id, directoriesIn(c, i.guildId));
  const expanded = expandHome(typed);
  const path = await realpath(isAbsolute(expanded) ? expanded : join(base, expanded)).catch(() => undefined);
  // The same answer for "missing" and "not allowed", so that nobody can probe what exists elsewhere.
  if (!path || !(await allows(path))) throw new UserError(`\`${typed}\` was not found in the directories /file may show: ${roots.map((r) => `\`${r}\``).join(', ')}`);
  const reply = i.options.getBoolean('private') ? PRIVATE : {};
  await i.deferReply(reply);
  const { maxUploadBytes, maxReplyParts: maxParts } = c.config;
  for (const [n, { content, files }] of (await viewPath(path, { maxUploadBytes, maxParts, base, allowed: allows })).entries()) {
    const part = { content: content || undefined, files };
    await (n === 0 ? i.editReply(part) : i.followUp({ ...part, ...reply }));
  }
};

export async function helpFor(c: Context, i: { channelId: string | null; user: { id: string } }, topic: HelpTopic) {
  const thread = c.threads.in(i.channelId);
  const root = c.folders.roots[0] ?? '/path/to/project';
  const status = thread
    ? `-# 这个子区：${label(thread.agent)} · ${await c.folders.shown(thread.agent.record.cwd, i.user.id)}`
    : `-# 这里还没有 agent。在频道里执行 \`/new dir:${root}/…\` 新建一个。`;
  return helpCard(topic, { status, root, isOwner: c.access.isOwner(i.user.id) });
}

export const help: Command = async (c, i) => i.reply({ ...(await helpFor(c, i, 'start')), ...PRIVATE });

/** Your model, and your effort of a model, on one CLI. One call sets one of the two. */
async function setDefault(c: Context, user: string, mine: Prefs, backend: string, model: string | undefined, effort: string | undefined): Promise<string> {
  const own = ((mine.agents ??= {})[backend] ??= {});
  const chosen = await choose(c, user, backend, { model: given(model), effort: given(effort) });
  if (!effort) {
    if (given(model)) own.model = chosen.model;
    else delete own.model;
    return `your model on **${backend}** → **${own.model ?? 'default'}**`;
  }
  if (!chosen.model) throw new UserError(`${backend} has no default model yet. Add \`model:\` to say which one this effort is for.`);
  const efforts = (own.efforts ??= {});
  if (given(effort)) efforts[chosen.model] = chosen.effort!;
  else delete efforts[chosen.model];
  return `your effort for **${chosen.model}** on **${backend}** → **${efforts[chosen.model] ?? 'default'}**`;
}

/** What a new agent on this CLI gets for this person. */
async function defaultLine(c: Context, user: string, backend: string): Promise<string> {
  const own = c.settings.data.userPrefs[user]?.agents?.[backend];
  const { model, effort } = await choose(c, user, backend, {});
  const yours = (is: unknown) => (is ? ' (yours)' : '');
  const others = Object.entries(own?.efforts ?? {}).filter(([name]) => name !== model).map(([name, level]) => `${name} ${level}`);
  return [
    `• **${backend}**: ${model ? `**${model}**${yours(own?.model)}` : "the CLI's own default"}`,
    ...(effort ? [`effort **${effort}**${yours(own?.efforts?.[model!])}`] : []),
    ...(others.length ? [`your other efforts: ${others.join(', ')}`] : []),
  ].join(' · ');
}

export const prefs: Command = async (c, i) => {
  const { settings, config } = c;
  const user = i.user.id;
  const listen = i.options.getBoolean('listen');
  const tzInput = text(i, 'timezone');
  const [backend, model, effort, agent] = ['agent', 'model', 'effort', 'default_agent'].map((name) => text(i, name));
  if (!backend && (model || effort)) throw new UserError('Add `agent:`, the CLI that this is for.');
  if (backend && !model && !effort) throw new UserError(`Add \`model:\` or \`effort:\` to set yours for ${backend}. For /new to start ${backend}, use \`default_agent:${backend}\`.`);
  await i.deferReply(PRIVATE);
  const mine = structuredClone(settings.data.userPrefs[user] ?? {});
  const changes: string[] = [];
  if (backend) changes.push(await setDefault(c, user, mine, backend, model, effort));
  if (agent) {
    if (given(agent)) mine.agent = agent;
    else delete mine.agent;
    changes.push(`/new starts **${mine.agent ?? config.defaultAgent}**`);
  }
  if (listen !== null) {
    mine.listen = listen;
    changes.push(`/listen **${listen ? 'on' : 'off'}**`);
  }
  if (tzInput !== undefined) {
    if (CLEAR_TIMEZONE.has(tzInput.toLowerCase())) {
      delete mine.timezone;
    } else {
      const canonical = canonicalTimeZone(tzInput);
      if (!canonical) throw new UserError(`Unknown timezone "${tzInput}". Pick an IANA timezone such as Asia/Shanghai or America/Los_Angeles.`);
      mine.timezone = canonical;
    }
    changes.push(`timezone **${mine.timezone ?? 'default'}**`);
  }
  if (changes.length) {
    settings.data.userPrefs[user] = mine;
    await settings.save();
  }
  const tz = mine.timezone ?? defaultTimeZone();
  return i.editReply([
    ...(changes.length ? [`Saved: ${changes.join(' · ')}.`, ''] : []),
    `**Your defaults for new agents** (agents that exist keep theirs; a fork takes over those of its original)`,
    `• \`/new\` starts **${defaultAgent(c, user)}**${mine.agent ? ' (yours)' : ''} · \`/listen\` is **${mine.listen ? 'on' : 'off'}**`,
    ...(await Promise.all(Object.keys(config.agents).map((name) => defaultLine(c, user, name)))),
    `Timezone for \`/usage\`: \`${tz}\` (${utcOffsetLabel(tz)}${mine.timezone ? '' : ', server default'}).`,
  ].join('\n').slice(0, 2000));
};
