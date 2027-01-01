'use strict';

// The Restream tab on OpenRestream keeps Live's own switches of a destination (the chat relay and its channel, keep
// the title and its error, PowerChat's two switches, the linked account) in openre_destination_refs
// (server/openre/destinations.js). This checks what they do, not that they are saved: the chat relay, keep the title,
// the linked account and PowerChat act on what the tab saved for a person on OpenRestream, not on Live's old rows
// (which stay as they were moved). OpenRestream is a stand-in (test/helpers/openre-destinations-fake.js).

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
const feed = require('../server/openre/live-feed');
const destinations = require('../server/openre/destinations');
const manager = require('../server/streaming/restream-manager');
const relay = require('../server/integrations/chat-relay-service');
const pc = require('../server/integrations/powerchat-platform');
const pages = require('../server/profiles-elsewhere');
const { linkedConnection } = require('../server/profiles-elsewhere/linked');

// No socket to Twitch, Kick or YouTube: a bridge is its entry in relay.bridges.
relay._connectTwitch = () => {};
relay._connectKick = async () => {};
relay._connectYouTube = async () => {};

let server;
(async () => {
    await db.initDb();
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

    // The person is on OpenRestream, their destinations moved there; a stream of the slot is live.
    const ore = fake.install();
    await ore.move(slotId);
    process.env.LIVE_RESTREAM_BY = 'person';
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
    const rowsBefore = (await db.getRestreamDestinationsByUserId(userId)).map((r) => JSON.stringify(r)).sort();
    assert.strictEqual((await api('GET', `/destinations?managed_stream_id=${slotId}`)).body.destinations.length, 6, 'the tab opened: the moved six');
    feed.start = async () => 'fed';
    const streamId = Number((await db.createStream({ user_id: userId, channel_id: channelId, managed_stream_id: slotId, title: 'On', protocol: 'webrtc' })).lastInsertRowid);
    await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [streamId]);
    const stream = await db.getStreamById(streamId);
    const bridged = () => [...relay.bridges.values()].filter((b) => b.streamId === streamId).map((b) => b.destId).sort((a, b) => a - b);

    // ── The chat relay ───────────────────────────────────────────────────────────────
    await relay.startForStream(stream);
    assert.deepStrictEqual(bridged(), [ids.twitch, ids.kick].sort((a, b) => a - b), 'go-live: the moved relays (Twitch, Kick) bridge');

    const off = await api('PUT', `/destinations/${ids.twitch}`, { chat_relay: false });
    assert.strictEqual(off.status, 200);
    await relay.syncForUser(userId);
    assert.ok(!relay.hasBridge(streamId, ids.twitch), 'relay turned off mid-stream: the bridge stays off (the old Live row said on)');

    const on = await api('PUT', `/destinations/${ids.youtube}`, { chat_relay: true });
    assert.strictEqual(on.status, 200);
    await relay.syncForUser(userId);
    assert.ok(relay.hasBridge(streamId, ids.youtube), 'relay turned on mid-stream: it bridges (the old Live row said off)');

    const made = await api('POST', '/destinations', { platform: 'kick', name: 'Second Kick', server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app', stream_key: 'kick-second-0099', managed_stream_id: slotId,
        channel_url: 'https://kick.com/secondone', chat_relay: true, powerchat_relay: false, powerchat_count_views: false });
    assert.strictEqual(made.status, 200, JSON.stringify(made.body));
    const newId = made.body.destination.id;
    await relay.syncForUser(userId);
    assert.ok(relay.hasBridge(streamId, newId), 'a new destination with the relay on (no Live row): it bridges');
    assert.strictEqual(relay.bridges.get(`${streamId}:${newId}`).channelUrl, 'https://kick.com/secondone');

    relay.stopForStream(streamId);
    await relay.startForStream(stream);
    assert.deepStrictEqual(bridged(), [ids.youtube, ids.kick, newId].sort((a, b) => a - b), 'the next go-live bridges what the tab saved');

    // A read that fails (OpenRestream not answering) leaves the bridges as they are, and the call does not throw.
    const realList = require('../server/openre/openre-client').outputs.list;
    require('../server/openre/openre-client').outputs.list = async () => { throw Object.assign(new Error('down'), { status: 503 }); };
    destinations._defs.clear();
    await relay.syncForUser(userId);
    assert.deepStrictEqual(bridged(), [ids.youtube, ids.kick, newId].sort((a, b) => a - b), 'OpenRestream down: no bridge stopped');
    require('../server/openre/openre-client').outputs.list = realList;
    quiet('  ✓ the chat relay bridges what the Restream tab saved: off stays off, on and new ones bridge');

    // ── PowerChat's switches ─────────────────────────────────────────────────────────
    assert.strictEqual(await pc.destRelayEnabled(ids.kick, userId), false, 'moved with PowerChat relay off');
    const forwarded = [];
    const realForward = pc.forwardChat;
    pc.forwardChat = async (uid, line) => { forwarded.push([uid, line.message]); };
    const kickBridge = { streamId, destId: ids.kick, platform: 'kick' };
    await relay._relayFollowUps(kickBridge, 'bob', '[Kick] bob', 'first', {}, 'm1', 'powerchat');
    assert.deepStrictEqual(forwarded, [], 'PowerChat relay off: the line is not forwarded');
    assert.strictEqual((await api('PUT', `/destinations/${ids.kick}`, { powerchat_relay: true })).status, 200);
    assert.strictEqual(await pc.destRelayEnabled(ids.kick, userId), true, 'turned on in the tab: on (the old Live row said off)');
    await relay._relayFollowUps(kickBridge, 'bob', '[Kick] bob', 'second', {}, 'm2', 'powerchat');
    assert.deepStrictEqual(forwarded, [[userId, 'second']], 'and relayed lines go to PowerChat');
    assert.strictEqual(await pc.destRelayEnabled(newId, userId), false, 'a new destination with PowerChat relay off (no Live row): off');
    await relay._relayFollowUps({ streamId, destId: newId, platform: 'kick' }, 'amy', '[Kick] amy', 'third', {}, 'm3', 'powerchat');
    assert.deepStrictEqual(forwarded, [[userId, 'second']], 'its lines are not forwarded');
    pc.forwardChat = realForward;

    const realCounts = manager.getExternalViewerCountsForUser;
    manager.getExternalViewerCountsForUser = async () => ({ breakdown: [{ destId: newId, count: 5 }, { destId: ids.twitch, count: 7 }] });
    assert.strictEqual(await pc.totalViewersForStream({ user_id: userId, managed_stream_id: slotId, viewer_count: 1 }), 8, 'a new destination not counted: its viewers are left out');
    assert.strictEqual((await api('PUT', `/destinations/${ids.twitch}`, { powerchat_count_views: false })).status, 200);
    assert.strictEqual(await pc.totalViewersForStream({ user_id: userId, managed_stream_id: slotId, viewer_count: 1 }), 1, 'turned off in the tab: left out too');
    manager.getExternalViewerCountsForUser = realCounts;
    quiet('  ✓ PowerChat\'s relay and count switches are the ones the tab saved');

    // ── Keep the title, and where its error lands ─────────────────────────────────────
    const realYt = pages.sites.youtube.connection;
    pages.sites.youtube.connection = async () => null;   // the link went away: the title cannot go there
    const slot = { id: slotId, user_id: userId };
    const kept = await pages.keepTitle(slot, 'A new title', { by: userId });
    assert.deepStrictEqual(kept.map((r) => [r.platform, r.destination_id]), [['youtube', ids.youtube]], 'moved with keep the title on');
    const shown = (await api('GET', `/destinations?managed_stream_id=${slotId}`)).body.destinations.find((d) => d.id === ids.youtube);
    assert.strictEqual(shown.page_error, 'YouTube is not linked on this slot any more. Link it again.', 'the error is on the tab\'s row');
    assert.strictEqual((await api('PUT', `/destinations/${ids.youtube}`, { keep_title: false })).status, 200);
    assert.deepStrictEqual(await pages.keepTitle(slot, 'Another title', { by: userId }), [], 'turned off in the tab: no title goes there (the old Live row said on)');
    pages.sites.youtube.connection = realYt;
    quiet('  ✓ keep the title follows the tab\'s switch, and its error shows on the tab');

    // ── The linked account ────────────────────────────────────────────────────────────
    const oauth = require('../server/integrations/platform-oauth');
    const realToken = oauth.getValidAccessToken;
    oauth.getValidAccessToken = async () => 'fake-token';
    const linked = await linkedConnection('youtube', userId, slotId);
    assert.strictEqual(linked && linked.destination_id, ids.youtube, 'the linked YouTube destination');
    assert.strictEqual((await api('DELETE', `/destinations/${ids.youtube}`)).status, 200);
    assert.strictEqual(await linkedConnection('youtube', userId, slotId), null, 'deleted in the tab: no account linked on the slot (the old Live row still named it)');
    oauth.getValidAccessToken = realToken;
    quiet('  ✓ the slot\'s linked account is the one on the tab\'s destinations');

    // Live's rows keep only Live's own switches as the tab last set them, for the way back (destinations.js saveOwn), and lose
    // a place removed in the tab; the rest of what is OpenRestream's (name, address, on, quality) waits for the way back.
    const OWN = ['channel_url', 'chat_relay', 'keep_title', 'page_error', 'powerchat_relay', 'powerchat_count_views', 'connection_id', 'updated_at', 'revision'];
    const without = (r) => JSON.stringify(Object.entries(typeof r === 'string' ? JSON.parse(r) : r).filter(([k]) => !OWN.includes(k)));
    const after = await db.getRestreamDestinationsByUserId(userId);
    assert.deepStrictEqual(after.filter((r) => r.id !== newId).map(without).sort(), rowsBefore.filter((r) => JSON.parse(r).id !== ids.youtube).map(without).sort(), 'Live\'s rows: nothing of OpenRestream\'s written');
    assert.strictEqual(after.find((r) => r.id === newId).stream_key, 'kick-second-0099', 'a place made in the tab: its row here keeps the key OpenRestream never gives back');

    // Somebody on Live: PowerChat reads Live's row, as before.
    process.env.LIVE_RESTREAM_BY = 'live';
    assert.strictEqual(await pc.destRelayEnabled(ids.kick, userId), true, 'back on Live: as the person last set it in the tab');
    await db.run('UPDATE restream_destinations SET powerchat_relay = 0 WHERE id = ?', [ids.kick]);
    assert.strictEqual(await pc.destRelayEnabled(ids.kick, userId), false, 'on Live: Live\'s row (PowerChat relay off)');
    assert.strictEqual(await pc.destRelayEnabled(ids.kick), false, 'no person named: Live\'s row');
    quiet('  ✓ a person on Live: Live\'s rows, as before');

    relay.stopForStream(streamId);
    server.close();
    quiet('openre-restream-tab-effects: ok');
    process.exit(0);
})().catch((err) => { console.error(err); if (server) server.close(); process.exit(1); });
