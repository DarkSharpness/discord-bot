// /peers: what agents of this server may reach outside it. Cross-server relay
// agents are linked point-to-point (agent ↔ agent) by immutable agent id;
// sessions outside the relay (native tools) remain server-wide.
import type { ChatInputCommandInteraction } from 'discord.js';
import type { LocalSession } from '../../core/backend.ts';
import { UserError } from '../../core/errors.ts';
import type { AgentId } from '../../core/input.ts';
import type { RemotePeer, ServerSettings } from '../settings.ts';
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
  remote: (data.serverPeers[guild] ??= []),
});

const remoteName = ({ access }: Context, { agent, record }: AgentThread) => `${access.guildLabel(record.guild)}/${agent.record.name}`;
const localName = (c: Context, id: string | undefined) => (id ? c.threads.of(id)?.agent.record.name ?? `\`${id.slice(0, 8)}\` (gone)` : '[all]');

/** Whether `remote` grants `fromId` access to `toId` (exact P2P match, or legacy server-wide when `exact` is false). */
const allows = (list: readonly RemotePeer[], fromId: string, toId: string, exact = false): boolean =>
  list.some((p) => p.agentId === toId && (exact ? p.fromAgentId === fromId : !p.fromAgentId || p.fromAgentId === fromId));

/** Remove any cross-server peer links referencing a closed agent id. */
export async function pruneAgentPeers(settings: ServerSettings, agentId: AgentId): Promise<void> {
  let changed = false;
  for (const [guild, list] of Object.entries(settings.data.serverPeers)) {
    const kept = list.filter((p) => p.agentId !== agentId && p.fromAgentId !== agentId);
    if (kept.length !== list.length) {
      settings.data.serverPeers[guild] = kept;
      changed = true;
    }
  }
  if (changed) await settings.save();
}

/** Values of the `session` option: `agent:<id>`, `p2p:<from>:<to>`, or `local:<backend>:<session>`. */
export function peerChoices(c: Context, guild: string, subcommand: string, channelId?: string | null): { name: string; value: string }[] {
  const { local, remote } = lists(c, guild);
  const here = channelId ? c.threads.in(channelId) : undefined;
  if (subcommand === 'revoke') {
    const relevant = here ? remote.filter((p) => !p.fromAgentId || p.fromAgentId === here.agent.record.id) : remote;
    return [
      ...relevant.map((p) => {
        const thread = c.threads.of(p.agentId);
        const target = thread ? remoteName(c, thread) : p.agentId;
        if (p.fromAgentId) {
          const prefix = here ? '' : `${localName(c, p.fromAgentId)} → `;
          return { name: `[server] ${prefix}${target}`, value: `p2p:${p.fromAgentId}:${p.agentId}` };
        }
        return { name: `[server · all] ${target}`, value: `agent:${p.agentId}` };
      }),
      ...local.map(({ kind, name, sessionId }) => ({ name: `[local ${kind}] ${name} · ${sessionId.slice(0, 8)}`, value: `local:${kind}:${sessionId}` })),
    ];
  }
  const serverChoices = here
    ? c.threads.all.filter((t) => t.record.guild !== guild).flatMap((t) => {
        const forward = allows(remote, here.agent.record.id, t.agent.record.id, true);
        const reverse = allows(c.settings.data.serverPeers[t.record.guild] ?? [], t.agent.record.id, here.agent.record.id, true);
        if (forward && reverse) return [];
        const suffix = forward ? ' (add reverse)' : '';
        return [{ name: `[server] ${remoteName(c, t)}${suffix}`, value: `agent:${t.agent.record.id}` }];
      })
    : [];
  return [
    ...serverChoices,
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

function list(c: Context, i: ChatInputCommandInteraction, guild: string): string {
  const { local, remote } = lists(c, guild);
  const here = c.threads.in(i.channelId);
  const visible = here ? remote.filter((p) => !p.fromAgentId || p.fromAgentId === here.agent.record.id) : remote;
  const shownReverse = new Set<string>();

  const outgoing = visible.map((p) => {
    const thread = c.threads.of(p.agentId);
    const theirs = c.settings.data.serverPeers[p.guildId] ?? [];
    const targetLabel = thread ? `**${remoteName(c, thread)}**` : `\`${p.agentId}\` (gone)`;
    if (p.fromAgentId) {
      const mutual = allows(theirs, p.agentId, p.fromAgentId);
      if (mutual) shownReverse.add(`${p.agentId}:${p.fromAgentId}`);
      return `• **${localName(c, p.fromAgentId)}** ${mutual ? '↔' : '→'} ${targetLabel}`;
    }
    const back = new Set(c.threads.inGuild(guild).map((t) => t.agent.record.id));
    const mutual = theirs.some((r) => (!r.fromAgentId || r.fromAgentId === p.agentId) && back.has(r.agentId));
    return `• [all] ${mutual ? '↔' : '→'} ${targetLabel}`;
  });

  // Also show incoming-only links from other servers to this thread (or to this server).
  const incoming: string[] = [];
  for (const [otherGuild, list] of Object.entries(c.settings.data.serverPeers)) {
    if (otherGuild === guild) continue;
    for (const p of list) {
      if (p.guildId !== guild) continue;
      if (here && p.agentId !== here.agent.record.id) continue;
      if (p.fromAgentId && shownReverse.has(`${p.fromAgentId}:${p.agentId}`)) continue;
      const fromThread = p.fromAgentId ? c.threads.of(p.fromAgentId) : undefined;
      const fromLabel = fromThread
        ? `**${remoteName(c, fromThread)}**`
        : p.fromAgentId ? `\`${p.fromAgentId}\` (gone)` : `**${c.access.guildLabel(otherGuild)}** [all]`;
      incoming.push(`• **${localName(c, p.agentId)}** ← ${fromLabel}`);
    }
  }

  const agents = [...outgoing, ...incoming];
  const sessions = local.map(({ kind, name, sessionId }) => `• [${kind}] **${name}** · \`${sessionId}\``);
  return [
    ...(agents.length ? [`**Cross-server agent links${here ? ` (${here.agent.record.name})` : ''} (relay tools):**`, ...agents] : []),
    ...(sessions.length ? ['**Sessions outside the relay (native tools):**', ...sessions] : []),
  ].join('\n') || `Nothing is allowed${here ? ` for **${here.agent.record.name}**` : ' for this server'}. Run \`/peers allow\` inside an agent thread to link it to an agent of another server.`;
}

type Target =
  | { kind: 'agent'; agent: string }
  | { kind: 'p2p'; from: string; agent: string }
  | { kind: 'local'; backend: string; session: string };

function parse(i: ChatInputCommandInteraction): Target {
  const value = i.options.getString('session', true).trim();
  const [, from, to] = value.match(/^p2p:([^:]+):(.+)$/) ?? [];
  if (from && to) return { kind: 'p2p', from, agent: to };
  const [, agent] = value.match(/^agent:(.+)$/) ?? [];
  if (agent) return { kind: 'agent', agent };
  const [, backend, session] = value.match(/^local:([^:]+):(.+)$/) ?? [];
  if (backend && session) return { kind: 'local', backend, session };
  throw new UserError('Choose one of the suggestions.');
}

function allow(c: Context, i: ChatInputCommandInteraction, guild: string): string {
  const { local, remote } = lists(c, guild);
  const target = parse(i);
  const addedAt = Date.now();
  if (target.kind === 'local') {
    const found = localSessions(c).find((s) => s.backend === target.backend && s.session === target.session);
    if (!found) throw new UserError('That session does not exist or belongs to the relay.');
    if (!local.some((p) => p.sessionId === found.session)) {
      local.push({ sessionId: found.session, kind: found.backend, name: found.name, cwd: found.cwd ?? '', addedAt });
    }
    return `Agents of this server may now message the ${found.backend} session **${found.name}** with their native tools.`;
  }
  const source = c.threads.in(i.channelId);
  if (!source) throw new UserError('Run `/peers allow` inside an agent thread to link it to an agent of another server (point-to-point).');
  const thread = c.threads.of(target.agent);
  if (!thread || thread.record.guild === guild) throw new UserError('That is not an agent of another server.');
  const fromId = source.agent.record.id;
  if (!allows(remote, fromId, target.agent, true)) {
    remote.push({ fromAgentId: fromId, agentId: target.agent, guildId: thread.record.guild, addedAt });
  }
  if (!i.options.getBoolean('bidirectional')) {
    return `**${source.agent.record.name}** may now message **${remoteName(c, thread)}** (one way).`;
  }
  const theirs = lists(c, thread.record.guild).remote;
  if (!allows(theirs, target.agent, fromId, true)) {
    theirs.push({ fromAgentId: target.agent, agentId: fromId, guildId: guild, addedAt });
  }
  return `**${source.agent.record.name}** ↔ **${remoteName(c, thread)}** may now message each other.`;
}

function revoke(c: Context, i: ChatInputCommandInteraction, guild: string): string {
  const target = parse(i);
  const { data } = c.settings;
  const { local, remote } = lists(c, guild);
  if (target.kind === 'local') {
    data.peers[guild] = local.filter((p) => p.sessionId !== target.session);
    return 'Revoked.';
  }
  const here = c.threads.in(i.channelId);
  const fromId = target.kind === 'p2p' ? target.from : here?.agent.record.id;
  const bidirectional = !!i.options.getBoolean('bidirectional');

  if (fromId) {
    const exact = remote.find((p) => p.fromAgentId === fromId && p.agentId === target.agent);
    const legacy = !exact ? remote.find((p) => !p.fromAgentId && p.agentId === target.agent) : undefined;
    const matched = exact ?? legacy;
    if (exact) {
      data.serverPeers[guild] = remote.filter((p) => !(p.fromAgentId === fromId && p.agentId === target.agent));
    } else if (legacy) {
      data.serverPeers[guild] = remote.filter((p) => !(!p.fromAgentId && p.agentId === target.agent));
    }
    const otherGuild = matched?.guildId ?? c.threads.of(target.agent)?.record.guild;
    if (!otherGuild || !bidirectional) return 'Revoked.';
    const theirs = lists(c, otherGuild).remote;
    data.serverPeers[otherGuild] = theirs.filter((p) => !((p.fromAgentId === target.agent || !p.fromAgentId) && p.agentId === fromId));
    return 'Revoked in both directions.';
  }

  // Plain channel revoking a legacy server-wide entry (`agent:<id>`).
  const other = remote.find((p) => !p.fromAgentId && p.agentId === target.agent)?.guildId;
  data.serverPeers[guild] = remote.filter((p) => !(!p.fromAgentId && p.agentId === target.agent));
  if (!other || !bidirectional) return 'Revoked.';
  const ours = new Set(c.threads.inGuild(guild).map((t) => t.agent.record.id));
  data.serverPeers[other] = lists(c, other).remote.filter((p) => !(!p.fromAgentId && ours.has(p.agentId)));
  return 'Revoked in both directions.';
}
