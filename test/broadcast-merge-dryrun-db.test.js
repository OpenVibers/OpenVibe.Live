'use strict';
/**
 * R1220-0803-3, second review round on #1643: the 30-day merge dry run against a real migrated database.
 * (1) The window is read as UTC instants (naive text sorts before ISO within a day), keeps still-open
 *     parts from before the cutoff, and closes over the predecessors Live's proof infers and the parts
 *     between two linked parts that the proof fences on.
 * (2) Joins are Live's own ancestry proof (previewBroadcastProof, the read-only twin of
 *     resolveStreamBroadcastId): native end markers and intervening fences, OpenRestream session clocks,
 *     issued IDs and unresolved sessions. No join is guessed from local times.
 * The dry run writes nothing.
 */
const assert = require('node:assert/strict');

(async () => {
    if (!globalThis.__ovLiveTestDb) await import('./helpers/pg-preload.mjs');
    const db = require('../server/db/database');
    await db.initDb();
    const { analyzeRows, collectRows } = require('../scripts/broadcast-merge-dryrun');
    const since = '2026-11-21T05:00:00.000Z';
    const user = 9100;

    await db.run("INSERT INTO users (id, username, display_name) OVERRIDING SYSTEM VALUE VALUES (9100, 'merge-dryrun', 'Fixture')");
    const slots = { cutoff: 9101, before: 9109, open: 9107, fence: 9103, marker: 9102, between: 9110, mirror: 9104, linked: 9105, pending: 9106, clean: 9111 };
    for (const [slug, id] of Object.entries(slots)) {
        const authority = ['mirror', 'linked', 'pending'].includes(slug) ? 'openre' : 'live';
        await db.run('INSERT INTO managed_streams (id, user_id, slug, stream_key, ingest_authority) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, ?)',
            [id, user, slug, `fixture-${slug}`, authority]);
    }
    async function part(id, slot, start, end, { root = null, reason = 'ingest_ended', deliberate = 0 } = {}) {
        await db.run(`INSERT INTO streams (id, user_id, managed_stream_id, title, protocol, created_at, started_at, ended_at, is_live,
            media_seen_at, broadcast_id, end_reason, deliberate_end) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, 'Part', 'rtmp', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, user, slot, start, start, end, end == null ? 1 : 0, start, root, end == null ? null : reason, deliberate]);
    }
    async function session(sessionId, streamId, slot, state, startedAt, endedAt) {
        await db.run(`INSERT INTO openre_sessions (session_id, managed_stream_id, stream_id, state, revision, started_at, ended_at)
            VALUES (?, ?, ?, ?, 2, ?, ?)`, [sessionId, slot, streamId, state, startedAt, endedAt]);
    }

    // (1) Naive UTC text on the cutoff's day, after the cutoff: a text comparison against the ISO
    // cutoff ('2026-11-21 10:00:00' < '2026-11-21T05:…') dropped both rows and certified the window.
    await part(9211, slots.cutoff, '2026-11-21 10:00:00', '2026-11-21 10:30:00');
    await part(9212, slots.cutoff, '2026-11-21 10:35:00', '2026-11-21 11:00:00');
    // (1) An inferred predecessor before the window: no stored link reaches it, only the proof.
    await part(9221, slots.before, '2026-11-21T04:20:00.000Z', '2026-11-21T04:58:00.000Z');
    await part(9222, slots.before, '2026-11-21T05:03:00.000Z', '2026-11-21T06:00:00.000Z');
    // (1)+(2) A part still open since before the cutoff, storing a join across a deliberate End.
    await part(9231, slots.open, '2026-11-19 10:00:00', '2026-11-19 11:00:00', { reason: 'streamer', deliberate: 1 });
    await part(9232, slots.open, '2026-11-19 11:05:00', null, { root: 9231 });
    // (1)+(2) An intervening part outside the window fences a stored join that overlaps the cutoff.
    await part(9241, slots.fence, '2026-11-21T04:00:00.000Z', '2026-11-21T04:50:00.000Z');
    await part(9242, slots.fence, '2026-11-21T04:51:00.000Z', '2026-11-21T04:53:00.000Z', { reason: 'streamer' });
    await part(9243, slots.fence, '2026-11-21T04:55:00.000Z', '2026-11-21T05:30:00.000Z', { root: 9241 });
    // (2) Native false joins the local-time guess made: no end marker, and an intervening part.
    await part(9251, slots.marker, '2026-11-22 10:00:00', '2026-11-22 10:30:00', { reason: null });
    await part(9252, slots.marker, '2026-11-22 10:35:00', '2026-11-22 11:00:00');
    await part(9261, slots.between, '2026-11-22 10:00:00', '2026-11-22 10:30:00');
    await part(9262, slots.between, '2026-11-22 10:31:00', '2026-11-22 10:33:00', { reason: 'streamer' });
    await part(9263, slots.between, '2026-11-22 10:35:00', '2026-11-22 11:00:00');
    // (2) A mirrored restart: the local rows overlap on receipt time (swept at 10:40), the session
    // clocks prove the 10:30 -> 10:32 edge. Unlinked, it is a join the guess missed; linked, it is clean.
    await part(9271, slots.mirror, '2026-11-23 10:00:00', '2026-11-23 10:40:00');
    await session('ses_dryrun_a', 9271, slots.mirror, 'ended', '2026-11-23T10:00:00.000Z', '2026-11-23T10:30:00.000Z');
    await part(9272, slots.mirror, '2026-11-23 10:35:00', '2026-11-23 11:00:00');
    await session('ses_dryrun_b', 9272, slots.mirror, 'ended', '2026-11-23T10:32:00.000Z', '2026-11-23T11:00:00.000Z');
    await part(9281, slots.linked, '2026-11-23 10:00:00', '2026-11-23 10:40:00', { root: 9281 });
    await session('ses_dryrun_c', 9281, slots.linked, 'ended', '2026-11-23T10:00:00.000Z', '2026-11-23T10:30:00.000Z');
    await part(9282, slots.linked, '2026-11-23 10:35:00', '2026-11-23 11:00:00', { root: 9281 });
    await session('ses_dryrun_d', 9282, slots.linked, 'ended', '2026-11-23T10:32:00.000Z', '2026-11-23T11:00:00.000Z');
    // (2) A predecessor whose session is still unresolved: the proof cannot settle its successor yet.
    await part(9291, slots.pending, '2026-11-24 10:00:00', '2026-11-24 10:30:00', { reason: 'heartbeat_lost' });
    await session('ses_dryrun_e', 9291, slots.pending, 'live', '2026-11-24T10:00:00.000Z', null);
    await part(9292, slots.pending, '2026-11-24 10:35:00', '2026-11-24 11:00:00');
    await session('ses_dryrun_f', 9292, slots.pending, 'ended', '2026-11-24T10:35:00.000Z', '2026-11-24T11:00:00.000Z');
    // A clean issued chain stays clean.
    await part(9301, slots.clean, '2026-11-25 10:00:00', '2026-11-25 10:30:00', { root: 9301 });
    await part(9302, slots.clean, '2026-11-25 10:35:00', '2026-11-25 11:00:00', { root: 9301 });

    const snapshot = async () => JSON.stringify(await db.all('SELECT * FROM streams ORDER BY id'));
    const before = await snapshot();
    const { rows, proofs, closed } = await collectRows(db, since);
    assert.equal(await snapshot(), before, 'the dry run writes nothing');
    assert.equal(closed, true);
    const ids = rows.map((r) => Number(r.id));
    for (const id of [9211, 9212]) assert.ok(ids.includes(id), `naive UTC part ${id} after the cutoff is in the window (${ids})`);
    assert.ok(ids.includes(9221), 'the predecessor only the proof infers is read, though it ended before the cutoff');
    assert.ok(ids.includes(9232) && ids.includes(9231), 'a part still open since before the cutoff is in the window, with its stored parent');
    assert.ok(ids.includes(9242), 'the intervening part between a stored join is read, though it lies outside the window');
    assert.ok(!ids.some((id) => id < 9200), 'no unrelated rows');

    const report = analyzeRows(rows, proofs);
    const of = (id) => report.anomalies.filter((a) => Number(a.streamId) === id).map((a) => a.type);
    assert.deepEqual(of(9212), ['unlinked-restart'], JSON.stringify(report.anomalies));
    assert.deepEqual(of(9222), ['unlinked-restart'], 'an in-window part continuing a pre-window part is a join');
    assert.equal(proofs.get('9222').rootId, 9221);
    assert.deepEqual(of(9232), ['unproved-join'], 'a stored join across a deliberate End is not proved');
    assert.deepEqual(of(9243), ['unproved-join'], 'a stored join across an intervening part is not proved');
    assert.deepEqual(of(9252), [], 'a native part with no end marker is not a join candidate');
    assert.deepEqual(of(9263), [], 'an intervening part fences the earlier native part');
    assert.deepEqual(of(9272), ['unlinked-restart'], 'the session clocks prove the mirrored join');
    assert.equal(proofs.get('9272').predecessorId, 9271);
    assert.deepEqual([...of(9281), ...of(9282)], [], 'receipt clocks do not prove overlap in a mirrored join');
    const mirroredChain = report.chains.find((c) => c.parts.some((id) => Number(id) === 9282));
    assert.equal(mirroredChain.timing, 'unavailable');
    assert.equal(mirroredChain.minutes, null);
    assert.equal(mirroredChain.gapsMinutes, null);
    assert.deepEqual(of(9292), ['awaiting-proof'], 'an unresolved predecessor session cannot be certified');
    assert.deepEqual([...of(9301), ...of(9302)], [], 'a proved issued native chain is clean');
    assert.equal(report.ok, false);

    const nativeOnly = rows.filter((r) => [9301, 9302].includes(Number(r.id)));
    assert.equal(analyzeRows(nativeOnly, proofs).ok, true);
    const withMirror = rows.filter((r) => [9281, 9282, 9301, 9302].includes(Number(r.id)));
    assert.equal(analyzeRows(withMirror, proofs).complete, false);

    console.log('broadcast-merge-dryrun-db: UTC cutoff, open parts, inferred predecessors and intervening parts read; native and mirrored joins follow Live\'s proof; read-only: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
