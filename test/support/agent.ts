import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '../../src/core/agent.ts';
import type { Backend, Event, LaunchSpec } from '../../src/core/backend.ts';
import { Document } from '../../src/core/document.ts';
import type { Input } from '../../src/core/input.ts';
import { newRecord, type AgentRecord, type Display } from '../../src/core/record.ts';
import { lockHolder } from '../../src/host/lock.ts';

/** What `ask` needs besides the session. */
export const copied = { profile: 'trusted', instructions: 'You are "tester".', note: 'You are a copy.' } as const;

export const person = { type: 'person', user: 'u1' } as const;

/** Wait until `condition` holds; the test fails if it takes longer than `ms`. */
export async function until<T>(condition: () => T | undefined | false | null, what: string | (() => string), ms = 5000): Promise<T> {
  for (const deadline = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 5))) {
    const value = condition();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${typeof what === 'string' ? what : what()}`);
  }
}

/** Let the event stream of the next session fail once, at the first event of this type. */
export function failOnce(backend: Backend, at: Event['type']): void {
  const launch = backend.launch.bind(backend);
  backend.launch = async (spec) => {
    backend.launch = launch;
    const session = await launch(spec);
    const events = session.events.bind(session);
    session.events = async function* (after, signal) {
      for await (const entry of events(after, signal)) {
        if (entry.event.type === at) throw new Error('the stream broke');
        yield entry;
      }
    };
    return session;
  };
}

export interface Relay {
  agent: Agent;
  shown: Display[];
  texts(): string[];
  state(id: string): string | undefined;
  /** Stop this relay process and start another on the same files. */
  restarted(): Promise<Relay>;
}

/** An agent as the relay runs it, on real files, with everything shown collected in memory. */
export async function relay(backend: Backend, dir: string, o: { record?: Partial<AgentRecord>; cwd?: string; told?: Partial<Pick<LaunchSpec, 'instructions' | 'note'>>; mayStillPost?(input: Input): Promise<boolean>; show?(item: Display): Promise<void>; lockHolder?: typeof lockHolder } = {}): Promise<Relay> {
  const file = join(dir, 'agent.json');
  const document = await Document.load<AgentRecord>(file).catch(() =>
    new Document(file, newRecord({ id: randomUUID(), name: 'tester', backend: backend.name, cwd: o.cwd ?? dir, profile: 'trusted', ...o.record })));
  const shown: Display[] = [];
  const agent = new Agent({
    record: document.data,
    backend,
    dir,
    save: () => document.save(),
    launchContext: () => ({ instructions: 'You are being tested. Answer as briefly as you can.', mcp: [], directory: join(dir, 'directory.json'), ...o.told }),
    mayStillPost: o.mayStillPost ?? (async () => true),
    show: async (item) => {
      await o.show?.(item);
      shown.push(structuredClone(item));
    },
    showRetryMs: 20,
    lockHolder: o.lockHolder ?? lockHolder,
    log: (message) => process.env.RELAY_TEST_LOG && console.error(message),
  });
  return {
    agent,
    shown,
    texts: () => shown.flatMap((d) => (d.type === 'text' ? [d.text] : [])),
    state: (id) => agent.record.inputs.find((i) => i.id === id)?.state.type,
    async restarted() {
      agent.detach();
      await document.save();
      const next = await relay(backend, dir, o);
      await next.agent.restore();
      return next;
    },
  };
}

export async function temporary(prefix = 'relay-test-'): Promise<{ dir: string; [Symbol.asyncDispose](): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  return { dir, [Symbol.asyncDispose]: () => rm(dir, { recursive: true, force: true, maxRetries: 5 }) };
}
