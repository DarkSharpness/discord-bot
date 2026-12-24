import type { Agent } from '../core/agent.ts';

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

export interface Work {
  /** 'quiet': idle, and nothing it started is known to be running. */
  what: 'stopped' | 'asking' | 'active' | 'quiet';
  text: string;
}

/** What an agent is doing, as far as the relay can tell. */
export function workOf(agent: Agent, subagents: readonly Agent[] = []): Work {
  const { status, waiting, record } = agent;
  switch (status) {
    case 'stopped': return { what: 'stopped', text: 'stopped' };
    case 'waiting': return { what: 'asking', text: 'waiting for a person to answer a prompt' };
    case 'starting': return { what: 'active', text: 'starting' };
    case 'working': return { what: 'active', text: 'working' };
    case 'detached': return { what: 'asking', text: 'out of the relay\'s reach; a person has to look at its thread' };
    case 'idle': {
      const pending = [
        waiting && plural(waiting, 'waiting message'),
        record.inputs.some((i) => i.state.type === 'unknown') && 'a message whose delivery a person has to confirm',
        record.run?.background && plural(record.run.background, 'background command or wake-up'),
        subagents.some((s) => s.record.run) && plural(subagents.filter((s) => s.record.run).length, 'running subagent'),
      ].filter(Boolean);
      return pending.length ? { what: 'active', text: `idle, but has ${pending.join(', ')}` } : { what: 'quiet', text: 'idle' };
    }
  }
}

const QUOTED = 1500;

export function lastWords({ record: { said } }: Agent): string {
  if (!said) return '';
  return `\nIts last reply:\n${said.length > QUOTED ? `${said.slice(0, QUOTED)}… (cut)` : said}`;
}
