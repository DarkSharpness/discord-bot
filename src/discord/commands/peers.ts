// /peers: what agents of this server may reach outside it. Agents of other servers
// are reached with the relay's tools, sessions outside the relay with the native ones.
import type { ChatInputCommandInteraction } from 'discord.js';
import type { LocalSession } from '../../core/backend.ts';
import { UserError } from '../../core/errors.ts';
import type { AgentThread } from '../thread.ts';
import { PRIVATE } from '../ui.ts';
import type { Command, Context } from './context.ts';

type Local = LocalSession & { backend: string };

/** Sessions on this machine that do not belong to the relay. */
function localSessions({ fleet }: Context): Local[] {
  const ours = new Set(fleet.all.map((a) => a.record.session));
  return fleet.backends.flatMap((backend) => (backend.localSessions?.() ?? []).map((s) => ({ ...s, backend: backend.name }))).filter((s) => !ours.has(s.session));
}

const lists = ({ settings: { data } }: Context, guild: string) => ({
  local: (data.peers[guild] ??= []),
  remote: ((data.serverPeers ??= {})[guild] ??= []),
});

const remoteName = ({ access }: Context, { agent, record }: AgentThread) => `${access.guildLabel(record.guild)}/${agent.record.name}`;

/** Values of the `session` option: `agent:<id>` or `local:<backend>:<session>`. */
export function peerChoices(c: Context, guild: string, subcommand: string): { name: string; value: string }[] {
  const { local, remote } = lists(c, guild);
  if (subcommand === 'revoke') {
    return [
      ...remote.map(({ agentId }) => {
        const thread = c.threads.of(agentId);
        return { name: `[server] ${thread ? remoteName(c, thread) : agentId}`, value: `agent:${agentId}` };
      }),
      ...local.map(({ kind, name, sessionId }) => ({ name: `[local ${kind}] ${name} · ${sessionId.slice(0, 8)}`, value: `local:${kind}:${sessionId}` })),
    ];
  }
  return [
    ...c.threads.all.filter((t) => t.record.guild !== guild && !remote.some((p) => p.agentId === t.agent.record.id))
      .map((t) => ({ name: `[server] ${remoteName(c, t)}`, value: `agent:${t.agent.record.id}` })),
    ...localSessions(c).filter((s) => !local.some((p) => p.sessionId === s.session))
      .map((s) => ({ name: `[local ${s.backend}] ${[s.name, s.cwd, s.session.slice(0, 8)].filter(Boolean).join(' · ')}`, value: `local:${s.backend}:${s.session}` })),
  ];
}

export const peers: Command = async (c, i) => {
  c.access.ownerOnly(i.user.id, '/peers');
  if (!i.inGuild()) throw new UserError('Use /peers in a server.');
  const answer = { list, allow, revoke }[i.options.getSubcommand() as 'list' | 'allow' | 'revoke'](c, i, i.guildId);
  await c.settings.save();
  return i.reply({ content: answer.slice(0, 2000), ...PRIVATE });
};

function list(c: Context, _: ChatInputCommandInteraction, guild: string): string {
  const { local, remote } = lists(c, guild);
  const back = new Set(c.threads.inGuild(guild).map((t) => t.agent.record.id));
  const agents = remote.map(({ agentId, guildId }) => {
    const thread = c.threads.of(agentId);
    const mutual = (c.settings.data.serverPeers?.[guildId] ?? []).some((p) => back.has(p.agentId));
    return `• ${mutual ? '↔' : '→'} ${thread ? `**${remoteName(c, thread)}**` : `\`${agentId}\` (gone)`}`;
  });
  const sessions = local.map(({ kind, name, sessionId }) => `• [${kind}] **${name}** · \`${sessionId}\``);
  return [
    ...(agents.length ? ['**Agents of other servers (relay tools):**', ...agents] : []),
    ...(sessions.length ? ['**Sessions outside the relay (native tools):**', ...sessions] : []),
  ].join('\n') || 'Nothing is allowed for this server. `/peers allow` adds an agent of another server or a local session.';
}

/** The agents that the other server may reach with `bidirectional`: this thread's, or all of this server. */
function mine(c: Context, i: ChatInputCommandInteraction, guild: string): AgentThread[] {
  const thread = c.threads.in(i.channelId);
  return thread ? [thread] : c.threads.inGuild(guild);
}

function parse(i: ChatInputCommandInteraction): { agent: string } | { backend: string; session: string } {
  const value = i.options.getString('session', true).trim();
  const [, agent] = value.match(/^agent:(.+)$/) ?? [];
  const [, backend, session] = value.match(/^local:([^:]+):(.+)$/) ?? [];
  if (agent) return { agent };
  if (backend && session) return { backend, session };
  throw new UserError('Choose one of the suggestions.');
}

function allow(c: Context, i: ChatInputCommandInteraction, guild: string): string {
  const { local, remote } = lists(c, guild);
  const target = parse(i);
  const addedAt = Date.now();
  if ('session' in target) {
    const found = localSessions(c).find((s) => s.backend === target.backend && s.session === target.session);
    if (!found) throw new UserError('That session does not exist or belongs to the relay.');
    if (!local.some((p) => p.sessionId === found.session)) {
      local.push({ sessionId: found.session, kind: found.backend, name: found.name, cwd: found.cwd ?? '', addedAt });
    }
    return `Agents of this server may now message the ${found.backend} session **${found.name}** with their native tools.`;
  }
  const thread = c.threads.of(target.agent);
  if (!thread || thread.record.guild === guild) throw new UserError('That is not an agent of another server.');
  if (!remote.some((p) => p.agentId === target.agent)) remote.push({ agentId: target.agent, guildId: thread.record.guild, addedAt });
  const allowed = `Agents of this server may now message **${remoteName(c, thread)}**`;
  if (!i.options.getBoolean('bidirectional')) return `${allowed} (one way).`;
  const theirs = lists(c, thread.record.guild).remote;
  const sources = mine(c, i, guild);
  for (const { agent } of sources) if (!theirs.some((p) => p.agentId === agent.record.id)) theirs.push({ agentId: agent.record.id, guildId: guild, addedAt });
  return `${allowed}, and that server may message ${sources.map((t) => `**${t.agent.record.name}**`).join(', ') || 'nobody here, as there are no agents yet'}.`;
}

function revoke(c: Context, i: ChatInputCommandInteraction, guild: string): string {
  const target = parse(i);
  const { data } = c.settings;
  const { local, remote } = lists(c, guild);
  if ('session' in target) {
    data.peers[guild] = local.filter((p) => p.sessionId !== target.session);
    return 'Revoked.';
  }
  const other = remote.find((p) => p.agentId === target.agent)?.guildId;
  data.serverPeers![guild] = remote.filter((p) => p.agentId !== target.agent);
  if (!other || !i.options.getBoolean('bidirectional')) return 'Revoked.';
  const ours = new Set(c.threads.inGuild(guild).map((t) => t.agent.record.id));
  data.serverPeers![other] = lists(c, other).remote.filter((p) => !ours.has(p.agentId));
  return 'Revoked in both directions.';
}
