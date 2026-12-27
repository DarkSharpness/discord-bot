// All agents of the relay. Each has a directory of its own:
//   <dir>/<id>/agent.json   its record
//   <dir>/<id>/lock         held by whoever has its session open
//   <dir>/<id>/runs/<run>/  its current process
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Agent, type AgentOptions } from './agent.ts';
import type { Backend } from './backend.ts';
import { Document } from './document.ts';
import { UserError } from './errors.ts';
import type { AgentId, Input } from './input.ts';
import type { AgentRecord, Display } from './record.ts';

export interface FleetOptions extends Pick<AgentOptions, 'launchContext' | 'lockHolder' | 'log' | 'showRetryMs'> {
  dir: string;
  backends: ReadonlyMap<string, Backend>;
  mayStillPost(agent: Agent, input: Input): Promise<boolean>;
  show(agent: Agent, item: Display): Promise<void>;
}

export class Fleet {
  private readonly o: FleetOptions;
  private readonly agents = new Map<AgentId, Agent>();

  constructor(options: FleetOptions) {
    this.o = options;
  }

  get all(): Agent[] {
    return [...this.agents.values()];
  }

  get(id: AgentId): Agent | undefined {
    return this.agents.get(id);
  }

  subagentsOf(owner: AgentId): Agent[] {
    return this.all.filter((a) => a.record.owner === owner);
  }

  get backends(): Backend[] {
    return [...this.o.backends.values()];
  }

  backend(name: string): Backend {
    const backend = this.o.backends.get(name);
    if (!backend) throw new UserError(`Unknown agent type "${name}". Available: ${[...this.o.backends.keys()].join(', ')}.`);
    return backend;
  }

  dirOf(id: AgentId): string {
    return join(this.o.dir, id);
  }

  /** Read all records. `restore` picks up the agents themselves, once everything they need is in place. */
  async load(): Promise<void> {
    await mkdir(this.o.dir, { recursive: true, mode: 0o700 });
    for (const id of await readdir(this.o.dir)) {
      try {
        this.add(await Document.load<AgentRecord>(join(this.dirOf(id), 'agent.json')));
      } catch (error) {
        // One damaged record must not keep the other agents away.
        this.o.log(`Agent ${id} could not be loaded: ${(error as Error).message}`);
      }
    }
  }

  async restore(): Promise<void> {
    await Promise.all(this.all.map((agent) => agent.restore().catch((error: Error) => this.o.log(`${agent.record.name} could not be restored: ${error.message}`))));
  }

  /** Stop following all agents. Their processes go on. */
  detach(): void {
    for (const agent of this.all) agent.detach();
  }

  /** Store a new agent, which is not started. If its id is known, returns that agent. */
  async create(record: AgentRecord): Promise<Agent> {
    const known = this.agents.get(record.id);
    if (known) return known;
    this.backend(record.backend);
    const document = new Document(join(this.dirOf(record.id), 'agent.json'), record);
    const agent = this.add(document);
    await document.save();
    return agent;
  }

  /** Stop an agent together with its subagents, which work only for it. */
  async stop(agent: Agent): Promise<void> {
    for (const subagent of this.subagentsOf(agent.record.id)) await subagent.halt();
    await agent.stop();
  }

  /** Subagents never keep rights that their owner no longer has. */
  async restart(agent: Agent, changes: Partial<Pick<AgentRecord, 'model' | 'effort' | 'profile'>> = {}): Promise<void> {
    const { profile } = { ...agent.record, ...changes };
    for (const subagent of this.subagentsOf(agent.record.id)) {
      await subagent.update((record) => { record.profile = profile; });
      await subagent.halt();
    }
    await agent.restart(changes);
  }

  /** Change effort live when supported, or via a clean fleet restart when the CLI has no session-scoped live setter. */
  setEffort(agent: Agent, effort: string): Promise<'live' | 'restarted' | 'saved'> {
    return agent.setEffort(effort, (level) => this.restart(agent, { effort: level }));
  }

  /** Forget a stopped agent. Its conversation stays with its CLI. */
  async remove(id: AgentId): Promise<void> {
    const agent = this.agents.get(id);
    if (!agent) return;
    if (agent.record.run) throw new UserError(`${agent.record.name} is still running.`);
    for (const subagent of this.subagentsOf(id)) {
      await subagent.halt();
      await this.remove(subagent.record.id);
    }
    agent.detach();
    // The last write; whatever still runs must not create the directory again.
    const saved = agent.saved();
    this.agents.delete(id);
    await saved;
    await rm(this.dirOf(id), { recursive: true, force: true });
  }

  private add(document: Document<AgentRecord>): Agent {
    const { launchContext, lockHolder, log, showRetryMs } = this.o;
    const record = document.data;
    const agent: Agent = new Agent({
      record, launchContext, lockHolder, log, showRetryMs,
      backend: this.backend(record.backend),
      dir: this.dirOf(record.id),
      save: async () => { if (this.agents.has(record.id)) await document.save(); },
      mayStillPost: (input) => this.o.mayStillPost(agent, input),
      show: (item) => this.o.show(agent, item),
    });
    this.agents.set(record.id, agent);
    return agent;
  }
}
