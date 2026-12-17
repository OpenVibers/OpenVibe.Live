/**
 * Zone-less stored times are UTC (12-17, M12b): atMs reads `YYYY-MM-DD HH:MM:SS` (Postgres'
 * started_at shape, no zone) as UTC, so the "sample is from this broadcast" gate in
 * destination-viewers.js cannot shift by the server's timezone. TZ is set BEFORE the require,
 * and this file runs in its own process (test/run.js), so nothing has parsed a date yet.
 *
 *   node test/destination-viewers-tz.test.js
 */
'use strict';
process.env.TZ = 'America/Los_Angeles';
const assert = require('assert');
const dv = require('../server/openre/destination-viewers');

const UTC = Date.UTC(2026, 11, 17, 3, 47, 54);
// The zone really took effect in this process (LA is UTC-8 in December), so a local-time parse
// of the same wall clock would land 8 hours later than the UTC reading.
assert.strictEqual(new Date(2026, 11, 17, 3, 47, 54).getTime(), UTC + 8 * 3600_000, 'TZ applied (local parse differs)');
assert.strictEqual(dv._atMs('2026-12-17 03:47:54'), UTC, 'space form reads as UTC');
assert.strictEqual(dv._atMs('2026-12-17T03:47:54'), UTC, 'T form without a zone reads as UTC');
assert.strictEqual(dv._atMs('2026-12-17 03:47:54.250'), UTC + 250, 'fractional seconds survive');
assert.strictEqual(dv._atMs('2026-12-17T03:47:54Z'), UTC, 'a zoned string is untouched');
assert.strictEqual(dv._atMs('2026-12-17T05:47:54+02:00'), UTC, 'an offset string is untouched');
assert.strictEqual(dv._atMs('2026-12-17'), Date.UTC(2026, 11, 17), 'date-only stays UTC');
assert.strictEqual(dv._atMs(UTC), UTC, 'a number passes through');
assert.strictEqual(dv._atMs('2026-13-45 99:99:99'), null, 'an impossible zone-less time is unreadable, not rolled over');
// The gate itself: a sample stamped (zone-less, UTC) just before the broadcast start (also
// zone-less, UTC) is the previous broadcast's — in any local zone.
const from = dv._atMs('2026-12-17 03:47:54');
assert.ok(dv._atMs('2026-12-17 03:47:53') < from, 'a second earlier belongs to the previous broadcast');
assert.ok(dv._atMs('2026-12-17 03:47:54') >= from, 'the start second itself belongs to this broadcast');

// Batch 7: impossible calendar dates are unreadable, never normalized into a neighbouring day
// (a stamped sample from such a date must not sneak past the broadcast gate either way).
assert.strictEqual(dv._atMs('2026-02-30 10:00:00'), null, 'Feb 30 does not become Mar 2');
assert.strictEqual(dv._atMs('2026-02-30T10:00:00Z'), null, 'nor with a zone');
assert.strictEqual(dv._atMs('2026-04-31 10:00:00'), null, 'Apr 31 does not become May 1');
assert.strictEqual(dv._atMs('2026-12-17 24:00:00'), null, 'hour 24 is not next-day midnight');
assert.ok(Number.isFinite(dv._atMs('2028-02-29 10:00:00')), 'a real leap day still parses');
assert.strictEqual(dv._atMs('2026-02-30'), null, 'the date-only form is calendar-checked too');
assert.strictEqual(dv._atMs('2026-02-29'), null, '2026 is not a leap year (date-only)');
assert.ok(Number.isFinite(dv._atMs('2028-02-29')), 'a real leap day parses date-only');
assert.strictEqual(dv._atMs('2028-02-29'), dv._atMs('2028-02-29T00:00:00Z'), 'date-only reads as UTC midnight');

console.log('destination-viewers tz: zone-less times parse as UTC under TZ=America/Los_Angeles, impossible dates rejected');
