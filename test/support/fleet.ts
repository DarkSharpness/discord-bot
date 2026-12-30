import { randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { FakeBackend, FakeMachine } from '../../src/backends/fake/fake.ts';
import type { Agent } from '../../src/core/agent.ts';
import type { Backend } from '../../src/core/backend.ts';
import { Fleet } from '../../src/core/fleet.ts';
import { newRecord, type AgentRecord, type Display } from '../../src/core/record.ts';
import { lockHolder } from '../../src/host/lock.ts';
import { ToolCalls } from '../../src/tools/calls.ts';
import { TOOL_SETS } from '../../src/tools/index.ts';
import { agentInstructions, subagentInstructions } from '../../src/tools/instructions.ts';
import { notify, Supervisor } from '../../src/tools/notices.ts';
import type { Limits, ToolHost } from '../../src/tools/tool.ts';

/** The tools with a fleet of fake agents that all see each other. */
export class World {
  readonly machine = new FakeMachine();
  readonly limits: Limits = { messages: 100, windowMs: 60_000, subagents: 4, subagentMs: 60_000 };
  readonly shown = new Map<string, Display[]>();
  readonly fleet: Fleet;
  readonly host: ToolHost;
  readonly supervisor: Supervisor;
  readonly calls: ToolCalls;
  readonly log: string[] = [];

  constructor(dir: string, backends: Record<string, Backend> = {}, serverCommand?: (runDir: string) => string[]) {
    const log = (message: string) => void this.log.push(message);
    this.fleet = new Fleet({
      dir: join(dir, 'agents'),
      backends: new Map(Object.entries({ fake: new FakeBackend(this.machine), ...backends })),
      launchContext: (record, run) => {
        this.calls.follow(this.fleet.get(record.id)!, run.dir);
        const [command, ...args] = serverCommand?.(run.dir) ?? [];
        const instructions = record.owner
          ? subagentInstructions(record.name, this.fleet.get(record.owner)?.record.name, record.systemPrompt)
          : agentInstructions(record.name, record.fork, record.systemPrompt);
        const mcpArgs = record.owner ? [...args.slice(0, -1), 'relay-subagent'] : args;
        return { instructions, directory: join(dir, 'directory.json'), mcp: command ? [{ name: 'relay', command, args: mcpArgs, env: {}, autoApprove: true }] : [] };
      },
      mayStillPost: async () => true,
      show: async (agent, item) => {
        await notify(this.fleet, agent, item);
        this.shown.set(agent.record.id, [...(this.shown.get(agent.record.id) ?? []), structuredClone(item)]);
      },
      onRemove: (id) => this.calls.unfollow(id),
      showRetryMs: 20,
      lockHolder,
      log,
    });
    this.host = {
      fleet: this.fleet,
      limits: () => this.limits,
      reachable: async (from) => this.fleet.all.filter((a) => a !== from && !a.record.owner).map((agent) => ({ agent, name: agent.record.name })),
      nameFor: (agent) => agent.record.name,
      createPeer: (by, { id, name, backend, dir: cwd, model, mcps, systemPrompt }) => this.fleet.create(newRecord({ id, name, backend, cwd, model, ...(mcps?.length && { mcps }), ...(systemPrompt && { systemPrompt }), profile: by.record.profile, parent: by.record.id })),
      readable: () => this.fleet.all.map((agent) => ({
        id: agent.record.id, name: agent.record.name, backend: agent.record.backend, cwd: agent.record.cwd,
        ...(agent.record.model && { model: agent.record.model }), ...(agent.record.session && { session: agent.record.session }),
        channel: '#general', status: agent.status,
      })),
      messages: async () => [],
      link: (agent, message) => `https://chat/${agent.record.name}/${message}`,
      directory: async (_, path) => path,
      readPromptFiles: async (_, paths, base) => Promise.all(paths.map(async (p) => {
        const path = await realpath(isAbsolute(p) ? p : join(base, p));
        return { path, text: (await readFile(path, 'utf8')).trim() };
      })),
    };
    this.calls = new ToolCalls(this.host, log);
    this.supervisor = new Supervisor(this.fleet, () => this.limits, log);
  }

  async agent(name: string, record: Partial<AgentRecord> = {}): Promise<Agent> {
    const agent = await this.fleet.create(newRecord({ id: randomUUID(), name, backend: 'fake', cwd: '/', profile: 'trusted', ...record }));
    await agent.start();
    return agent;
  }

  /** Carry out one tool call, as the relay does. */
  call(by: Agent, tool: string, args: Record<string, unknown> = {}, id: string = randomUUID()): Promise<string> {
    const sets = [by.record.owner ? 'relay-subagent' : 'relay', ...by.record.mcps.filter((m) => m in TOOL_SETS)];
    const found = sets.flatMap((set) => TOOL_SETS[set]!).find((t) => t.name === tool);
    if (!found) return Promise.reject(new Error(`Unknown tool ${tool} in ${sets.join(', ')}.`));
    return found.run({ id, by, host: this.host }, args);
  }

  close(): void {
    this.supervisor.stop();
    this.calls.stop();
    this.fleet.detach();
    // A turn that still sleeps would keep the test process alive.
    for (const process of this.machine.processes.values()) process.kill(null);
  }
}
