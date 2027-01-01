'use strict';

// Live's own switches of a destination on OpenRestream (server/openre/destinations.js): for a person whose restreams go
// there, the chat relay, keep the title and PowerChat read them where the Restream tab writes them (the ref rows, and
// the destination there for its on/off), not from Live's old rows; a change of them is on Live's row of the same number
// too, so the way back finds them as the person left them. And a feed a media plane carried through a Live restart is
// not taken back when the person's restreams went back to Live meanwhile (live-feed.js adopt), or OpenRestream and
// Live would both publish to the same keys. OpenRestream is a stand-in (test/helpers/openre-destinations-fake.js).

const assert = require('assert');
const http = require('http');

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
const client = require('../server/openre/openre-client');
const feed = require('../server/openre/live-feed');
const relay = require('../server/integrations/chat-relay-service');
const powerchat = require('../server/integrations/powerchat-platform');
const pages = require('../server/profiles-elsewhere');
const manager = require('../server/streaming/restream-manager');

let server;
(async () => {
    await db.initDb();
    const ore = fake.install();
    const { userId, slotId, ids, channelId } = await fake.person();
    // Backup Twitch is linked to the person's Twitch account and keeps the title there (set on Live, before the move).
    const tw = await db.upsertPlatformConnection(userId, 'twitch', { platform_user_id: 'TWmoved', platform_username: 'moved', channel_url: 'https://twitch.tv/moved' });
    await db.run('UPDATE restream_destinations SET connection_id = ?, keep_title = 1 WHERE id = ?', [tw.id, ids.paused]);
    await ore.move(slotId);
    process.env.LIVE_RESTREAM_BY = 'person';
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);

    // No platform is reached: a bridge the relay starts is only written down.
    const started = new Set();
    relay.startBridge = (_streamId, dest) => { started.add(dest.id); };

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

    // The person, on OpenRestream: Twitch's chat relay off, Kick turned off there, YouTube's kept title off, and a new
    // destination there with its chat relay on and both PowerChat switches off.
    assert.strictEqual((await api('PUT', `/destinations/${ids.twitch}`, { chat_relay: false })).status, 200);
    assert.strictEqual((await api('PUT', `/destinations/${ids.kick}`, { enabled: false })).status, 200);
    assert.strictEqual((await api('PUT', `/destinations/${ids.youtube}`, { keep_title: false })).status, 200);
    const made = await api('POST', '/destinations', { platform: 'custom', name: 'Backup box', server_url: 'rtmps://backup.example.test/app', stream_key: 'backup-key-3344',
        managed_stream_id: slotId, channel_url: 'https://twitch.tv/backupbox', chat_relay: true, powerchat_relay: false, powerchat_count_views: false });
    assert.strictEqual(made.status, 200);
    const fresh = made.body.destination.id;
    assert.strictEqual(((await db.getRestreamDestinationById(fresh)) || {}).stream_key, 'backup-key-3344', 'made there: Live\'s row of its number keeps the key, for the way back');

    // ── The chat relay: the switches as set, the on/off as there ─────────────────────
    const streamId = Number((await db.createStream({ user_id: userId, channel_id: channelId, managed_stream_id: slotId, title: 'On', protocol: 'webrtc' })).lastInsertRowid);
    await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [streamId]);
    await relay.startForStream({ id: streamId, user_id: userId, managed_stream_id: slotId, started_at: new Date().toISOString() });
    assert.deepStrictEqual([...started], [fresh], 'the stream starts: only the relay that is on, of a destination that is on (Twitch off, Kick off there)');
    started.clear();
    await relay.syncForUser(userId);
    assert.deepStrictEqual([...started], [fresh], 'the sync after an edit reads the same: Twitch\'s relay turned off stays off');
    quiet('  ✓ the chat relay reads the switches where the Restream tab wrote them');

    // ── Keep the title: turned off there, or the destination removed there: nothing goes out ──
    assert.strictEqual((await api('DELETE', `/destinations/${ids.paused}`)).status, 200);
    assert.ok(!(await db.getRestreamDestinationById(ids.paused)), 'removed in the tab: Live\'s old row of it goes too, for the way back');
    assert.deepStrictEqual(await pages.keepTitle({ id: slotId, user_id: userId }, 'A new title', { by: userId }), [],
        'YouTube\'s kept title off, Backup Twitch removed there: no title sent');
    quiet('  ✓ keep the title reads the destinations there: off or removed, no title is pushed');

    // ── PowerChat: the relay and view-count switches of a destination made there ─────
    assert.strictEqual(await powerchat.destRelayEnabled(fresh), false, 'its PowerChat relay is off');
    assert.strictEqual(await powerchat.destRelayEnabled(ids.twitch), true);
    manager.getExternalViewerCountsForUser = async () => ({ breakdown: [{ destId: fresh, count: 5 }, { destId: ids.twitch, count: 3 }] });
    assert.strictEqual(await powerchat.totalViewersForStream({ user_id: userId, managed_stream_id: slotId, viewer_count: 2 }), 5, 'its viewers are not counted');
    quiet('  ✓ PowerChat reads its two switches from the ref rows');

    // ── The way back: Live's rows carry the switches as the person left them ──────────
    const row = async (id) => db.getRestreamDestinationById(id);
    assert.deepStrictEqual([Number((await row(ids.twitch)).chat_relay), Number((await row(ids.youtube)).keep_title)], [0, 0], 'on Live\'s rows too');
    await db.run("UPDATE users SET restream_by = 'live' WHERE id = ?", [userId]);
    started.clear();
    await relay.syncForUser(userId);
    assert.ok(!started.has(ids.twitch), 'back on Live: Twitch\'s relay stays off');
    assert.deepStrictEqual((await pages.keepTitle({ id: slotId, user_id: userId }, 'Another title', { by: userId })).filter((r) => r.platform === 'youtube'), [],
        'and the title is not pushed to YouTube');
    quiet('  ✓ the way back keeps Live\'s own switches as the person set them there');

    // ── A Live restart after the way back: the carried feed is not taken back ─────────
    const closed = [];
    const ended = [];
    feed.settings.sfu = { closePlainConsumer: (_room, id) => closed.push(id) };
    client.endSession = async (id, { reason }) => { ended.push([id, reason]); };
    const carried = (kind) => ({ roomId: `stream-${streamId}`, info: { transportId: `t${kind}`, kind },
        transport: { id: `t${kind}`, appData: { openreFeed: { streamId, sessionId: 'ses_kept', kinds: ['video', 'audio'], kind } } } });
    process.env.LIVE_RESTREAM_BY = 'live';   // everybody set back to Live, then Live restarted, mid-stream
    await feed.adopt([carried('video'), carried('audio')]);
    assert.strictEqual(feed.sessionOf(streamId), null, 'not this Live\'s feed: the boot\'s resume restreams it from Live');
    assert.deepStrictEqual([closed.sort(), ended], [['taudio', 'tvideo'], [['ses_kept', 'feed_failed']]], 'its transports closed, its session there ended');
    // Still on OpenRestream: taken back, as before.
    process.env.LIVE_RESTREAM_BY = 'person';
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
    closed.length = 0;
    await feed.adopt([carried('video'), carried('audio')]);
    assert.deepStrictEqual([feed.sessionOf(streamId), closed], ['ses_kept', []], 'a person still on OpenRestream: the feed goes on');
    quiet('  ✓ a restart after the way back closes the carried feed; one still on OpenRestream is kept');

    server.close();
    quiet('openre-own-switches: ok');
    process.exit(0);
})().catch((err) => { console.error(err); if (server) server.close(); process.exit(1); });
