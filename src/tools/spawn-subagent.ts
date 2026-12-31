import type { Agent } from '../core/agent.ts';
import { UserError } from '../core/errors.ts';
import { buildSystemPrompt, newRecord } from '../core/record.ts';
import { checkSubagentLimit, copied, FORK, forkOf, flag, optional, plainName, required, selectMcps, stringList, SUBAGENT_NAME, SUBAGENT_PREFIX, type Tool } from './tool.ts';

export const spawnSubagent: Tool = {
  name: 'spawn_subagent',
  description:
    'Start a private subagent on a chosen CLI and model. PREFER YOUR NATIVE SUBAGENTS: use this only when the user asks for it, or asks for a CLI or model ' +
    'your own subagents cannot run. Returns its `sub:<name>` address at once; its answer arrives as a new message, so carry on or end your turn, do not poll. ' +
    'It does not see your conversation, unless you pass fork: write a self-contained task. It works in the same file system as you, with the same permissions. ' +
    'Sibling subagents you start can message each other with list_agents and send_message (and report to you as "parent", not other threads). ' +
    'Continue it with send_message to its name, end its work with stop_agent (pass remove: true to discard it and free its name); list_agents shows yours. ' +
    'The user sees only that it started and finished; for an agent they can follow and talk to, use spawn_agent.',
  properties: {
    agent: { type: 'string', description: 'Which CLI runs it, as list_agents names them (required unless fork, which runs on yours)' },
    task: { type: 'string', description: 'Self-contained first message: what it should do and report back' },
    name: {
      type: 'string',
      description: 'Optional short name: letters, digits, - and _ (max 32). Stored and addressed as "sub:<name>" (a leading "sub:" is accepted). Omit for an automatic name.',
    },
    fork: FORK,
    system_prompt: {
      type: 'string',
      description: 'Persistent instructions appended to the default system prompt and kept across compactions (optional; use for role, rules, or output format — put the work itself in task)',
    },
    system_prompt_files: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Optional text file paths (absolute, or relative to dir) whose full contents are snapshotted into the system prompt with their path and kept across compactions. ' +
        'Only include durable role/rules/protocol files; keep code or data files in task for on-demand reading.',
    },
    model: { type: 'string', description: 'Model (optional; by default yours on the same CLI, else what the user set for that CLI)' },
    effort: { type: 'string', description: 'Reasoning effort, e.g. low, medium, high, xhigh, max (optional; by default yours on the same model, else what the user set for that model)' },
    dir: { type: 'string', description: 'Working directory (optional; yours by default)' },
    mcps: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional relay MCP servers to enable for it (default none; must be a subset of the optional MCPs enabled on your own session, as shown by list_agents)',
    },
  },
  required: ['task'],
  async run(call, args) {
    const { id, by, host } = call;
    const text = required(args, 'task');
    const backend = flag(args, 'fork') ? by.record.backend : required(args, 'agent');
    host.fleet.backend(backend);
    const model = optional(args, 'model');
    const rawName = optional(args, 'name');
    const explicit = rawName !== undefined ? parseSubagentName(rawName) : undefined;
    const dir = optional(args, 'dir');
    const cwd = dir ? await host.directory(by, dir) : by.record.cwd;
    const owner = by.record.id;
    let subagent = host.fleet.get(id);
    const fork = subagent ? undefined : forkOf(by, args, cwd);
    const mcps = selectMcps(by, args);
    if (!subagent) {
      const filePaths = stringList(args, 'system_prompt_files');
      const files = filePaths?.length ? await host.readPromptFiles(by, filePaths, cwd) : undefined;
      const systemPrompt = buildSystemPrompt({ text: optional(args, 'system_prompt'), files, from: by.record.name, maxChars: host.limits().systemPromptChars });
      const chosen = fork ?? (await host.modelFor(by, backend, { model, effort: optional(args, 'effort') }));
      // Check limit, allocate name, and register in fleet synchronously (no await in between) so parallel spawns cannot collide.
      checkSubagentLimit(call);
      const name = reserveSubagentName(explicit, model ?? backend, host.fleet.subagentsOf(owner));
      subagent = await host.fleet.create(newRecord({
        id, backend, cwd, owner, ...chosen, ...(mcps.length && { mcps }), ...(systemPrompt && { systemPrompt }),
        name,
        profile: by.record.profile,
        ...fork,
      }));
    }
    await subagent.post({ id: `task-${id}`, origin: { type: 'owner', id: owner, name: by.record.name }, text, files: [] });
    if (subagent.record.start.type === 'fork') await copied(subagent);
    return `Started ${subagent.record.name}. Its answer arrives as a new message; do not poll.`;
  },
};

function parseSubagentName(raw: string): string {
  const bare = plainName(raw).replace(/^sub:/i, '');
  if (!SUBAGENT_NAME.test(bare)) {
    throw new UserError('Subagent name must be 1-32 characters: letters, digits, - and _, starting with a letter or digit.');
  }
  return `${SUBAGENT_PREFIX}${bare}`;
}

function reserveSubagentName(explicit: string | undefined, base: string, existing: readonly Agent[]): string {
  const taken = new Map(existing.map((s) => [s.record.name.toLowerCase(), s.record.name]));
  if (explicit !== undefined) {
    const conflict = taken.get(explicit.toLowerCase());
    if (conflict) {
      throw new UserError(
        `Subagent "${conflict}" already exists. Use send_message to continue it, stop_agent with remove: true to discard it and reuse the name, or choose another name.`,
      );
    }
    return explicit;
  }
  const clean = base.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '') || 'agent';
  for (let n = 1; ; n++) {
    const candidate = `${SUBAGENT_PREFIX}${clean}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}
