'use strict';

// OBS through OpenRestream's RTMP door (OpenRestream docs/rtmp-door.md, "The stream's own places"): the door's own
// session feeds the stream's places there, so Live does not announce its copy of the stream as a live feed. Live looks
// for the door's session first (GET /api/v1/sessions, media_info.source 'door') and takes it as the feed's session;
// `409 openre.feed_in_door` is final (no retry, no warning each time). The Restream tab shows that session's places in
// the same words, a Start pressed meanwhile goes out once it is found, Live never ends or holds it, and after a restart
// of Live nothing is announced again. A stream by port 1935 is announced as before, beside it.

const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.LIVE_OPENRE_HOLD = '1';   // the hold on: a door stream is never held all the same
delete process.env.LIVE_RESTREAM_BY;
const logs = [];
console.log = (...a) => logs.push(a.join(' '));
console.warn = (...a) => logs.push(a.join(' '));

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => {
    req.user = await db.getUserById(Number(req.headers['x-test-user'] || 0));
    return req.user ? next() : res.status(401).json({ error: 'Authentication required' });
};
const fake = require('./helpers/openre-destinations-fake');
const feed = require('../server/openre/live-feed');
const destinations = require('../server/openre/destinations');
const linked = require('../server/openre/linked-ingest');
const manager = require('../server/streaming/restream-manager');
const client = require('../server/openre/openre-client');
const rtmp = require('../server/streaming/rtmp-server');
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`)));

let server, orx;
(async () => {
    await db.initDb();

    // ── The door's session, read from a fake OpenRestream over HTTP ───────────────────────
    const seen = [];
    let there = [];
    orx = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        seen.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), subject: req.headers['x-ov-subject'] || null });
        res.setHeader('content-type', 'application/json');
        if (req.method === 'POST' && u.pathname === '/oauth/token') return res.end(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 3600 }));
        if (u.pathname === '/api/v1/streams') return res.end(JSON.stringify({ streams: u.searchParams.get('external_ref') === 'live:managed_stream:7' ? [{ id: 'str_7' }] : [] }));
        if (u.pathname === '/api/v1/sessions') return res.end(JSON.stringify({ sessions: there }));
        res.statusCode = 404;
        res.end('{}');
    });
    process.env.OPENRE_URL = process.env.OV_NETWORK_INTERNAL_URL = await listen(orx);
    client._reset();
    const ses = (id, source, extra = {}) => ({ id, stream_id: 'str_7', state: 'live', rerun: false, media_info: source ? { source } : {}, ...extra });
    there = [ses('ses_feed', 'flv'), ses('ses_rerun', 'door', { rerun: true }), ses('ses_gone', 'door', { state: 'ended' }), ses('ses_door', 'door')];
    assert.strictEqual(await client.doorSession(7, { subject: fake.SUBJECT }), 'ses_door');
    assert.deepStrictEqual(seen.filter((s) => s.path === '/api/v1/sessions').map((s) => [s.method, s.query.stream_id, s.subject]), [['GET', 'str_7', fake.SUBJECT]],
        'the slot\'s stream there, asked in the person\'s name');
    there = [ses('ses_feed', 'flv'), ses('ses_gone', 'door', { state: 'failed' })];
    assert.strictEqual(await client.doorSession(7, { subject: fake.SUBJECT }), null, 'Live\'s own feed, an ended door session: no door session');
    assert.strictEqual(await client.doorSession(8, { subject: fake.SUBJECT }), null, 'no stream there for the slot');
    orx.close();
    process.env.OPENRE_URL = 'http://127.0.0.1:9';
    client._reset();
    console.info('  ✓ the door\'s session: the open one with source door, never a rerun, an ended one or Live\'s own feed');

    const ore = fake.install();
    const { userId, slotId, ids } = await fake.person();
    await ore.move(slotId);
    process.env.LIVE_RESTREAM_BY = 'person';
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
    Object.assign(feed.settings, { retryMs: 20, doorLookMs: 20, doorLooks: 3 });
    const chan = await db.getChannelByUserId(userId);
    const slot2 = Number((await db.createManagedStream({ user_id: userId, channel_id: chan.id, title: 'OBS', slug: 'obs', protocol: 'rtmp', streaming_method: 'obs', stream_key: 'slotkey902' })).lastInsertRowid);

    const announced = [], ended = [], answers = [], looks = [], refreshed = [];
    client.announceFeed = async (body) => {
        announced.push(body);
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return next || { status: 201, feed: { session_id: 'ses_live', source: body.source && body.source.kind } };
    };
    client.endSession = async (id, { reason }) => { ended.push([id, reason]); };
    let door = null;   // the door's session there, as OpenRestream lists it
    client.doorSession = async (slot, { subject }) => { looks.push([Number(slot), subject]); return door; };
    linked.beforeFeed = async (stream) => { refreshed.push(stream.id); };   // fresh keys for the linked places
    const problem = (status, code) => Object.assign(new Error(code), { status, code });
    const byLive = [];
    manager.startRestream = async (streamId, dest) => { byLive.push([streamId, dest.id]); return { status: 'starting', attempt: 1 }; };
    const live = async (slot) => Number((await db.getDb().prepare("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at) VALUES (?, ?, 'On', 'rtmp', 1, now()) RETURNING id").get(userId, slot)).id);
    const refOf = async (id) => (await db.get('SELECT openre_id FROM openre_destination_refs WHERE id = ?', [id])).openre_id;
    const of = (s) => announced.filter((a) => a.live_stream_id === String(s));
    const warned = (s) => logs.filter((l) => l.includes(`feed of stream ${s} failed`));
    const starts = () => ore.calls.filter((c) => c.start).map((c) => c.start);
    const store = await destinations.forUser(userId);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    server = http.createServer(app);
    const base = await listen(server);
    const api = async (method, path) => {
        const r = await fetch(`${base}/api/restream${path}`, { method, headers: { 'x-test-user': String(userId) } });
        return { status: r.status, body: await r.json().catch(() => null) };
    };

    // ── The older way, OBS on port 1935: announced from the HTTP-FLV as before, no door looked for ─────
    const s1 = await live(slot2);
    rtmp.activeStreams.set('obskey12345', { streamId: s1, userId });
    await manager.autoStartForStream(s1, userId, { protocol: 'rtmp', streamKey: 'obskey12345' });
    assert.deepStrictEqual([of(s1).map((a) => a.source.kind), looks, refreshed, feed.sessionOf(s1)], [['flv'], [], [s1], 'ses_live']);
    assert.ok(logs.some((l) => l.includes(`[OpenRe.Stream] stream ${s1} feeds session ses_live`)));
    assert.deepStrictEqual(feed.list().map((f) => [f.stream_id, f.door]), [[s1, false]]);
    console.info('  ✓ by port 1935: announced as before, no door looked for');

    // ── Through the door, first time: the door's session is not open yet; the announce is refused 409, final ─────
    const s2 = await live(slotId);
    rtmp.activeStreams.set('doorkey6789', { streamId: s2, userId, door: { slotId, userId } });
    answers.push(problem(409, 'openre.feed_in_door'));
    await manager.autoStartForStream(s2, userId, { protocol: 'rtmp', streamKey: 'doorkey6789' });
    assert.deepStrictEqual([of(s2).length, feed.stateOf(s2), byLive], [1, 'waiting', []], 'asked once, refused, and Live restreams nothing itself');
    // A Start pressed while Live looks for the door's session goes out once it is found.
    const kick = await store.get(ids.kick);
    assert.deepStrictEqual(await store.start(kick, { id: s2 }), { status: 'starting', attempt: null });
    assert.deepStrictEqual(starts(), []);
    door = 'ses_door';
    await tick(80);
    assert.deepStrictEqual([feed.stateOf(s2), feed.sessionOf(s2), of(s2).length, starts()], ['fed', 'ses_door', 1, [await refOf(ids.kick)]]);
    assert.ok(looks.length >= 3 && looks.every(([slot, subject]) => slot === slotId && subject === fake.SUBJECT), 'the door\'s session of this slot, in the person\'s name');
    assert.deepStrictEqual(warned(s2), [], 'no warning: the refusal is final');
    assert.ok(!logs.some((l) => l.includes(`stream ${s2} feeds session`)), 'Live\'s copy is not announced as a live feed');
    assert.strictEqual(logs.filter((l) => l.includes(`stream ${s2}: OpenRe.Stream feeds its places from the RTMP door`)).length, 1);
    assert.deepStrictEqual(feed.list().find((f) => f.stream_id === s2).door, true);
    // Pressed again, or the stream started again: nothing is announced, and a new worker's move is not Live's.
    await manager.autoStartForStream(s2, userId, { protocol: 'rtmp', streamKey: 'doorkey6789' });
    assert.deepStrictEqual([of(s2).length, feed.move(s2, { sessionId: 'ses_other' })], [1, false]);
    console.info('  ✓ through the door: 409 feed_in_door is final, no warning; the door\'s session found, a waiting Start goes out');

    // ── The Restream tab: the door's places, each with its state and error, in the same words ─────
    const twitchRef = await refOf(ids.twitch), ytRef = await refOf(ids.youtube);
    ore.outputs.push({ id: 'out_d1', session_id: 'ses_door', destination_id: twitchRef, desired: 'run', state: 'live', live_at: new Date().toISOString(), uptime_ms: 4000, restart_attempts: 0, max_restart_attempts: 5 });
    ore.outputs.push({ id: 'out_d2', session_id: 'ses_door', destination_id: ytRef, desired: 'run', state: 'error', last_error: 'connection refused', next_restart_at: new Date(Date.now() + 5000).toISOString(), restart_attempts: 1, max_restart_attempts: 5 });
    const tab = await api('GET', '/status');
    assert.strictEqual(tab.status, 200);
    const shown = Object.fromEntries(tab.body.statuses[s2].map((x) => [x.destId, x]));
    assert.deepStrictEqual([shown[ids.twitch] && shown[ids.twitch].status, shown[ids.youtube] && shown[ids.youtube].status], ['live', 'error']);
    assert.ok(shown[ids.youtube].lastError && shown[ids.youtube].nextRestartAt, 'its error and its next try, as for Live\'s own feed');
    console.info('  ✓ the Restream tab shows the door\'s places, each with its state and error');

    // ── The push to Live drops (a restart of Live): the door's session is never held or ended by Live ─────
    manager.stopAllForStream(s2, { lost: true });
    await tick();
    assert.deepStrictEqual([ended, feed._holds.size, feed.stateOf(s2)], [[], 0, null]);
    feed._feeds.delete(s2);   // a restart of Live: this process keeps nothing of it
    rtmp.activeStreams.delete('doorkey6789');
    const before = [announced.length, refreshed.length];
    await manager.resumeForStream(s2, userId, { protocol: 'rtmp' });   // the boot's resume: OBS's push is not back yet
    rtmp.activeStreams.set('doorkey6789', { streamId: s2, userId, door: { slotId, userId } });   // the door pushes again
    await manager.autoStartForStream(s2, userId, { protocol: 'rtmp', streamKey: 'doorkey6789' });
    assert.deepStrictEqual([announced.length, refreshed.length, feed.sessionOf(s2), ended], [...before, 'ses_door', []],
        'after a restart nothing is announced again, and no place gets a fresh key');
    assert.ok(logs.some((l) => l.includes(`stream ${s2} came in through the RTMP door: session ses_door`)));
    // The stream ends (OBS left: the door ends its session there): Live ends nothing of the door's.
    manager.stopAllForStream(s2);
    await tick();
    assert.deepStrictEqual([ended, feed.stateOf(s2)], [[], null]);
    rtmp.activeStreams.delete('doorkey6789');
    console.info('  ✓ a restart of Live: the door\'s session taken back, nothing announced twice; Live never ends or holds it');

    // ── 409 on a retry after a 5xx: no more retries; the door's session never seen: the Starts go there as they are ─────
    door = null;
    const s3 = await live(slotId);
    rtmp.activeStreams.set('doorkey4321', { streamId: s3, userId, door: { slotId, userId } });
    answers.push(problem(503, 'openre.unavailable'), problem(409, 'openre.feed_in_door'));
    await manager.autoStartForStream(s3, userId, { protocol: 'rtmp', streamKey: 'doorkey4321' });
    await tick(200);
    assert.deepStrictEqual([of(s3).length, warned(s3).length, feed.stateOf(s3), feed.sessionOf(s3)], [2, 1, 'fed', null],
        'the 5xx retried once, the 409 never: one warning');
    assert.ok(logs.some((l) => l.includes(`stream ${s3}: no door session seen there in 3 looks`)));
    const n = starts().length;
    assert.strictEqual((await store.start(kick, { id: s3 })).status, 'starting');
    assert.strictEqual(starts().length, n + 1, 'a Start goes there at once');
    await tick(100);
    assert.strictEqual(of(s3).length, 2, 'still never announced again');
    manager.stopAllForStream(s3);
    await tick();
    assert.deepStrictEqual(ended, []);
    rtmp.activeStreams.delete('doorkey4321');
    console.info('  ✓ 409 after a 5xx: no more tries, one warning; with no door session seen a Start goes there as it is');

    // ── The door's places off there: a door stream is announced from Live as before ─────
    const s4 = await live(slotId);
    rtmp.activeStreams.set('doorkey5555', { streamId: s4, userId, door: { slotId, userId } });
    await manager.autoStartForStream(s4, userId, { protocol: 'rtmp', streamKey: 'doorkey5555' });
    assert.deepStrictEqual([of(s4).length, feed.sessionOf(s4), feed.list().find((f) => f.stream_id === s4).door], [1, 'ses_live', false]);
    manager.stopAllForStream(s4);
    manager.stopAllForStream(s1);
    await tick();
    assert.deepStrictEqual(ended, [['ses_live', 'stream_ended'], ['ses_live', 'stream_ended']], 'Live\'s own feeds end as before');
    assert.ok(![...logs, JSON.stringify(feed.list())].some((l) => /obskey12345|doorkey\d{4}/.test(l)), 'no key is logged or listed');
    console.info('  ✓ the door\'s places off there: announced from Live and ended as before');

    console.info('openre-live-feed-door: all passed');
    server.close();
    process.exit(0);
})().catch((err) => { console.error(err); if (server) server.close(); if (orx) orx.close(); process.exit(1); });
