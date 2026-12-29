'use strict';
// Device-switching evaluation (R1220-0931-1): prove from data that a show can switch device
// class across restart parts (part rows linked by broadcast_id, device state per part row under
// s:<streamId>), and pin the known-after-start timing the report derives. Pure analyzer over
// fixture rows — the CLI's database walk mirrors scripts/broadcast-merge-dryrun.js.
const assert = require('assert');
const path = require('path');
const { analyzeDeviceRows, collectEvidence, inWindowOf, deviceInWindow, sinceDayOf, msOf } = require('../scripts/broadcast-device-eval');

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

// A reserved (OpenRestream slot) go-live, as the real path writes it: createStream stamps created_at
// and started_at, the studio saves its device when signaling opens, then the first RTP packet
// moves started_at to media_seen_at (confirmOpenrePublication, native). That is a normal part,
// known at start: not an anomaly, and its sample counts as 0.
const reserved = analyzeDeviceRows({
    streams: [{ id: 701, broadcast_id: null, created_at: '2026-12-23 07:13:05', started_at: '2026-12-23 07:13:07' }],
    devices: [{ broadcast_key: 's:701', device: 'phone', updated_at: '2026-12-23 07:13:06' }],
});
assert.strictEqual(reserved.ok, true, `device saved before first media is clean (${JSON.stringify(reserved.anomalies)})`);
assert.strictEqual(reserved.shows[0].parts[0].lastSeenLagMs, 0, 'known at start');
assert.deepStrictEqual(reserved.timing, { samples: 1, medianMs: 0, maxMs: 0 }, 'the sample is kept, not dropped');
const beforeRow = analyzeDeviceRows({
    streams: [{ id: 702, broadcast_id: null, created_at: '2026-12-23 07:13:05', started_at: '2026-12-23 07:13:07' }],
    devices: [{ broadcast_key: 's:702', device: 'phone', updated_at: '2026-12-23 07:13:04' }],
});
assert.deepStrictEqual(beforeRow.anomalies.map((a) => a.type), ['device-before-part-start'], 'a device older than its row still fails');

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
assert.strictEqual(inWindowOf({ created_at: 'not-a-date', ended_at: '2026-11-20 13:00:00' }, CUTOFF), false, 'an unparseable start never claims membership for a part that ended before the cutoff');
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

// Review round 4 on #1645 — (1) the window: both UTC shapes are one instant, a part is in the window
// when its interval reaches the cutoff (running parts always; ended before / exactly at / after),
// and nothing else is a time.
assert.strictEqual(msOf('2026-11-20 14:00:00'), CUTOFF, 'naive PostgreSQL text is UTC wall time');
assert.strictEqual(msOf('2026-11-20T14:00:00.000Z'), CUTOFF, 'ISO with Z is the same instant');
assert.strictEqual(msOf('2026-11-20T15:00:00+01:00'), CUTOFF, 'an explicit offset is honoured');
assert.strictEqual(msOf('2026-11-20 14:00:00.250'), CUTOFF + 250, 'fractional seconds kept');
for (const bad of ['', '   ', '12/20/2026', 'March 3', '2026-02-30 00:00:00', '2026-11-20 25:00:00', 'now']) {
    assert.strictEqual(msOf(bad), null, `${JSON.stringify(bad)} is not a timestamp (never parsed in the local zone or rolled over)`);
}
for (const [end, want, what] of [
    [null, true, 'running (no ended_at), started long before the cutoff'],
    ['2026-11-20 13:59:59', false, 'naive end 1s before'],
    ['2026-11-20T13:59:59.999Z', false, 'ISO end 1ms before'],
    ['2026-11-20 14:00:00', true, 'naive end exactly at'],
    ['2026-11-20T14:00:00.000Z', true, 'ISO end exactly at'],
    ['2026-11-20 14:00:01', true, 'naive end after'],
    ['2026-11-20T14:00:00.001Z', true, 'ISO end after'],
    ['2026-11-19T23:30:00-15:00', true, 'an offset end on the previous text day, after the cutoff in UTC'],
    ['garbage', true, 'an end that is not a time stays as evidence'],
]) assert.strictEqual(inWindowOf({ started_at: '2026-01-01 00:00:00', created_at: '2026-01-01 00:00:00', ended_at: end }, CUTOFF), want, what);

// (1) A show with no part in the window is not evaluated: an unrelated part that ended before the
// cutoff is neither a show, an ancestor nor a source of anomalies.
const unrelated = analyzeDeviceRows({
    streams: [
        { id: 1, broadcast_id: null, started_at: at(0), ended_at: at(10), in_window: false },
        { id: 2, broadcast_id: null, started_at: at(20), in_window: true },
    ],
    devices: [{ broadcast_key: 's:1', device: 'phone', updated_at: at(-5) }, { broadcast_key: 's:2', device: 'phone', updated_at: at(21) }],
});
assert.deepStrictEqual(unrelated.totals, { shows: 1, multiPart: 0, switches: 0, partsWithDevice: 1, parts: 1, ancestors: 0 }, 'an unrelated out-of-window part is not counted');
assert.strictEqual(unrelated.ok, true, `an unrelated out-of-window part raises no anomaly (${JSON.stringify(unrelated.anomalies)})`);

// (1) Known versus missing parts: a device row for a part that exists outside the window is a
// note; only a row whose part does not exist is a missing-part anomaly.
const known = analyzeDeviceRows({
    streams: [{ id: 2, broadcast_id: null, started_at: at(20) }],
    devices: [{ broadcast_key: 's:77', device: 'phone', updated_at: at(1) }, { broadcast_key: 's:78', device: 'phone', updated_at: at(1) }],
    knownPartIds: ['77'],
});
assert.deepStrictEqual(known.notes.map((n) => [n.type, n.streamId]), [['device-row-out-of-window-part', '77']]);
assert.deepStrictEqual(known.anomalies.map((a) => [a.type, a.streamId]), [['device-row-unknown-part', '78']]);

// (2) No observation versus bad keys or times. A known row with no time must not invent a switch.
const noTime = analyzeDeviceRows({
    streams: [{ id: 1, broadcast_id: null, started_at: at(0) }, { id: 2, broadcast_id: 1, started_at: at(30) }],
    devices: [{ broadcast_key: 's:1', device: 'phone', updated_at: at(1) }, { broadcast_key: 's:2', device: 'desktop', updated_at: null }],
});
assert.deepStrictEqual(noTime.shows[0].switches, [], 'a row with no time is not an observation: no switch');
assert.deepStrictEqual(noTime.shows[0].parts.map((p) => [p.id, p.device, p.observation]), [[1, 'phone', 'ok'], [2, null, 'invalid']]);
assert.deepStrictEqual(noTime.anomalies.map((a) => [a.type, a.streamId]), [['device-time-missing', '2']]);
assert.strictEqual(noTime.totals.partsWithDevice, 1);
for (const [t, type] of [['', 'bad-device-time'], ['garbage', 'bad-device-time'], ['12/20/2026', 'bad-device-time']]) {
    const r2 = analyzeDeviceRows({
        streams: [{ id: 1, broadcast_id: null, started_at: at(0) }, { id: 2, broadcast_id: 1, started_at: at(30) }],
        devices: [{ broadcast_key: 's:1', device: 'phone', updated_at: at(1) }, { broadcast_key: 's:2', device: 'desktop', updated_at: t }],
    });
    assert.deepStrictEqual([r2.shows[0].switches, r2.anomalies.map((a) => a.type)], [[], [type]], `updated_at ${JSON.stringify(t)} is a bad time, not a switch`);
}
const silent = analyzeDeviceRows({
    streams: [{ id: 1, broadcast_id: null, started_at: at(0) }],
    devices: [{ broadcast_key: '', device: 'phone', updated_at: null }, { broadcast_key: null, device: 'phone', updated_at: '' }, { broadcast_key: 's:01', device: 'phone', updated_at: null }],
});
assert.deepStrictEqual(silent.shows[0].parts[0].observation, 'none', 'a part with no row is no observation');
assert.deepStrictEqual(silent.anomalies.map((a) => a.type), ['bad-device-key', 'bad-device-key', 'bad-device-key'], 'blank/absent times never hide malformed keys');

// (3) Lineage: the resolved root stays first and the switch keeps its direction, even when the
// child's start sorts first; times the links cannot settle are flagged, not guessed.
const inverted = analyzeDeviceRows({
    streams: [{ id: 1, broadcast_id: null, started_at: at(60) }, { id: 2, broadcast_id: 1, started_at: at(0) }],
    devices: [{ broadcast_key: 's:1', device: 'desktop', updated_at: at(61) }, { broadcast_key: 's:2', device: 'phone', updated_at: at(1) }],
});
assert.strictEqual(inverted.shows[0].rootId, 1, 'the resolved root is the show id');
assert.deepStrictEqual(inverted.shows[0].switches.map((w) => [w.fromId, w.toId, w.fromDevice, w.toDevice]), [[1, 2, 'desktop', 'phone']], 'lineage order: root -> child');
assert.deepStrictEqual(inverted.anomalies.map((a) => [a.type, a.streamId]), [['part-starts-before-ancestor', 2]]);
const noStart = analyzeDeviceRows({
    streams: [{ id: 1, broadcast_id: null, started_at: at(5) }, { id: 2, broadcast_id: 1, started_at: null, created_at: null }],
    devices: [{ broadcast_key: 's:1', device: 'desktop', updated_at: at(6) }, { broadcast_key: 's:2', device: 'phone', updated_at: at(7) }],
});
assert.deepStrictEqual([noStart.shows[0].rootId, noStart.shows[0].parts.map((p) => p.id)], [1, [1, 2]], 'a child with no start never displaces its root');
assert.deepStrictEqual(noStart.shows[0].switches.map((w) => [w.fromId, w.toId]), [[1, 2]]);
for (const [s3, what] of [[at(30), 'equal sibling starts'], [null, 'a sibling with no start']]) {
    const amb = analyzeDeviceRows({
        streams: [{ id: 1, broadcast_id: null, started_at: at(0) }, { id: 2, broadcast_id: 1, started_at: at(30) }, { id: 3, broadcast_id: 1, started_at: s3 }],
        devices: [{ broadcast_key: 's:1', device: 'phone', updated_at: at(1) }, { broadcast_key: 's:2', device: 'desktop', updated_at: at(31) }, { broadcast_key: 's:3', device: 'phone', updated_at: at(32) }],
    });
    assert.deepStrictEqual([amb.shows[0].rootId, amb.shows[0].orderAmbiguous, amb.shows[0].switches], [1, true, []], `${what}: ambiguous order, no switch guessed`);
    assert.ok(amb.anomalies.some((a) => a.type === 'ambiguous-part-order'), `${what} is flagged`);
}

// (1)+(2) The CLI's fetch against a migrated database: both stored UTC shapes, a running part that
// started long before the cutoff, ends before/exactly at/after it, a linked ancestor, an unrelated
// part ended earlier on the cutoff day, known versus missing parts, and device rows whose times are
// missing or blank next to malformed keys.
async function dbCase() {
    let db = globalThis.__ovLiveTestDb;
    let close = null;
    if (!db) {
        const { createTestDb } = require('openvibe-sdk/testing');
        const t = await createTestDb({ migrations: path.join(__dirname, '..', 'migrations'), store: 'pglite', service: 'live', max: 1 });
        db = t.db;
        close = t.close;
    }
    try {
        const run = (sql, ...a) => db.prepare(sql).run(...a);
        await run("INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (9000, 'deviceeval', 'Device Eval', 'sk-device-eval-test')");
        const part = (id, bid, started, ended) => run('INSERT INTO streams (id, user_id, broadcast_id, started_at, created_at, ended_at) OVERRIDING SYSTEM VALUE VALUES (?, 9000, ?, ?, ?, ?)', id, bid, started, started, ended);
        await part(9001, null, '2026-10-01 10:00:00', null);                         // running since long before
        await part(9002, null, '2026-11-20 12:00:00', '2026-11-20 13:59:59');        // unrelated, ended 1s before (naive)
        await part(9003, null, '2026-11-20T12:00:00.000Z', '2026-11-20T14:00:00.000Z'); // ended exactly at (ISO)
        await part(9004, null, '2026-11-20 13:00:00', '2026-11-20 15:00:00');        // ended after (naive)
        await part(9005, null, '2026-09-01 10:00:00', '2026-09-01 11:00:00');        // ancestor, long ended
        await part(9006, 9005, '2026-11-21T08:00:00Z', '2026-11-21T09:00:00Z');      // its in-window resume (ISO)
        await part(9007, null, '2026-11-20T13:00:00Z', '2026-11-20T13:59:59.999Z');  // unrelated, ended 1ms before (ISO)
        await part(9008, null, '2026-08-01 10:00:00', '2026-08-01 11:00:00');        // known, long ended
        await part(9009, null, '2026-11-19T20:00:00-15:00', '2026-11-19T23:30:00-15:00'); // ends 14:30Z on the cutoff day, text day is the day before
        const dev = (key, device, t) => run('INSERT INTO broadcast_device_state (broadcast_key, device, updated_at) VALUES (?, ?, ?)', key, device, t);
        await dev('s:9005', 'desktop', '2026-09-01 10:30:00');
        await dev('s:9006', 'phone', '2026-11-21 08:01:00');
        await dev('s:9003', 'tablet', null);              // known in-window part, no time
        await dev('S:9004', 'phone', null);               // malformed key, no time
        await dev('s:x', 'phone', '');                    // malformed key, blank time
        await dev('s:9002', 'phone', '2026-11-20 13:00:00'); // unrelated part's row, before the cutoff: not evidence
        await dev('s:9008', 'phone', '2026-11-21 10:00:00'); // known part outside the window
        await dev('s:9999', 'phone', '2026-11-21 10:00:00'); // no such part
        const ev = await collectEvidence(db, CUTOFF);
        assert.deepStrictEqual(ev.streams.map((r) => [Number(r.id), r.in_window]).sort((a, b) => a[0] - b[0]),
            [[9001, true], [9003, true], [9004, true], [9005, false], [9006, true], [9009, true]],
            'running, exactly-at and after parts are in; ended-before parts are out unless linked (then an ancestor)');
        assert.deepStrictEqual(ev.devices.map((d) => d.broadcast_key).sort(), ['S:9004', 's:9003', 's:9005', 's:9006', 's:9008', 's:9999', 's:x'],
            'rows with missing or blank times are fetched, not hidden by the time filter');
        assert.deepStrictEqual(ev.knownPartIds, ['9008'], 'existing parts are told apart from missing ones');
        const rep = analyzeDeviceRows(ev);
        assert.deepStrictEqual(rep.totals, { shows: 5, multiPart: 0, switches: 0, partsWithDevice: 1, parts: 5, ancestors: 1 });
        assert.deepStrictEqual(rep.anomalies.map((a) => [a.type, a.streamId]),
            [['bad-device-key', 'S:9004'], ['bad-device-key', 's:x'], ['device-row-unknown-part', '9999'], ['device-time-missing', '9003']]);
        assert.deepStrictEqual(rep.notes.map((n) => [n.type, n.streamId]), [['device-row-out-of-window-part', '9008']]);
    } finally {
        if (close) await close();
    }
}

dbCase().then(() => {
    console.log('broadcast-device-eval: final-class changes, last-observation lag timing (even median), window-flagged stats, interval window (running, before/at/after, both UTC shapes), linked ancestors, known vs missing parts, no-observation vs bad keys/times, lineage order: passed');
}, (e) => { console.error(e); process.exit(1); });
