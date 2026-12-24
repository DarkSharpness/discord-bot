import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** A message from another agent, waiting in an agent's inbox until it is idle. */
export interface InboxMessage {
  id: string;
  /** Sender's name and agent id at the time of sending. */
  from: string;
  fromId: string;
  text: string;
  at: number;
  /** Link to the sender's copy of the message in its own thread. */
  sourceUrl?: string;
  /** The 📨 message showing it in the recipient's thread (for reactions). */
  noticeId?: string;
  /** Inputs held by the relay during CLI startup. */
  origin?: 'human' | 'initial' | 'task';
  userId?: string;
  command?: boolean;
  attempting?: boolean;
  /** Links an attempting inbox head to its TrackedMessage.id so restore() recognizes confirmed reads. */
  trackedId?: string;
  /** Metadata for startup alerts in a parent's inbox so stale alerts are cancelled before delivery. */
  startupAlert?: { childAgentId: string; launchedAt: number; initialId?: string; kind?: 'unconfirmed' | 'timeout' };
}

export interface DeliveryReceipt {
  stream: 'transcript' | 'outbox' | 'events' | 'input';
  offset: number;
  at: number;
  failed?: boolean;
}

/** Restorable progress of exactly one tmux launch. Never grants permissions. */
export interface SessionProgress {
  launchedAt: number;
  sessionId?: string;
  known: boolean;
  busy: boolean;
  awaitingAnswer: boolean;
  turnEndAt: number;
  turnId?: string;
  /** Local ordinal of the turn reading inputs, scoped to this launch. */
  turnSeq?: number;
  /** Native Claude ends whose Stop hooks have not been consumed yet. */
  claudeStops?: number;
  hookEnd?: boolean;
  /** Join Agy's independent transcript and hook cursors across relay restarts. */
  agyTurns?: { step?: number; key?: string; seq?: number; started?: boolean; stopped?: boolean }[];
  lastPoint?: string;
  turnConfirmed: boolean;
  lastPromptAt: number;
  freshTurn: boolean;
  replyIds: string[];
  /** Background commands and scheduled wake-ups at the last turn end, for CLIs that report them. */
  background?: number;
  timers?: number;
}

/** watch_agent: one notice to this agent about an agent it spawned. */
export interface Watch {
  agentId: string;
  /** Its name when the watch began (it may be renamed or closed since). */
  name: string;
  at: number;
  idleMs: number;
  until: number;
  /** What it was last seen doing, and since when. */
  what?: 'stopped' | 'asking' | 'quiet' | 'active';
  since: number;
}

/** Durable lifecycle of a room's initial startup task (prevents follow-up overtaking and silent drops). */
export interface InitialTaskState {
  id: string;
  launchedAt: number;
  sentAt: number;
  state: 'pending' | 'confirmed' | 'uncertain';
  alerted?: boolean;
}

/** Persistent record of one agent process living in a tmux session. */
export interface AgentRecord {
  id: string;
  /** The agent's name, unique within its server; also the thread title. */
  handle: string;
  kind: string;
  cwd: string;
  tmux: string;
  model?: string;
  /** Runtime model reported by the CLI when `model` was not explicitly set (display-only). */
  detectedModel?: string;
  mode?: string;
  /** Optional MCP servers enabled for this session (persisted across /restart, inherited on /fork). */
  mcps?: string[];
  launchedAt: number;
  status: 'running' | 'exited';
  /** Native session id, once known. */
  sessionId?: string;
  /** Unique developer-instruction marker for a new Codex rollout. */
  rolloutMarker?: string;
  transcript?: string;
  transcriptOffset: number;
  progress?: SessionProgress;
  eventsOffset: number;
  outboxOffset: number;
  inbox: InboxMessage[];
  starting?: boolean;
  inputBlocked?: boolean;
  /** Why input was blocked: 'initial-timeout' can auto-unblock on delayed confirmation of that exact task; 'paste' requires /restart. */
  inputBlockedReason?: 'paste' | 'initial-timeout';
  /** Durable confirmation state for the initial startup task of the current process launch. */
  initialTask?: InitialTaskState;
  /** `launchedAt` timestamp for which a 30s startup-timeout alert was already persisted. */
  startupTimeoutAlertedAt?: number;
  /** Held after /restart or rejected initial task: queued messages wait until a human explicitly sends input. */
  awaitingManualRecovery?: boolean;
  /** A durable receipt before a side effect, without message bodies. */
  pendingDeliveries?: DeliveryReceipt[];
  /** Recent MCP operations reserved before delivery, retained across restarts. */
  recentOutboxIds?: string[];
  deliveryIssues?: DeliveryReceipt[];
  /** Launched with --resume: skip the history already in the transcript. */
  resumed?: boolean;
  /** Relay instructions delivered (agents without a system-prompt flag get them with the first message). */
  introduced?: boolean;
}

/** Custom webhook avatar for one agent thread (permanent URL or Discord attachment ref). */
export interface RoomAvatar {
  url: string;
  /** When uploaded via Discord attachment, used to refresh the signed CDN URL before expiry. */
  channelId?: string;
  messageId?: string;
}

/** A Discord thread with its one agent. */
export interface RoomRecord {
  channelId: string;
  guildId: string;
  agent: AgentRecord;
  /** Custom webhook avatar (overrides the CLI kind default; inherited on fork). */
  avatar?: RoomAvatar;
  /** Agent messages delivered since a human last spoke here (loop guard). */
  agentTurns: number;
  /** /listen on: every message of an allowed user goes to the agent, no @mention needed. */
  listen?: boolean;
  /** Where each finished turn can be forked (newest last). */
  checkpoints?: Checkpoint[];
  /** Messages typed into the agent whose status reaction is not final yet (kept across restarts). */
  inFlight?: TrackedMessage[];
  /** When agent messages were typed in, within the current window (rate limit). */
  agentDeliveries?: number[];
  /** Ids of recent messages the relay posted here; replying to one addresses the agent. */
  relayMessages: string[];
  /** The agent that started this one with spawn_agent, if any. */
  spawnedBy?: { id: string; name: string };
  /** Spawned agents this one is watching with watch_agent. */
  watches?: Watch[];
  /** Number of the last subagent started with spawn_subagent. Never reused, and copied to forks. */
  subagentCount?: number;
  /** Subagent answers put in the inbox lately, so that none is delivered twice. */
  recentAnswers?: string[];
  /** In a fork: up to this number, subagents belong to the original agent. */
  forkedSubagents?: number;
  /** Session manager. New forks inherit this field, independently of who requested the fork. */
  createdBy?: string;
  /** The agent whose conversation this one was forked from, if any. */
  forkedFrom?: { id: string; name: string };
}

/** The end of one turn: its reply messages in Discord, and the transcript message it ended on. */
export interface Checkpoint {
  messageIds: string[];
  sessionId: string;
  uuid: string;
  at: number;
}

/**
 * A Discord message typed into the agent, followed until its turn ends.
 * `waiting`: in the agent's input queue (or the relay inbox); `working`: the agent read it.
 */
export interface TrackedMessage {
  id: string;
  text: string;
  state: 'waiting' | 'working';
  /** The transcript showed the agent reading it. */
  read: boolean;
  turnSeq?: number;
  userId?: string;
  sentAt?: number;
  /** Synthetic initial prompts don't have a Discord message to react to. */
  silent?: boolean;
  /** Initial startup task (/new prompt, /fork prompt, or spawn_agent task). */
  initial?: boolean;
  agent?: boolean;
  uncertain?: boolean;
  submitting?: boolean;
}

/** A local non-relay session (outside Discord) that agents of one server may message natively. */
export interface AllowedPeer {
  sessionId: string;
  /** The CLI it belongs to. */
  kind: string;
  /** Name and directory when it was allowed, for display. */
  name: string;
  cwd: string;
  addedAt: number;
}

/** A relay agent in another Discord server allowed for MCP list_agents / send_message (one-way: guildId -> agentId). */
export interface AllowedServerPeer {
  agentId: string;
  guildId: string;
  addedAt: number;
}

/** Per-user personal defaults applied to new agents they create. */
export interface UserPrefs {
  /** Default /listen state for new agents created by this user. */
  listen?: boolean;
}

export interface State {
  rooms: Record<string, RoomRecord>;
  /** Per server (guild id): local non-relay sessions allowed with /peers allow (native tools only). */
  peers: Record<string, AllowedPeer[]>;
  /** Per server (guild id): cross-server relay agents allowed with /peers allow (MCP only). */
  serverPeers?: Record<string, AllowedServerPeer[]>;
  /** Per Discord user id: personal defaults (e.g. default /listen). */
  userPrefs?: Record<string, UserPrefs>;
}

/** Bring state written by older versions up to date. */
function migrate(state: State): State {
  for (const peer of Object.values(state.peers).flat()) peer.kind ??= 'claude';
  const taken = new Map<string, Set<string>>();
  for (const room of Object.values(state.rooms)) {
    const old = room as RoomRecord & { agents?: AgentRecord[]; authorship?: Record<string, string>; defaultHandle?: string; title?: string };
    // v1 rooms could hold several agents; a room now has exactly one.
    if (old.agents) {
      old.agent = old.agents.find((a) => a.handle === old.defaultHandle) ?? old.agents[0]!;
      old.relayMessages = Object.keys(old.authorship ?? {});
      delete old.agents, delete old.authorship, delete old.defaultHandle, delete old.title;
    }
    room.agent.inbox ??= [];
    room.agent.outboxOffset ??= 0;
    room.relayMessages ??= [];
    // Names are unique per server.
    const names = taken.get(room.guildId) ?? new Set<string>();
    taken.set(room.guildId, names);
    let name = room.agent.handle;
    for (let n = 2; names.has(name); n++) name = `${room.agent.handle}-${n}`;
    room.agent.handle = name;
    names.add(name);
  }
  return state;
}

/** JSON file with atomic, serialized writes. Callers mutate `data` then call `save()`. */
export class Store {
  data: State = { rooms: {}, peers: {}, serverPeers: {}, userPrefs: {} };
  private pending: Promise<void> = Promise.resolve();
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  async load(): Promise<void> {
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8')) as State;
      data.rooms ??= {};
      data.peers ??= {};
      data.serverPeers ??= {};
      data.userPrefs ??= {};
      this.data = migrate(data);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  save(): Promise<void> {
    const body = JSON.stringify(this.data, null, 1);
    const write = async () => {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      await writeFile(`${this.file}.tmp`, body, { mode: 0o600 });
      await rename(`${this.file}.tmp`, this.file);
    };
    this.pending = this.pending.catch(() => {}).then(write);
    return this.pending;
  }
}
