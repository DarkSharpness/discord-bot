// What an agent is told about other agents without asking: that a message of its
// own was not delivered, what a subagent answers, and what a watch was for.
import type { Agent } from '../core/agent.ts';
import type { Fleet } from '../core/fleet.ts';
import { isSettled, type Input } from '../core/input.ts';
import type { Display, Watch } from '../core/record.ts';
import { lastWords, workOf } from './describe.ts';
import type { Limits } from './tool.ts';

/** Call this for everything an agent has to show, before it is shown. Repeating it changes nothing. */
export async function notify(fleet: Fleet, agent: Agent, item: Display): Promise<void> {
  if (item.type === 'answer') return answer(fleet, agent, item);
  if (item.type !== 'input' || (item.origin.type !== 'agent' && item.origin.type !== 'owner')) return;
  const { state } = item;
  if (state.type !== 'failed' && state.type !== 'unknown') return;
  const { name } = agent.record;
  await fleet.get(item.origin.id)?.post({
    id: `${state.type}-${item.id}`,
    origin: { type: 'watch', id: agent.record.id, name: `delivery to ${name}` },
    text: state.type === 'failed'
      ? `Your message to ${name} was not delivered: ${state.reason}`
      : `It is not known whether ${name} received your message, because its process ended at that moment. A person has to decide in its thread. Do not send the message again unless they ask you to.`,
    files: [],
  });
}

async function answer(fleet: Fleet, subagent: Agent, { id, text, outcome, error, replyTo }: Extract<Display, { type: 'answer' }>): Promise<void> {
  const { name, owner } = subagent.record;
  const words = text || '(It said nothing.)';
  const body = outcome === 'answered'
    ? (replyTo ? `(Reply to ${replyTo}, which did not get it.)\n${words}` : words)
    : `${name} did not finish (${error ?? outcome})${replyTo ? ` while handling a message from ${replyTo}` : ''}. Its last words were:\n${words}`;
  await fleet.get(owner!)?.post({
    id: `answer-${id}`,
    origin: { type: 'subagent', id: subagent.record.id, name },
    text: body,
    files: [],
  });
}

/** The thread of `agent` closes by itself: whoever watches it hears of it now, or never. */
export async function tellClosing(fleet: Fleet, agent: Agent): Promise<void> {
  const { id, name } = agent.record;
  for (const watcher of fleet.all) {
    for (const watch of watcher.record.watches.filter((w) => w.agent === id)) {
      await watcher.post({
        id: `watch-${watch.id}`,
        origin: { type: 'watch', id, name: `watch on ${name}` },
        text: `${name} has stopped and its thread was archived, because no person took part in it. It has not messaged you since you started watching. This watch is over.${lastWords(agent)}`,
        files: [],
      });
      await watcher.update((record) => { record.watches = record.watches.filter((w) => w !== watch); });
    }
  }
}

/** A person often answers a prompt right away; only then is it worth a turn of the watcher. */
const ASKING_MS = 60_000;
const TICK_MS = 5_000;

/** A notice gives way to everything else: it is worth a turn only if the agent would do nothing otherwise. */
const isFree = ({ status, record }: Agent): boolean => status === 'idle' && record.inputs.every(isSettled);

/** Looks at the watches and at the time that subagents take. */
export class Supervisor {
  private readonly fleet: Fleet;
  private readonly limits: () => Limits;
  private readonly timer: NodeJS.Timeout;
  /** Since when a watched agent has been doing what it does. After a relay restart, counting starts again. */
  private readonly seen = new Map<string, { what: string; since: number }>();

  constructor(fleet: Fleet, limits: () => Limits, log: (message: string) => void) {
    this.fleet = fleet;
    this.limits = limits;
    this.timer = setInterval(() => void this.look(Date.now()).catch((error: Error) => log(`supervisor: ${error.stack}`)), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  async look(now: number): Promise<void> {
    for (const agent of this.fleet.all) {
      for (const watch of agent.record.watches) {
        const watched = this.fleet.get(watch.agent);
        const fact = watched && this.due(watched, watch, now);
        // Until it can hear of it, everything may change: then the watch goes on, or has ended.
        if (!watched) await this.end(agent, watch);
        else if (fact && isFree(agent)) await this.tell(agent, watched, watch, fact);
      }
      const { owner, run } = agent.record;
      const { subagentMs } = this.limits();
      if (owner && run && subagentMs > 0 && now - run.startedAt > subagentMs) await agent.stop();
    }
  }

  /** What to say about the watched agent, if it is time. */
  private due(agent: Agent, watch: Watch, now: number): string | undefined {
    const { what, text } = workOf(agent, this.fleet.subagentsOf(watch.agent));
    const before = this.seen.get(watch.id);
    // "Idle" ends with every turn, however short.
    const since = before?.what === what ? Math.max(before.since, what === 'quiet' ? agent.record.run!.activeAt : 0) : now;
    this.seen.set(watch.id, { what, since });
    if (what === 'stopped') return 'has stopped. A person can /resume it';
    if (what === 'asking' && now - since >= ASKING_MS) return `is ${text}`;
    if (what === 'quiet' && now - Math.max(since, watch.since) >= watch.idleMs) return `has been idle for ${Math.round(watch.idleMs / 60_000)} min, with nothing known to be running`;
    if (now >= watch.until) return `is still ${text}, ${Math.round((now - watch.since) / 60_000)} min after you started watching`;
    return undefined;
  }

  private async tell(watcher: Agent, watched: Agent, watch: Watch, fact: string): Promise<void> {
    const { name } = watched.record;
    await watcher.post({
      id: `watch-${watch.id}`,
      origin: { type: 'watch', id: watch.agent, name: `watch on ${name}` },
      text: `${name} ${fact}. It has not messaged you since you started watching. This watch is over; call watch_agent again to keep watching.${lastWords(watched)}`,
      files: [],
    });
    await this.end(watcher, watch);
  }

  private async end(watcher: Agent, watch: Watch): Promise<void> {
    this.seen.delete(watch.id);
    await watcher.update((record) => { record.watches = record.watches.filter((w) => w.id !== watch.id); });
  }
}
