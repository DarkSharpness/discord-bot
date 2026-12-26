import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canonicalTimeZone, dateInTimeZone, isValidTimeZone, shiftIsoDate, timeZoneChoices, utcOffsetLabel } from '../../src/format/timezone.ts';

describe('timezone helpers', () => {
  it('validates and canonicalizes IANA timezones', () => {
    assert.equal(canonicalTimeZone('Asia/Shanghai'), 'Asia/Shanghai');
    assert.equal(canonicalTimeZone('UTC'), 'UTC');
    assert.equal(isValidTimeZone('America/Los_Angeles'), true);
    assert.equal(isValidTimeZone('Mars/Olympus'), false);
    assert.equal(isValidTimeZone(''), false);
  });

  it('formats UTC offsets including half-hour zones and DST', () => {
    const winter = Date.UTC(2026, 11, 26, 12, 0, 0);
    const summer = Date.UTC(2026, 6, 15, 12, 0, 0);
    assert.equal(utcOffsetLabel('Asia/Shanghai', winter), 'UTC+8');
    assert.equal(utcOffsetLabel('UTC', winter), 'UTC+0');
    assert.equal(utcOffsetLabel('Asia/Kolkata', winter), 'UTC+5:30');
    assert.equal(utcOffsetLabel('America/Los_Angeles', winter), 'UTC-8');
    assert.equal(utcOffsetLabel('America/Los_Angeles', summer), 'UTC-7');
  });

  it('computes calendar dates in a target timezone and shifts ISO dates safely', () => {
    const instant = Date.UTC(2026, 11, 26, 17, 23, 0); // 2026-12-26 17:23Z -> Dec 27 in Shanghai, Dec 26 in LA
    assert.equal(dateInTimeZone(instant, 'Asia/Shanghai'), '2026-12-27');
    assert.equal(dateInTimeZone(instant, 'America/Los_Angeles'), '2026-12-26');
    assert.equal(shiftIsoDate('2026-01-01', -1), '2025-12-31');
    assert.equal(shiftIsoDate('2024-03-01', -1), '2024-02-29');
    assert.equal(shiftIsoDate('2026-12-27', -6), '2026-12-21');
  });

  it('builds autocomplete choices with UTC offsets and supports searching by city or offset', () => {
    const now = Date.UTC(2026, 11, 26, 12, 0, 0);
    const defaults = timeZoneChoices('', now);
    assert.ok(defaults.length > 0 && defaults.length <= 25);
    assert.ok(defaults.some((c) => c.value === 'Asia/Shanghai' && c.name === 'Asia/Shanghai (UTC+8)'));

    const byOffset = timeZoneChoices('+8', now);
    assert.ok(byOffset.some((c) => c.value === 'Asia/Shanghai'));
    assert.ok(byOffset.every((c) => c.name.includes('UTC+8')));

    const byNegOffset = timeZoneChoices('-8', now);
    assert.ok(byNegOffset.some((c) => c.value === 'America/Los_Angeles' && c.name === 'America/Los_Angeles (UTC-8)'));

    const withClear = timeZoneChoices('', now, true);
    assert.equal(withClear[0]?.value, 'default');
    assert.match(withClear[0]!.name, /System default.*UTC[+-]/);
  });
});
