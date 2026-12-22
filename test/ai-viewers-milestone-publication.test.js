'use strict';

// The Go Live HTTP route reserves an ordinary native row before media. A milestone is not
// the existing site notification: only the first payload or a confirmed mirror proves capture.
process.env.NODE_ENV = 'test';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const db = require('../server/db/database');
const { createMilestoneTracker } = require('../server/ai/viewers/milestones');
const firstMedia = require('../server/streaming/first-media');
const user = 7160;
const before = Date.UTC(2026, 11, 31, 23, 59, 0);
const at = seconds => before + seconds * 1000;
const iso = seconds => new Date(at(seconds)).toISOString();
const sql = seconds => iso(seconds).slice(0, 19).replace('T', ' ');
const tracker = () => createMilestoneTracker({ silenceMs: 9000 });
const live = (event, stream) => assert.deepEqual([event?.streamId, event?.text], [stream, 'stream went live']);

async function row(id, slot, start, { end, media = true, root = id, title = 'Example stream' } = {}) {
    await db.run(`INSERT INTO streams
        (id,user_id,managed_stream_id,title,protocol,started_at,created_at,is_live,media_seen_at,ended_at,broadcast_id,end_reason,deliberate_end)
        OVERRIDING SYSTEM VALUE VALUES (?,?,?,?,'rtmp',?,?,?,?,?,?,?,0)`,
    [id, user, slot, title, sql(start), sql(start), end == null ? 1 : 0, media ? sql(start) : null,
        end == null ? null : iso(end), root, end == null ? null : 'ingest_ended']);
    return db.getViewerMilestoneStream(id);
}

async function stop(id, seconds, read = db.getViewerMilestoneStream) {
    await db.endStream(id, 'streamer');
    await db.run('UPDATE streams SET ended_at = ? WHERE id = ?', [iso(seconds), id]);
    return read(id);
}

function holdReads() {
    // Query the real migrated database first; only response delivery is delayed, so these
    // are precisely the stale published rows normally captured before an End or reset.
    const real = db.getViewerMilestoneStream;
    const held = new Map();
    db.getViewerMilestoneStream = async id => {
        const snapshot = await real(id);
        const wait = held.get(id);
        if (!wait) return snapshot;
        wait.read(snapshot);
        return wait.release.then(() => snapshot);
    };
    return {
        hold(id) {
            let read, release;
            const snapshot = new Promise(resolve => { read = resolve; });
            const wait = new Promise(resolve => { release = resolve; });
            held.set(id, { read, release: wait });
            return { snapshot, allowNewReads() { held.delete(id); }, release() { held.delete(id); release(); } };
        },
        current: real,
        restore() {
            db.getViewerMilestoneStream = real;
        },
    };
}

(async () => {
    await db.initDb();
    await db.run("INSERT INTO users (id,username,display_name,role) OVERRIDING SYSTEM VALUE VALUES (7160,'publication-fixture','Fixture','streamer')");
    await db.run(`INSERT INTO managed_streams (id,user_id,slug,stream_key,ingest_authority) OVERRIDING SYSTEM VALUE VALUES
        (7161,7160,'camera','fixture-camera','live'), (7162,7160,'encoder','fixture-encoder','live'),
        (7163,7160,'screen','fixture-screen','live'), (7164,7160,'cancel','fixture-cancel','live'),
        (7165,7160,'same','fixture-same','live'), (7166,7160,'adjacent','fixture-adjacent','live'),
        (7167,7160,'relay','fixture-relay','openre'), (7168,7160,'unseen','fixture-unseen','live')`);
    const auth = require('../server/auth/auth');
    auth.requireAuth = async (req, _res, next) => { req.user = await db.getUserById(user); next(); };
    require('../server/indexnow-notify').pingStreamStarted = () => {};
    require('../server/integrations/robotstreamer-service').startForStream = async () => {};
    require('../server/integrations/chat-relay-service').startForStream = async () => {};
    require('../server/integrations/ai-chatbot-service').startForStream = () => {};
    // The public notification predates the milestone feature; do not send it from this fixture.
    require('../server/streaming/live-events').announceGoLive = () => {};
    // Actual JSMPEG payload/relay behavior is covered in stream-first-media.test. Here
    // only the mounted Go Live and real stamp matter; don't bind shared ingest ports.
    require('../server/streaming/jsmpeg-relay').createChannel = () => ({ url: 'http://127.0.0.1:9/fixture' });
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const start = async (slot, protocol) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/streams`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ managed_stream_id: slot, protocol, title: 'Browser or encoder' }),
        });
        const body = await response.json();
        assert.equal(response.status, 201, JSON.stringify(body));
        assert.equal(body.stream.is_live, 1);
        return Number(body.stream.id);
    };
    const failures = [];
    const run = async (name, body) => {
        try { await body(); console.log('milestone publication: ' + name + ' passed'); }
        catch (error) { failures.push(error); console.error(name, error); }
    };
    try {
        await run('mounted native Go Live waits for actual payload and pre-media speech stays out', async () => {
            for (const [slot, protocol] of [[7161, 'webrtc'], [7162, 'rtmp'], [7163, 'jsmpeg']]) {
                const id = await start(slot, protocol), m = tracker();
                assert.equal((await db.getViewerMilestoneStream(id)).published, false, protocol + ' Go Live has no media');
                const tick = Date.now();
                assert.equal(await m.observeStream(id, { at: tick }), null);
                assert.equal(m.speech(id, tick), null);
                assert.equal(m.snapshot(id), null);
                assert.equal(await firstMedia.note(id), true);
                const projection = await db.getViewerMilestoneStream(id);
                const mediaAt = Date.parse(projection.capture_started_at.replace(' ', 'T') + 'Z');
                assert.ok(Number.isFinite(mediaAt));
                assert.equal(projection.published, true);
                live(await m.observeStream(id, { at: mediaAt + 1000 }), id);
                m.speech(id, mediaAt - 1);
                assert.equal(m.snapshot(id).lastSpeechAt, null);
                m.speech(id, mediaAt);
                assert.equal(m.speech(id, mediaAt + 9000)?.text, 'speaking again after 9s of silence');
                assert.equal(await m.observeStream(id, { at: mediaAt + 10000 }), null);
            }
        });
        await run('cancelled starts neither cue nor replace, and are not broadcast roots', async () => {
            const m = tracker(), cancelled = await start(7164, 'webrtc');
            await stop(cancelled, 10);
            assert.equal(await m.observeStream(cancelled, { at: at(11) }), null);
            assert.equal(m.snapshot(cancelled), null);
            assert.equal(m.size(), 0);

            const prior = await row(7170, 7165, 20);
            live(m.observe(prior, { at: at(21) }), 7170);
            await row(7171, 7165, 22, { media: false });
            assert.equal((await db.getViewerMilestoneStream(7170)).current_capture, true, 'waiting replacement is not current');
            await db.endStream(7171, 'ingest_ended');
            await db.run('UPDATE streams SET ended_at = ? WHERE id = ?', [iso(25), 7171]);
            assert.equal(await m.observeStream(7171, { at: at(26) }), null);
            assert.equal(m.snapshot(7170).live, true, 'cancelled replacement cannot retire an actual capture');
            await stop(7170, 28);
            await row(7172, 7165, 30, { root: 7171 }); // original site announcement can have recorded the cancelled id
            assert.equal((await db.getViewerMilestoneStream(7172)).broadcast_id, 7172,
                'an unproved native root cannot define a milestone broadcast');
            live(await m.observeStream(7172, { at: at(31) }), 7172);
        });
        await run('confirmed mirror runs without native stamp, with its actual clock', async () => {
            const mirror = require('../server/openre/mirror');
            require('../server/openre/openre-client').enabled = () => true;
            const id = 'ses_01J0000000000000000000000E';
            const result = await db.tx(() => mirror.apply({
                source: 'openre', event_type: 'openre.session.started', subject: { id, revision: 1 },
                payload: { session_id: id, mirror_to_live: true, protocol: 'webrtc', started_at: '2027-01-01T01:00:00+01:00',
                    external_refs: [{ service: 'live', type: 'managed_stream', id: '7167' }] },
            }));
            assert.equal(result.outcome, 'created');
            const { stream_id: stream } = await db.get('SELECT stream_id FROM openre_sessions WHERE session_id = ?', [id]);
            const proof = await db.getViewerMilestoneStream(stream), m = tracker();
            assert.equal((await db.getStreamById(stream)).media_seen_at, null);
            assert.equal(proof.capture_started_at, iso(60));
            live(await m.observeStream(stream, { at: at(61) }), stream);
            m.speech(stream, at(60) - 1);
            assert.equal(m.snapshot(stream).lastSpeechAt, null);
            m.speech(stream, at(60));
            assert.equal(m.speech(stream, at(69))?.text, 'speaking again after 9s of silence');
        });
        await run('End before first delivery cannot be undone, with or without a known slot', async () => {
            const read = holdReads();
            try {
                const m = tracker(), known = await row(7180, 7168, 100), other = await row(7181, 7166, 100);
                live(m.observe(known, { at: at(101) }), 7180);
                live(m.observe(other, { at: at(101) }), 7181);
                for (const [id, slot, root] of [[7182, 7168, 7182], [7183, null, 7183], [7184, 7168, 7182]]) {
                    const startAt = 110 + (id - 7182) * 20;
                    const captured = await row(id, slot, startAt, { root });
                    const wait = read.hold(id);
                    const stale = m.observeStream(id, { at: at(startAt + 4) });
                    assert.equal((await wait.snapshot).current_capture, true);
                    const ended = await stop(id, startAt + 2, read.current);
                    if (slot == null) {
                        assert.equal(m.observe(ended, { at: at(startAt + 3) }), null);
                    } else {
                        wait.allowNewReads();
                        assert.equal(await m.observeStream(id, { at: at(startAt + 3) }), null);
                    }
                    wait.release();
                    assert.equal(await stale, null, 'an End suppresses the old first live result even if its read was stamped later');
                    assert.equal(m.observe(captured, { at: at(startAt + 6) }), null, 'an older direct live result is also ignored');
                    assert.equal(m.snapshot(id)?.live ?? false, false);
                    m.speech(id, at(startAt + 20));
                    assert.equal(m.snapshot(id)?.lastSpeechAt ?? null, null);
                }
                assert.equal(m.snapshot(7180)?.live ?? false, false, 'an ended real replacement retires the old capture');
                assert.equal(m.snapshot(7181).live, true, 'a different slot is untouched');
                await row(7185, 7168, 185);
                live(await m.observeStream(7185, { at: at(186) }), 7185);
            } finally { read.restore(); }
        });

        { // Forget preserves only terminal proof from queued End reads.
            const real = db.getViewerMilestoneStream;
            const deferred = () => {
                let release;
                const wait = new Promise(resolve => { release = resolve; });
                return { wait, release };
            };
            const adjacentSlot = 7229;
            await db.run(`INSERT INTO managed_streams (id,user_id,slug,stream_key,ingest_authority)
                OVERRIDING SYSTEM VALUE VALUES (?,?,'race-adjacent','fixture-race-adjacent','live')`, [adjacentSlot, user]);
            for (const kind of ['current', 'reconnected successor', 'new broadcast', 'cancelled successor']) {
                for (const endFirst of [true, false]) {
                    const label = kind + (endFirst ? ', End delivered first' : ', live delivered first');
                    await run('queued End after Forget: ' + label, async () => {
                        const index = ['current', 'reconnected successor', 'new broadcast', 'cancelled successor'].indexOf(kind) * 2 + Number(!endFirst);
                        const part = 7310 + index * 3, slot = 7220 + index, successor = part + 1;
                        const endPart = kind === 'current' ? part : successor;
                        const proof = deferred(), captured = deferred(), releaseLive = deferred();
                        const m = tracker();
                        try {
                            await db.run(`INSERT INTO managed_streams (id,user_id,slug,stream_key,ingest_authority)
                                OVERRIDING SYSTEM VALUE VALUES (?,?,?,?,'live')`, [slot, user, 'race-' + slot, 'fixture-race-' + slot]);
                            const oldRow = await row(part, slot, 300);
                            const adjacent = await row(part + 2, adjacentSlot, 300 + index);
                            live(await m.observeStream(part, { at: at(301) }), part);
                            live(await m.observeStream(adjacent.id, { at: at(301) }), adjacent.id);
                            const otherState = m.snapshot(adjacent.id);

                            // Start the End read before Forget, but hold its query while a fresh-token poll captures
                            // the still-live database projection after Forget. Control only response ordering.
                            db.getViewerMilestoneStream = async id => {
                                assert.equal(id, endPart);
                                await proof.wait;
                                return real(id);
                            };
                            const end = m.observeStream(endPart, { at: at(302) });
                            m.forget(part);
                            assert.equal(m.snapshot(part), null, label);
                            db.getViewerMilestoneStream = async id => {
                                const snapshot = real(id);
                                captured.release(snapshot);
                                await releaseLive.wait;
                                return snapshot;
                            };
                            const refreshing = m.observeStream(part, { at: at(304) });
                            assert.deepEqual(await captured.wait, oldRow, label);
                            db.getViewerMilestoneStream = real;
                            if (kind === 'reconnected successor' || kind === 'new broadcast') {
                                await stop(part, 305, real);
                            }
                            if (endPart !== part) {
                                await row(endPart, slot, 306, { media: kind !== 'cancelled successor',
                                    root: kind === 'reconnected successor' ? part : endPart });
                            }
                            await db.run('UPDATE streams SET title = ? WHERE id = ?', ['Old End payload', endPart]);
                            const ended = await stop(endPart, 309, real);
                            assert.equal(ended.published, kind !== 'cancelled successor', label);
                            assert.equal(ended.ended_at, iso(309), label);

                            if (endFirst) {
                                proof.release();
                                assert.equal(await end, null, label);
                            }
                            releaseLive.release();
                            const refreshEvent = await refreshing;
                            if (kind === 'cancelled successor' || !endFirst) live(refreshEvent, part);
                            else assert.equal(refreshEvent, null, label + ': old live read must stay fenced');
                            if (!endFirst) {
                                proof.release();
                                assert.equal(await end, null, label);
                            }
                            assert.equal(m.snapshot(part)?.live ?? false, kind === 'cancelled successor', label);
                            assert.notEqual(m.snapshot(endPart)?.title, 'Old End payload', label + ': Forget discards the old payload');
                            assert.deepEqual(m.snapshot(adjacent.id), otherState, label + ': adjacent slot unchanged');

                            // A real newer publication is still allowed and then an old part's End cannot close it.
                            if (kind === 'cancelled successor') await stop(part, 311, real);
                            const newer = await row(7400 + index, slot, 313);
                            live(await m.observeStream(newer.id, { at: at(314) }), newer.id);
                            assert.equal(await m.observeStream(endPart, { at: at(315) }), null, label);
                            assert.equal(m.snapshot(newer.id).live, true, label);
                        } finally {
                            db.getViewerMilestoneStream = real;
                            proof.release();
                            releaseLive.release();
                        }
                    });
                }
            }
        }

        await run('clear and forget invalidate outstanding reads without touching other slots', async () => {
            const read = holdReads();
            try {
                const a = await row(7190, 7168, 200), b = await row(7191, 7166, 200), m = tracker();
                for (const reset of ['clear', 'forget']) {
                    const left = read.hold(a.id), right = read.hold(b.id);
                    const first = m.observeStream(a.id, { at: at(202) });
                    const second = m.observeStream(a.id, { at: at(203) });
                    const other = m.observeStream(b.id, { at: at(203) });
                    await Promise.all([left.snapshot, right.snapshot]);
                    if (reset === 'forget') m.forget(a.id);
                    else m.clear();
                    left.release(); right.release();
                    assert.equal(await first, null, reset + ' invalidates a cold read');
                    assert.equal(await second, null, reset + ' invalidates overlapping reads');
                    assert.equal(m.snapshot(a.id), null);
                    if (reset === 'forget') live(await other, b.id);
                    else assert.equal(await other, null);
                }
                live(await m.observeStream(a.id, { at: at(205) }), a.id);
                const next = await row(7192, 7168, 206, { root: a.id, title: 'Pending replacement' });
                const delayed = read.hold(next.id);
                const pending = m.observeStream(next.id, { at: at(207) });
                assert.equal((await delayed.snapshot).broadcast_id, a.id);
                m.forget(a.id);
                delayed.release();
                assert.equal(await pending, null, 'forget current also fences an unseen same-broadcast successor already in flight');
                assert.equal(m.snapshot(a.id), null);
                assert.equal(m.snapshot(next.id), null);
                assert.equal(m.snapshot(b.id).live, true);
                live(await m.observeStream(next.id, { at: at(208) }), next.id);
            } finally { read.restore(); }
        });
    } finally { await new Promise(resolve => server.close(resolve)); }
    if (failures.length) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
