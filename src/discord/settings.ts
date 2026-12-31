import type { AgentDefaults } from '../config.ts';
import { Document } from '../core/document.ts';

/** A session on this machine outside the relay that agents of one server may message with their native tools. */
export interface LocalPeer {
  sessionId: string;
  /** The backend it belongs to. */
  kind: string;
  /** Name and directory when it was allowed, for display. */
  name: string;
  cwd: string;
  addedAt: number;
}

/** An agent of another server that a local agent (or legacy: whole server) may message with the relay's tools, one way. */
export interface RemotePeer {
  /** Local agent id allowed to send (point-to-point). Omitted only in legacy server-wide records. */
  fromAgentId?: string;
  agentId: string;
  guildId: string;
  addedAt: number;
}

export interface Prefs {
  listen?: boolean;
  timezone?: string;
  /** The CLI of /new without `agent`. */
  agent?: string;
  /** By CLI: its model, and efforts by model. */
  agents?: Record<string, Pick<AgentDefaults, 'model' | 'efforts'>>;
}

/** What the relay remembers about servers and people, apart from their agents. */
export interface Settings {
  /** By server. */
  peers: Record<string, LocalPeer[]>;
  /** By server. */
  serverPeers: Record<string, RemotePeer[]>;
  /** By person: defaults for the agents they create and personal display settings. */
  userPrefs: Record<string, Prefs>;
}

export type ServerSettings = Pick<Document<Settings>, 'data' | 'save'>;

export const noSettings = (): Settings => ({ peers: {}, serverPeers: {}, userPrefs: {} });

export async function loadSettings(file: string): Promise<ServerSettings> {
  const stored = await Document.load<Partial<Settings>>(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  const { peers, serverPeers, userPrefs } = { ...noSettings(), ...stored?.data };
  return new Document<Settings>(file, { peers, serverPeers, userPrefs });
}
