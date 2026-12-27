// Owner-only /usage command: live account limits + local CLI token/cost breakdown with view buttons.
import { ButtonStyle, type ButtonInteraction } from 'discord.js';
import type { Agent } from '../../core/agent.ts';
import { UserError } from '../../core/errors.ts';
import type { Fleet } from '../../core/fleet.ts';
import { canonicalTimeZone, CLEAR_TIMEZONE, dateInTimeZone, defaultTimeZone, shiftIsoDate } from '../../format/timezone.ts';
import { renderUsage, USAGE_VIEWS, type LiveLimit, type SessionLabel, type UsageView } from '../../format/usage.ts';
import type { UsageResult } from '../../host/usage.ts';
import { button, PRIVATE, rows } from '../ui.ts';
import { text, type Command, type Context } from './context.ts';

const DEFAULT_DAYS = 7;
const MIN_DAYS = 1;
const MAX_DAYS = 90;
const CACHE_TTL_MS = 60_000;
const LIMIT_TIMEOUT_MS = 6000;
const MAX_AGENT_PROBES = 3;

interface Snapshot {
  fetchedAt: number;
  limits: LiveLimit[];
  usage: UsageResult;
}

interface CacheBucket {
  /** The last that could be read. Reading takes many seconds, so an old one is shown until a new one is there. */
  snapshots: Map<string, Snapshot>;
  inflight: Map<string, Promise<Snapshot>>;
  /** Cards that wait for a new one, by message, with the view that was chosen last. */
  updating: Map<string, UsageView>;
}

const caches = new WeakMap<Context, CacheBucket>();

function cacheOf(c: Context): CacheBucket {
  let bucket = caches.get(c);
  if (!bucket) {
    bucket = { snapshots: new Map(), inflight: new Map(), updating: new Map() };
    caches.set(c, bucket);
  }
  return bucket;
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms).unref();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(fallback); },
    );
  });
}

function probePriority(agent: Agent): number {
  const { status } = agent;
  if (status === 'idle') return 0;
  if (status === 'waiting') return 1;
  if (status === 'working') return 2;
  return 3;
}

async function limitsForBackend(fleet: Fleet, name: string): Promise<LiveLimit> {
  const backend = fleet.backend(name);
  if (backend.accountLimits) {
    const direct = await withTimeout(backend.accountLimits(), LIMIT_TIMEOUT_MS, []);
    if (direct.length) return { backend: name, limits: direct };
  }
  const candidates = fleet.all
    .filter((a) => a.record.backend === name && a.record.run && a.status !== 'starting' && a.status !== 'detached')
    .sort((a, b) => probePriority(a) - probePriority(b))
    .slice(0, MAX_AGENT_PROBES);
  for (const agent of candidates) {
    const report = await withTimeout(agent.context(), LIMIT_TIMEOUT_MS, undefined);
    if (report?.limits.length) return { backend: name, limits: report.limits };
  }
  return { backend: name, limits: [] };
}

async function collectLiveLimits(fleet: Fleet): Promise<LiveLimit[]> {
  return Promise.all(fleet.backends.map((b) => limitsForBackend(fleet, b.name)));
}

interface Shown {
  view: UsageView;
  days: number;
  timezone: string;
}

const keyOf = ({ days, timezone }: Shown) => `${days}\0${timezone}`;

/** Read everything anew, once for all who wait for it. */
function readSnapshot(c: Context, o: Shown): Promise<Snapshot> {
  const { days, timezone } = o;
  const bucket = cacheOf(c);
  const key = keyOf(o);
  const running = bucket.inflight.get(key);
  if (running) return running;
  const task = (async (): Promise<Snapshot> => {
    const fetchedAt = Date.now();
    const today = dateInTimeZone(fetchedAt, timezone);
    const since = shiftIsoDate(today, -(days - 1));
    const [limits, usage] = await Promise.all([
      collectLiveLimits(c.fleet),
      c.readUsage({ since, today, days, timezone, now: fetchedAt }),
    ]);
    const snap: Snapshot = { fetchedAt, limits, usage };
    if (usage.ok) bucket.snapshots.set(key, snap);
    return snap;
  })().finally(() => {
    if (bucket.inflight.get(key) === task) bucket.inflight.delete(key);
  });
  bucket.inflight.set(key, task);
  return task;
}

function buildSessionResolver(c: Context): (sessionId: string) => SessionLabel | undefined {
  const map = new Map<string, SessionLabel>();
  for (const archived of c.archive.all()) {
    if (archived.session) map.set(archived.session.toLowerCase(), { name: archived.name, archived: true });
  }
  for (const agent of c.fleet.all) {
    const { session, name, owner } = agent.record;
    if (!session) continue;
    const ownerName = owner ? c.fleet.get(owner)?.record.name : undefined;
    map.set(session.toLowerCase(), { name, ...(ownerName && { ownerName }) });
  }
  return (id) => map.get(id.toLowerCase());
}

const VIEW_BUTTONS: { view: UsageView; label: string }[] = [
  { view: 'overview', label: '📊 Overview' },
  { view: 'daily', label: '📅 Daily' },
  { view: 'models', label: '🤖 Models' },
  { view: 'sessions', label: '🔥 Sessions' },
];

/** The card for a snapshot, or, without one, a line that says what it waits for. */
function usageCard(c: Context, o: Shown, snap: Snapshot | undefined, updating: boolean) {
  const content = snap ? renderUsage({ ...o, fetchedAt: snap.fetchedAt, limits: snap.limits, usage: snap.usage, resolveSession: buildSessionResolver(c) }) : '💳 **Usage**';
  const wait = updating ? '\n-# ⏳ Reading the usage records of this machine. That can take half a minute; this message changes when it is done.' : '';
  const suffix = `${o.days}.${o.timezone}`;
  const nav = VIEW_BUTTONS.map(({ view, label }) => {
    const active = view === o.view;
    return button('usage', `${view}.${suffix}`, label, active ? ButtonStyle.Primary : ButtonStyle.Secondary).setDisabled(active || !snap);
  });
  nav.push(button('usage', `refresh.${o.view}.${suffix}`, updating ? '⏳ Refreshing…' : '🔄 Refresh').setDisabled(updating));
  return { content: `${content.slice(0, 2000 - wait.length)}${wait}`, components: rows(nav) };
}

type Card = ReturnType<typeof usageCard>;

/** Read anew and show it in message `id`, in the view that was chosen last. */
async function update(c: Context, o: Shown, id: string, show: (card: Card) => Promise<unknown>): Promise<unknown> {
  const { updating } = cacheOf(c);
  updating.set(id, o.view);
  try {
    const snap = await readSnapshot(c, o);
    return await show(usageCard(c, { ...o, view: updating.get(id) ?? o.view }, snap, false));
  } finally {
    updating.delete(id);
  }
}

function resolveTimeZone(raw: string | undefined, saved: string | undefined): string {
  if (raw) {
    if (CLEAR_TIMEZONE.has(raw.toLowerCase())) return defaultTimeZone();
    const canonical = canonicalTimeZone(raw);
    if (!canonical) throw new UserError(`Unknown timezone "${raw}". Pick an IANA timezone such as Asia/Shanghai or America/Los_Angeles.`);
    return canonical;
  }
  if (saved) {
    const canonical = canonicalTimeZone(saved);
    if (canonical) return canonical;
  }
  return defaultTimeZone();
}

export const usage: Command = async (c, i) => {
  c.access.ownerOnly(i.user.id, 'Viewing usage');
  const days = i.options.getInteger('days') ?? DEFAULT_DAYS;
  if (days < MIN_DAYS || days > MAX_DAYS) throw new UserError(`days must be between ${MIN_DAYS} and ${MAX_DAYS}.`);
  const timezone = resolveTimeZone(text(i, 'timezone'), c.settings.data.userPrefs[i.user.id]?.timezone);
  const isPrivate = i.options.getBoolean('private') ?? true;
  await i.deferReply(isPrivate ? PRIVATE : {});
  const o: Shown = { view: 'overview', days, timezone };
  const last = cacheOf(c).snapshots.get(keyOf(o));
  const fresh = !!last && Date.now() - last.fetchedAt < CACHE_TTL_MS;
  const message = await i.editReply(usageCard(c, o, last, !fresh));
  if (!fresh) return update(c, o, message.id, (card) => i.editReply(card));
};

function isUsageView(s: string | undefined): s is UsageView {
  return !!s && (USAGE_VIEWS as readonly string[]).includes(s);
}

/** Button handler for /usage navigation and refresh. */
export async function usageButton(c: Context, i: ButtonInteraction, argument: string): Promise<unknown> {
  c.access.ownerOnly(i.user.id, 'Viewing usage');
  const parts = argument.split('.');
  const force = parts[0] === 'refresh';
  const [viewRaw, daysRaw, ...tzRest] = force ? parts.slice(1) : parts;
  const view: UsageView = isUsageView(viewRaw) ? viewRaw : 'overview';
  const daysNum = Number(daysRaw);
  const days = Number.isInteger(daysNum) && daysNum >= MIN_DAYS && daysNum <= MAX_DAYS ? daysNum : DEFAULT_DAYS;
  const timezone = canonicalTimeZone(tzRest.join('.')) ?? defaultTimeZone();
  const o: Shown = { view, days, timezone };
  const { snapshots, updating } = cacheOf(c);
  const last = snapshots.get(keyOf(o));
  if (updating.has(i.message.id)) {
    updating.set(i.message.id, view);
    return i.update(usageCard(c, o, last, true));
  }
  // After a restart of the relay there is nothing to show yet.
  if (last && !force) return i.update(usageCard(c, o, last, false));
  await i.update(usageCard(c, o, last, true));
  return update(c, o, i.message.id, (card) => i.editReply(card));
}
