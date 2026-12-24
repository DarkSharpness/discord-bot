// What the messages of `agy acp` mean to the relay.
import type { Answer, Outcome, Request, Step } from '../../core/backend.ts';
import type { Json } from '../journal-session.ts';
import { stepOf } from '../steps.ts';

export const ACP = ['acp', '--process-per-session'];
export const INITIALIZE = { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } };

/** The main arguments of Agy's own tools, by the names that steps.ts knows. */
const ARGUMENTS: [string, string][] = [
  ['CommandLine', 'command'],
  ['AbsolutePath', 'path'], ['TargetFile', 'path'], ['FilePath', 'path'], ['SearchPath', 'path'], ['DirectoryPath', 'path'],
  ['Pattern', 'pattern'], ['Url', 'url'], ['Query', 'query'],
  ['Role', 'prompt'], ['Prompt', 'prompt'], ['Message', 'prompt'],
];

export function stepFrom({ name, args = {} }: Json, cwd: string): Step {
  if (name === 'call_mcp_tool') return stepOf(`${args.ServerName}.${args.ToolName}`, args.Arguments, cwd);
  const known: Json = { ...args };
  for (const [theirs, ours] of ARGUMENTS) if (typeof args[theirs] === 'string') known[ours] ??= args[theirs];
  return stepOf(name, { ...known, description: args.toolSummary }, cwd);
}

/** A plan or another document that the agent wrote for the user to read. */
export function documentFrom({ args }: Json): string | undefined {
  return args?.ArtifactMetadata?.UserFacing && typeof args.Content === 'string' ? args.Content : undefined;
}

const OTHER = '_other';

/** A request the relay can show and answer. */
export function requestFrom(id: string, method: string, params: Json, cwd: string): Request | undefined {
  if (method === 'session/request_permission') {
    const { summary, detail } = stepFrom(params.toolCall, cwd);
    return { id, type: 'approval', title: summary, ...(detail && { detail }), choices: (params.options as Json[]).map((o) => ({ id: o.optionId, label: o.name })) };
  }
  if (method !== 'elicitation/create' || params.mode !== 'form') return undefined;
  const fields = params.requestedSchema.properties as Json;
  return { id, type: 'question', questions: Object.entries(fields).filter(([name]) => !name.endsWith(OTHER)).map(([name, field]) => {
    const options = (field.oneOf ?? field.items?.anyOf ?? []) as Json[];
    return {
      id: name, text: field.title ?? name, multiple: field.type === 'array', freeText: !options.length || name + OTHER in fields,
      options: options.map((o) => ({ id: o.const, label: o.title })),
    };
  }) };
}

export function replyFrom(method: string, params: Json, answer: Answer | undefined): Json {
  if (method === 'session/request_permission') {
    return { outcome: answer?.type === 'choice' ? { outcome: 'selected', optionId: answer.choice } : { outcome: 'cancelled' } };
  }
  if (answer?.type !== 'answers') return { action: 'decline' };
  const fields = params.requestedSchema?.properties as Json;
  const content: Json = {};
  for (const [name, { options, text }] of Object.entries(answer.answers)) {
    if (fields[name]?.type === 'array') content[name] = options;
    else if (options.length) content[name] = options[0];
    if (text) content[name + OTHER in fields ? name + OTHER : name] = text;
  }
  return { action: 'accept', content };
}

export function outcomeOf(stopReason: string): Outcome {
  return stopReason === 'end_turn' ? 'answered' : stopReason === 'cancelled' ? 'interrupted' : 'error';
}
