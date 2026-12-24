import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { agy } from '../src/agents/agy.ts';
import { Room, INITIAL_CONFIRM_MS, type RelayContext } from '../src/discord/room.ts';
import { Store } from '../src/store.ts';
import { SubagentManager } from '../src/subagents.ts';
import { UncertainPaste } from '../src/tmux.ts';

const AGY_SKELETON = [
  '      ▄▀▀▄        Antigravity CLI 1.6.3',
  '     ▀▀▀▀▀▀       user@example.com',
  '    ▀▀▀▀▀▀▀▀      GCP Project: demo',
  '   ▄▀▀    ▀▀▄     /tmp/work',
  '  ▄▀▀      ▀▀▄',
  '────────────────────────────────────────',
  '>',
  '────────────────────────────────────────',
  '? for shortcuts',
].join('\n');

const AGY_CONNECTING = [
  '      ▄▀▀▄        Antigravity CLI 1.6.3',
  '     ▀▀▀▀▀▀       user@example.com',
  '────────────────────────────────────────',
  '>',
  '────────────────────────────────────────',
  '? for shortcuts    Connecting…',
].join('\n');

const AGY_BODY_SPOOF = [
  '      ▄▀▀▄        Antigravity CLI 1.6.3',
  '     ▀▀▀▀▀▀       user@example.com',
  '  1', '  2', '  3', '  4', '  5', '  6', '  7', '  8',
  'User pasted text mentioning (Agent Platform) in body',
  '────────────────────────────────────────',
  '>',
  '────────────────────────────────────────',
  '? for shortcuts',
].join('\n');

const AGY_CONNECTED = [
  '      ▄▀▀▄        Antigravity CLI 1.6.3',
  '     ▀▀▀▀▀▀       user@example.com (Agent Platform)',
  '    ▀▀▀▀▀▀▀▀      GCP Project: demo',
  '   ▄▀▀    ▀▀▄     Gemini Neon (High)',
  '  ▄▀▀      ▀▀▄    /tmp/work',
  '────────────────────────────────────────',
  '>',
  '────────────────────────────────────────',
  '  ? for shortcuts                                    Gemini Neon · high',
].join('\n');

const AGY_RESUMED = [
  'Previous conversation output...',
  '────────────────────────────────────────',
  '>',
  '────────────────────────────────────────',
  '? for shortcuts                                    Gemini Neon · high',
].join('\n');

async function makeHarness(o: { canReach?: boolean; childNoticeFails?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'relay-startup-'));
  const statePath = join(dir, 'state.json');
  const store = new Store(statePath);
  await store.load();
  const notices = new Map<string, string[]>();
  const roomsByAgentId = new Map<string, Room>();
  const config: any = {
    dataDir: dir,
    agents: { agy: { command: 'agy', args: [] } },
    mcps: {},
    maxAgentTurns: 100,
    agentMessageWindowMinutes: 10,
    maxReplyParts: 4,
    maxUploadBytes: 1024 * 1024,
    terminal: { width: 120, height: 40 },
  };
  const makeCtx = (st: Store): RelayContext => ({
    client: { user: { id: 'bot' }, channels: { fetch: async () => null } } as any,
    config,
    poster: {} as any,
    store: st,
    subagents: { drop: () => ({ saved: Promise.resolve() }), stopAll: async () => {} } as unknown as SubagentManager,
    log: () => {},
    claimedTranscripts: () => new Set(),
    directoryFile: () => join(dir, 'dir.json'),
    routeAgentMessage: async () => {},
    isAgent: () => false,
    maySubmit: async () => true,
    spawnAgent: async () => { throw new Error('unused'); },
    spawnedAgent: () => undefined,
    agentRoom: (id) => roomsByAgentId.get(id),
    canReach: () => o.canReach ?? true,
    listReadableSessions: () => '',
    readPublicSession: async () => '',
  });
  const ctx = makeCtx(store);

  function makeRoom(channelId: string, name: string, spawnedBy?: { id: string; name: string }) {
    const rec = Room.newRecord({ channelId, guildId: 'g1', name, kind: 'agy', cwd: dir });
    if (spawnedBy) rec.spawnedBy = spawnedBy;
    rec.agent.status = 'running';
    store.data.rooms[channelId] = rec;
    const room = new Room(rec, ctx);
    roomsByAgentId.set(rec.agent.id, room);
    notices.set(channelId, []);
    (room as any).notice = async (text: string) => {
      if (o.childNoticeFails && channelId === 'c1') throw new Error('Discord 503');
      notices.get(channelId)!.push(text);
    };
    return room;
  }

  return { dir, statePath, store, makeCtx, notices, roomsByAgentId, makeRoom, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

describe('Agy readiness detection (fake-ready prevention)', () => {
  it('rejects skeleton, connecting, and body-spoof frames; accepts connected/indented/resumed frames', () => {
    assert.equal(agy.isReady?.(''), false);
    assert.equal(agy.isReady?.(AGY_SKELETON), false);
    assert.equal(agy.isReady?.(AGY_CONNECTING), false);
    assert.equal(agy.isReady?.(AGY_BODY_SPOOF), false);
    assert.equal(agy.isReady?.(AGY_CONNECTED), true);
    assert.equal(agy.isReady?.(AGY_RESUMED), true);
  });

  it('waitUntilReady ignores repeated skeleton/connecting frames and resolves once connected', async () => {
    const h = await makeHarness();
    try {
      const child = h.makeRoom('c1', 'worker');
      const frames = [AGY_SKELETON, AGY_SKELETON, AGY_CONNECTING, AGY_CONNECTED, AGY_CONNECTED];
      let idx = 0;
      (child.session as any).alive = async () => true;
      (child.session as any).screen = async () => frames[Math.min(idx++, frames.length - 1)]!;
      const state = await child.session.waitUntilReady(7000);
      assert.equal(state, 'ready');
      assert.ok(idx >= 5, `expected waitUntilReady to skip non-ready frames, saw ${idx}`);
    } finally {
      await h.cleanup();
    }
  });

  it('waitUntilReady times out instead of false-ready when skeleton never connects', async () => {
    const h = await makeHarness();
    try {
      const child = h.makeRoom('c1', 'worker');
      (child.session as any).alive = async () => true;
      (child.session as any).screen = async () => AGY_SKELETON;
      const state = await child.session.waitUntilReady(2500);
      assert.equal(state, 'timeout');
    } finally {
      await h.cleanup();
    }
  });
});

describe('Initial startup task confirmation gate, recovery, and alert reliability', () => {
  it('P0: holds follow-up inbox & human messages until initial task A is confirmed, and busy does not suppress 45s alert', async () => {
    const h = await makeHarness();
    try {
      const parent = h.makeRoom('p1', 'lead');
      const child = h.makeRoom('c1', 'worker', { id: parent.record.agent.id, name: parent.name });
      const typed: string[] = [];
      (child.session as any).send = async (text: string) => { typed.push(text); };
      Object.defineProperty(child.session, 'canType', { get: () => true });
      Object.defineProperty(child.session, 'busy', { get: () => true }); // busy must NOT suppress 45s alert!

      child.beginStartup('task A');
      // Queue follow-up message B right behind initial task A
      child.record.agent.inbox.push({
        id: 'b1', from: 'user', fromId: 'u1', userId: 'u1', text: 'followup B', at: Date.now(), origin: 'human',
      });
      (child as any).startingProcess = false;
      (child as any).startupReady = true;
      await child.drain();

      // Only A was typed; B must wait until A is confirmed!
      assert.deepEqual(typed, ['task A']);
      assert.equal(child.record.agent.inbox.length, 1);
      assert.equal(child.record.agent.initialTask?.state, 'pending');

      // A live fromHuman C also queues behind B instead of overtaking unconfirmed A
      await child.fromHuman('human C', undefined, 'u1');
      assert.deepEqual(typed, ['task A']);
      assert.equal(child.record.agent.inbox.length, 2);

      // Even with session.busy === true, 45s timeout still fires and alerts parent!
      const sentAt = child.record.agent.initialTask!.sentAt;
      (child as any).expireInputs(sentAt + INITIAL_CONFIRM_MS + 100);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(child.record.agent.initialTask?.state, 'uncertain');
      assert.equal(child.record.agent.inputBlocked, true);
      assert.equal(child.record.agent.inputBlockedReason, 'initial-timeout');
      assert.equal(parent.record.agent.inbox.length, 1);

      // Delayed confirmation of exact initial task A unblocks timeout-only lock and drains B & C in FIFO order
      (child as any).inputState('task A', 'started');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(child.record.agent.initialTask?.state, 'confirmed');
      assert.equal(child.record.agent.inputBlocked, false);
      assert.deepEqual(typed, ['task A', 'followup B', 'human C']);
    } finally {
      await h.cleanup();
    }
  });

  it('P1: syncing suppresses premature timeout during offline replay, and restore does not alert on submitting && read', async () => {
    const h = await makeHarness();
    try {
      const parent = h.makeRoom('p1', 'lead');
      const child = h.makeRoom('c1', 'worker', { id: parent.record.agent.id, name: parent.name });
      const oldSent = Date.now() - INITIAL_CONFIRM_MS - 10_000;
      child.record.agent.initialTask = {
        id: 'init-1', launchedAt: child.record.agent.launchedAt, sentAt: oldSent, state: 'pending',
      };
      child.record.inFlight = [
        { id: 'init-1', text: 'run audit', state: 'waiting', read: false, silent: true, initial: true, sentAt: oldSent },
      ];
      child.session.syncing = true;

      // While syncing (offline transcript still replaying), must NOT false-alert!
      (child as any).expireInputs(Date.now());
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(child.record.agent.inputBlocked, undefined);
      assert.equal(parent.record.agent.inbox.length, 0);

      // Replay confirms the initial task before syncing ends
      (child as any).inputState('run audit', 'started');
      child.session.syncing = false;
      (child as any).expireInputs(Date.now());
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(child.record.agent.initialTask?.state, 'confirmed');
      assert.equal(child.record.agent.inputBlocked, undefined);
      assert.equal(parent.record.agent.inbox.length, 0);

      // submitting && read === true on restore must NOT alert or block
      const child2 = h.makeRoom('c2', 'worker2', { id: parent.record.agent.id, name: parent.name });
      child2.record.agent.status = 'exited';
      child2.record.inFlight = [
        { id: 'init-2', text: 'already read', state: 'working', read: true, silent: true, initial: true, submitting: true, sentAt: oldSent },
      ];
      child2.restore();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(child2.record.agent.inputBlocked, undefined);
      assert.equal(parent.record.agent.inbox.length, 0);
    } finally {
      await h.cleanup();
    }
  });

  it('P1: UncertainPaste on initial task alerts parent, sets paste reason, and never auto-unblocks on delayed confirmation', async () => {
    const h = await makeHarness({ childNoticeFails: true });
    try {
      const parent = h.makeRoom('p1', 'lead');
      const child = h.makeRoom('c1', 'worker', { id: parent.record.agent.id, name: parent.name });
      (child.session as any).send = async () => { throw new UncertainPaste(); };
      Object.defineProperty(child.session, 'canType', { get: () => true });

      child.beginStartup('run audit');
      (child as any).startingProcess = false;
      (child as any).startupReady = true;
      await child.drain();
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(child.record.agent.inputBlocked, true);
      assert.equal(child.record.agent.inputBlockedReason, 'paste');
      // Even though child.notice() threw Discord 503, parent inbox was persisted atomically and notified!
      assert.equal(parent.record.agent.inbox.length, 1);
      assert.match(parent.record.agent.inbox[0]!.text, /uncertain paste/i);
    } finally {
      await h.cleanup();
    }
  });

  it('P1: persisted state survives full Store reload + Room reconstruction without replaying or double-alerting', async () => {
    const h = await makeHarness();
    try {
      const parent = h.makeRoom('p1', 'lead');
      const child = h.makeRoom('c1', 'worker', { id: parent.record.agent.id, name: parent.name });
      const oldSent = Date.now() - INITIAL_CONFIRM_MS - 5000;
      child.record.agent.initialTask = {
        id: 'init-1', launchedAt: child.record.agent.launchedAt, sentAt: oldSent, state: 'pending',
      };
      child.record.inFlight = [
        { id: 'init-1', text: 'run audit', state: 'waiting', read: false, silent: true, initial: true, sentAt: oldSent },
      ];
      await h.store.save();

      // Reload from disk into a fresh Store and reconstruct both Rooms
      const store2 = new Store(h.statePath);
      await store2.load();
      h.roomsByAgentId.clear();
      const ctx2 = h.makeCtx(store2);
      const parent2 = new Room(store2.data.rooms['p1']!, ctx2);
      const child2 = new Room(store2.data.rooms['c1']!, ctx2);
      h.roomsByAgentId.set(parent2.record.agent.id, parent2);
      h.roomsByAgentId.set(child2.record.agent.id, child2);
      (parent2 as any).notice = async () => {};
      (child2 as any).notice = async () => {};

      // Simulate restore finished syncing -> expireInputs fires exactly once
      child2.session.syncing = false;
      (child2 as any).expireInputs(Date.now());
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(child2.record.agent.inputBlocked, true);
      assert.equal(child2.record.agent.initialTask?.alerted, true);
      assert.equal(parent2.record.agent.inbox.length, 1);

      // Second pass must NOT duplicate parent alert
      (child2 as any).expireInputs(Date.now() + 60_000);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(parent2.record.agent.inbox.length, 1);
    } finally {
      await h.cleanup();
    }
  });

  it('P1/P2: canReach=false delivers sanitized parent alert without leaking child name or channel ID', async () => {
    const h = await makeHarness({ canReach: false });
    try {
      const parent = h.makeRoom('p1', 'lead');
      const child = h.makeRoom('c1', 'secret-private-worker', { id: parent.record.agent.id, name: parent.name });
      const oldSent = Date.now() - INITIAL_CONFIRM_MS - 5000;
      child.record.agent.initialTask = {
        id: 'init-1', launchedAt: child.record.agent.launchedAt, sentAt: oldSent, state: 'pending',
      };
      child.record.inFlight = [
        { id: 'init-1', text: 'run audit', state: 'waiting', read: false, silent: true, initial: true, sentAt: oldSent },
      ];
      child.session.syncing = false;
      (child as any).expireInputs(Date.now());
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(parent.record.agent.inbox.length, 1);
      assert.doesNotMatch(parent.record.agent.inbox[0]!.text, /secret-private-worker|c1/);
      assert.ok(h.notices.get('p1')!.every((m) => !m.includes('secret-private-worker') && !m.includes('c1')));
    } finally {
      await h.cleanup();
    }
  });

  it('holds queued follow-ups non-destructively on /restart (even if start throws) or rejected initial task until human resumes', async () => {
    const h = await makeHarness();
    try {
      const child = h.makeRoom('c1', 'worker');
      const typed: string[] = [];
      (child.session as any).alive = async () => true;
      (child.session as any).stopQuietly = async () => {};
      let failStart = true;
      (child.session as any).start = async () => {
        if (failStart) throw new Error('tmux launch failed');
        child.record.agent.inputBlocked = false;
        child.record.agent.inputBlockedReason = undefined;
        child.record.agent.initialTask = undefined;
        child.record.agent.launchedAt = Date.now();
      };
      (child.session as any).waitUntilReady = async () => 'ready';
      (child.session as any).send = async (text: string) => { typed.push(text); };
      Object.defineProperty(child.session, 'canType', { get: () => true });

      // Scenario A1: initial task timed out + B queued -> start() throws -> B must NOT be lost!
      child.record.agent.initialTask = {
        id: 'init-a', launchedAt: child.record.agent.launchedAt, sentAt: Date.now() - 60_000, state: 'uncertain', alerted: true,
      };
      child.record.agent.inputBlocked = true;
      child.record.agent.inputBlockedReason = 'initial-timeout';
      child.record.agent.inbox.push({
        id: 'b1', from: 'user', fromId: 'u1', userId: 'u1', text: 'followup B', at: Date.now(), origin: 'human',
      });
      await assert.rejects(() => child.restart(), /tmux launch failed/);
      assert.equal(child.record.agent.inbox.length, 1, 'B must be preserved when start() fails');
      assert.equal(child.record.agent.awaitingManualRecovery, true);

      // Scenario A2: restart succeeds -> B stays held (never auto-runs), concurrent C during startup also held,
      // then explicit post-restart human message D clears recovery, runs FIRST, and drains B & C.
      failStart = false;
      await child.restart();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(typed.length, 0, 'B must NOT auto-run after /restart when A was unconfirmed');
      assert.equal(child.record.agent.inbox.length, 1);
      assert.equal(child.record.agent.starting, false);
      assert.equal(child.record.agent.awaitingManualRecovery, true);
      assert.ok(h.notices.get('c1')!.some((m) => m.includes('1 queued message(s) are held')));

      // Slash commands cannot release awaitingManualRecovery
      await assert.rejects(() => child.fromHuman('/compact', undefined, 'u1', true), /normal message/);
      assert.equal(child.record.agent.awaitingManualRecovery, true);

      // Explicit human recovery message D goes through the initial confirmation gate:
      // even if D fails once transiently, subsequent human E queues behind [D, B],
      // and once D succeeds & is confirmed, B then E drain in exact order!
      let failOnce = true;
      (child.session as any).send = async (text: string) => {
        if (failOnce) { failOnce = false; throw new Error('transient menu'); }
        typed.push(text);
      };
      await child.fromHuman('human recovery D', undefined, 'u1');
      assert.equal(typed.length, 0);
      assert.equal(child.record.agent.awaitingManualRecovery, undefined);
      assert.equal(child.record.agent.starting, true);

      // E arrives while D is still queued at inbox[0] -> E must NOT bypass [D, B]
      await child.fromHuman('human E', undefined, 'u1');
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(typed, ['human recovery D'], 'only D may be typed before D is confirmed');
      assert.equal(child.record.agent.initialTask?.state, 'pending');

      (child as any).inputState('human recovery D', 'started');
      await child.drain();
      assert.deepEqual(typed, ['human recovery D', 'followup B', 'human E']);

      // Scenario B: initial task rejected by deliverNext -> follow-up B2 is held (not lost, not auto-run)
      typed.length = 0;
      child.beginStartup('bad \x1b[31m initial');
      child.record.agent.inbox.push({
        id: 'b2', from: 'user', fromId: 'u1', userId: 'u1', text: 'followup B2', at: Date.now(), origin: 'human',
      });
      (child as any).startingProcess = false;
      (child as any).startupReady = true;
      await child.drain();
      assert.deepEqual(typed, []);
      assert.equal(child.record.agent.inbox.length, 1);
      assert.equal(child.record.agent.awaitingManualRecovery, true);
    } finally {
      await h.cleanup();
    }
  });

  it('cancels stale parent startupAlert before delivery if child already confirmed or restarted', async () => {
    const h = await makeHarness();
    try {
      const parent = h.makeRoom('p1', 'lead');
      const child = h.makeRoom('c1', 'worker', { id: parent.record.agent.id, name: parent.name });
      const parentTyped: string[] = [];
      (parent.session as any).send = async (text: string) => { parentTyped.push(text); };
      Object.defineProperty(parent.session, 'canType', { get: () => true });

      const launch = child.record.agent.launchedAt;
      child.record.agent.initialTask = { id: 'init-1', launchedAt: launch, sentAt: Date.now() - 60_000, state: 'confirmed', alerted: true };
      parent.record.agent.inbox.push({
        id: 'stale-alert-1',
        from: 'startup alert for worker',
        fromId: `watch:${child.record.agent.id}`,
        text: 'stale alert',
        at: Date.now(),
        startupAlert: { childAgentId: child.record.agent.id, launchedAt: launch, initialId: 'init-1' },
      });

      await parent.drain();
      assert.deepEqual(parentTyped, [], 'stale startup alert must be cancelled before typing into parent');
      assert.equal(parent.record.agent.inbox.length, 0);
    } finally {
      await h.cleanup();
    }
  });

  it('restore() does not false-lock when inbox[0].attempting is already confirmed read via trackedId', async () => {
    const h = await makeHarness();
    try {
      const parent = h.makeRoom('p1', 'lead');
      const child = h.makeRoom('c1', 'worker', { id: parent.record.agent.id, name: parent.name });
      child.record.agent.status = 'exited';
      child.record.agent.inbox.push({
        id: 'q1', from: 'initial task', fromId: '', text: 'task A', at: Date.now(), origin: 'task', attempting: true, trackedId: 't-1',
      });
      child.record.inFlight = [
        { id: 't-1', text: 'task A', state: 'working', read: true, silent: true, initial: true, submitting: true, sentAt: Date.now() },
      ];
      child.restore();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(child.record.agent.inputBlocked, undefined);
      assert.equal(child.record.agent.inbox.length, 0);
      assert.equal(parent.record.agent.inbox.length, 0);
    } finally {
      await h.cleanup();
    }
  });

  it('persists startupTimeoutAlertedAt across reload so 30s timeout never double-alerts parent for the same launch', async () => {
    const h = await makeHarness();
    try {
      const parent = h.makeRoom('p1', 'lead');
      const child = h.makeRoom('c1', 'worker', { id: parent.record.agent.id, name: parent.name });
      child.beginStartup('task A');
      (child as any).startingProcess = false;
      (child.session as any).waitUntilReady = async () => 'timeout';
      await child.afterStart();
      assert.equal(parent.record.agent.inbox.length, 1);
      assert.equal(child.record.agent.startupTimeoutAlertedAt, child.record.agent.launchedAt);

      // Even after parent consumes its inbox and child is reconstructed on reload, same launch must NOT re-alert
      parent.record.agent.inbox.shift();
      await h.store.save();
      const store2 = new Store(h.statePath);
      await store2.load();
      h.roomsByAgentId.clear();
      const ctx2 = h.makeCtx(store2);
      const parent2 = new Room(store2.data.rooms['p1']!, ctx2);
      const child2 = new Room(store2.data.rooms['c1']!, ctx2);
      h.roomsByAgentId.set(parent2.record.agent.id, parent2);
      h.roomsByAgentId.set(child2.record.agent.id, child2);
      (parent2 as any).notice = async () => {};
      (child2 as any).notice = async () => {};
      (child2.session as any).waitUntilReady = async () => 'timeout';
      await child2.afterStart();
      assert.equal(parent2.record.agent.inbox.length, 0);
    } finally {
      await h.cleanup();
    }
  });
});
