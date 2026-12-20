'use strict';
/**
 * R1220-0803-3: the 30-day merge dry run's analyzer (scripts/broadcast-merge-dryrun.js). A month of
 * restart parts must merge into one broadcast per chain before automatic joins are enabled: a clean
 * chain (gaps only) passes; an orphan, a cycle, a link across people/slots, overlapping parts, a
 * negative duration or an over-deep chain fails the run. Pure rows in, report out — no database.
 */
const assert = require('node:assert/strict');
const { analyzeRows, MAX_HOPS } = require('../scripts/broadcast-merge-dryrun');

const T = (min) => new Date(Date.UTC(2026, 0, 1) + min * 60000).toISOString();
const row = (id, over = {}) => ({
    id, user_id: 7, managed_stream_id: 11, broadcast_id: null,
    started_at: T(id * 100), ended_at: T(id * 100 + 50), created_at: T(id * 100), ...over,
});
const types = (r) => r.anomalies.map((a) => a.type);

let r = analyzeRows([
    row(1),
    row(2, { broadcast_id: 1, started_at: T(160), ended_at: T(210) }),
    row(3, { broadcast_id: 2, started_at: T(220), ended_at: T(400) }),
]);
assert.strictEqual(r.ok, true, `a clean restarted chain merges (${JSON.stringify(r.anomalies)})`);
assert.strictEqual(r.chains.length, 1);
assert.deepStrictEqual(r.chains[0].parts, [1, 2, 3]);
assert.strictEqual(r.chains[0].minutes, 280, '50 + 50 + 180 recorded minutes');
assert.deepStrictEqual(r.chains[0].gapsMinutes, [10, 10], 'two 10-minute restart gaps');

r = analyzeRows([row(4, { broadcast_id: 999 })]);
assert.deepStrictEqual(types(r), ['orphan'], `a part whose parent is missing fails (${JSON.stringify(r.anomalies)})`);
assert.strictEqual(r.ok, false);

r = analyzeRows([row(1, { broadcast_id: 2 }), row(2, { broadcast_id: 1 })]);
assert.ok(types(r).includes('cycle'), `a two-stream loop is a cycle (${JSON.stringify(types(r))})`);
assert.strictEqual(r.ok, false);

r = analyzeRows([row(1), row(2, { broadcast_id: 1, user_id: 8 })]);
assert.deepStrictEqual(types(r), ['cross-link'], 'a link across people would mis-merge');

r = analyzeRows([row(1), row(2, { broadcast_id: 1, managed_stream_id: 12 })]);
assert.deepStrictEqual(types(r), ['cross-link'], 'a link across slots would mis-merge');

r = analyzeRows([row(1), row(2, { broadcast_id: 1, started_at: T(140), ended_at: T(190) })]);
assert.deepStrictEqual(types(r), ['overlap'], `overlapping parts fail (${JSON.stringify(r.anomalies)})`);

r = analyzeRows([row(1, { started_at: T(100), ended_at: T(50) })]);
assert.deepStrictEqual(types(r), ['negative-duration'], 'ended before it started fails');

const deep = [];
for (let i = 1; i <= MAX_HOPS + 3; i++) deep.push(row(i, { broadcast_id: i === 1 ? null : i - 1, started_at: T(i * 100), ended_at: T(i * 100 + 10) }));
r = analyzeRows(deep);
assert.ok(types(r).includes('depth-capped'), `past the ${MAX_HOPS}-hop walker cap fails (${JSON.stringify(types(r))})`);
assert.ok(!r.anomalies.some((a) => a.type === 'cycle'), `an over-cap acyclic tail is capped, never relabelled a closed loop (${JSON.stringify(r.anomalies.filter((a) => a.type === 'cycle'))})`);

// Candidate ancestry (review round on #1643): two unlinked restarts the proof walker would join
// are not two clean chains.
r = analyzeRows([
    row(1, { started_at: T(100), ended_at: T(150) }),
    row(2, { started_at: T(160), ended_at: T(210) }),
]);
assert.deepStrictEqual(types(r), ['unlinked-restart'], `unlinked restart inside the join grace fails (${JSON.stringify(r.anomalies)})`);
assert.strictEqual(r.ok, false);
r = analyzeRows([
    row(1, { started_at: T(100), ended_at: T(150) }),
    row(2, { started_at: T(300), ended_at: T(350) }),
]);
assert.strictEqual(r.ok, true, 'a restart after the grace window is a genuinely new chain');
r = analyzeRows([
    row(1, { started_at: T(100), ended_at: T(150), end_reason: 'streamer' }),
    row(2, { started_at: T(160), ended_at: T(210) }),
]);
assert.strictEqual(r.ok, true, 'a deliberate streamer end starts a new chain, candidate or not');
r = analyzeRows([
    row(1, { started_at: T(100), ended_at: T(150), deliberate_end: 1 }),
    row(2, { started_at: T(160), ended_at: T(210) }),
]);
assert.strictEqual(r.ok, true, 'a deliberate_end part is not a join candidate');

// Forward links certify nonsense as clean today: a part linking to a later stream fails.
r = analyzeRows([
    row(1, { broadcast_id: 2, started_at: T(100), ended_at: T(150) }),
    row(2, { started_at: T(200), ended_at: T(250) }),
]);
assert.ok(types(r).includes('forward-link'), `linking forward to a later stream fails (${JSON.stringify(types(r))})`);

// Timestamp shapes: naive PostgreSQL text is UTC, never the reader's local zone (a 4-minute
// gap read as 479.5 in Pacific, and a real negative duration was skipped entirely).
r = analyzeRows([
    row(1, { started_at: '2026-01-01 01:40:00', ended_at: '2026-01-01 02:24:00', created_at: '2026-01-01 01:40:00' }),
    row(2, { broadcast_id: 1, started_at: '2026-01-01 02:28:00', ended_at: '2026-01-01 03:00:00', created_at: '2026-01-01 02:28:00' }),
]);
assert.strictEqual(r.ok, true, `naive-UTC rows merge cleanly (${JSON.stringify(r.anomalies)})`);
assert.deepStrictEqual(r.chains[0].gapsMinutes, [4], 'the 4-minute gap reads as 4 minutes, not a zone-skewed hour count');
r = analyzeRows([row(1, { started_at: '2026-01-01T03:00:00Z', ended_at: '2026-01-01 02:00:00' })]);
assert.deepStrictEqual(types(r), ['negative-duration'], 'a mixed-format negative duration is flagged, not skipped');

r = analyzeRows([]);
assert.deepStrictEqual(r, { chains: [], anomalies: [], notes: [], ok: true }, 'an empty window is clean');

r = analyzeRows([row(1, { ended_at: null }), row(2, { broadcast_id: 1, started_at: T(160), ended_at: T(210) })]);
assert.strictEqual(r.ok, true, 'a still-open part with a successor is a note, not a failure');
assert.ok(r.notes.some((n) => n.type === 'open-part'), `open part noted (${JSON.stringify(r.notes)})`);

r = analyzeRows([row(1), row(2, { broadcast_id: 1 }), row(3, { broadcast_id: 1 })]);
assert.strictEqual(r.ok, true);
assert.ok(r.notes.some((n) => n.type === 'fan-out'), 'two parts on one parent is noted');

console.log('broadcast-merge-dryrun: clean chain merges with gaps; orphan/cycle/cross-link/overlap/negative/depth fail; open-part and fan-out noted; empty window clean: passed');
