'use strict';
// Device-switching evaluation (R1220-0931-1): prove from data that a show can switch device
// class across restart parts (part rows linked by broadcast_id, device state per part row under
// s:<streamId>), and pin the known-after-start timing the report derives. Pure analyzer over
// fixture rows — the CLI's database walk mirrors scripts/broadcast-merge-dryrun.js.
const assert = require('assert');
const { analyzeDeviceRows, inWindowOf, deviceInWindow, sinceDayOf } = require('../scripts/broadcast-device-eval');

const T0 = Date.parse('2026-12-20T00:00:00Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const streams = [
    // Show A: phone part, then a resumed part on desktop 40 minutes later — a seamless switch.
    { id: 101, broadcast_id: null, started_at: at(0) },
    { id: 102, broadcast_id: 101, started_at: at(40) },
    // Show B: single part, tablet throughout.
    { id: 201, broadcast_id: null, started_at: at(5) },
    // Show C: two parts, both phone — resume without a switch.
    { id: 301, broadcast_id: null, started_at: at(10) },
    { id: 302, broadcast_id: 301, started_at: at(70) },
    // Show D: no device rows at all (studio never reported) — must read as silent, not switched.
    { id: 401, broadcast_id: null, started_at: at(15) },
    { id: 402, broadcast_id: 401, started_at: at(90) },
];
const devices = [
    { broadcast_key: 's:101', device: 'phone', updated_at: at(2) },    // known 2 min after start
    { broadcast_key: 's:102', device: 'desktop', updated_at: at(41) }, // known 1 min after resume
    { broadcast_key: 's:201', device: 'tablet', updated_at: at(5) },
    { broadcast_key: 's:301', device: 'phone', updated_at: at(11) },
    { broadcast_key: 's:302', device: 'phone', updated_at: at(73) },
];

const r = analyzeDeviceRows({ streams, devices });
assert.strictEqual(r.ok, true, `clean window (${JSON.stringify(r.anomalies)})`);
assert.deepStrictEqual(r.totals, { shows: 4, multiPart: 3, switches: 1, partsWithDevice: 5, parts: 7, ancestors: 0 });

const showA = r.shows.find((s) => Number(s.rootId) === 101);
assert.deepStrictEqual(showA.parts.map((p) => [p.id, p.device]), [[101, 'phone'], [102, 'desktop']]);
assert.deepStrictEqual(showA.switches, [{ fromId: 101, toId: 102, fromDevice: 'phone', toDevice: 'desktop', lastSeenLagMs: 60000 }], 'phone -> desktop across the resume is the one final-class change');
assert.deepStrictEqual(showA.devicesSeen, ['phone', 'desktop']);

const showC = r.shows.find((s) => Number(s.rootId) === 301);
assert.deepStrictEqual(showC.switches, [], 'same-device resume is not a switch');
const showD = r.shows.find((s) => Number(s.rootId) === 401);
assert.deepStrictEqual(showD.parts.map((p) => p.device), [null, null], 'unreported parts stay silent');
assert.deepStrictEqual(showD.switches, [], 'silence is not a switch');

// Timing: samples are the last-observation lags [120000, 60000, 0, 60000, 180000].
assert.deepStrictEqual(r.timing, { samples: 5, medianMs: 60000, maxMs: 180000 });

// Anomalies gate the verdict.
const bad = analyzeDeviceRows({
    streams: [...streams, { id: 501, broadcast_id: 999, started_at: at(20) }],
    devices: [
        ...devices,
        { broadcast_key: 'nope', device: 'phone', updated_at: at(1) },
        { broadcast_key: 's:201', device: 'projector', updated_at: at(6) },
        { broadcast_key: 's:555', device: 'phone', updated_at: at(1) },
    ],
});
assert.strictEqual(bad.ok, false, 'anomalies fail the evaluation');
const types = bad.anomalies.map((a) => a.type).sort();
assert.deepStrictEqual(types, ['bad-device-key', 'bad-device-value', 'device-row-unknown-part', 'orphan-part'], `orphan, malformed key, invalid value and a device row for a missing part flagged (${types.join(',')})`);

const early = analyzeDeviceRows({
    streams: [{ id: 601, broadcast_id: null, started_at: at(100) }],
    devices: [{ broadcast_key: 's:601', device: 'phone', updated_at: at(99) }],
});
assert.strictEqual(early.ok, false, 'device recorded before its part started fails');
assert.strictEqual(early.anomalies[0].type, 'device-before-part-start');

// Review round on #1645: rows hold the LAST observation (studios re-report), even-sample median,
// repeat/mid-part semantics, and window-flagged ancestors excluded from stats and switch pairs.
const even = analyzeDeviceRows({
    streams: [
        { id: 1, broadcast_id: null, started_at: 0 },
        { id: 2, broadcast_id: 1, started_at: 1000 },
    ],
    devices: [
        { broadcast_key: 's:1', device: 'phone', updated_at: 10 },
        { broadcast_key: 's:2', device: 'phone', updated_at: 1100 },
    ],
});
assert.deepStrictEqual(even.timing, { samples: 2, medianMs: 55, maxMs: 100 }, 'even-count median averages the two middle samples (10 and 100 -> 55)');

const repeat = analyzeDeviceRows({
    streams: [
        { id: 1, broadcast_id: null, started_at: at(0) },
        { id: 2, broadcast_id: 1, started_at: at(60) },
    ],
    devices: [
        // Same class re-reported until long after the next part started: the row is a last
        // observation, so the lag is an upper bound — and no switch is fabricated from repeats.
        { broadcast_key: 's:1', device: 'phone', updated_at: at(300) },
        { broadcast_key: 's:2', device: 'phone', updated_at: at(61) },
    ],
});
assert.deepStrictEqual(repeat.shows[0].switches, [], 'repeat observations of one class never fabricate a switch');
assert.strictEqual(repeat.shows[0].parts[0].lastSeenLagMs, 300 * 60000, 'lag is last-observation minus start (upper bound, honestly named)');

const midPart = analyzeDeviceRows({
    streams: [
        { id: 1, broadcast_id: null, started_at: at(0) },
        { id: 2, broadcast_id: 1, started_at: at(60) },
    ],
    devices: [
        { broadcast_key: 's:1', device: 'desktop', updated_at: at(61) },
        { broadcast_key: 's:2', device: 'desktop', updated_at: at(62) },
    ],
});
assert.deepStrictEqual(midPart.shows[0].switches, [], 'equal final classes report no cross-part change (a mid-part switch is invisible in last-observation rows)');

const win = analyzeDeviceRows({
    streams: [
        { id: 1, broadcast_id: null, started_at: at(0), in_window: false },
        { id: 2, broadcast_id: 1, started_at: at(50), in_window: true },
        { id: 3, broadcast_id: 2, started_at: at(90), in_window: true },
    ],
    devices: [
        { broadcast_key: 's:1', device: 'tablet', updated_at: at(1) },
        { broadcast_key: 's:2', device: 'phone', updated_at: at(51) },
        { broadcast_key: 's:3', device: 'desktop', updated_at: at(91) },
    ],
});
assert.deepStrictEqual(win.totals, { shows: 1, multiPart: 1, switches: 1, partsWithDevice: 2, parts: 2, ancestors: 1 }, 'ancestors fetched for closure stay out of window stats');
assert.deepStrictEqual(win.shows[0].switches.map((w) => [w.fromId, w.toId]), [[2, 3]], 'only the consecutive in-window pair can switch (tablet->phone across the boundary is not compared)');
assert.deepStrictEqual(win.timing, { samples: 2, medianMs: 60000, maxMs: 60000 }, 'ancestor lags are not timing samples');

// Review round 3 on #1645: SQL text comparison of naive columns against an ISO cutoff omitted
// the boundary day; JS window decisions over normalized instants must not. Naive text at 15:00
// on the cutoff day is in-window (space < 'T' made the old predicate drop the whole day).
const CUTOFF = Date.parse('2026-11-20T14:00:00Z');
assert.strictEqual(inWindowOf({ created_at: '2026-11-20 15:00:00' }, CUTOFF), true, 'naive boundary-day row is in-window');
assert.strictEqual(inWindowOf({ ended_at: '2026-11-20T14:00:00.000Z' }, CUTOFF), true, 'a part ending exactly at the cutoff overlaps the window');
assert.strictEqual(inWindowOf({ ended_at: '2026-11-20 13:59:59', started_at: '2026-11-20 13:00:00' }, CUTOFF), false, 'a part ending 1s before the cutoff is out');
assert.strictEqual(inWindowOf({ created_at: 'not-a-date' }, CUTOFF), false, 'unparseable times never claim window membership');
assert.strictEqual(sinceDayOf(CUTOFF), '2026-11-20', 'coarse SQL day is the UTC cutoff day');
assert.strictEqual(deviceInWindow({ updated_at: '2026-11-20 15:00:00' }, CUTOFF), true, 'naive device update on the boundary day counts');
assert.strictEqual(deviceInWindow({ updated_at: '2026-11-20 13:59:59' }, CUTOFF), false, 'device update before the cutoff does not');
assert.strictEqual(deviceInWindow({ updated_at: 'garbage' }, CUTOFF), true, 'unparseable device rows surface as evidence instead of being filtered away');

const malformed = analyzeDeviceRows({
    streams: [{ id: 701, broadcast_id: null, started_at: 'not-a-date', created_at: at(0) }],
    devices: [],
});
assert.strictEqual(malformed.ok, false, 'a malformed part timestamp fails the verdict');
assert.deepStrictEqual(malformed.anomalies.map((a) => a.type), ['bad-part-timestamp'], 'malformed evidence is flagged, not silently dropped');

console.log('broadcast-device-eval: final-class changes, last-observation lag timing (even median), window-flagged stats, JS cutoff decisions (boundary day, malformed flagged): passed');
