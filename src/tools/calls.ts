// Tool calls travel through two append-only files in the directory of a run:
//   calls.jsonl    {id, tool, args}      written by server.ts, inside the CLI
//   replies.jsonl  {id, ok, text}        written here
// A call without a reply is carried out again after a relay restart. That is safe
// because every effect of a call carries its id and happens once.
import { join } from 'node:path';
import type { Agent } from '../core/agent.ts';
import { UserError } from '../core/errors.ts';
import { append, follow } from '../host/journal.ts';
import type { Arguments, Tool, ToolHost } from './tool.ts';

export const callsFile = (dir: string) => join(dir, 'calls.jsonl');
export const repliesFile = (dir: string) => join(dir, 'replies.jsonl');

export class ToolCalls {
  private readonly host: ToolHost;
  private readonly tools: ReadonlyMap<string, Tool>;
  private readonly log: (message: string) => void;
  /** Per agent, the run whose calls are being answered. */
  private readonly following = new Map<string, AbortController>();

  constructor(host: ToolHost, tools: readonly Tool[], log: (message: string) => void) {
    this.host = host;
    this.tools = new Map(tools.map((tool) => [tool.name, tool]));
    this.log = log;
  }

  /** Answer the calls of this run instead of those of the agent's earlier one. */
  follow(agent: Agent, dir: string): void {
    this.following.get(agent.record.id)?.abort();
    const stop = new AbortController();
    this.following.set(agent.record.id, stop);
    void this.answer(agent, dir, stop.signal).catch((error: Error) => this.log(`${agent.record.name}: tool calls failed: ${error.stack}`));
  }

  stop(): void {
    for (const stop of this.following.values()) stop.abort();
  }

  private async answer(agent: Agent, dir: string, signal: AbortSignal): Promise<void> {
    const answered = new Set<unknown>();
    for await (const { record } of follow(repliesFile(dir), 0, signal, () => true)) answered.add(record.id);
    for await (const { record } of follow(callsFile(dir), 0, signal)) {
      if (answered.has(record.id)) continue;
      // Calls may wait for each other's agents, so none holds up the next.
      void this.run(agent, String(record.id), String(record.tool), record.args as Arguments).then((reply) => append(repliesFile(dir), reply));
    }
  }

  private async run(by: Agent, id: string, name: string, args: Arguments): Promise<{ id: string; ok: boolean; text: string }> {
    try {
      const tool = this.tools.get(name);
      if (!tool) throw new UserError(`Unknown tool ${name}.`);
      return { id, ok: true, text: await tool.run({ id, by, host: this.host }, args) };
    } catch (error) {
      if (!(error instanceof UserError)) this.log(`${by.record.name}: ${name} failed: ${(error as Error).stack}`);
      return { id, ok: false, text: (error as Error).message };
    }
  }
}
