import type { AgentRecord } from '../store.ts';

/** Something worth showing in Discord, decoded from a native transcript record. */
export type TranscriptItem =
  | { type: 'text'; text: string }
  /** `summary`: "Name · short detail"; `detail`: the main argument in full; `description`: what the agent says it does. */
  | { type: 'tool'; summary: string; detail?: string; description?: string }
  /** The agent messaged another agent natively (e.g. Claude's SendMessage to a subagent or session). */
  | { type: 'sent'; id: string; to: string; text: string }
  /** The CLI's own input queue: a message typed while busy is enqueued, then taken (dequeue/remove) or pulled back (popAll). */
  | { type: 'queue'; op: 'enqueue' | 'dequeue' | 'remove' | 'popAll'; text: string }
  /** Outcome of a tool call (only native sends are followed up). */
  | { type: 'tool-result'; id: string; error: boolean; text: string }
  /** A message from another agent arrived natively (e.g. a Claude cross-session message). */
  | { type: 'received'; from: string; text: string }
  /** A user prompt as recorded by the agent (may have been typed in the terminal). */
  | { type: 'prompt'; text: string; step?: number }
  | { type: 'error'; text: string }
  /** The conversation was summarized to free context. `tokens`: its size before. */
  | { type: 'compacted'; auto: boolean; tokens?: number; ms?: number }
  /** The agent is asking a multiple-choice question in its TUI. */
  | { type: 'question' }
  /** Turn boundaries, for agents that record them in the transcript instead of hooks. */
  | { type: 'turn-start'; id?: string }
  | { type: 'turn-end'; id?: string; aborted?: boolean };

/** Normalized lifecycle signal from an agent's hook. */
export type HookSignal =
  | { type: 'session'; sessionId: string; transcript: string; source: string }
  | { type: 'turn-start'; step?: number; input?: string }
  /** `background` / `timers`: commands still running and wake-ups scheduled, if the CLI tells. */
  | { type: 'turn-end'; input?: string; background?: number; timers?: number }
  /** The agent started summarizing its conversation (the transcript records the end). */
  | { type: 'compacting'; auto: boolean }
  /** The agent is blocked on the user (permission dialog, question, ...). */
  | { type: 'attention'; message: string }
  | { type: 'subagent-start'; id: string; label?: string; transcript?: string }
  /** A reusable child conversation may wake up or wait for background work. */
  | { type: 'subagent-active' | 'subagent-waiting'; id: string; transcript?: string }
  | { type: 'subagent-end'; id: string; label?: string; transcript?: string };

export interface DiscoveredSubagent {
  id: string;
  label?: string;
  transcript: string;
  startedAt: number;
}

export interface LaunchRequest {
  record: AgentRecord;
  /** Native session to resume instead of starting fresh. */
  resume?: string;
  /** With `resume`: continue a copy of it, leaving the original as it is. */
  fork?: boolean;
  /** Shell command that appends a hook payload (stdin) to this agent's event log. */
  hookCommand: string;
  /** The same as argv, without the log: `[...hookArgv, events]` appends to it. */
  hookArgv: string[];
  /** This agent's event log. */
  events: string;
  /** Shell command for a PreToolUse hook that keeps native agent messaging inside the server. */
  guardCommand: string;
  /** Directory private to this agent, for generated settings files. */
  stateDir: string;
  /** Relay context for the agent's system prompt. */
  instructions: string;
  /** The relay's MCP server (list_agents, send_message), to register with the agent. */
  mcp: McpServer;
  /** Optional per-session MCP servers selected via /new mcps (or inherited on /fork). */
  extraMcps?: McpServer[];
}

export interface McpServer {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Tool names, for agents that need them pre-approved. */
  tools: string[];
  /** Whether to pre-approve tools for this server (defaults to true when `tools` is non-empty). */
  autoApprove?: boolean;
  /** For global-config CLIs (agy): env var that enables this server in a session (if unset, exposes no tools). */
  envGate?: string;
  /** True when the MCP script itself checks `envGate` (no external stdio proxy needed). */
  selfGated?: boolean;
}

export interface LaunchSpec {
  argv: string[];
  /** Files to write before launching (e.g. generated settings). */
  files?: { path: string; content: string }[];
  /** Session id known up front, if the agent accepts one. */
  sessionId?: string;
  /** Unique developer-instruction marker for a new Codex rollout. */
  rolloutMarker?: string;
  /** Transcript known up front (a resumed session); followed from its current end. */
  transcript?: string;
  /** Extra environment for the CLI (and what it starts: hooks, MCP servers). */
  env?: Record<string, string>;
}

export interface ModelChoice {
  value: string;
  label: string;
}

export interface AgentAdapter {
  readonly kind: string;
  /** Values accepted by the `mode` option (permission / approval policy). */
  readonly modes: readonly string[];
  /** True if relay instructions can go into a system prompt; otherwise they precede the first message. */
  readonly systemPrompt: boolean;
  /** True if the agent reports permission prompts by hook; otherwise the relay watches the screen. */
  readonly attentionHook: boolean;
  /** Its sessions cannot be forked (launch with `fork` is refused). */
  readonly noFork?: boolean;
  /** The transcript records the input queue ('queue' items), and ↑ pulls queued messages back. */
  readonly inputQueue?: boolean;

  launch(request: LaunchRequest): LaunchSpec;
  parseHook(payload: unknown): HookSignal | HookSignal[] | null;
  parseTranscript(record: unknown): TranscriptItem[];
  /** Recognize records that cannot emit transcript items or mark a checkpoint. */
  ignoreOversizedTranscript?(prefix: string): boolean;
  /** Extract the runtime model name from a transcript or hook record, for /status display when `model` is unset. */
  detectModel?(record: unknown): string | undefined;
  /** Parse a subagent transcript record (defaults to `parseTranscript` when omitted). */
  parseSubagentTranscript?(record: unknown): TranscriptItem[];
  /**
   * Whether a captured TUI screen shows that the CLI has finished connecting
   * and is actually ready to accept pasted input (prevents false-ready matches
   * on static loading banners).
   */
  isReady?(screen: string): boolean;
  /** Find the transcript when no hook announced it. */
  discover?(record: AgentRecord, claimed: ReadonlySet<string>): Promise<{ sessionId: string; transcript: string } | null>;
  /** Discover subagent transcripts belonging to this agent (for CLIs without subagent hooks or older sessions). */
  discoverSubagents?(record: AgentRecord): Promise<DiscoveredSubagent[]>;
  /** Models offered by `model` autocomplete (any other name can still be typed). */
  models?(): Promise<ModelChoice[]>;
  /**
   * Fork `sessionId` into a new session before launching, for CLIs whose fork
   * is an RPC rather than a launch flag. Returns the new session id.
   */
  fork?(o: { binary: string; cwd: string; sessionId: string; timeoutMs: number }): Promise<string>;
  /**
   * Answer a side question in a fork of `sessionId`, without touching the
   * session itself. Returns the answer and the fork's own session id.
   */
  ask?(o: AskRequest): Promise<{ text: string; sessionId: string }>;
  /**
   * A new session continuing `sessionId` only up to message `at` (the session
   * itself is not touched). Returns the new session id.
   */
  forkAt?(o: { binary: string; cwd: string; sessionId: string; at: string; model?: string; timeoutMs: number }): Promise<string>;
  /**
   * The point a transcript record marks the end of (fork target), if
   * any: the latest one seen when a turn ends is that turn's checkpoint.
   */
  checkpoint?(record: unknown): string | undefined;
  /** The CLI's context-usage report (Markdown) for `sessionId`, without touching the session. */
  context?(o: ContextRequest): Promise<string>;
}

export interface ContextRequest {
  binary: string;
  cwd: string;
  sessionId: string;
  model?: string;
  /** Launch files of the agent (to count the same tools and instructions). */
  stateDir: string;
  /** The agent's transcript, for CLIs that record usage there. */
  transcript?: string;
  instructions: string;
  timeoutMs: number;
}

export interface AskRequest {
  binary: string;
  cwd: string;
  sessionId: string;
  question: string;
  model?: string;
  mode?: string;
  timeoutMs: number;
}
