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

console.log('destination-viewers tz: zone-less times parse as UTC under TZ=America/Los_Angeles');
