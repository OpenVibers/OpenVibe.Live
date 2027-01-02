'use strict';

// The stream that never drops, for OBS (LIVE_OPENRE_HOLD; server/openre/live-feed.js release, rtmp-server.js goodbye).
// Live's real RTMP server (node-media-server on free ports) and a real RTMP publisher (node-media-server's own client,
// standing in for OBS): an encoder killed without a goodbye is a loss, and its OpenRestream session is not ended, so
// the places keep it on the "Back in a moment" card; one that says goodbye (deleteStream, or FCUnpublish alone) ends
// it. Back within Live's grace it goes on under the same Live stream; back after it, under a new Live stream, in the
// same session. End pressed while OBS is away, End now, Stop on a place and another kind end a held session at once;
// one nobody comes back to ends there by itself. OpenRestream is a stand-in that holds a session until it is ended.

const assert = require('assert');
const http = require('http');
const net = require('net');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.LIVE_OPENRE_HOLD = 'on';
delete process.env.LIVE_RESTREAM_BY;
const logs = [];
console.log = (...a) => logs.push(a.join(' '));
console.warn = (...a) => logs.push(a.join(' '));

const free = (port) => new Promise((resolve) => {
    const s = net.createServer().once('error', () => resolve(false)).listen(port, '0.0.0.0', () => s.close(() => resolve(true)));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 20000) {
    for (const until = Date.now() + ms; ;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
        await sleep(20);
    }
}

let server;
(async () => {
    // RTMP on a free port, its HTTP-FLV on port + 8000 (config.js reads RTMP_PORT).
    let port = 0;
    for (let i = 0; i < 50 && !port; i++) {
        const p = 20000 + Math.floor(Math.random() * 20000);
        if (await free(p) && await free(p + 8000)) port = p;
    }
    assert.ok(port, 'two free ports');
    process.env.RTMP_PORT = String(port);

    const db = require('../server/db/database');
    const auth = require('../server/auth/auth');
    auth.requireAuth = async (req, res, next) => {
        req.user = await db.getUserById(Number(req.headers['x-test-user'] || 0));
        return req.user ? next() : res.status(401).json({ error: 'Authentication required' });
    };
    await db.initDb();
    const recorder = require('../server/streaming/recorder');
    Object.assign(recorder, { startRecording: async () => {}, stopRecording() {}, stopAll() {}, finalizeStream: async () => {} });
    require('../server/media-client').listVods = async () => ({ vods: [] });
    require('../server/streaming/calls-authority').removeStreamChannel = async () => {};
    require('../server/streaming/announce-gate').shouldAnnounceGoLive = async () => false;
    require('../server/openre/authority').refusesLiveIngest = async () => false;

    const fake = require('./helpers/openre-destinations-fake');
    const client = require('../server/openre/openre-client');
    const feed = require('../server/openre/live-feed');
    const manager = require('../server/streaming/restream-manager');
    const rtmp = require('../server/streaming/rtmp-server');
    const { createResumeGrace } = require('../server/streaming/resume-grace');
    const ore = fake.install();
    const { userId, slotId } = await fake.person();
    await ore.move(slotId);
    process.env.LIVE_RESTREAM_BY = 'person';
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
    feed.settings.sfu = { planeCan: () => false };   // the studio's stream: no plane here (nothing is announced for it)

    // OpenRestream: one session per slot until it is ended; the same kind announced again goes on in it (200 for the
    // same Live stream, 201 resumed under a new one), as its OPENRE_HOLD does.
    const sessions = [], ended = [];
    let n = 0;
    client.announceFeed = async (body) => {
        const kind = body.source ? body.source.kind : 'rtp';
        const open = sessions.find((s) => s.slot === body.live_slot_id && s.state !== 'ended');
        if (open && open.kind === kind) {
            if (open.live === body.live_stream_id) return { status: 200, feed: { session_id: open.id, source: kind } };
            open.live = body.live_stream_id;
            return { status: 201, feed: { session_id: open.id, source: kind, live_stream_id: body.live_stream_id, resumed: true } };
        }
        if (open) open.state = 'ended';
        const s = { id: `ses_${++n}`, slot: body.live_slot_id, live: body.live_stream_id, kind, state: 'live' };
        sessions.push(s);
        return { status: 201, feed: { session_id: s.id, source: kind } };
    };
    client.endSession = async (id, { reason }) => { ended.push([id, reason]); const s = sessions.find((x) => x.id === id); if (s) s.state = 'ended'; };
    let lostAtOnce = null;   // one read of the session says OBS was lost at this time
    client.getSession = async (id) => {
        const s = sessions.find((x) => x.id === id);
        const at = lostAtOnce || new Date().toISOString();
        lostAtOnce = null;
        return s ? { id: s.id, state: s.state, media_info: { source_lost_at: at } } : null;
    };
    // A gate holds the next answer of a call (computed already, not yet landed) until the test opens it.
    const gated = () => { let open; const g = { waiting: false, p: null }; g.p = new Promise((r) => { open = r; }); g.open = open; return g; };
    const gatedCall = (name, pick) => {
        const real = client[name];
        client[name] = async (...a) => { const r = await real(...a); const g = pick(); if (g) { g.waiting = true; await g.p; } return r; };
    };
    let announceGate = null, readGate = null;
    gatedCall('announceFeed', () => { const g = announceGate; announceGate = null; return g; });
    gatedCall('getSession', () => { const g = readGate; readGate = null; return g; });
    let holdMinutes = 5;
    const slotDef = client.streamForSlot;
    client.streamForSlot = async (id) => { const d = await slotDef(id); return d && { ...d, hold: { minutes: holdMinutes } }; };

    // Live's RTMP server, wired as server/index.js wires it. Its grace (90 s) runs on a hand-run clock: it is over when
    // the test says (graceOver), so a slow machine never turns "back within the grace" into "back after it".
    const graceTimers = new Map();
    let t = 0;
    rtmp.resumeGrace = createResumeGrace({ graceMs: 90000, onExpire: (info) => rtmp._onResumeExpired(info),
        setTimer: (fn) => { graceTimers.set(++t, fn); return t; }, clearTimer: (id) => graceTimers.delete(id) });
    rtmp.start();
    let lastStart = Promise.resolve();   // the latest publish's start, to await its late answer
    rtmp.on('publish', ({ streamId, userId: uid, streamKey }) => { lastStart = manager.autoStartForStream(streamId, uid, { protocol: 'rtmp', streamKey }).catch(() => {}); });
    rtmp.on('unpublish', ({ streamId, lost }) => manager.stopAllForStream(streamId, { lost }));
    await waitFor(() => rtmp.hasIngestListener(), 'the RTMP listener');

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    app.use('/api/streams', require('../server/streaming/routes'));
    server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const api = async (method, path, body) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
            method, headers: { 'content-type': 'application/json', 'x-test-user': String(userId) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const holdLine = async () => (await api('GET', `/restream/hold?managed_stream_id=${slotId}`)).body;

    // OBS: a real RTMP publisher on the slot's key.
    const NodeRtmpClient = require('node-media-server/src/node_rtmp_client');
    const KEY = 'slotkey901';
    async function obs() {
        const c = new NodeRtmpClient(`rtmp://127.0.0.1:${port}/live/${KEY}`);
        c.on('error', () => {});
        c.startPush();
        const info = await waitFor(() => rtmp.activeStreams.get(KEY), 'OBS publishing');
        await waitFor(() => feed.sessionOf(info.streamId), 'the feed there');
        return { c, streamId: info.streamId, session: feed.sessionOf(info.streamId) };
    }
    // OBS stopping: it says goodbye (FCUnpublish, and deleteStream unless `fcOnly`), then shuts its sending side, so the
    // goodbye goes out before the close. The library's stop() destroys the socket right after writing it: with Live's
    // last answers still unread there that close is a reset, and on a loaded machine the reset came before the goodbye
    // was read (main at 7e2e9ee8): a goodbye read as a loss. Live then closes the connection, as after OBS's goodbye.
    const bye = async (c, { fcOnly = false } = {}) => {
        c.rtmpSendFCUnpublish();
        if (!fcOnly) c.rtmpSendDeleteStream();
        c.socket.end();
        await waitFor(() => c.socket.destroyed, 'Live to close the connection after the goodbye');
    };
    const kill = async (c) => {   // the process killed, the cable pulled: the socket goes with nothing said
        c.socket.destroy();
        await waitFor(() => !rtmp.activeStreams.has(KEY), 'Live to see the publisher gone');
        await sleep(30);
    };
    const isLive = async (id) => Number((await db.getStreamById(id)).is_live) === 1;
    const graceOver = async (id) => {
        for (const [k, fn] of [...graceTimers]) { graceTimers.delete(k); fn(); }
        await waitFor(async () => !await isLive(id), 'Live\'s stream to end after its grace');
    };

    // ── Killed without a goodbye: the session is held there, not ended ─────────────────
    const a = await obs();
    assert.strictEqual(a.session, 'ses_1');
    await kill(a.c);
    assert.deepStrictEqual(ended, [], 'a lost connection is not an end: OpenRestream is not asked to end it');
    assert.strictEqual((feed.heldOf(userId, slotId) || {}).sessionId, 'ses_1', 'held');
    assert.strictEqual(await isLive(a.streamId), true, 'Live\'s own stream waits for a reconnect, as before');
    const line = await holdLine();
    assert.deepStrictEqual([line.held, line.minutes_left], [true, 5], 'the Restream tab has its line, the person\'s minutes');
    const byDef = client.streamForSlot;
    client.streamForSlot = async () => { throw Object.assign(new Error('unreachable'), { status: 0 }); };
    const unread = await holdLine();
    client.streamForSlot = byDef;
    assert.deepStrictEqual([unread.held, unread.minutes_left], [true, null], 'minutes unread there: still held, no number made up');
    const other = await fetch(`http://127.0.0.1:${server.address().port}/api/restream/hold?managed_stream_id=${slotId}`, { headers: { 'x-test-user': '1' } });
    assert.strictEqual(other.status === 401 || !(await other.json()).held, true, 'nobody else sees it');
    // Lost five minutes and a moment ago, with the person's five: the card is over there, no "1 more minute".
    lostAtOnce = new Date(Date.now() - 5 * 60000 - 1).toISOString();
    assert.strictEqual((await holdLine()).held, false, 'minutes over: no line');
    console.info('  ✓ OBS killed without a goodbye: the session is held there, not ended; the tab says for how long');

    // ── Back within Live's grace (20 s in the owner's test): the same Live stream, the same session ─────
    // resume-during-read: OBS comes back while the tab's read of OpenRestream is on its way: that read says not held.
    readGate = gated();
    const rg = readGate;
    const reading = holdLine();
    await waitFor(() => rg.waiting, 'the tab\'s read at OpenRestream');
    const b = await obs();
    rg.open();
    assert.strictEqual((await reading).held, false, 'back during the read: no stale held line');
    assert.deepStrictEqual([b.streamId, b.session, ended], [a.streamId, 'ses_1', []], 'the same stream goes on everywhere');
    assert.strictEqual(feed.heldOf(userId, slotId), null, 'no longer held');
    assert.strictEqual((await holdLine()).held, false);
    const late = await api('POST', '/restream/hold/end', { managed_stream_id: slotId });
    assert.deepStrictEqual([late.status, late.body.ended, ended], [200, false, []], 'End now from a stale line ends nothing and says so');
    console.info('  ✓ back within the grace: the same Live stream and the same session there; a read or End now from before says not held');

    // ── Back after Live's grace: a new Live stream, the same session there ─────────────
    await kill(b.c);
    await graceOver(b.streamId);
    assert.strictEqual((await db.getStreamById(b.streamId)).end_reason, 'ingest_ended', 'Live\'s own stream ends as it does today');
    assert.deepStrictEqual(ended, [], 'and the session there is still held');
    const c = await obs();
    assert.notStrictEqual(c.streamId, b.streamId, 'a new Live stream');
    assert.deepStrictEqual([c.session, ended, feed.heldOf(userId, slotId)], ['ses_1', [], null], 'goes on in the held session');
    console.info('  ✓ back after the grace: a new Live stream goes on in the same session there');

    // ── A goodbye is an end ───────────────────────────────────────────────────────────
    await bye(c.c);   // FCUnpublish and deleteStream, then the socket closes
    await waitFor(() => ended.length, 'the end there');
    assert.deepStrictEqual([ended, feed.heldOf(userId, slotId)], [[['ses_1', 'stream_ended']], null]);
    // FCUnpublish alone before the socket closes (the library does nothing with it) is a goodbye too.
    await graceOver(c.streamId);
    const d = await obs();
    assert.strictEqual(d.session, 'ses_2', 'a new session after an end');
    await bye(d.c, { fcOnly: true });
    await waitFor(() => ended.length === 2, 'the end there');
    assert.deepStrictEqual(ended[1], ['ses_2', 'stream_ended']);
    console.info('  ✓ an encoder that says goodbye (deleteStream, or FCUnpublish alone) ends the session there');

    // ── End pressed while OBS is away ─────────────────────────────────────────────────
    await graceOver(d.streamId);
    const e = await obs();
    await kill(e.c);
    assert.ok(feed.heldOf(userId, slotId));
    const del = await api('DELETE', `/streams/${e.streamId}`);
    assert.strictEqual(del.status, 200, JSON.stringify(del.body));
    assert.deepStrictEqual([ended[2], feed.heldOf(userId, slotId)], [[e.session, 'stream_ended'], null], 'End is an end there too');
    console.info('  ✓ End pressed while OBS is away ends the held session at once');

    // ── End now in the tab; Stop on a place; the studio (another kind) ──────────────────
    const f = await obs();
    await kill(f.c);
    // end-retry: OpenRestream not reached: an error, and the hold stays for the next press.
    const endReal = client.endSession;
    client.endSession = async () => { client.endSession = endReal; throw Object.assign(new Error('unavailable'), { status: 503 }); };
    const refusedEnd = await api('POST', '/restream/hold/end', { managed_stream_id: slotId });
    assert.deepStrictEqual([refusedEnd.status, ended.length, (feed.heldOf(userId, slotId) || {}).sessionId], [502, 3, f.session], 'not ended there: 502, still held');
    assert.strictEqual((await holdLine()).held, true, 'the line stays, End now can be pressed again');
    const now = await api('POST', '/restream/hold/end', { managed_stream_id: slotId });
    assert.deepStrictEqual([now.status, now.body.ended, ended[3], ended.length], [200, true, [f.session, 'stream_ended'], 4], 'the retry ends it, once');
    assert.strictEqual((await holdLine()).held, false);
    const g = await obs();
    await kill(g.c);
    const store = await require('../server/openre/destinations').forUser(userId);
    const place = (await store.forSlot(userId, slotId)).find((r) => r.enabled);
    const stop = await api('POST', `/restream/destinations/${place.id}/stop`);
    assert.strictEqual(stop.status, 200, JSON.stringify(stop.body));
    assert.deepStrictEqual(ended[4], [g.session, 'stream_ended'], 'Stop on a place lets the places go now');
    const h = await obs();
    await kill(h.c);
    await graceOver(h.streamId);   // the session there is still held
    const studio = Number((await db.getDb().prepare("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at) VALUES (?, ?, 'Studio', 'webrtc', 1, now()) RETURNING id").get(userId, slotId)).id);
    await feed.start(studio);
    assert.deepStrictEqual([ended[5], feed.heldOf(userId, slotId)], [[h.session, 'source_changed'], null], 'live with another kind: the held one ends');
    await db.endStream(studio, 'streamer');
    console.info('  ✓ End now, Stop on a place and going live in the studio end a held session at once');

    // ── Not back: OpenRestream ends it after the person's minutes, by itself ───────────
    const i = await obs();
    await kill(i.c);
    sessions.find((s) => s.id === i.session).state = 'ended';   // the minutes ran out there
    assert.strictEqual((await holdLine()).held, false, 'the line goes');
    assert.strictEqual(ended.length, 6, 'Live asked nothing');
    assert.strictEqual(feed.heldOf(userId, slotId), null, 'and forgets it');
    console.info('  ✓ not back: it ends there by itself and the line goes');

    // ── second-loss: OBS back within the grace and lost again before OpenRestream's answer lands ──────
    const k = await obs();
    await kill(k.c);
    const n0 = ended.length;
    const backAndLost = async (leave) => {
        announceGate = gated();
        const g = announceGate;
        const c2 = new NodeRtmpClient(`rtmp://127.0.0.1:${port}/live/${KEY}`);
        c2.on('error', () => {});
        c2.startPush();
        await waitFor(() => g.waiting, 'the come-back\'s announce on its way');
        await leave(c2);
        g.open();
        await lastStart;
    };
    await backAndLost((c2) => kill(c2));
    assert.deepStrictEqual([ended.length, (feed.heldOf(userId, slotId) || {}).sessionId, feed.sessionOf(k.streamId)], [n0, k.session, null],
        'lost again before the answer: still held, nothing ended, then or when the answer lands');
    const k2 = await obs();   // the answer first: fed, then a loss holds it
    assert.deepStrictEqual([k2.streamId, k2.session, feed.heldOf(userId, slotId)], [k.streamId, k.session, null]);
    await kill(k2.c);
    assert.deepStrictEqual([ended.length, (feed.heldOf(userId, slotId) || {}).sessionId], [n0, k.session], 'answer first, then lost: held');
    await backAndLost(async (c2) => { await bye(c2); await waitFor(() => ended.length > n0, 'the end there'); });
    assert.deepStrictEqual([ended.slice(n0), feed.heldOf(userId, slotId)], [[[k.session, 'stream_ended']], null], 'a goodbye before the answer ends it, once');
    await graceOver(k.streamId);
    console.info('  ✓ lost again before the come-back\'s answer: still held, nothing ended; a goodbye then ends it once');

    // ── end-vs-comeback: End now still on its way to a slow OpenRestream when OBS comes back ──────
    // OpenRestream answers the come-back first (the held session, resumed) and then gets the end: the come-back must not
    // be left fed to the session that end takes down; it is announced again, into a new session.
    const m = await obs();
    await kill(m.c);
    assert.strictEqual((feed.heldOf(userId, slotId) || {}).sessionId, m.session);
    const endReal2 = client.endSession;
    const endGate = gated();
    let endCalls = 0;
    client.endSession = async (...a) => { endCalls++; endGate.waiting = true; await endGate.p; return endReal2(...a); };
    const announceReal = client.announceFeed;
    let announces = 0;
    client.announceFeed = async (...a) => { const r = await announceReal(...a); announces++; return r; };
    const pressing = api('POST', '/restream/hold/end', { managed_stream_id: slotId });
    await waitFor(() => endGate.waiting, 'End now on its way there');
    const pressingAgain = api('POST', '/restream/hold/end', { managed_stream_id: slotId });   // pressed twice
    const back = new NodeRtmpClient(`rtmp://127.0.0.1:${port}/live/${KEY}`);
    back.on('error', () => {});
    back.startPush();
    await waitFor(() => rtmp.activeStreams.get(KEY), 'OBS back');
    const comeBack = lastStart;
    await waitFor(() => announces > 0, 'the come-back answered there');
    endGate.open();
    const [pressed, pressed2] = [await pressing, await pressingAgain];
    await comeBack;
    client.endSession = endReal2;
    client.announceFeed = announceReal;
    assert.deepStrictEqual([pressed.status, pressed.body.ended, pressed2.status], [200, true, 200], 'End now ended it');
    const fedTo = feed.sessionOf(m.streamId);
    assert.ok(fedTo && fedTo !== m.session, `the come-back is not fed to the session End now ended (fed to ${fedTo})`);
    assert.strictEqual(sessions.find((s) => s.id === fedTo).state, 'live', 'it goes on in a live session there');
    assert.strictEqual(feed.heldOf(userId, slotId), null);
    assert.strictEqual(endCalls, 1, 'pressed twice while the first was on its way: one end sent');
    await bye(back);
    await waitFor(() => ended.some(([id]) => id === fedTo), 'the goodbye ends it');
    await graceOver(m.streamId);
    console.info('  ✓ End now on its way when OBS comes back: the come-back goes on in a new session, not the ended one');

    // ── after-grace-second-loss: back after the grace (a new Live stream), lost again before the answer lands ──────
    // The held session is the slot's: an End of the new stream ends it, before the answer and after it, once.
    const backAfterGrace = async (leave) => {
        const x = await obs();
        await kill(x.c);
        await graceOver(x.streamId);
        assert.strictEqual((feed.heldOf(userId, slotId) || {}).sessionId, x.session, 'held over the grace');
        announceGate = gated();
        const g = announceGate;
        const c2 = new NodeRtmpClient(`rtmp://127.0.0.1:${port}/live/${KEY}`);
        c2.on('error', () => {});
        c2.startPush();
        const info = await waitFor(() => rtmp.activeStreams.get(KEY), 'OBS back under a new stream');
        await waitFor(() => g.waiting, 'the come-back\'s announce on its way');
        assert.notStrictEqual(info.streamId, x.streamId, 'a new Live stream');
        await kill(c2);
        const from = ended.length;
        await leave(info.streamId, async () => { g.open(); await lastStart; }, from, x);
        assert.deepStrictEqual([ended.slice(from).map(([id]) => id), feed.heldOf(userId, slotId)], [[x.session], null], 'one end there, nothing held');
        await graceOver(info.streamId);
    };
    await backAfterGrace(async (id, land, from, x) => {
        await land();
        const h = feed.heldOf(userId, slotId) || {};
        assert.deepStrictEqual([h.sessionId, h.streamId, ended.length], [x.session, id, from], 'still held, now under the stream that came back');
        assert.strictEqual((await api('DELETE', `/streams/${id}`)).status, 200);
    });
    await backAfterGrace(async (id, land) => {   // End before the answer: the late answer holds nothing again
        assert.strictEqual((await api('DELETE', `/streams/${id}`)).status, 200);
        await land();
    });
    console.info('  ✓ lost again under a new stream: still held, and an End of that stream ends it once, before the answer or after');

    // ── end-during-resume: End now while the answer of a come-back that was lost again is still out ──────
    const q = await obs();
    await kill(q.c);
    const n2 = ended.length;
    await backAndLost(async (c2) => {
        await kill(c2);
        assert.strictEqual((await api('POST', '/restream/hold/end', { managed_stream_id: slotId })).body.ended, true);
    });
    assert.deepStrictEqual([ended.slice(n2).map(([id]) => id), feed.heldOf(userId, slotId)], [[q.session], null], 'the late answer does not hold an ended session again');
    assert.strictEqual((await api('POST', '/restream/hold/end', { managed_stream_id: slotId })).body.ended, false, 'pressed again: nothing held');
    assert.strictEqual(ended.length, n2 + 1, 'and nothing ended twice');
    await graceOver(q.streamId);
    // The held one ended before the come-back was announced, so its answer names a new session: End now meant that too.
    const r = await obs();
    await kill(r.c);
    await feed.endHeldFor(userId, slotId);
    const n3 = ended.length;
    await backAndLost(async (c2) => { await kill(c2); await feed.endHeldFor(userId, slotId); });
    assert.deepStrictEqual([ended.length, feed.heldOf(userId, slotId)], [n3 + 1, null], 'a new session answered after End now is ended, not held');
    await graceOver(r.streamId);
    console.info('  ✓ End now while a lost come-back waits for its answer: ended once, never held again');

    // ── A Live restart is a loss; with the switch off a loss ends it, as before ─────────
    const j = await obs();
    const n1 = ended.length;
    rtmp.stop();
    await waitFor(() => feed.heldOf(userId, slotId), 'held over a Live restart');
    assert.strictEqual(ended.length, n1, 'not ended');
    await feed.endHeldFor(userId, slotId);
    delete process.env.LIVE_OPENRE_HOLD;
    feed._feeds.set(j.streamId, { streamId: j.streamId, userId, slotId, subject: fake.SUBJECT, state: 'fed', sessionId: 'ses_x', transports: [], source: { kind: 'flv' } });
    await manager.stopAllForStream(j.streamId, { lost: true });
    await sleep(20);
    assert.deepStrictEqual([ended[ended.length - 1], feed.heldOf(userId, slotId)], [['ses_x', 'stream_ended'], null], 'switch off: ended at once');
    console.info('  ✓ a Live restart holds it; with LIVE_OPENRE_HOLD off a loss ends it as before');

    // server/index.js passes the encoder's goodbye on, and its stale sweep is a loss.
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.ok(/rtmpServer\.on\('unpublish', \(\{ streamId, lost \}\) => \{\s*restreamManager\.stopAllForStream\(streamId, \{ lost \}\)/.test(src));
    assert.ok(/restreamManager\.stopAllForStream\(stream\.id, \{ lost: true \}\)/.test(src));
    assert.ok(!logs.some((l) => l.includes(KEY)), 'the key is never logged');
    console.info('openre-hold-rtmp: OBS lost is held there, a goodbye or an End ends it, a come-back goes on in the same session');
    server.close();
    process.exit(0);
})().catch((err) => { console.error(err); if (process.env.HOLD_TEST_LOGS) console.error(logs.slice(-40).join("\n")); process.exit(1); });
