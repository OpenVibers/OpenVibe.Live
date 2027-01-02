'use strict';

// The Restream tab on OpenRestream (the one-system plan, step 4, LIVEOR): for a person whose restreams go through
// OpenRestream, /api/restream/* reads and writes their destinations there and their outputs' health there, with the
// same answers as from Live's rows; a destination turned on during a stream hands the stream's feed over; and the feed's
// transports come back after a Live restart (webrtc-sfu.js _adoptPlane), so the platforms are not reconnected.
// OpenRestream is a stand-in (test/helpers/openre-destinations-fake.js); the media plane is stand-in objects.

const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
delete process.env.LIVE_RESTREAM_BY;
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => {
    const u = await db.getUserById(Number(req.headers['x-test-user'] || 0));
    if (!u) return res.status(401).json({ error: 'Authentication required' });
    req.user = u;
    next();
};
const fake = require('./helpers/openre-destinations-fake');
const feed = require('../server/openre/live-feed');
const destinations = require('../server/openre/destinations');
const manager = require('../server/streaming/restream-manager');

let server;
(async () => {
    await db.initDb();
    const ore = fake.install();
    const { userId, slotId, ids, channelId } = await fake.person();
    Object.assign(destinations.settings, { deleteWaitMs: 10 });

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
    // What differs by nature: when it was last changed, and how many ms of a pause are left at the moment of reading.
    const same = (list) => list.map(({ updated_at, cooldown_ms, ...d }) => ({ ...d, paused: cooldown_ms > 0 }));
    // Live's rows, but for what an edit of Live's own switches writes there too (the way back keeps them).
    const kept = async () => (await db.getRestreamDestinationsByUserId(userId)).map(({ chat_relay, updated_at, revision, ...r }) => JSON.stringify(r)).sort();
    const rowsBefore = await kept();

    // ── Before: Live's rows, as today ────────────────────────────────────────────────
    const before = await api('GET', `/destinations?managed_stream_id=${slotId}`);
    const beforeAll = await api('GET', '/destinations?all=1');
    assert.strictEqual(before.status, 200);
    assert.strictEqual(before.body.destinations.length, 6);
    assert.strictEqual(ore.calls.length, 0, 'switch off: OpenRestream is not asked');

    // ── After: the person is on OpenRestream, their destinations moved there ─────────
    await ore.move(slotId, { failures: true });
    process.env.LIVE_RESTREAM_BY = 'person';
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
    const after = await api('GET', `/destinations?managed_stream_id=${slotId}`);
    assert.strictEqual(after.status, 200);
    assert.ok(ore.calls.some((c) => c.list === `str_${slotId}` && c.subject === fake.SUBJECT), 'read at OpenRestream, as the person');
    assert.deepStrictEqual(same(after.body.destinations), same(before.body.destinations),
        'every kind (YouTube linked with a kept title, Twitch with chat relay, Kick, custom off, SRT, paused): the same answer, ids too');
    assert.deepStrictEqual(same((await api('GET', '/destinations?all=1')).body.destinations), same(beforeAll.body.destinations), '?all=1 too');
    assert.deepStrictEqual((await api('GET', '/destinations')).body, { destinations: [] }, 'no slot: no unbound ones there');
    const srt = after.body.destinations.find((d) => d.id === ids.srt);
    assert.deepStrictEqual([srt.transport, srt.has_srt_passphrase, 'srt_passphrase' in srt, srt.stream_key], ['srt', true, false, '****7788']);
    quiet('  ✓ the same answers for every kind of destination, read at OpenRestream');

    // ── Writes go there; Live's rows are not touched ──────────────────────────────────
    const put = await api('PUT', `/destinations/${ids.twitch}`, { name: 'Twitch main', quality_preset: 'ultra', custom_fps: 60, chat_relay: false, stream_key: 'fake-fake-fake-0042' });
    assert.strictEqual(put.status, 200);
    assert.deepStrictEqual([put.body.destination.id, put.body.destination.name, put.body.destination.quality_preset, put.body.destination.custom_fps,
        put.body.destination.chat_relay, put.body.destination.stream_key], [ids.twitch, 'Twitch main', 'ultra', 60, false, '****0042']);
    const sent = ore.calls.filter((c) => c.update).pop();
    assert.deepStrictEqual(sent.body, { name: 'Twitch main', stream_key: 'fake-fake-fake-0042', quality_preset: 'ultra', custom_fps: 60 }, 'OpenRestream gets its fields; chat relay stays Live\'s');
    const bad = await api('PUT', `/destinations/${ids.twitch}`, { server_url: 'file:///etc/passwd' });
    assert.strictEqual(bad.status, 400, 'Live\'s own address check still answers first');
    const moveAway = await api('PUT', `/destinations/${ids.twitch}`, { managed_stream_id: null });
    assert.deepStrictEqual([moveAway.status, moveAway.body.error], [400, 'A destination stays on its stream slot. Add it to the other slot instead.']);
    assert.strictEqual((await api('PUT', '/destinations/999999', { name: 'x' })).status, 404);

    const made = await api('POST', '/destinations', { platform: 'custom', name: 'Backup box', server_url: 'rtmps://backup.example.test/app', stream_key: 'backup-key-3344', managed_stream_id: slotId, auto_start: true });
    assert.strictEqual(made.status, 200);
    assert.ok(made.body.destination.id > Math.max(...Object.values(ids)), 'a new number, never one an old row had');
    assert.deepStrictEqual(ore.calls.filter((c) => c.add).pop().body, { name: 'Backup box', server_url: 'rtmps://backup.example.test/app', stream_key: 'backup-key-3344',
        quality_preset: 'auto', enabled: true, auto_start: true, platform: 'custom' });
    const lan = await api('POST', '/destinations', { platform: 'custom', stream_key: 'k-12345', server_url: 'rtmp://192.168.1.5/live', managed_stream_id: slotId });
    assert.deepStrictEqual([lan.status, lan.body.error], [400, 'That address is inside a private network. OpenRe.Stream cannot send there.'], 'OpenRestream\'s refusal, in its words');
    assert.strictEqual((await api('DELETE', `/destinations/${made.body.destination.id}`)).status, 200);
    assert.strictEqual((await api('GET', `/destinations?managed_stream_id=${slotId}`)).body.destinations.length, 6);
    // Only the key typed in the tab (OpenRestream never gives it back), for the way back (way-back.js); the place made and
    // removed here is gone from Live's rows too.
    assert.deepStrictEqual(await kept(), rowsBefore.map((r) => r.replace('"stream_key":"fake-fake-fake-0077"', '"stream_key":"fake-fake-fake-0042"')).sort(),
        'Live\'s rows: nothing else of OpenRestream\'s written');
    assert.strictEqual(Number((await db.getRestreamDestinationById(ids.twitch)).chat_relay), 0, 'Live\'s own switch: on its row too, for the way back');
    quiet('  ✓ edits, new destinations and deletes go to OpenRestream in its fields');

    // ── During a stream: turning a destination on hands the feed over; Start and the status ──
    const started = [];
    const realStart = feed.start;
    feed.start = async (id) => { started.push(id); return 'fed'; };
    const streamId = Number((await db.createStream({ user_id: userId, channel_id: channelId, managed_stream_id: slotId, title: 'On', protocol: 'webrtc' })).lastInsertRowid);
    await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [streamId]);
    const on = await api('PUT', `/destinations/${ids.custom}`, { enabled: true });
    assert.deepStrictEqual([on.status, on.body.destination.enabled, started], [200, 1, [streamId]], 'turned on during the stream: the feed goes to OpenRestream');
    const off = await api('PUT', `/destinations/${ids.custom}`, { enabled: false });
    assert.strictEqual(off.status, 200);
    assert.ok(ore.calls.some((c) => c.stop === [...ore.dests.values()].find((d) => d.name === 'My server').id), 'turned off: its output there stops');

    const go = await api('POST', `/destinations/${ids.kick}/start`, { streamId });
    assert.strictEqual(go.status, 200);
    assert.deepStrictEqual([go.body.ok, go.body.status, typeof go.body.attempt, typeof go.body.boot, started.length], [true, 'starting', 'number', 'number', 2]);
    const kickOut = ore.outputs[ore.outputs.length - 1];
    // The same situation on Live's own restreaming, for the words: Kick live, YouTube retrying in 40 s.
    const ytOut = { id: 'out_yt', session_id: 'ses_live', destination_id: [...ore.dests.values()].find((d) => d.platform === 'youtube').id, desired: 'run', state: 'error',
        restart_attempts: 2, max_restart_attempts: 5, next_restart_at: new Date(Date.now() + 40000).toISOString(), last_error: 'Connection to the ingest server timed out',
        started_at: new Date(Date.now() - 60000).toISOString(), live_at: null, uptime_ms: 0, progress: null };
    Object.assign(kickOut, { state: 'live', started_at: new Date(Date.now() - 30000).toISOString(), live_at: new Date(Date.now() - 20000).toISOString(), uptime_ms: 20000,
        progress: { fps: 30, bitrate_kbps: 6000, speed: 1, dropped: 0, frame: 600, out_ms: 20000, at: Date.now() } });
    ore.outputs.push(ytOut);
    feed._feeds.set(streamId, { streamId, state: 'fed', sessionId: 'ses_live', transports: [] });
    const status = await api('GET', '/status');
    assert.strictEqual(status.status, 200);
    const there = status.body.statuses[streamId];
    assert.strictEqual(status.body.slots[streamId], slotId);
    const kick = there.find((s) => s.destId === ids.kick), yt = there.find((s) => s.destId === ids.youtube);
    assert.deepStrictEqual([there.length, kick.status, kick.attempt, kick.uptimeMs, kick.progress], [2, 'live', go.body.attempt, 20000, { fps: 30, bitrate_kbps: 6000, speed: 1, dropped: 0, frame: 600 }],
        'the output Start made is that attempt, live');
    manager.sessions.set('live-yt', { streamId, destId: ids.youtube, destination: { platform: 'youtube', server_url: 'rtmp://a.rtmp.youtube.com/live2' }, status: 'error',
        lastError: 'Connection to the ingest server timed out', attempt: yt.attempt, startedAt: Date.parse(ytOut.started_at), liveAt: null, restartAttempts: 2,
        restartTimer: {}, nextRestartAt: Date.parse(ytOut.next_restart_at), progress: null });
    const asLive = manager.getStreamStatus(streamId)[0];
    manager.sessions.delete('live-yt');
    assert.deepStrictEqual({ ...yt, maxRestartAttempts: 0 }, { ...asLive, maxRestartAttempts: 0 }, 'a retrying output: the same status, issue and words as Live\'s own');
    // Stopped outputs leave the screen, as a stopped run of Live's does.
    assert.strictEqual((await api('POST', `/destinations/${ids.kick}/stop`)).status, 200);
    assert.deepStrictEqual((await api('GET', '/status')).body.statuses[streamId].map((s) => s.destId), [ids.youtube]);
    feed.start = realStart;
    feed._feeds.delete(streamId);
    quiet('  ✓ a destination turned on during a stream starts the feed; Start, Stop and the status read OpenRestream\'s outputs');

    // A delete while its output still runs: asked to stop, then gone; the number is not found after.
    ore.outputs.push({ id: 'out_run', session_id: 'ses_live', destination_id: [...ore.dests.values()].find((d) => d.platform === 'kick').id, desired: 'run', state: 'live' });
    assert.strictEqual((await api('DELETE', `/destinations/${ids.kick}`)).status, 200);
    assert.ok(ore.calls.filter((c) => c.remove).length >= 3, 'refused while it ran, then deleted');
    assert.strictEqual((await api('PUT', `/destinations/${ids.kick}`, { name: 'x' })).status, 404);
    assert.ok(!(await db.get('SELECT 1 FROM openre_destination_refs WHERE id = ?', [ids.kick])));

    // Somebody else still on Live: their rows, not OpenRestream.
    process.env.LIVE_RESTREAM_BY = 'live';
    const reads = ore.calls.length;
    assert.strictEqual((await api('GET', `/destinations?managed_stream_id=${slotId}`)).body.destinations.length, 5, 'the way back: Live\'s rows, as the tab left them (Kick removed there and here)');
    assert.strictEqual(ore.calls.length, reads);
    quiet('  ✓ the switch back reads Live\'s rows again, untouched');

    // ── A Live restart: the feed's tagged transports are taken back, the platforms stay connected ──
    process.env.LIVE_RESTREAM_BY = 'person';
    const sfu = require('../server/streaming/webrtc-sfu');
    const ended = [];
    client().endSession = async (id, { reason }) => { ended.push([id, reason]); };
    const obj = (t, id, parent, appData = {}, extra = {}) => Object.assign(new EventEmitter(), { _t: t, id, _parent: parent, appData, closed: false,
        observer: new EventEmitter(), async tag() {}, close() { this.closed = true; this.emit('transportclose'); } }, extra);
    const rtp = (mime) => ({ codecs: [{ mimeType: mime, payloadType: 101, clockRate: 90000 }], encodings: [{ ssrc: 7 }] });
    const tag = (sid, kind, sessionId = 'ses_kept') => ({ openreFeed: { streamId: sid, sessionId, kinds: ['video', 'audio'], kind } });
    const ended2 = Number((await db.createStream({ user_id: userId, channel_id: channelId, managed_stream_id: slotId, title: 'Gone', protocol: 'webrtc' })).lastInsertRowid);
    await db.run('UPDATE streams SET is_live = 0 WHERE id = ?', [ended2]);   // it ended while Live was away
    const objects = [
        obj('router', 'r1', null, { roomId: `stream-${streamId}` }), obj('router', 'r2', null, { roomId: `stream-${ended2}` }),
        obj('transport', 'tv', 'r1', tag(streamId, 'video')), obj('transport', 'ta', 'r1', tag(streamId, 'audio')),
        obj('consumer', 'cv', 'tv', {}, { kind: 'video', rtpParameters: rtp('video/VP8') }), obj('consumer', 'ca', 'ta', {}, { kind: 'audio', rtpParameters: rtp('audio/opus') }),
        obj('transport', 'gv', 'r2', tag(ended2, 'video', 'ses_gone')), obj('transport', 'ga', 'r2', tag(ended2, 'audio', 'ses_gone')),
        obj('consumer', 'gcv', 'gv', {}, { kind: 'video', rtpParameters: rtp('video/VP8') }), obj('consumer', 'gca', 'ga', {}, { kind: 'audio', rtpParameters: rtp('audio/opus') }),
    ];
    sfu.worker = { attached: true, can: ['plain'] };
    process.env.LIVE_MEDIA_PLANE = '1';
    await sfu._adoptPlane(objects);
    const byId = Object.fromEntries(objects.map((o) => [o.id, o]));
    assert.deepStrictEqual([byId.tv.closed, byId.ta.closed, feed.sessionOf(streamId)], [false, false, 'ses_kept'], 'a live stream\'s feed is this Live\'s again, on its session');
    const announced = [];
    client().announceFeed = async (body) => { announced.push(body); throw new Error('no second announce'); };
    assert.strictEqual(await feed.start(streamId), 'busy', 'the boot\'s resume finds it fed: no announce, no reconnect');
    assert.deepStrictEqual(announced, []);
    assert.ok(byId.gv.closed && byId.ga.closed, 'the feed of a stream that ended meanwhile is closed');
    assert.deepStrictEqual(ended, [['ses_gone', 'stream_ended']], 'and its session there ended');
    quiet('  ✓ a Live restart carries the feed on: same session, no reconnect');

    server.close();
    quiet('openre-restream-tab: ok');
    process.exit(0);
})().catch((err) => { console.error(err); if (server) server.close(); process.exit(1); });

function client() { return require('../server/openre/openre-client'); }
