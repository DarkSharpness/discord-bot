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
  snapshots: Map<string, Snapshot>;
  inflight: Map<string, Promise<Snapshot>>;
}

const caches = new WeakMap<Context, CacheBucket>();

function cacheOf(c: Context): CacheBucket {
  let bucket = caches.get(c);
  if (!bucket) {
    bucket = { snapshots: new Map(), inflight: new Map() };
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

async function loadSnapshot(c: Context, days: number, timezone: string, force: boolean): Promise<Snapshot> {
  const bucket = cacheOf(c);
  const key = `${days}\0${timezone}`;
  const now = Date.now();
  if (!force) {
    const cached = bucket.snapshots.get(key);
    if (cached && now - cached.fetchedAt < CACHE_TTL_MS) return cached;
    const running = bucket.inflight.get(key);
    if (running) return running;
  }
  const task = (async (): Promise<Snapshot> => {
    const fetchedAt = Date.now();
    const today = dateInTimeZone(fetchedAt, timezone);
    const since = shiftIsoDate(today, -(days - 1));
    const [limits, usage] = await Promise.all([
      collectLiveLimits(c.fleet),
      c.readUsage({ since, today, days, timezone, now: fetchedAt }),
    ]);
    const snap: Snapshot = { fetchedAt, limits, usage };
    bucket.snapshots.set(key, snap);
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

async function usageCard(c: Context, o: { view: UsageView; days: number; timezone: string; force: boolean }) {
  const snap = await loadSnapshot(c, o.days, o.timezone, o.force);
  const content = renderUsage({
    view: o.view,
    days: o.days,
    timezone: o.timezone,
    fetchedAt: snap.fetchedAt,
    limits: snap.limits,
    usage: snap.usage,
    resolveSession: buildSessionResolver(c),
  });
  const suffix = `${o.days}.${o.timezone}`;
  const nav = VIEW_BUTTONS.map(({ view, label }) => {
    const active = view === o.view;
    return button('usage', `${view}.${suffix}`, label, active ? ButtonStyle.Primary : ButtonStyle.Secondary).setDisabled(active);
  });
  nav.push(button('usage', `refresh.${o.view}.${suffix}`, '🔄 Refresh', ButtonStyle.Secondary));
  return { content, components: rows(nav) };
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
  return i.editReply(await usageCard(c, { view: 'overview', days, timezone, force: false }));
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
  await i.deferUpdate();
  return i.editReply(await usageCard(c, { view, days, timezone, force }));
}
