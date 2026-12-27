'use strict';
/**
 * R1220-0803-3: the 30-day merge dry run's analyzer (scripts/broadcast-merge-dryrun.js). A month of
 * restart parts must merge into one broadcast per chain before automatic joins are enabled: a clean
 * chain (gaps only) passes; an orphan, a cycle, a link across people/slots, overlapping parts, a
 * negative duration, an over-deep chain or a part whose stored broadcast disagrees with Live's proof fails
 * the run. Pure rows in, report out — no database.
 */
const assert = require('node:assert/strict');
const { analyzeRows, MAX_HOPS } = require('../scripts/broadcast-merge-dryrun');

const T = (min) => new Date(Date.UTC(2026, 0, 1) + min * 60000).toISOString();
const row = (id, over = {}) => ({
    id, user_id: 7, managed_stream_id: 11, broadcast_id: null,
    started_at: T(id * 100), ended_at: T(id * 100 + 50), created_at: T(id * 100), ...over,
});
const types = (r) => r.anomalies.map((a) => a.type);
const proof = (id, predecessorId, rootId, extra = {}) => [String(id), { id, predecessorId, rootId, path: predecessorId == null ? [id] : [id, predecessorId], awaiting: false, capped: false, timingBasis: 'stream-row', ...extra }];

let r = analyzeRows([
    row(1),
    row(2, { broadcast_id: 1, started_at: T(160), ended_at: T(210) }),
    row(3, { broadcast_id: 1, started_at: T(220), ended_at: T(400) }),
], new Map([proof(1, null, 1), proof(2, 1, 1), proof(3, 2, 1)]));
assert.strictEqual(r.ok, true, `a clean restarted chain merges (${JSON.stringify(r.anomalies)})`);
assert.strictEqual(r.chains.length, 1);
assert.deepStrictEqual(r.chains[0].parts, [1, 2, 3]);
assert.strictEqual(r.chains[0].minutes, 280, '50 + 50 + 180 recorded minutes');
assert.deepStrictEqual(r.chains[0].gapsMinutes, [10, 10], 'two 10-minute restart gaps');

r = analyzeRows([row(4, { broadcast_id: 999 })]);
assert.deepStrictEqual(types(r), ['orphan'], `a part whose parent is missing fails (${JSON.stringify(r.anomalies)})`);
assert.strictEqual(r.ok, false);

r = analyzeRows([row(1, { broadcast_id: 2 }), row(2, { broadcast_id: 1 })]);
assert.deepStrictEqual(r.anomalies.filter((a) => a.type === 'cycle').map((a) => a.streamId), [1, 2], `a two-stream loop is a cycle (${JSON.stringify(types(r))})`);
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

// Live's ancestry proof decides joins (second review round on #1643): the analyzer compares each
// part's stored broadcast with the proof's root, it no longer guesses candidates from local times.
// The database side (previewBroadcastProof on real native and OpenRestream rows) is
// test/broadcast-merge-dryrun-db.test.js.
const unlinked = [row(1, { started_at: T(100), ended_at: T(150) }), row(2, { started_at: T(160), ended_at: T(210) })];
r = analyzeRows(unlinked);
assert.equal(r.ok, false, 'no proof cannot certify an unlinked pair');
assert.equal(r.complete, false);
assert.equal(r.chains.length, 2, 'unproved links are not invented');
assert.equal(r.notes.find((n) => n.type === 'missing-proof').count, 2);
assert.equal(r.chains[0].minutes, null, 'an unproved row clock is not presented as recorded minutes');
const oneProof = analyzeRows(unlinked, new Map([proof(1, null, 1), ['2', null]]));
assert.equal(oneProof.complete, false);
assert.equal(oneProof.notes.find((n) => n.type === 'missing-proof').count, 1);
const missingReference = analyzeRows(unlinked, new Map([proof(1, null, 1), proof(2, 1, 1, { path: [2, 999, 1] })]));
assert.equal(missingReference.ok, false, 'proof references outside the collected window are incomplete');
const malformed = analyzeRows(unlinked, new Map([proof(1, null, 1), proof(2, 1, 1, { path: [2], awaiting: undefined })]));
assert.equal(malformed.complete, false, 'partial proof fields cannot certify a result');
r = analyzeRows(unlinked, new Map([proof(1, null, 1), proof(2, 1, 1)]));
assert.deepStrictEqual(types(r), ['unlinked-restart'], `an unlinked part the proof joins fails (${JSON.stringify(r.anomalies)})`);
r = analyzeRows(unlinked, new Map([proof(1, null, 1), proof(2, null, 2)]));
assert.strictEqual(r.ok, true, 'an unlinked part the proof does not join is a genuinely new chain');
r = analyzeRows([row(1), row(2, { broadcast_id: 1, started_at: T(160), ended_at: T(210) })], new Map([proof(1, null, 1), proof(2, null, 2)]));
assert.deepStrictEqual(types(r), ['unproved-join'], `a stored join the proof cannot make fails (${JSON.stringify(r.anomalies)})`);
r = analyzeRows([row(1, { broadcast_id: 1 }), row(2, { broadcast_id: 2, started_at: T(160), ended_at: T(210) })], { 1: proof(1, null, 1)[1], 2: proof(2, 1, 1)[1] });
assert.deepStrictEqual(types(r), ['missed-join'], `a part stored as new that the proof continues fails (${JSON.stringify(r.anomalies)})`);
r = analyzeRows(unlinked, new Map([proof(1, null, 1), proof(2, 1, 1, { awaiting: true })]));
assert.deepStrictEqual(types(r), ['awaiting-proof'], 'a part waiting on an unresolved session cannot be certified');
// Overlap on local receipt times is not an overlap when the proof (session clocks) proved the edge.
// Occurrence was 10:00–10:30 and 10:32–11:00 (+2 minutes, 58 min total), but only topology is proved.
const mirrored = [row(1, { broadcast_id: 1, started_at: T(600), ended_at: T(635) }),
    row(2, { broadcast_id: 1, started_at: T(630), ended_at: T(660) })];
assert.deepStrictEqual(types(analyzeRows(mirrored)), ['overlap']);
const mirrorReport = analyzeRows(mirrored, new Map([proof(1, null, 1, { timingBasis: 'unavailable' }), proof(2, 1, 1, { timingBasis: 'unavailable' })]));
assert.deepStrictEqual(types(mirrorReport), [], 'unavailable occurrence clocks do not imply overlap');
assert.deepStrictEqual(mirrorReport.chains[0], { rootId: 1, parts: [1, 2], timing: 'unavailable', minutes: null, spanMinutes: null, gapsMinutes: null, omittedParts: 0 });
assert.equal(mirrorReport.complete, false);
assert.equal(mirrorReport.ok, false);
assert.ok(mirrorReport.notes.some((n) => n.type === 'timing-unavailable'));

// Cycles name their members only; a part that links into a loop is acyclic (noted, not marked).
r = analyzeRows([row(1, { broadcast_id: 2 }), row(2, { broadcast_id: 1 }), row(3, { broadcast_id: 1 }), row(4, { broadcast_id: 3 })]);
assert.deepStrictEqual(r.anomalies.filter((a) => a.type === 'cycle').map((a) => a.streamId).sort(), [1, 2], `only the loop's members are the cycle (${JSON.stringify(r.anomalies)})`);
assert.deepStrictEqual(r.notes.filter((n) => n.type === 'cycle-descendant').map((n) => n.streamId).sort(), [3, 4], 'the acyclic parts hanging off it are noted');
assert.strictEqual(r.ok, false);
r = analyzeRows([row(5, { broadcast_id: 7 }), row(6, { broadcast_id: 5 }), row(7, { broadcast_id: 6 }), row(8, { broadcast_id: 6 })]);
assert.deepStrictEqual(r.anomalies.filter((a) => a.type === 'cycle').map((a) => a.streamId).sort(), [5, 6, 7], 'a three-part loop names all three');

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
], new Map([proof(1, null, 1), proof(2, 1, 1)]));
assert.strictEqual(r.ok, true, `naive-UTC rows merge cleanly (${JSON.stringify(r.anomalies)})`);
assert.deepStrictEqual(r.chains[0].gapsMinutes, [4], 'the 4-minute gap reads as 4 minutes, not a zone-skewed hour count');
r = analyzeRows([row(1, { started_at: '2026-01-01T03:00:00Z', ended_at: '2026-01-01 02:00:00' })]);
assert.deepStrictEqual(types(r), ['negative-duration'], 'a mixed-format negative duration is flagged, not skipped');

r = analyzeRows([]);
assert.deepStrictEqual(r, { chains: [], anomalies: [], notes: [], complete: true, ok: true }, 'an empty window is clean');

r = analyzeRows([row(1, { ended_at: null }), row(2, { broadcast_id: 1, started_at: T(160), ended_at: T(210) })], new Map([proof(1, null, 1), proof(2, 1, 1)]));
assert.strictEqual(r.ok, true, 'a still-open part with a successor is a note, not a failure');
assert.ok(r.notes.some((n) => n.type === 'open-part'), `open part noted (${JSON.stringify(r.notes)})`);

r = analyzeRows([row(1), row(2, { broadcast_id: 1 }), row(3, { broadcast_id: 1 })], new Map([proof(1, null, 1), proof(2, 1, 1), proof(3, 2, 1)]));
assert.strictEqual(r.ok, true);
assert.ok(r.notes.some((n) => n.type === 'fan-out'), 'two parts on one parent is noted');

const long = Array.from({ length: 14000 }, (_, i) => row(i + 1, { broadcast_id: i || null, started_at: i * 60000, ended_at: i * 60000 + 30000 }));
const bounded = analyzeRows(long);
assert.equal(bounded.ok, false);
assert.equal(bounded.complete, false);
assert.deepStrictEqual(types(bounded), ['depth-capped']);
assert.equal(bounded.chains[0].parts.length, MAX_HOPS + 1);
assert.equal(bounded.chains[0].omittedParts, 14000 - MAX_HOPS - 1);
assert.equal(bounded.chains[0].minutes, null);
assert.ok(JSON.stringify(bounded).length < 3000, 'structured output stays bounded for a 14,000-part history');
console.log('broadcast-merge-dryrun: deep bounds, incomplete evidence, native timing and anomaly controls passed');
