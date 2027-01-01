'use strict';

// OBS and JSMPEG streams of a person on OpenRestream (the one-system plan, step 4, LIVEOR3). Such a stream is announced
// to OpenRestream as { source: { kind, url } }, Live's loopback copy of it (the RTMP server's HTTP-FLV, the JSMPEG
// relay's MPEG-TS), and Live starts no FFmpeg for it; when OpenRestream takes none, Live restreams it itself and only
// the log says so. A Live restart keeps the OBS stream's session. A Start pressed while the feed still waits is sent
// once it is up. The viewer counts and the channel page's "also live on" links read the person's destinations there,
// kept a moment. OpenRestream is the stand-in of test/helpers/openre-destinations-fake.js plus its live-feeds call.

const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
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
const manager = require('../server/streaming/restream-manager');
const client = require('../server/openre/openre-client');
const rtmp = require('../server/streaming/rtmp-server');
const relay = require('../server/streaming/jsmpeg-relay');
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

let server;
(async () => {
    await db.initDb();
    const ore = fake.install();
    const { userId, slotId, ids } = await fake.person();
    await ore.move(slotId);
    process.env.LIVE_RESTREAM_BY = 'person';
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
    Object.assign(feed.settings, { retryMs: 20 });

    const announced = [], ended = [], answers = [];
    client.announceFeed = async (body) => {
        announced.push(body);
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return next || { status: 201, feed: { session_id: 'ses_live', source: body.source && body.source.kind } };
    };
    client.endSession = async (id, { reason }) => { ended.push([id, reason]); };
    const problem = (status, code) => Object.assign(new Error(code), { status, code });
    const byLive = [];
    manager.startRestream = async (streamId, dest) => { byLive.push([streamId, dest.id]); return { status: 'starting', attempt: 1 }; };
    const live = async (protocol) => Number((await db.getDb().prepare("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at) VALUES (?, ?, 'On', ?, 1, now()) RETURNING id").get(userId, slotId, protocol)).id);
    const refOf = async (id) => (await db.get('SELECT openre_id FROM openre_destination_refs WHERE id = ?', [id])).openre_id;

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const api = async (method, path, body) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/restream${path}`, {
            method, headers: { 'content-type': 'application/json', 'x-test-user': String(userId) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
    };

    // ── Viewer counts read the destinations there, kept a moment ────────────────────────
    const lists = () => ore.calls.filter((c) => c.list).length;
    const rows = await destinations.slotRows(userId, slotId);
    assert.deepStrictEqual(rows.map((r) => r.id).sort(), Object.values(ids).sort(), 'the moved destinations, by the numbers the pages know');
    const listed = lists();
    await destinations.slotRows(userId, slotId);
    assert.strictEqual(lists(), listed, 'asked again within the moment: OpenRestream is not asked');
    const store = await destinations.forUser(userId);
    const added = await store.create(userId, { platform: 'kick', name: 'Second Kick', server_url: 'rtmps://live.example.test/app', stream_key: 'sk_second_kick_1', managed_stream_id: slotId });
    assert.strictEqual(((await db.getRestreamDestinationById(added.id)) || {}).stream_key, 'sk_second_kick_1', 'added there: Live\'s row of its number keeps only what the way back needs');
    assert.ok((await destinations.slotRows(userId, slotId)).some((r) => r.id === added.id), 'a change through the tab is seen at once');
    // The broadcaster's page sends the counts it read: a destination added there is the person's own.
    assert.strictEqual((await api('POST', '/viewer-counts', { counts: [{ destId: added.id, count: 7 }, { destId: ids.twitch, count: 42 }] })).status, 200);
    assert.strictEqual(manager.getCachedViewerCount(added.id), 7);
    let ext = await manager.getExternalViewerCountsForUser(userId, slotId);
    assert.deepStrictEqual(ext.breakdown.map((b) => [b.destId, b.count]).sort(), [[added.id, 7], [ids.twitch, 42]].sort());
    // Removed on openre.stream: Live's old row stays, but it is counted no more.
    ore.dests.delete(await refOf(ids.twitch));
    destinations._seen.clear();
    ext = await manager.getExternalViewerCountsForUser(userId, slotId);
    assert.deepStrictEqual([ext.total, ext.breakdown.map((b) => b.destId)], [7, [added.id]]);
    assert.ok(await db.getRestreamDestinationById(ids.twitch), 'Live\'s row is still there, read by nothing');
    console.info('  ✓ viewer counts: the destinations there, a new one counted, a removed one not; kept a moment, fresh after a change');

    // ── An OBS stream: announced from the HTTP-FLV, no FFmpeg here ──────────────────────
    const flv = (key) => `http://127.0.0.1:${require('../server/config').rtmp.port + 8000}/live/${key}.flv`;
    const s1 = await live('rtmp');
    rtmp.activeStreams.set('obskey12345', { streamId: s1, userId });
    await manager.autoStartForStream(s1, userId, { protocol: 'rtmp', streamKey: 'obskey12345' });
    assert.deepStrictEqual(announced, [{ live_slot_id: String(slotId), live_stream_id: String(s1), source: { kind: 'flv', url: flv('obskey12345') } }]);
    assert.deepStrictEqual(byLive, [], 'Live starts no FFmpeg for it');
    assert.deepStrictEqual(feed.list().map((f) => [f.stream_id, f.state, f.session_id, f.source]), [[s1, 'fed', 'ses_live', 'flv']]);
    assert.ok(![...logs, JSON.stringify(feed.list())].some((l) => l.includes('obskey12345')), 'the key is never logged or listed');
    // Live restarts: OBS is not back yet, so nothing is announced with a guessed key; its reconnect keeps the session.
    feed._feeds.clear();
    rtmp.activeStreams.clear();
    announced.length = 0;
    await manager.resumeForStream(s1, userId, { protocol: 'rtmp' });
    assert.deepStrictEqual([announced, byLive], [[], []]);
    rtmp.activeStreams.set('obskey12345', { streamId: s1, userId });
    answers.push({ status: 200, feed: { session_id: 'ses_live', source: 'flv' } });
    await manager.autoStartForStream(s1, userId, { protocol: 'rtmp', streamKey: 'obskey12345' });
    assert.deepStrictEqual([announced.length, ended, feed.sessionOf(s1)], [1, [], 'ses_live'], 'the same session: no platform reconnects');
    manager.stopAllForStream(s1);
    rtmp.activeStreams.clear();
    await tick();
    assert.deepStrictEqual(ended, [['ses_live', 'stream_ended']]);
    console.info('  ✓ OBS: the HTTP-FLV goes to OpenRestream, the key unseen; a Live restart keeps the same session');

    // ── A JSMPEG stream: the relay's MPEG-TS ──────────────────────────────────────────
    let sources = { url: 'http://127.0.0.1:9710/slotkey901/', audioUrl: null };
    relay.recordingSources = (key) => (key === 'slotkey901' ? sources : null);
    announced.length = ended.length = 0;
    const s2 = await live('jsmpeg');
    await manager.autoStartForStream(s2, userId, { protocol: 'jsmpeg', streamKey: 'slotkey901' });
    assert.deepStrictEqual([announced.map((a) => a.source), byLive], [[{ kind: 'mpegts', url: sources.url }], []]);
    // After a restart the relay may listen on another port: a kept session is ended and announced anew.
    feed._feeds.clear();
    answers.push({ status: 200, feed: { session_id: 'ses_old', source: 'mpegts' } });
    await manager.resumeForStream(s2, userId, { protocol: 'jsmpeg' });
    assert.deepStrictEqual([announced.length, ended, feed.sessionOf(s2)], [3, [['ses_old', 'feed_restarted']], 'ses_live']);
    manager.stopAllForStream(s2);
    // Sound sent to its own port is a second address OpenRestream cannot read: Live keeps that stream.
    sources = { url: 'http://127.0.0.1:9712/slotkey901/', audioUrl: 'http://127.0.0.1:9713/slotkey901/' };
    announced.length = 0;
    const s3 = await live('jsmpeg');
    await manager.autoStartForStream(s3, userId, { protocol: 'jsmpeg', streamKey: 'slotkey901' });
    assert.ok(announced.length === 0 && byLive.length > 0 && byLive.every(([s]) => s === s3));
    manager.stopAllForStream(s3);
    console.info('  ✓ JSMPEG: the relay\'s MPEG-TS goes there; after a restart a new session; sound on its own port stays on Live');

    // ── OpenRestream takes no feed from an address: Live restreams it, only the log says so ─────
    sources = { url: 'http://127.0.0.1:9714/slotkey901/', audioUrl: null };
    byLive.length = 0;
    logs.length = 0;
    for (const [code, status] of [['openre.feed_source_off', 404], ['openre.feed_source_refused', 400], ['openre.invalid_request', 400]]) {
        const s = await live('jsmpeg');
        answers.push(problem(status, code));
        await manager.autoStartForStream(s, userId, { protocol: 'jsmpeg', streamKey: 'slotkey901' });
        assert.ok(byLive.length > 0 && byLive.every(([id]) => id === s), `${code}: Live restreams it`);
        assert.ok(!feed.list().some((f) => f.stream_id === s));
        assert.ok(logs.some((l) => l.includes(`stream ${s} (mpegts): OpenRe.Stream takes no feed`)) && !logs.some((l) => l.includes('/slotkey901/')));
        manager.stopAllForStream(s);
        byLive.length = 0;
    }
    // A Start pressed then: Live's own row, as before; one added since the move has its row too (its key kept there).
    const s4 = await live('jsmpeg');
    answers.push(problem(404, 'openre.feed_source_off'));
    const ok = await api('POST', `/destinations/${ids.kick}/start`, { streamId: s4 });
    assert.deepStrictEqual([ok.status, byLive], [200, [[s4, ids.kick]]]);
    answers.push(problem(404, 'openre.feed_source_off'));
    const since = await api('POST', `/destinations/${added.id}/start`, { streamId: s4 });
    assert.deepStrictEqual([since.status, byLive.map(([, id]) => id)], [200, [ids.kick, added.id]]);
    manager.stopAllForStream(s4);
    await db.run('UPDATE streams SET is_live = 0');
    console.info('  ✓ OpenRestream takes none: Live restreams it itself, the log says so, a Start uses Live\'s row');

    // ── A Start pressed while the feed waits is sent once it is up ─────────────────────────
    const starts = () => ore.calls.filter((c) => c.start).map((c) => c.start);
    const s5 = await live('rtmp');
    const kick = await store.get(ids.kick), custom = await store.get(ids.srt);
    assert.deepStrictEqual(await store.start(kick, { id: s5 }), { status: 'starting', attempt: null });
    await store.start(custom, { id: s5 });
    await store.stop(custom);   // stopped again before the feed was up: it is not sent
    assert.deepStrictEqual(starts(), [], 'nothing is started there while the feed waits');
    rtmp.activeStreams.set('obskey67890', { streamId: s5, userId });
    await manager.autoStartForStream(s5, userId, { protocol: 'rtmp', streamKey: 'obskey67890' });
    await tick(5);
    assert.deepStrictEqual(starts(), [await refOf(ids.kick)]);
    // The channel page's links: the destinations there and the stream's outputs there.
    const view = await destinations.channelView(userId, [await db.getStreamById(s5)]);
    assert.deepStrictEqual([view.by, view.rows.length, view.statuses.map((x) => [x.destId, x.status])], ['openre', 6, [[ids.kick, 'starting']]]);
    process.env.LIVE_RESTREAM_BY = 'live';
    const before = await destinations.channelView(userId, [await db.getStreamById(s5)]);
    assert.deepStrictEqual([before.by, before.rows.length, before.statuses], ['live', 7, null], 'on Live: its rows, the one added since the move too');
    process.env.LIVE_RESTREAM_BY = 'person';
    // The end of a stream drops the Starts still waiting for it.
    const s6 = await live('rtmp');
    await store.start(kick, { id: s6 });
    assert.ok(feed._pending.has(s6));
    manager.stopAllForStream(s6);
    assert.ok(!feed._pending.has(s6));
    console.info('  ✓ a Start pressed while OBS is not connected goes out once the feed is up; a Stop or the end drops it');

    console.info('openre-live-feed-source: all passed');
    server.close();
    process.exit(0);
})().catch((err) => { console.error(err); if (server) server.close(); process.exit(1); });
