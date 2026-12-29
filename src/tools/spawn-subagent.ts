import { buildSystemPrompt, newRecord } from '../core/record.ts';
import { checkSubagentLimit, optional, required, stringList, type Tool } from './tool.ts';

export const spawnSubagent: Tool = {
  name: 'spawn_subagent',
  description:
    'Start a private subagent on a chosen CLI and model. PREFER YOUR NATIVE SUBAGENTS: use this only when the user asks for it, or asks for a CLI or model ' +
    'your own subagents cannot run. Returns its name at once; its answer arrives as a new message, so carry on or end your turn, do not poll. ' +
    'It does not see your conversation: write a self-contained task. It works in the same file system as you, with the same permissions. ' +
    'Continue it with send_message to its name, end its work with stop_agent; list_agents shows yours. ' +
    'The user sees only that it started and finished; for an agent they can follow and talk to, use spawn_agent.',
  properties: {
    agent: { type: 'string', description: 'Which CLI runs it, as list_agents names them' },
    task: { type: 'string', description: 'Self-contained first message: what it should do and report back' },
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
    model: { type: 'string', description: 'Model (optional; defaults to that CLI\'s)' },
    effort: { type: 'string', description: 'Reasoning effort, e.g. low, medium, high, xhigh, max (optional)' },
    dir: { type: 'string', description: 'Working directory (optional; yours by default)' },
  },
  required: ['agent', 'task'],
  async run(call, args) {
    const { id, by, host } = call;
    const text = required(args, 'task');
    const backend = required(args, 'agent');
    host.fleet.backend(backend);
    const model = optional(args, 'model');
    const dir = optional(args, 'dir');
    const cwd = dir ? await host.directory(by, dir) : by.record.cwd;
    const owner = by.record.id;
    let subagent = host.fleet.get(id);
    if (!subagent) {
      checkSubagentLimit(call);
      const filePaths = stringList(args, 'system_prompt_files');
      const files = filePaths?.length ? await host.readPromptFiles(by, filePaths, cwd) : undefined;
      const systemPrompt = buildSystemPrompt({ text: optional(args, 'system_prompt'), files, from: by.record.name, maxChars: host.limits().systemPromptChars });
      subagent = await host.fleet.create(newRecord({
        id, backend, cwd, owner, model, effort: optional(args, 'effort'), ...(systemPrompt && { systemPrompt }),
        name: freeName(model ?? backend, [...host.fleet.subagentsOf(owner).map((s) => s.record.name), ...(await host.reachable(by)).map((r) => r.name)]),
        profile: by.record.profile,
      }));
    }
    await subagent.post({ id: `task-${id}`, origin: { type: 'owner', id: owner, name: by.record.name }, text, files: [] });
    return `Started ${subagent.record.name}. Its answer arrives as a new message; do not poll.`;
  },
};

function freeName(base: string, taken: readonly string[]): string {
  const clean = base.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '');
  for (let n = 1; ; n++) if (!taken.includes(`${clean}-${n}`)) return `${clean}-${n}`;
}
