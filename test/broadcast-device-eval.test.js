'use strict';
// Device-switching evaluation (R1220-0931-1): prove from data that a show can switch device
// class across restart parts (part rows linked by broadcast_id, device state per part row under
// s:<streamId>), and pin the known-after-start timing the report derives. Pure analyzer over
// fixture rows — the CLI's database walk mirrors scripts/broadcast-merge-dryrun.js.
const assert = require('assert');
const { analyzeDeviceRows } = require('../scripts/broadcast-device-eval');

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
assert.deepStrictEqual(r.totals, { shows: 4, multiPart: 3, switches: 1, partsWithDevice: 5, parts: 7 });

const showA = r.shows.find((s) => Number(s.rootId) === 101);
assert.deepStrictEqual(showA.parts.map((p) => [p.id, p.device]), [[101, 'phone'], [102, 'desktop']]);
assert.deepStrictEqual(showA.switches, [{ fromId: 101, toId: 102, fromDevice: 'phone', toDevice: 'desktop', detectMs: 60000 }], 'phone -> desktop across the resume is the one proven switch');
assert.deepStrictEqual(showA.devicesSeen, ['phone', 'desktop']);

const showC = r.shows.find((s) => Number(s.rootId) === 301);
assert.deepStrictEqual(showC.switches, [], 'same-device resume is not a switch');
const showD = r.shows.find((s) => Number(s.rootId) === 401);
assert.deepStrictEqual(showD.parts.map((p) => p.device), [null, null], 'unreported parts stay silent');
assert.deepStrictEqual(showD.switches, [], 'silence is not a switch');

// Timing: samples are the known-after-start gaps [120000, 60000, 0, 60000, 180000].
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
assert.deepStrictEqual(types, ['bad-device-key', 'bad-device-value', 'orphan-part'], `orphan, malformed key and invalid value flagged (${types.join(',')})`);
assert.ok(bad.notes.some((n) => n.type === 'device-row-outside-window'), 'a device row outside the closed set is noted, not fatal');

const early = analyzeDeviceRows({
    streams: [{ id: 601, broadcast_id: null, started_at: at(100) }],
    devices: [{ broadcast_key: 's:601', device: 'phone', updated_at: at(99) }],
});
assert.strictEqual(early.ok, false, 'device recorded before its part started fails');
assert.strictEqual(early.anomalies[0].type, 'device-before-part-start');

console.log('broadcast-device-eval: cross-part switch proven from rows, timing median/max pinned, anomalies gate the verdict: passed');
