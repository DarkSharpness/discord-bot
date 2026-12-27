// /peers: whom agents may reach beyond what their channels allow. Agents of
// another server, or in a private thread or channel of the same one, are
// linked point-to-point (agent ↔ agent) by immutable agent id;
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

/** The name of an agent, as agents of `guild` know it. */
const nameIn = ({ access }: Context, guild: string, { agent, record }: AgentThread) => `${record.guild === guild ? '' : `${access.guildLabel(record.guild)}/`}${agent.record.name}`;
const placeOf = (guild: string, { record }: AgentThread) => (record.guild === guild ? '[this server]' : '[server]');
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

/** Whether `from` can write to `to`, by a link or because its channel allows it. */
const reaches = (c: Context, from: AgentThread, to: AgentThread): boolean =>
  c.access.sees(from, to) || allows(c.settings.data.serverPeers[from.record.guild] ?? [], from.agent.record.id, to.agent.record.id, true);

/** Values of the `session` option: `agent:<id>`, `p2p:<from>:<to>`, or `local:<backend>:<session>`. */
export function peerChoices(c: Context, guild: string, subcommand: string, channelId?: string | null): { name: string; value: string }[] {
  const { local, remote } = lists(c, guild);
  const here = channelId ? c.threads.in(channelId) : undefined;
  if (subcommand === 'revoke') {
    const mine = (id: string | undefined) => !!id && id === here?.agent.record.id;
    const relevant = here ? remote.filter((p) => !p.fromAgentId || mine(p.fromAgentId)) : remote;
    // Those that lead here can be cut here as well.
    const incoming = Object.values(c.settings.data.serverPeers).flat().filter((p) => p.fromAgentId && mine(p.agentId));
    return [
      ...relevant.map((p) => {
        const thread = c.threads.of(p.agentId);
        const target = thread ? nameIn(c, guild, thread) : p.agentId;
        if (p.fromAgentId) {
          const prefix = here ? '' : `${localName(c, p.fromAgentId)} → `;
          return { name: `${thread ? placeOf(guild, thread) : '[server]'} ${prefix}${target}`, value: `p2p:${p.fromAgentId}:${p.agentId}` };
        }
        return { name: `[server · all] ${target}`, value: `agent:${p.agentId}` };
      }),
      ...incoming.map((p) => {
        const from = c.threads.of(p.fromAgentId!);
        return { name: `${from ? placeOf(guild, from) : '[server]'} from ${from ? nameIn(c, guild, from) : p.fromAgentId} to here`, value: `p2p:${p.fromAgentId}:${p.agentId}` };
      }),
      ...local.map(({ kind, name, sessionId }) => ({ name: `[local ${kind}] ${name} · ${sessionId.slice(0, 8)}`, value: `local:${kind}:${sessionId}` })),
    ];
  }
  const serverChoices = here
    ? c.threads.all.filter((t) => t !== here).flatMap((t) => {
        const forward = reaches(c, here, t);
        if (forward && reaches(c, t, here)) return [];
        const suffix = forward ? ' (add reverse)' : '';
        return [{ name: `${placeOf(guild, t)} ${nameIn(c, guild, t)}${suffix}`, value: `agent:${t.agent.record.id}` }];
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

  const outgoing = visible.flatMap((p) => {
    // Both directions of a link within the server are in this list.
    if (p.fromAgentId && shownReverse.has(`${p.fromAgentId}:${p.agentId}`)) return [];
    const thread = c.threads.of(p.agentId);
    const theirs = c.settings.data.serverPeers[p.guildId] ?? [];
    const targetLabel = thread ? `**${nameIn(c, guild, thread)}**` : `\`${p.agentId}\` (gone)`;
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
    if (otherGuild === guild && !here) continue; // listed above
    for (const p of list) {
      if (p.guildId !== guild) continue;
      if (here && p.agentId !== here.agent.record.id) continue;
      if (p.fromAgentId && shownReverse.has(`${p.fromAgentId}:${p.agentId}`)) continue;
      const fromThread = p.fromAgentId ? c.threads.of(p.fromAgentId) : undefined;
      const fromLabel = fromThread
        ? `**${nameIn(c, guild, fromThread)}**`
        : p.fromAgentId ? `\`${p.fromAgentId}\` (gone)` : `**${c.access.guildLabel(otherGuild)}** [all]`;
      incoming.push(`• **${localName(c, p.agentId)}** ← ${fromLabel}`);
    }
  }

  const agents = [...outgoing, ...incoming];
  const sessions = local.map(({ kind, name, sessionId }) => `• [${kind}] **${name}** · \`${sessionId}\``);
  return [
    ...(agents.length ? [`**Agent links${here ? ` (${here.agent.record.name})` : ''} (relay tools):**`, ...agents] : []),
    ...(sessions.length ? ['**Sessions outside the relay (native tools):**', ...sessions] : []),
  ].join('\n') || `Nothing is allowed${here ? ` for **${here.agent.record.name}**` : ' for this server'}. Run \`/peers allow\` inside an agent thread to link it to an agent of another server or of a private thread.`;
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
  if (!i.options.getString('session', true).startsWith('local:') && !c.threads.in(i.channelId)) throw new UserError('Run `/peers allow` inside an agent thread to link it to another agent (point-to-point).');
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
  const source = c.threads.in(i.channelId)!;
  const thread = c.threads.of(target.agent);
  if (!thread || thread === source) throw new UserError('That is not another agent.');
  const fromId = source.agent.record.id;
  // "(add reverse)": this direction is there, so the other one is meant.
  const reverse = !!i.options.getBoolean('bidirectional') || reaches(c, source, thread);
  if (!reaches(c, source, thread)) {
    remote.push({ fromAgentId: fromId, agentId: target.agent, guildId: thread.record.guild, addedAt });
  }
  const [mine, other] = [source.agent.record.name, nameIn(c, guild, thread)];
  if (reverse && !reaches(c, thread, source)) {
    const theirs = lists(c, thread.record.guild).remote;
    theirs.push({ fromAgentId: target.agent, agentId: fromId, guildId: guild, addedAt });
  }
  return reaches(c, thread, source)
    ? `**${mine}** ↔ **${other}** may now message each other.`
    : `**${mine}** may now message **${other}**, which cannot answer. Add \`bidirectional:True\` if it should.`;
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
    const cut = (from: string, to: string, legacy: boolean): boolean => {
      let found = false;
      for (const [g, list] of Object.entries(data.serverPeers)) {
        const kept = list.filter((p) => !(p.agentId === to && (p.fromAgentId === from || (legacy && !p.fromAgentId && c.threads.of(from)?.record.guild === g))));
        found ||= kept.length < list.length;
        data.serverPeers[g] = kept;
      }
      return found;
    };
    // An entry for the whole server goes only if there is none for this agent alone.
    const found = cut(fromId, target.agent, false) || cut(fromId, target.agent, true);
    const back = bidirectional && (cut(target.agent, fromId, false) || cut(target.agent, fromId, true));
    if (!found && !back) throw new UserError('There is no such link.');
    if (back) return 'Revoked in both directions.';
    const [from, to] = [c.threads.of(fromId), c.threads.of(target.agent)];
    if (!from || !to || !reaches(c, to, from)) return 'Revoked.';
    const [a, b] = [nameIn(c, guild, from), nameIn(c, guild, to)];
    return `Revoked: **${a}** can no longer message **${b}**. **${b}** can still message **${a}**.`;
  }

  // Plain channel revoking a legacy server-wide entry (`agent:<id>`).
  const other = remote.find((p) => !p.fromAgentId && p.agentId === target.agent)?.guildId;
  data.serverPeers[guild] = remote.filter((p) => !(!p.fromAgentId && p.agentId === target.agent));
  if (!other || !bidirectional) return 'Revoked.';
  const ours = new Set(c.threads.inGuild(guild).map((t) => t.agent.record.id));
  data.serverPeers[other] = lists(c, other).remote.filter((p) => !(!p.fromAgentId && ours.has(p.agentId)));
  return 'Revoked in both directions.';
}
