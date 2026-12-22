'use strict';
/**
 * A screen share's camera PiP is a stream of its own, but it is not a second go-live: starting the camera slot
 * while it is listed as a PIP of a live stream must not send another cross-site go-live announcement or chat
 * link. Standalone camera slots (or one whose host stream is not live) still announce normally.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/camera-pip-announce.test.js
 */
const assert = require('assert');
const http = require('http');
process.env.NODE_ENV = 'test';
console.log = () => {};
console.warn = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };
    // No outside integrations from a test: RobotStreamer, chat relays, AI viewers, go-live notices.
    require('../server/integrations/robotstreamer-service').startForStream = async () => {};
    require('../server/integrations/chat-relay-service').startForStream = async () => {};
    try { require('../server/integrations/ai-chatbot-service').startForStream = () => {}; } catch { /* optional module */ }
    const announcements = [];
    require('../server/streaming/live-events').announceGoLive = (stream, user) => announcements.push({ slot: Number(stream.managed_stream_id), stream: Number(stream.id), user: user && user.username });

    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES
        (1, 'gooze', 'gooze', 'g@x', 'x', 'streamer'),
        (2, 'host2', 'host2', 'h2@x', 'x', 'streamer')`).run();
    const channel = await db.ensureChannel(1);
    const channel2 = await db.ensureChannel(2);
    const main = await db.createManagedStream({ user_id: 1, channel_id: channel.id, title: 'Screen share', protocol: 'webrtc', stream_key: 'm'.repeat(32) });
    const cam = await db.createManagedStream({ user_id: 1, channel_id: channel.id, title: 'Screen share camera', protocol: 'webrtc', stream_key: 'c'.repeat(32) });
    const camOther = await db.createManagedStream({ user_id: 2, channel_id: channel2.id, title: 'Guest camera', protocol: 'webrtc', stream_key: 'g'.repeat(32) });
    const camFailOpen = await db.createManagedStream({ user_id: 1, channel_id: channel.id, title: 'Fallback camera', protocol: 'webrtc', stream_key: 'f'.repeat(32) });
    const mainId = Number(main.lastInsertRowid || main.id);
    const camId = Number(cam.lastInsertRowid || cam.id);
    const camOtherId = Number(camOther.lastInsertRowid || camOther.id);
    const camFailId = Number(camFailOpen.lastInsertRowid || camFailOpen.id);
    await db.setPipsForManagedStream(mainId, [{ source_msid: camId, x: 0.72, y: 0.7, w: 0.25, muted: true }]);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const goLive = (managedStreamId, title, userId = 1) => fetch(`http://127.0.0.1:${server.address().port}/api/streams`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': String(userId) },
        body: JSON.stringify({ managed_stream_id: managedStreamId, title, protocol: 'webrtc' }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

    try {
        const mainGo = await goLive(mainId, 'Screen share');
        assert.strictEqual(mainGo.status, 201, JSON.stringify(mainGo.body));
        assert.deepStrictEqual(announcements.map((a) => a.slot), [mainId], 'the screen share announces once');

        // The camera stream starts as a PIP of the live screen share: it goes live and is visible as a PIP,
        // but it must not announce the channel as going live a second time.
        const camGo = await goLive(camId, 'Screen share · camera');
        assert.strictEqual(camGo.status, 201, JSON.stringify(camGo.body));
        const liveCam = await db.get('SELECT id, is_live FROM streams WHERE managed_stream_id = ? AND is_live = 1', [camId]);
        assert.ok(liveCam, 'the camera stream itself is live');
        assert.deepStrictEqual(announcements.map((a) => a.slot), [mainId], 'the camera PIP stream does not announce a duplicate go-live');
        const pips = await db.getPipsForManagedStream(mainId);
        assert.deepStrictEqual(pips.map((p) => [p.source_msid, p.live, p.stream_id]), [[camId, true, Number(liveCam.id)]],
            'the camera is still listed as the live PIP of the screen share');

        // A cross-user PIP (another person's slot over this live host) still announces its own channel.
        await db.setPipsForManagedStream(mainId, [
            { source_msid: camId, x: 0.72, y: 0.7, w: 0.25, muted: true },
            { source_msid: camOtherId, x: 0.05, y: 0.05, w: 0.2, muted: true },
            { source_msid: camFailId, x: 0.05, y: 0.35, w: 0.2, muted: true },
        ]);
        const guestGo = await goLive(camOtherId, 'Guest camera', 2);
        assert.strictEqual(guestGo.status, 201, JSON.stringify(guestGo.body));
        assert.deepStrictEqual(announcements.map((a) => [a.slot, a.user]), [[mainId, 'gooze'], [camOtherId, 'host2']],
            "a co-host camera over someone else's live host announces its own channel");

        // A transient lookup failure fails open: the camera still announces rather than blocking go-live.
        const lookup = db.isLivePipOfSameOwner;
        db.isLivePipOfSameOwner = async () => { throw new Error('transient lookup failure'); };
        try {
            const fallbackGo = await goLive(camFailId, 'Fallback camera');
            assert.strictEqual(fallbackGo.status, 201, JSON.stringify(fallbackGo.body));
        } finally {
            db.isLivePipOfSameOwner = lookup;
        }
        assert.deepStrictEqual(announcements.map((a) => a.slot), [mainId, camOtherId, camFailId],
            'a database lookup error fails open to announcing');

        // Once the host stream is over, the same slot going live on its own announces like any stream.
        await raw.prepare('UPDATE streams SET is_live = 0 WHERE managed_stream_id IN (?, ?, ?, ?)')
            .run(mainId, camId, camOtherId, camFailId);
        const camAlone = await goLive(camId, 'Camera alone');
        assert.strictEqual(camAlone.status, 201, JSON.stringify(camAlone.body));
        assert.deepStrictEqual(announcements.map((a) => a.slot), [mainId, camOtherId, camFailId, camId],
            'a slot that is not a live PIP announces normally');
    } finally {
        server.close();
    }
    process.stdout.write('camera-pip-announce: camera PiP streams stay quiet while their host is live\n');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
