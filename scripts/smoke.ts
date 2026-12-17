// End-to-end smoke test without Discord: run a real agent in tmux through
// AgentSession and print everything the sink receives.
//   node scripts/smoke.ts [claude] [model]
// Uses a cheap model, answers one permission prompt, runs /clear, then exits.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentSession, type AgentSink } from '../src/agent-session.ts';
import { adapterFor } from '../src/agents/index.ts';
import { relayInstructions } from '../src/instructions.ts';
import type { AgentRecord } from '../src/store.ts';

const kind = process.argv[2] ?? 'claude';
const model = process.argv[3] ?? 'haiku';
const dataDir = await mkdtemp(join(tmpdir(), 'relay-smoke-'));
const cwd = await mkdtemp(join(tmpdir(), 'relay-smoke-cwd-'));
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 23), ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const events: string[] = [];
const waiters: { match: (e: string) => boolean; resolve: () => void }[] = [];
const emit = (e: string, ...detail: unknown[]) => {
  events.push(e);
  log(e, ...detail);
  for (const w of waiters.filter((w) => w.match(e))) w.resolve();
};
const waitFor = (e: string, ms = 90_000) =>
  events.includes(e)
    ? Promise.resolve()
    : new Promise<void>((resolve, reject) => {
        waiters.push({ match: (x) => x === e, resolve });
        setTimeout(() => reject(new Error(`timed out waiting for ${e}`)), ms);
      });

const sink: AgentSink = {
  text: async (t) => emit('text', JSON.stringify(t.slice(0, 200))),
  tool: async (s) => emit('tool', s.summary, s.description ? `(${s.description})` : ''),
  terminalPrompt: async (t) => emit('terminal-prompt', t),
  error: async (t) => emit('error', t),
  busy: (b) => emit(b ? 'busy' : 'idle'),
  turnEnded: () => emit('turn-ended'),
  outgoing: async (m) => emit('outgoing', ...('to' in m ? [m.to, JSON.stringify(m.message.slice(0, 80))] : [m.type])),
  nativeSent: async (to, t, blocked) => emit(blocked ? 'native-blocked' : 'native-sent', to, JSON.stringify(t.slice(0, 80))),
  nativeReceived: async (from, t) => emit('native-received', from, JSON.stringify(t.slice(0, 80))),
  inputState: (t, state) => emit('input', state, JSON.stringify(t.slice(0, 40))),
  attention: async (reason, menu) => emit('attention', reason, menu),
  sessionChanged: async (source) => emit(`session:${source}`),
  exited: async () => emit('exited'),
};

const record: AgentRecord = {
  id: 'smoke',
  handle: kind,
  kind,
  cwd,
  tmux: `relay-smoke-${process.pid}`,
  model,
  mode: kind === 'claude' ? 'default' : undefined,
  launchedAt: Date.now(),
  status: 'exited',
  transcriptOffset: 0,
  eventsOffset: 0,
  outboxOffset: 0,
  inbox: [],
};
const session = new AgentSession(record, adapterFor(kind), sink, {
  dataDir,
  terminal: { width: 120, height: 40 },
  launch: { command: kind, args: [] },
  instructions: relayInstructions(kind),
  directoryFile: join(dataDir, 'directory.json'),
  save: async () => {},
  claimedTranscripts: () => new Set(),
  log: (m) => log('log:', m),
});

try {
  await session.start();
  log('ready:', await session.waitUntilReady());
  await session.send('Reply with a 2-row markdown table of two fruits and their colors. No tools.');
  await waitFor('text');
  await waitFor('idle');

  // The relay's MCP tools: send_message must work without a permission prompt.
  await writeFile(join(dataDir, 'directory.json'), JSON.stringify({ agents: [{ id: 'peer', name: 'reviewer', kind: 'claude', cwd, status: 'idle', queued: 0 }] }));
  await session.send('Use your send_message tool to send the text "ping from smoke" to the agent named reviewer. Then say "sent".');
  await waitFor('outgoing');
  await waitFor('idle');

  await session.send('Use the Bash tool to run exactly: touch smoke.txt . Then say "done".');
  await waitFor('attention');
  await session.keys('1');
  await waitFor('tool');
  events.length = 0;
  await waitFor('busy'); // answering the dialog resumes the turn
  await waitFor('text');
  await waitFor('idle');

  await session.send('/clear');
  await waitFor('session:clear', 30_000);
  log('transcript now', record.transcript);
} finally {
  await session.kill();
  await sleep(200);
  log('events seen:', [...new Set(events)].join(', ') || '(after reset)');
  await Promise.all([dataDir, cwd].map((d) => rm(d, { recursive: true, force: true })));
}
