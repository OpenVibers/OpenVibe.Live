'use strict';

const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { createMilestoneTracker } = require('../server/ai/viewers/milestones');
const mirror = require('../server/openre/mirror');
const base = Date.UTC(2026, 11, 31, 23, 59, 0);
const at = seconds => base + seconds * 1000;
const iso = seconds => new Date(at(seconds)).toISOString();
const sql = seconds => iso(seconds).slice(0, 19).replace('T', ' ');
const user = 6230, slot = 6231, adjacent = 6232, mirrored = 6233, independent = 6234;
const makeTracker = () => createMilestoneTracker({ silenceMs: 9000 });
const cue = (event, id, text = 'stream went live') => assert.deepEqual(
    [event?.streamId, event?.text], [id, text]);

async function make(id, { where = slot, start, end = null, title = 'Same broadcast', root = null, deliberate = 0 } = {}) {
    await db.run(`INSERT INTO streams (id,user_id,managed_stream_id,title,protocol,started_at,created_at,
        is_live,media_seen_at,ended_at,broadcast_id,deliberate_end,end_reason)
        OVERRIDING SYSTEM VALUE VALUES (?,?,?,?,'rtmp',?,?,?,?,?,?,?,?)`,
    [id, user, where, title, sql(start), sql(start), end == null ? 1 : 0, sql(start), end == null ? null : iso(end),
        root, deliberate, end == null ? null : deliberate ? 'streamer' : 'ingest_ended']);
    return db.getViewerMilestoneStream(id);
}
async function reserve(where, start) {
    const row = await db.createStream({ user_id: user, managed_stream_id: where, title: 'Reserved',
        protocol: 'rtmp', awaitOpenrePublication: true });
    await db.run('UPDATE streams SET started_at = ?, created_at = ? WHERE id = ?', [sql(start), sql(start), row.lastInsertRowid]);
    return row.lastInsertRowid;
}
async function end(id, stop, reason) {
    await db.endStream(id, reason);
    await db.run('UPDATE streams SET ended_at = ? WHERE id = ?', [iso(stop), id]);
}
async function emitMirror(id, protocol, startedAt) {
    return db.tx(() => mirror.apply({
        source: 'openre', event_type: 'openre.session.started', subject: { id, revision: 1 },
        payload: { session_id: id, mirror_to_live: true, protocol, started_at: startedAt,
            external_refs: [{ service: 'live', type: 'managed_stream', id: String(mirrored) }] },
    }));
}

(async () => {
    await db.initDb();
    require('../server/indexnow-notify').pingStreamStarted = () => {};
    require('../server/openre/openre-client').enabled = () => true; // exercise the mirror transaction, never its client
    await db.run("INSERT INTO users(id, username, display_name) OVERRIDING SYSTEM VALUE VALUES (6230, 'milestone-proof', 'Fixture')");
    await db.run(`INSERT INTO managed_streams (id,user_id,slug,stream_key,ingest_authority) OVERRIDING SYSTEM VALUE VALUES
        (6231,6230,'one','fixture-one','live'), (6232,6230,'two','fixture-two','live'),
        (6233,6230,'mirror','fixture-mirror','openre'), (6234,6230,'next','fixture-next','live')`);

    const pending = await reserve(adjacent, 0);
    const cancellations = makeTracker();
    const cancelled = await reserve(mirrored, 0);
    await end(cancelled, 5, 'streamer');
    assert.equal(await cancellations.observeStream(cancelled, { at: at(6) }), null);
    assert.equal(cancellations.size(), 0, 'a cancelled unpublished reservation leaves no state');
    const reservations = makeTracker();
    const raw = await db.getStreamById(pending);
    const listed = (await db.getLiveStreams()).find(row => row.id === pending);
    assert.equal(raw.is_live, 1);
    assert.ok(listed);
    assert.equal(await db.getCurrentBroadcastAnnounceStream(pending), undefined);
    assert.equal(reservations.observe(raw, { at: at(8) }), null, 'raw detail is not publication proof');
    assert.equal(reservations.observe(listed, { at: at(9) }), null, 'raw live list is not publication proof');
    assert.equal(await reservations.observeStream(pending, { at: at(10) }), null);
    await db.run('UPDATE streams SET media_seen_at = ? WHERE id = ?', [sql(20), pending]);
    assert.equal(await reservations.observeStream(pending, { at: at(20) }), null, 'media evidence alone does not publish a marked reservation');
    assert.equal(reservations.size(), 0);
    await db.tx(async () => assert.equal(await db.confirmOpenrePublication(pending, { native: true }), true));
    assert.equal((await db.getStreamById(pending)).started_at, sql(20));
    cue(await reservations.observeStream(pending, { at: at(21) }), pending);
    assert.equal((await db.getStreamById(pending)).broadcast_id, null, 'milestone reads never claim database identities');
    assert.equal(reservations.speech(pending, at(20) - 1), null);
    assert.equal(reservations.snapshot(pending).lastSpeechAt, null, 'the corrected source boundary rejects pre-media speech');
    reservations.speech(pending, at(20));
    cue(reservations.speech(pending, at(29)), pending, 'speaking again after 9s of silence');

    const mirrorSlot = makeTracker();
    const mirrorWaiting = await reserve(mirrored, 23);
    assert.equal(await mirrorSlot.observeStream(mirrorWaiting, { at: at(30) }), null);
    const mirrorRtmp = 'ses_01J0000000000000000000000A';
    assert.equal((await emitMirror(mirrorRtmp, 'rtmp', '2027-01-01T01:00:00+01:00')).outcome, 'attached');
    const beforeMirror = await db.getViewerMilestoneStream(mirrorWaiting);
    assert.equal(beforeMirror.capture_started_at, iso(60));
    cue(await mirrorSlot.observeStream(mirrorWaiting, { at: at(62) }), mirrorWaiting);
    mirrorSlot.speech(mirrorWaiting, at(60) - 1);
    assert.equal(mirrorSlot.snapshot(mirrorWaiting).lastSpeechAt, null, 'mirrored cue uses source occurrence, not reservation or receipt');
    mirrorSlot.speech(mirrorWaiting, at(60));
    cue(mirrorSlot.speech(mirrorWaiting, at(69)), mirrorWaiting, 'speaking again after 9s of silence');
    await end(mirrorWaiting, 80, 'streamer');
    const mirrorWhip = 'ses_01J0000000000000000000000B';
    assert.equal((await emitMirror(mirrorWhip, 'webrtc', iso(84))).outcome, 'created');
    const { stream_id: createdMirror } = await db.get('SELECT stream_id FROM openre_sessions WHERE session_id = ?', [mirrorWhip]);
    cue(await mirrorSlot.observeStream(createdMirror, { at: at(85) }), createdMirror);

    // A local End arrived first: the remote mirror still has no terminal source proof.
    await end(createdMirror, 95, 'ingest_ended');
    const mirrorNext = 'ses_01J0000000000000000000000C';
    assert.equal((await emitMirror(mirrorNext, 'webrtc', iso(96))).outcome, 'created');
    const { stream_id: nextMirror } = await db.get('SELECT stream_id FROM openre_sessions WHERE session_id = ?', [mirrorNext]);
    assert.equal((await db.getViewerMilestoneStream(nextMirror)).broadcast_id, null);
    assert.equal(await mirrorSlot.observeStream(nextMirror, { at: at(97) }), null);
    assert.equal(mirrorSlot.snapshot(nextMirror), null, 'a playable successor with unresolved ancestry does not announce');
    assert.equal((await db.tx(() => mirror.apply({
        source: 'openre', event_type: 'openre.session.ended', subject: { id: mirrorWhip, revision: 2 },
        payload: { session_id: mirrorWhip, ended_at: iso(95), end_reason: 'publisher_disconnected' },
    }))).outcome, 'ended');
    assert.equal((await db.getViewerMilestoneStream(nextMirror)).broadcast_id, createdMirror);
    assert.equal(await mirrorSlot.observeStream(nextMirror, { at: at(98) }), null, 'resolved mirror successor resumes without announcing');
    assert.equal(mirrorSlot.snapshot(nextMirror).live, true);

    // Valid mirrored sessions with no explicit source clock use their local receipt.
    await end(nextMirror, 98, 'streamer');
    const noClock = 'ses_01J0000000000000000000000D';
    assert.equal((await emitMirror(noClock, 'webrtc')).outcome, 'created');
    const { stream_id: withoutSourceTime } = await db.get('SELECT stream_id FROM openre_sessions WHERE session_id = ?', [noClock]);
    await db.run('UPDATE streams SET started_at = ?, created_at = ? WHERE id = ?', [sql(99), sql(99), withoutSourceTime]);
    const fallbackClock = await db.getViewerMilestoneStream(withoutSourceTime);
    assert.equal(fallbackClock.capture_started_at, sql(99));
    cue(makeTracker().observe(fallbackClock, { at: at(100) }), withoutSourceTime);

    // The real ancestry resolver recognizes an unseen oldest root through an interim part.
    const continuity = makeTracker();
    await make(6235, { start: 26, end: 31, root: 6235 });
    const interim = await make(6236, { start: 35 });
    assert.equal((await db.getStreamById(6236)).broadcast_id, null);
    assert.equal(interim.broadcast_id, 6235);
    cue(await continuity.observeStream(6236, { at: at(36) }), 6236);
    assert.equal((await db.getStreamById(6236)).broadcast_id, null);
    continuity.speech(6236, at(37));
    await end(6236, 50, 'ingest_ended');
    assert.equal(await continuity.observeStream(6236, { at: at(51) }), null);
    assert.equal(continuity.snapshot(6236).live, false);
    await make(6237, { start: 58 });
    assert.equal(await db.resolveStreamBroadcastId(await db.getStreamById(6237), { onlyCurrent: true }), 6235);
    const linked = await db.getViewerMilestoneStream(6237);
    assert.equal(await continuity.observeStream(6237, { at: at(61) }), null, 'no duplicate Go Live when the successor exposes the real root');
    assert.equal(continuity.snapshot(6237).lastSpeechAt, null);
    const samePart = makeTracker();
    const provisional = { ...interim, broadcast_id: interim.id };
    cue(samePart.observe(provisional, { at: at(40) }), interim.id);
    assert.equal(samePart.observe(linked, { at: at(61) }), null, 'same-slot successor resolves a previously unseen older, durable root');
    assert.equal(samePart.snapshot(6235).live, true);

    // A same-part media start correction invalidates a previously seeded pre-media clock.
    const corrected = makeTracker();
    cue(corrected.observe({ ...linked, capture_started_at: sql(55) }, { at: at(61) }), 6237);
    corrected.speech({ id: 6237, broadcast_id: 6235 }, at(56));
    assert.equal(corrected.snapshot(6237).lastSpeechAt, at(56));
    assert.equal(corrected.observe(linked, { at: at(62) }), null);
    assert.equal(corrected.snapshot(6237).lastSpeechAt, null);
    assert.equal(corrected.observe({ ...linked, capture_started_at: sql(55) }, { at: at(63) }), null);
    corrected.speech(6237, at(58) - 1);
    assert.equal(corrected.snapshot(6237).lastSpeechAt, null, 'delayed lower start cannot rewind the source boundary');

    const baseline = continuity.snapshot(6237);
    for (const ref of [{ broadcast_id: 6235 }, {}, { id: 6237, broadcast_id: 9999 },
        { id: 6237, broadcast_id: true }, { id: 6236, broadcast_id: 6235 }, 6236]) {
        assert.equal(continuity.speech(ref, at(62)), null);
        assert.deepEqual(continuity.snapshot(6237), baseline, 'omitted, mismatched and retired capture ids do not seed');
    }
    continuity.speech(6237, at(58) - 1);
    assert.deepEqual(continuity.snapshot(6237), baseline);
    continuity.speech({ id: 6237, broadcast_id: 6235 }, at(58));
    cue(continuity.speech(6237, at(67)), 6237, 'speaking again after 9s of silence');
    assert.equal(await continuity.observeStream(6237, { at: at(69) }), null, 'same-id reconnect is quiet');
    assert.equal(continuity.snapshot(6237).lastSpeechAt, at(67));

    continuity.forget(6236);
    const current = continuity.snapshot(6237);
    const oldWithLateStart = { ...interim, capture_started_at: sql(70), title: 'Late old part' };
    assert.equal(continuity.observe(oldWithLateStart, { at: at(71) }), null);
    assert.equal(continuity.snapshot(6236), null);
    assert.deepEqual(continuity.snapshot(6237), current, 'forgotten older part cannot reclaim the slot even with a later clock');
    assert.equal(continuity.observe({ ...linked, title: 'Earlier observation' }, { at: at(68) }), null);
    assert.deepEqual(continuity.snapshot(6237), current);

    const other = await make(6240, { where: independent, start: 79, root: 6240, title: 'Independent slot' });
    cue(continuity.observe(other, { at: at(80) }), 6240);
    assert.equal(continuity.snapshot(6237).live, true, 'a second managed slot is independent');
    for (const id of [6241, 6242]) {
        cue(continuity.observe(await make(id, { where: null, start: 81, root: id }), { at: at(82) }), id);
        assert.equal(continuity.snapshot(6240).live, true, 'a personal stream cannot take a managed slot');
    }
    assert.equal(continuity.snapshot(6241).live, true, 'independent unbound streams stay live');

    await end(6237, 100, 'streamer');
    assert.equal(await continuity.observeStream(6237, { at: at(101) }), null);
    assert.equal(continuity.observe(linked, { at: at(102) }), null, 'the durable End is not undone by a delayed live snapshot');
    assert.equal(continuity.snapshot(6237).live, false);
    await make(6238, { start: 103, title: 'Fresh broadcast' });
    cue(await continuity.observeStream(6238, { at: at(104) }), 6238);
    const fresh = continuity.snapshot(6238);
    assert.equal(continuity.observe(linked, { at: at(105) }), null);
    assert.equal(continuity.observe(oldWithLateStart, { at: at(106) }), null);
    assert.equal(continuity.speech({ id: 6237, broadcast_id: 6235 }, at(114)), null);
    assert.deepEqual(continuity.snapshot(6238), fresh);
    assert.equal(continuity.snapshot(6240).live, true);
    const active = await db.getViewerMilestoneStream(6238);
    continuity.forget(6238);
    assert.equal(continuity.snapshot(6238), null);
    assert.equal(continuity.observe(active, { at: at(120) }), null, 'a forgotten durable capture cannot resurrect from a prior read');
    assert.equal(continuity.snapshot(6240).live, true);

    const delivery = makeTracker();
    cue(delivery.observe(active, { at: at(125) }), 6238);
    await end(6238, 127, 'streamer');
    const ended = await db.getViewerMilestoneStream(6238);
    assert.equal(delivery.observe({ ...active, title: 'Last live refresh' }, { at: at(129) })?.text, 'new title: "Last live refresh"');
    assert.equal(delivery.observe(ended, { at: at(128) }), null, 'a delayed real End still closes the same capture');
    assert.equal(delivery.snapshot(6238).live, false);
    assert.equal(delivery.snapshot(6238).title, 'Last live refresh', 'a delayed End closes without rewinding the accepted title');
    assert.equal(delivery.observe(active, { at: at(130) }), null);
    assert.equal(delivery.snapshot(6238).live, false);
    console.log('ai-viewers-milestone-db: real publication/authority, source clock, same-slot lineage, teardown and explicit capture speech passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
