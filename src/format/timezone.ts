// IANA timezone validation, UTC offset formatting, and autocomplete choices.

/** Popular zones shown first when the autocomplete input is empty. */
const COMMON_ZONES = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Seoul',
  'Asia/Kolkata',
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Toronto',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Europe/Zurich',
  'Australia/Sydney',
  'Pacific/Auckland',
  'UTC',
] as const;

const ALL_ZONES: readonly string[] = (() => {
  const supported = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return [...new Set([...COMMON_ZONES, ...supported, 'UTC'])];
})();

/** Keywords that clear a saved timezone preference back to the server default. */
export const CLEAR_TIMEZONE = new Set(['default', 'system', 'auto', 'clear']);

export function defaultTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** Return the canonical IANA zone name if valid, else undefined. */
export function canonicalTimeZone(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

export const isValidTimeZone = (raw: string): boolean => canonicalTimeZone(raw) !== undefined;

/** Current UTC offset label of `tz`, e.g. "UTC+8", "UTC-8", "UTC+5:30", "UTC+0". */
export function utcOffsetLabel(tz: string, now = Date.now()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' }).formatToParts(new Date(now));
    const raw = parts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
    return raw === 'GMT' ? 'UTC+0' : raw.replace(/^GMT/, 'UTC');
  } catch {
    return 'UTC';
  }
}

/** Format `ms` as `YYYY-MM-DD` in `tz`. */
export function dateInTimeZone(ms: number, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

/** Shift a `YYYY-MM-DD` calendar date by `deltaDays` using pure UTC date math. */
export function shiftIsoDate(ymd: string, deltaDays: number): string {
  const [y = 1970, m = 1, d = 1] = ymd.split('-').map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = String(shifted.getUTCFullYear()).padStart(4, '0');
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/** Autocomplete choices showing each IANA timezone alongside its current UTC±offset. */
export function timeZoneChoices(typed: string, now = Date.now(), allowClear = false): { name: string; value: string }[] {
  const query = typed.trim().toLowerCase();
  const choices: { name: string; value: string }[] = [];
  if (allowClear && (!query || 'default system auto clear'.includes(query))) {
    const sys = defaultTimeZone();
    choices.push({ name: `System default — ${sys} (${utcOffsetLabel(sys, now)})`, value: 'default' });
  }
  const pool = query ? ALL_ZONES : COMMON_ZONES;
  for (const zone of pool) {
    if (choices.length >= 25) break;
    const offset = utcOffsetLabel(zone, now);
    const label = `${zone} (${offset})`;
    if (!query) {
      choices.push({ name: label, value: zone });
      continue;
    }
    const shortOffset = offset.replace(/^UTC/, '').toLowerCase();
    const hay = `${zone} ${offset} ${shortOffset}`.toLowerCase();
    if (hay.includes(query)) choices.push({ name: label, value: zone });
  }
  if (query && !choices.some((c) => c.value.toLowerCase() === query)) {
    const canonical = canonicalTimeZone(typed);
    if (canonical && !choices.some((c) => c.value === canonical)) {
      choices.unshift({ name: `${canonical} (${utcOffsetLabel(canonical, now)})`, value: canonical });
    }
  }
  return choices.slice(0, 25);
}
