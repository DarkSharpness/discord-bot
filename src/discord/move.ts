// Moves an agent of the old relay code to the backends/ layer, and back. The
// conversation belongs to the CLI: the old process ends, and the new one resumes
// the same session. This file goes away together with the old code.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Profile } from '../core/backend.ts';
import { UserError } from '../core/errors.ts';
import type { Input, Origin } from '../core/input.ts';
import { newRecord, queuedInputs, type AgentRecord } from '../core/record.ts';
import { nativeMode, profileOf } from '../profiles.ts';
import type { InboxMessage, RoomRecord } from '../store.ts';
import { newThreadRecord, type AgentThread, type ThreadRecord } from './thread.ts';

/** The old record, kept in the agent's directory for the way back. */
const OLD = 'old.json';

export const saveOld = async (dir: string, old: RoomRecord): Promise<void> => {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, OLD), JSON.stringify(old, null, 1), { mode: 0o600 });
};

export const wasMoved = (dir: string): boolean => existsSync(join(dir, OLD));

/** Marks an agent that was moved while the relay was not running, and whose process has to be started. */
const START = 'start';

export const markToStart = (dir: string): Promise<void> => writeFile(join(dir, START), '', { mode: 0o600 });
export const isToStart = (dir: string): boolean => existsSync(join(dir, START));
export const unmarkToStart = (dir: string): Promise<void> => rm(join(dir, START), { force: true });

/** What keeps an agent from being moved now. */
export function obstacle(room: { record: RoomRecord; state: string }, runningSubagents: number): string | undefined {
  const { agent } = room.record;
  if (room.state !== 'idle' && room.state !== 'stopped') return `${agent.handle} is not idle. Wait until its turn is over.`;
  if (runningSubagents) return `${agent.handle} still waits for ${runningSubagents} private subagents, which cannot be moved.`;
  return undefined;
}

/** What ends or changes with the old process, for the person who decides. */
export function losses({ agent }: RoomRecord): string[] {
  const { background = 0, timers = 0 } = agent.progress ?? {};
  return [
    ...(agent.status === 'running' ? ['Its process ends. Commands it runs in the background and scheduled wake-ups may end with it.'] : []),
    ...(background ? [`At its last turn it had ${background} background commands.`] : []),
    ...(timers ? [`At its last turn it had ${timers} scheduled wake-ups.`] : []),
    ...(agent.sessionId ? [] : ['It has no conversation yet, so it starts a new one.']),
    'Until the other agents are moved as well, it cannot exchange messages with them.',
  ];
}

export function convert(old: RoomRecord, chosen?: Profile): { agent: AgentRecord; thread: ThreadRecord } {
  const { agent } = old;
  const profile = chosen ?? profileOf(agent);
  if (!profile) throw new UserError(`${agent.handle} runs in a mode of its CLI that is neither plan nor trusted (${agent.mode ?? 'its default'}). Choose one with \`mode:\`.`);
  return {
    agent: newRecord({
      id: agent.id, name: agent.handle, backend: agent.kind, cwd: agent.cwd, model: agent.model, profile, mcps: [...(agent.mcps ?? [])],
      ...(agent.sessionId && { session: agent.sessionId }),
      ...(old.spawnedBy && { parent: old.spawnedBy.id }),
      inputs: agent.inbox.filter((m) => !m.startupAlert).map(toInput),
    }),
    thread: newThreadRecord({
      channel: old.channelId, guild: old.guildId, manager: old.createdBy, listen: old.listen, avatar: old.avatar && { ...old.avatar },
      posted: [...old.relayMessages],
      points: (old.checkpoints ?? []).map(({ messageIds, sessionId, uuid }) => ({ messages: messageIds, session: sessionId, point: uuid })),
    }),
  };
}

function originOf({ origin, userId, from, fromId }: InboxMessage): Origin {
  if (userId && (origin === 'human' || origin === 'initial')) return { type: 'person', user: userId };
  const [, kind, id] = fromId.match(/^(subagent|watch):(.*)$/) ?? [];
  return kind ? { type: kind as 'subagent' | 'watch', id: id!, name: from } : { type: 'agent', id: fromId, name: from };
}

function toInput(message: InboxMessage): Input {
  const { id, noticeId, text, at, attempting } = message;
  // The old code may have typed it already: a person decides.
  return { id: noticeId ?? id, origin: originOf(message), text, files: [], at, state: attempting ? { type: 'unknown' } : { type: 'queued' }, ...(noticeId && { ref: noticeId }) };
}

/** The old record, brought up to date with what happened since. */
export async function revert({ agent: { record }, record: thread }: AgentThread, dir: string): Promise<RoomRecord> {
  const old = await readFile(join(dir, OLD), 'utf8').then((text) => JSON.parse(text) as RoomRecord, () => undefined);
  if (!old) throw new UserError(`${record.name} was not moved here, so it cannot go back.`);
  const { progress: _, transcript: __, ...agent } = old.agent;
  // Its old mode, unless another profile was chosen since.
  const mode = profileOf(agent) === record.profile ? agent.mode : nativeMode(agent.kind, record.profile);
  const inbox = queuedInputs(record).map(({ id, origin, text, files, at, ref }): InboxMessage => ({
    id, at, noticeId: ref,
    text: files.length ? [text, '', 'Attached files:', ...files.map((f) => `- ${f}`)].join('\n') : text,
    ...(origin.type === 'person' ? { origin: 'human', userId: origin.user, from: 'user', fromId: origin.user }
      : { from: origin.name, fromId: origin.type === 'agent' ? origin.id : `${origin.type}:${origin.id}` }),
  }));
  return {
    ...old,
    listen: thread.listen,
    avatar: thread.avatar,
    relayMessages: [...thread.posted],
    checkpoints: thread.points.map(({ messages, session, point }) => ({ messageIds: messages, sessionId: session, uuid: point, at: Date.now() })),
    agent: { ...agent, handle: record.name, model: record.model, mode, sessionId: record.session, status: 'exited', transcriptOffset: 0, inbox },
  };
}

/** Processes of the terminal whose first process is `leader`. */
export function terminalProcesses(leader: number): number[] {
  return readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map(Number).filter((pid) => {
    try {
      // "pid (name) state ppid pgrp session …": the name may contain anything.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const [state, , , session] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return state !== 'Z' && Number(session) === leader;
    } catch {
      return false; // it ended meanwhile
    }
  });
}

/** Two processes on one session lose messages, so the old one must be gone. */
export async function gone(leaders: readonly number[], ms = 10_000): Promise<void> {
  for (const deadline = Date.now() + ms; ; await new Promise((resolve) => setTimeout(resolve, 100))) {
    const left = leaders.flatMap(terminalProcesses);
    if (!left.length) return;
    if (Date.now() > deadline) throw new UserError(`The old process is still there (pid ${left.join(', ')}), so the agent was not moved. /restart resumes it as before.`);
  }
}
