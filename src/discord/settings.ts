import type { State } from '../store.ts';

/** What the relay remembers about servers and people, apart from their agents. */
export interface ServerSettings {
  data: Pick<State, 'peers' | 'serverPeers' | 'userPrefs'>;
  save(): Promise<void>;
}
