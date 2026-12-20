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

r = analyzeRows([]);
assert.deepStrictEqual(r, { chains: [], anomalies: [], notes: [], ok: true }, 'an empty window is clean');

r = analyzeRows([row(1, { ended_at: null }), row(2, { broadcast_id: 1, started_at: T(160), ended_at: T(210) })]);
assert.strictEqual(r.ok, true, 'a still-open part with a successor is a note, not a failure');
assert.ok(r.notes.some((n) => n.type === 'open-part'), `open part noted (${JSON.stringify(r.notes)})`);

r = analyzeRows([row(1), row(2, { broadcast_id: 1 }), row(3, { broadcast_id: 1 })]);
assert.strictEqual(r.ok, true);
assert.ok(r.notes.some((n) => n.type === 'fan-out'), 'two parts on one parent is noted');

console.log('broadcast-merge-dryrun: clean chain merges with gaps; orphan/cycle/cross-link/overlap/negative/depth fail; open-part and fan-out noted; empty window clean: passed');
