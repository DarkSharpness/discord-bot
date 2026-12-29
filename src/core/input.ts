// One message on its way to an agent, and the rules for its state.
import type { Outcome, TurnId } from './backend.ts';

export type InputId = string;
export type AgentId = string;

export type Origin =
  | { type: 'person'; user: string }
  /** `oneWay`: the receiver cannot write back. `parent`: set on sibling subagent messages. */
  | { type: 'agent'; id: AgentId; name: string; oneWay?: true; parent?: string }
  /** To a subagent, from the agent it works for. */
  | { type: 'owner'; id: AgentId; name: string }
  /** The answer of a subagent. */
  | { type: 'subagent'; id: AgentId; name: string }
  | { type: 'watch'; id: AgentId; name: string };

export type InputState =
  | { type: 'queued' }
  /** `held`: it waits for the end of a running step and can still be taken back. */
  | { type: 'sending'; held?: true }
  | { type: 'read'; turn: TurnId }
  | { type: 'done' }
  /** Read, but its turn was cut short. Never sent again. */
  | { type: 'interrupted' }
  | { type: 'recalled' }
  /** Certainly not delivered. */
  | { type: 'failed'; reason: string }
  /** May or may not have been delivered. Blocks the queue until a person decides. */
  | { type: 'unknown' };

export interface Input {
  id: InputId;
  origin: Origin;
  text: string;
  /** What it is about, in a few words of its sender. For people; the agent does not get it. */
  summary?: string;
  files: string[];
  at: number;
  state: InputState;
  /** Set by the display layer to find its message again. */
  ref?: string;
}

export type Verdict = 'arrived' | 'again' | 'drop';

/** The agent has not got it yet. */
export const isWaiting = ({ state }: Input): boolean => state.type === 'queued' || (state.type === 'sending' && !!state.held);

/** The agent has got it, whatever came of it. */
export const wasRead = ({ state }: Input): boolean => state.type === 'read' || state.type === 'done' || state.type === 'interrupted';

const SETTLED = new Set<InputState['type']>(['done', 'interrupted', 'recalled', 'failed']);
export const isSettled = (input: Input): boolean => SETTLED.has(input.state.type);

/** The input to send next, if any may be sent now. */
export function nextInput(inputs: readonly Input[], now: { busy: boolean; steer: boolean }): Input | undefined {
  if (now.busy && !now.steer) return undefined;
  // Any number may be held, but nothing overtakes an input that is being handed over or whose fate is unknown.
  if (inputs.some(({ state }) => (state.type === 'sending' && !state.held) || state.type === 'unknown')) return undefined;
  return inputs.find((i) => i.state.type === 'queued');
}

export function stateAfterTurn(outcome: Outcome): InputState {
  return outcome === 'answered' ? { type: 'done' } : { type: 'interrupted' };
}

export function stateAfterVerdict(verdict: Verdict): InputState {
  switch (verdict) {
    case 'arrived': return { type: 'done' };
    case 'again': return { type: 'queued' };
    case 'drop': return { type: 'recalled' };
  }
}

/** Settled inputs are kept for a while, so that a repeated request is recognized. */
export function prune(inputs: readonly Input[], keep = 200): Input[] {
  let extra = inputs.filter(isSettled).length - keep;
  return inputs.filter((i) => !isSettled(i) || extra-- <= 0);
}
