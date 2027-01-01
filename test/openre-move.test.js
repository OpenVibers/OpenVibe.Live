'use strict';

// The move of everybody's restreams to OpenRestream (server/openre/move.js): the check before the switch compares both
// sides for every person and answers numbers and ids only, keeping anyone who differs on Live; a stream with two
// destinations that starts while its owner is being moved loses no change and goes live on both there; the watch over
// the first streams sends a person back by themselves when a destination did not go live, and the owner's admin status
// says so. OpenRestream is a stand-in (test/helpers/openre-destinations-fake.js); so is the media plane.

const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
delete process.env.LIVE_RESTREAM_BY;
const quiet = console.log;
console.log = () => {};
console.warn = () => {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const asUser = async (req, res, next) => {
    const u = await db.getUserById(Number(req.headers['x-test-user'] || 0));
    if (!u) return res.status(401).json({ error: 'Authentication required' });
    req.user = u;
    next();
};
auth.requireAuth = asUser;
auth.requireAdmin = (req, res, next) => asUser(req, res, () => (req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })));
const fake = require('./helpers/openre-destinations-fake');
const client = require('../server/openre/openre-client');
const feed = require('../server/openre/live-feed');
const move = require('../server/openre/move');
const manager = require('../server/streaming/restream-manager');

let server;
(async () => {
    await db.initDb();
    const d = db.getDb();
    const ore = fake.install();
    const { userId, slotId, ids } = await fake.person();
    // Its linked YouTube place: the platform's answer at go-live brings the broadcast it goes live on (linked-ingest.js).
    require('../server/integrations/platform-oauth').resolveIngestForConnection = async (c) => (c.platform === 'youtube'
        ? { server_url: 'rtmp://a.rtmp.youtube.com/live2', stream_key: 'yt-key-abcd-9911', broadcast_id: 'bc_1' } : null);
    // A stream with two destinations: YouTube (linked, keeps the title) and Twitch (chat relay, high quality).
    await db.run('DELETE FROM restream_destinations WHERE user_id = ? AND id NOT IN (?, ?)', [userId, ids.youtube, ids.twitch]);
    // An old error on a Live row is Live's run state, not a setting: OpenRestream's migration does not copy it (its
    // server/migrate-live.js input), and the two sides are the same without it.
    await db.run("UPDATE restream_destinations SET last_error = 'Twitch refused the stream key (403 Forbidden)' WHERE id = ?", [ids.twitch]);
    const other = async (id, { live = false } = {}) => {
        await d.prepare(`INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (${id}, 'u${id}', 'U', 'x')`).run();
        await d.prepare(`INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (${id}, 'network', '${id}', 'usr_01J00000000000000000000${id}')`).run();
        const slot = Number((await db.createManagedStream({ user_id: id, title: 'Studio', protocol: 'webrtc', streaming_method: 'browser', stream_key: `slotkey${id}` })).lastInsertRowid);
        await db.createRestreamDestination(id, { managed_stream_id: slot, platform: 'twitch', name: 'Twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: `live_${id}_key`, enabled: 1, auto_start: 1 });
        await ore.move(slot);
        if (live) await d.prepare("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at) VALUES (?, ?, 'On', 'webrtc', 1, now())").run(id, slot);
        return slot;
    };
    await ore.move(slotId);
    const slot902 = await other(902);
    await other(903, { live: true });
    // 902 changed a destination on Live after OpenRestream's import read it: the two sides differ.
    await db.run("UPDATE restream_destinations SET quality_preset = 'low' WHERE managed_stream_id = ?", [slot902]);

    // ── The check, a dry run: numbers and ids only, nothing written ─────────────────────
    const dry = await move.check();
    assert.deepStrictEqual(dry, { apply: false, people: 3, same: 2, moved: 0, differs: 1, live_now: 1, busy: 0, back: 0, fields: { quality_preset: 1 }, kept: [902] });
    const leaves = (v) => (v && typeof v === 'object' ? Object.values(v).flatMap(leaves) : [v]);
    assert.ok(leaves(dry).every((v) => typeof v === 'number' || typeof v === 'boolean'), 'no name, address or key: numbers only');
    assert.deepStrictEqual((await db.all('SELECT restream_by FROM users WHERE id IN (901, 902, 903)')).map((r) => r.restream_by), [null, null, null]);
    assert.strictEqual((await db.all('SELECT * FROM restream_moves')).length, 0);
    quiet('  ✓ the dry run compares every person field by field and answers numbers only');

    // ── The move, with a stream starting and a change made while its owner is being moved ─
    const express = require('express');
    const app = express();
    app.use(express.json());
    let arrived = () => {};
    app.use((req, res, next) => { arrived(); next(); });
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    app.use('/api/admin/openre', require('../server/openre/routes'));
    server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const api = async (method, path, body, as = userId) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
            method, headers: { 'content-type': 'application/json', 'x-test-user': String(as) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
    };

    const plain = new Map();
    let seq = 0;
    feed.settings.audioWaitMs = 0;
    feed.settings.sfu = {
        planeCan: (what) => what === 'plain',
        findProducerByKind: (_room, kind) => ({ id: `p${kind}` }),
        async createPlainConsumer(roomId, producerId) {
            const kind = producerId === 'pvideo' ? 'video' : 'audio';
            const t = { transportId: `t${++seq}`, kind, rtpParameters: { mid: String(seq), codecs: [{ mimeType: `${kind}/x`, payloadType: 100 }], encodings: [{ ssrc: seq }], rtcp: {} } };
            plain.set(t.transportId, t);
            return t;
        },
        async connectPlainConsumer() { return true; },
        async setPlainConsumerPaused() {},
        hasPlainConsumer: (_room, id) => plain.has(id),
        closePlainConsumer: (_room, id) => plain.delete(id),
        async tagPlainTransport() {},
    };
    // OpenRestream takes the feed and starts the slot's destinations that start by themselves; `fails` do not go live.
    let sessions = 0;
    const fails = new Set();
    const ended = [];
    client.announceFeed = async (body) => {
        const session = `ses_${++sessions}`;
        for (const dst of ore.dests.values()) {
            if (dst.stream_id !== `str_${body.live_slot_id}` || !dst.enabled || !dst.auto_start) continue;
            const live = !fails.has(dst.platform);
            ore.outputs.push({ id: `out_${session}_${dst.id}`, session_id: session, destination_id: dst.id, desired: 'run', state: live ? 'live' : 'error',
                live_at: live ? new Date().toISOString() : null, restart_attempts: 0, max_restart_attempts: 5 });
        }
        return { status: 201, feed: { session_id: session, video: { ip: '127.0.0.1', port: 41000 }, audio: { ip: '127.0.0.1', port: 41002 } } };
    };
    client.endSession = async (id, { reason }) => { ended.push([id, reason]); };
    const byLive = [];
    manager.startRestream = async (streamId, dest, info) => { byLive.push([streamId, dest.id, info]); };

    // OpenRestream holds its list of 901's destinations until the test lets go: the move of 901 is in progress meanwhile.
    const list = client.outputs.list;
    let reading, letGo;
    const beingMoved = new Promise((r) => { reading = r; });
    const held = new Promise((r) => { letGo = r; });
    let slow = true;
    client.outputs.list = async (id, as) => {
        if (slow && id === `str_${slotId}`) { slow = false; reading(); await held; }
        return list(id, as);
    };
    process.env.LIVE_RESTREAM_BY = 'person';
    Object.assign(move.settings, { watchMs: 60000 });
    const goLive = async () => Number((await d.prepare("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at) VALUES (?, ?, 'On', 'webrtc', 1, now()) RETURNING id").get(userId, slotId)).id);

    const checking = move.check({ apply: true });
    await beingMoved;
    const there = new Promise((r) => { arrived = r; });
    const change = api('PUT', `/api/restream/destinations/${ids.twitch}`, { quality_preset: 'ultra', chat_relay: false });
    await there;
    const streamId = await goLive();
    const starting = manager.autoStartForStream(streamId, userId, { protocol: 'webrtc' });
    await sleep(40);
    assert.ok(!ore.calls.some((c) => c.update), 'the change waits for the move');
    assert.deepStrictEqual([sessions, byLive.length], [0, 0], 'the stream waits for the move');
    assert.strictEqual((await db.getRestreamDestinationById(ids.twitch)).quality_preset, 'high', 'and the change is not on Live\'s row');
    letGo();
    const moved = await checking;
    const changed = await change;
    await starting;
    assert.deepStrictEqual(moved, { apply: true, people: 3, same: 2, moved: 1, differs: 1, live_now: 1, busy: 0, back: 0, fields: { quality_preset: 1 }, kept: [902] });
    assert.deepStrictEqual((await db.all('SELECT id, restream_by FROM users WHERE id IN (901, 902, 903) ORDER BY id')).map((r) => r.restream_by), ['openre', 'live', null],
        'the same: moved; differs: kept on Live; live now: left for a later run');
    assert.strictEqual(changed.status, 200);
    assert.deepStrictEqual([changed.body.destination.quality_preset, changed.body.destination.chat_relay], ['ultra', false]);
    const twitchThere = [...ore.dests.values()].find((x) => x.stream_id === `str_${slotId}` && x.platform === 'twitch');
    assert.strictEqual(twitchThere.quality_preset, 'ultra', 'the change made during the move is on OpenRestream, where the person now is');
    assert.strictEqual(Number((await db.get('SELECT chat_relay FROM openre_destination_refs WHERE id = ?', [ids.twitch])).chat_relay), 0, 'Live\'s own field too');
    assert.strictEqual(Number((await db.getRestreamDestinationById(ids.twitch)).chat_relay), 0, 'and on Live\'s row of the same number, for the way back');
    const outs = ore.outputs.filter((o) => o.session_id === feed.sessionOf(streamId));
    assert.deepStrictEqual([outs.length, outs.every((o) => o.state === 'live'), byLive.length], [2, true, 0], 'both destinations live there; Live started no FFmpeg');
    assert.ok(move._watching.has(streamId), 'the first stream is watched');
    assert.strictEqual(await move.look(streamId, userId), 'ok');
    assert.deepStrictEqual(await db.get('SELECT state, streams_watched FROM restream_moves WHERE user_id = ?', [userId]), { state: 'moved', streams_watched: 1 });
    quiet('  ✓ a stream with two destinations started during its owner\'s move: no change lost, live on both there');

    // ── The watch: a destination that does not go live sends the person back by themselves ──
    manager.stopAllForStream(streamId);
    await sleep(10);
    fails.add('twitch');
    const second = await goLive();
    await manager.autoStartForStream(second, userId, { protocol: 'webrtc' });
    assert.ok(feed.sessionOf(second));
    // An OBS stream goes back as one: read from Live's own copy by its slot's key, not as a browser's.
    await db.run("UPDATE streams SET protocol = 'rtmp' WHERE id = ?", [second]);
    assert.strictEqual(await move.look(second, userId), 'back');
    await sleep(30);
    assert.strictEqual((await db.get('SELECT restream_by FROM users WHERE id = ?', [userId])).restream_by, 'live');
    assert.strictEqual(feed.sessionOf(second), null);
    assert.ok(ended.some(([, reason]) => reason === 'feed_failed'), 'its session there ends');
    assert.strictEqual(await move.look(second, userId), null, 'sent back once');
    assert.deepStrictEqual(byLive.map(([s, id]) => [s, id]).sort(), [[second, ids.youtube], [second, ids.twitch]].sort(), 'Live restreams both again, from its kept rows');
    const { stream_key: slotKey } = await db.get('SELECT ms.stream_key FROM managed_streams ms JOIN streams s ON s.managed_stream_id = ms.id WHERE s.id = ?', [second]);
    assert.ok(slotKey && byLive.every(([, , info]) => info.protocol === 'rtmp' && info.streamKey === slotKey), 'as the OBS stream it is');
    assert.strictEqual(Number((await db.getRestreamDestinationById(ids.twitch)).chat_relay), 0, 'with the chat relay the person turned off while there');
    const status = await api('GET', '/api/admin/openre/status', null, 950).catch(() => null);
    assert.strictEqual(status.status, 401, 'not a person: no status');
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (950, 'admin', 'Admin', 'x', 'admin'), (951, 'owner', 'Owner', 'x', 'admin')").run();
    await d.prepare('UPDATE users SET is_owner = 1 WHERE id = 951').run();
    const shown = (await api('GET', '/api/admin/openre/status', null, 950)).body.moves;
    assert.deepStrictEqual(shown.counts, { differs: 1, moved: 0, watched: 0, back: 1 });
    assert.deepStrictEqual(shown.kept, [{ user_id: 902, differs: ['quality_preset'] }]);
    assert.deepStrictEqual(shown.back.map((b) => [b.user_id, b.reason]), [[userId, `stream ${second}: 1 of 2 destinations went live`]], 'the admin page says who went back and why');
    quiet('  ✓ a first stream that misses a destination: back to Live by itself, and the admin status says so');

    // ── The owner's button: only the owner; a person who went back stays back ───────────
    assert.strictEqual((await api('POST', '/api/admin/openre/move-check', { apply: true }, 950)).status, 403, 'an admin who is not the owner');
    const again = await api('POST', '/api/admin/openre/move-check', { apply: true }, 951);
    assert.strictEqual(again.status, 200);
    assert.deepStrictEqual([again.body.back, again.body.moved, again.body.kept], [1, 0, [902]]);
    assert.strictEqual((await db.get('SELECT restream_by FROM users WHERE id = ?', [userId])).restream_by, 'live');
    quiet('  ✓ the owner\'s button runs the check; who went back is left on Live');

    for (const t of move._watching.values()) clearTimeout(t);
    server.close();
    quiet('openre-move: ok');
    process.exit(0);
})().catch((err) => { console.error(err); if (server) server.close(); process.exit(1); });
