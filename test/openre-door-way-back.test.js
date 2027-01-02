'use strict';

// OBS through OpenRestream's RTMP door, while OBS stays connected (OpenRestream docs/rtmp-door.md: ending the door's
// session ends the places only, and the door starts no other one for that connection):
//   1. The way back to Live's own restreaming during a door stream (move.js look): the door's session there is ended
//      first, and Live restreams the stream only once it has ended, never beside it. An end refused, or one that
//      does not come in time: Live restreams nothing of that stream (the door may still feed its places).
//   2. The door's session ended there (openre.session.ended, mirror.js): Live's feed forgets it, so the Restream tab
//      reads no places of it, and Live's stream goes on. Live's own feed session is not touched by that.
// OpenRestream is faked; it ends a session a moment after it is asked to, as its worker does.

const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
delete process.env.LIVE_RESTREAM_BY;
delete process.env.LIVE_OPENRE_HOLD;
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
const move = require('../server/openre/move');
const mirror = require('../server/openre/mirror');
const linked = require('../server/openre/linked-ingest');
const manager = require('../server/streaming/restream-manager');
const client = require('../server/openre/openre-client');
const rtmp = require('../server/streaming/rtmp-server');
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`)));
const sid = (n) => `ses_01J0000000000000000000DR${String(n).padStart(2, '0')}`;

let server;
(async () => {
    await db.initDb();
    const ore = fake.install();
    const { userId, slotId, ids } = await fake.person();
    await ore.move(slotId);
    process.env.LIVE_RESTREAM_BY = 'person';
    Object.assign(feed.settings, { doorLookMs: 20, doorLooks: 10 });

    // OpenRestream's sessions: the door's one of the slot, open until it is asked to end and its worker lets go.
    const sessions = new Map();   // id → { state }
    let door = null;              // the door's open session of the slot, as OpenRestream lists it
    let endMs = 60;               // how long the worker takes to let go after an end is asked for
    let refuseEnd = null;         // an error the end answers with
    const ended = [], announced = [], reads = [];
    client.doorSession = async () => (door && sessions.get(door).state === 'live' ? door : null);
    client.getSession = async (id) => { reads.push(id); const s = sessions.get(id); if (!s) throw Object.assign(new Error('gone'), { status: 404 }); return { id, state: s.state }; };
    client.endSession = async (id, { reason }) => {
        ended.push([id, reason]);
        if (refuseEnd) throw refuseEnd;
        const s = sessions.get(id);
        if (s && endMs !== null) setTimeout(() => { s.state = 'ended'; }, endMs);
    };
    client.announceFeed = async (body) => { announced.push(body); return { status: 201, feed: { session_id: sid(99), source: 'flv' } }; };
    linked.beforeFeed = async () => {};
    const byLive = [];   // [stream, destination, the door's session state at that moment]
    manager.startRestream = async (streamId, dest) => { byLive.push([streamId, dest.id, door && sessions.get(door).state]); return { status: 'starting', attempt: 1 }; };
    manager.getStreamStatus = (streamId) => byLive.filter(([s]) => s === streamId).map(([, destId]) => ({ destId, status: 'live' }));   // Live's restreams, in the tab

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    server = http.createServer(app);
    const base = await listen(server);
    const tab = async (streamId) => {
        const r = await fetch(`${base}/api/restream/status`, { headers: { 'x-test-user': String(userId) } });
        assert.strictEqual(r.status, 200);
        return Object.fromEntries(((await r.json()).statuses[streamId] || []).map((x) => [x.destId, x.status]));
    };
    const refOf = async (id) => (await db.get('SELECT openre_id FROM openre_destination_refs WHERE id = ?', [id])).openre_id;

    // A person moved to OpenRestream whose first stream is watched, live by OBS through the door.
    const moved = async () => {
        await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
        await db.run("INSERT INTO restream_moves (user_id, state, streams_watched) VALUES (?, 'moved', 0) ON CONFLICT (user_id) DO UPDATE SET state = 'moved', back_reason = NULL", [userId]);
        await (await require('../server/openre/destinations').forUser(userId)).ofUser(userId);   // the tab gave them their numbers
    };
    let n = 0;
    const doorStream = async () => {
        await db.run('UPDATE streams SET is_live = 0 WHERE user_id = ?', [userId]);
        const s = Number((await db.getDb().prepare("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at) VALUES (?, ?, 'On', 'rtmp', 1, now()) RETURNING id").get(userId, slotId)).id);
        door = sid(++n);
        sessions.set(door, { state: 'live' });
        rtmp.activeStreams.clear();
        rtmp.activeStreams.set(`doorkey${n}000`, { streamId: s, userId, door: { slotId, userId } });
        await manager.autoStartForStream(s, userId, { protocol: 'rtmp', streamKey: `doorkey${n}000` });
        assert.strictEqual(feed.sessionOf(s), door, 'the door\'s session is the stream\'s');
        // One place live from the door, one not: the watch sends the person back.
        ore.outputs.length = 0;
        ore.outputs.push({ id: `out_${n}a`, session_id: door, destination_id: await refOf(ids.twitch), desired: 'run', state: 'live', live_at: new Date().toISOString(), restart_attempts: 0, max_restart_attempts: 5 });
        ore.outputs.push({ id: `out_${n}b`, session_id: door, destination_id: await refOf(ids.youtube), desired: 'run', state: 'error', last_error: 'connection refused', restart_attempts: 1, max_restart_attempts: 5 });
        return s;
    };

    // ── 1. The way back during a door stream: the door's session ends first, then Live restreams it ─────
    await moved();
    const s1 = await doorStream();
    assert.deepStrictEqual(await tab(s1), { [ids.twitch]: 'live', [ids.youtube]: 'error' }, 'before: the door\'s places in the tab');
    assert.strictEqual(await move.look(s1, userId), 'back');
    await tick(20);
    assert.strictEqual((await db.get('SELECT restream_by FROM users WHERE id = ?', [userId])).restream_by, 'live');
    assert.deepStrictEqual(ended, [[sid(1), 'feed_failed']], 'the door\'s session is ended there');
    assert.ok(byLive.length >= 2, 'Live restreams the stream\'s places itself');
    assert.ok(byLive.some(([, d]) => d === ids.twitch) && byLive.some(([, d]) => d === ids.youtube));
    assert.ok(byLive.every(([s, , state]) => s === s1 && state === 'ended'), 'only once the door\'s session has ended: never two streams to a place');
    assert.ok(reads.includes(sid(1)), 'Live read that it ended');
    assert.deepStrictEqual([feed.sessionOf(s1), feed.stateOf(s1), announced], [null, null, []], 'nothing of the door\'s is read, nothing announced');
    const shown = await tab(s1);
    assert.deepStrictEqual([shown[ids.twitch], shown[ids.youtube]], ['live', 'live'], 'after: the tab shows Live\'s own restreams');
    assert.ok(logs.some((l) => l.includes(`stream ${s1}: the door's session ${sid(1)} no longer feeds its places; OBS stays connected`)));
    console.info('  ✓ the way back during a door stream: the door\'s session ends there first, then Live restreams it; the tab shows Live\'s');

    // ── Its end event comes first: Live does not wait for a read ─────
    await moved();
    byLive.length = 0;
    endMs = null;   // the worker is slow: a read still says live
    const s2 = await doorStream();
    const back = move.look(s2, userId);
    await tick(30);
    assert.deepStrictEqual(byLive, [], 'still live there: Live restreams nothing yet');
    const event = (type, session, revision, reason) => ({ source: 'openre', event_id: `evt_${session}_${revision}`, event_type: type,
        subject: { type: 'ingest_session', id: session, revision },
        payload: { session_id: session, end_reason: reason, ended_at: new Date().toISOString(), external_refs: [{ service: 'live', type: 'managed_stream', id: String(slotId) }] } });
    const deliver = async (e) => { const out = await db.getDb().tx(() => mirror.apply(e)); if (out.after) await out.after(); return out; };
    await deliver(event('openre.session.ended', sid(2), 4, 'end_requested'));   // a read still says live: the event decides
    assert.strictEqual(await back, 'back');
    await tick(20);
    assert.ok(byLive.length >= 2 && byLive.every(([s]) => s === s2), 'Live restreams it once the end event came');
    endMs = 60;
    console.info('  ✓ the door\'s end event wakes the way back at once');

    // ── The end refused, or not coming in time: Live restreams nothing of that stream ─────
    for (const [what, set] of [['refused', () => { refuseEnd = Object.assign(new Error('unavailable'), { status: 503 }); }], ['slow', () => { endMs = null; }]]) {
        await moved();
        byLive.length = 0;
        ended.length = 0;
        const s = await doorStream();
        set();
        assert.strictEqual(await move.look(s, userId), 'back');
        await tick(20);
        assert.deepStrictEqual([ended.length, byLive], [1, []], `${what}: the door may still feed the places, so Live restreams none of them`);
        assert.ok(logs.some((l) => l.includes(`stream ${s}: `) && /ending the door's session .* failed|did not end in time/.test(l)), `${what}: the log says why`);
        refuseEnd = null;
        endMs = 60;
        manager.stopAllForStream(s);
        await tick();
    }
    console.info('  ✓ an end refused or too slow there: Live restreams nothing beside the door');

    // ── 2. The door's session ended there while OBS stays: Live reads it no more, the stream goes on ─────
    await moved();
    const s3 = await doorStream();
    assert.deepStrictEqual(await tab(s3), { [ids.twitch]: 'live', [ids.youtube]: 'error' });
    const out = await deliver(event('openre.session.ended', sid(n), 5, 'end_requested'));
    assert.strictEqual(out.outcome, 'recorded', 'a door session is not mirrored');
    assert.deepStrictEqual([feed.sessionOf(s3), feed.stateOf(s3)], [null, 'fed'], 'its session id dropped, the feed stays');
    assert.deepStrictEqual(await tab(s3), {}, 'the tab shows no place running');
    assert.strictEqual(Number((await db.getStreamById(s3)).is_live), 1, 'Live\'s stream goes on: OBS is still connected');
    assert.ok(logs.some((l) => l.includes(`stream ${s3}: the door's session ${sid(n)} ended there; Live reads its places no more`)));
    // The way back now, with OpenRestream not answering: no session known to Live, none read, so Live restreams nothing.
    byLive.length = 0;
    const lookup = client.doorSession;
    client.doorSession = async () => { throw Object.assign(new Error('unavailable'), { status: 503 }); };
    assert.strictEqual(await move.look(s3, userId), 'back');
    await tick(20);
    assert.deepStrictEqual(byLive, [], 'the door\'s session unread: it may feed the places, Live restreams none');
    assert.ok(logs.some((l) => l.includes(`stream ${s3}: the door's session could not be read`)));
    client.doorSession = lookup;
    await moved();
    // Live's own feed (a stream by port 1935) is not the door's: its end event changes nothing here.
    rtmp.activeStreams.clear();
    const s4 = Number((await db.getDb().prepare("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at) VALUES (?, ?, 'On', 'rtmp', 1, now()) RETURNING id").get(userId, slotId)).id);
    rtmp.activeStreams.set('obskey12345', { streamId: s4, userId });
    await manager.autoStartForStream(s4, userId, { protocol: 'rtmp', streamKey: 'obskey12345' });
    assert.strictEqual(feed.sessionOf(s4), sid(99));
    await deliver(event('openre.session.failed', sid(99), 2, 'worker_lost'));
    assert.strictEqual(feed.sessionOf(s4), sid(99), 'Live\'s own feed session is left as before');
    assert.ok(![...logs, JSON.stringify(feed.list())].some((l) => /obskey12345|doorkey\d+/.test(l)), 'no key is logged or listed');
    console.info('  ✓ the door\'s session ended there, OBS still on: Live drops that session id, the tab shows no place; Live\'s own feed unchanged');

    console.info('openre-door-way-back: all passed');
    server.close();
    process.exit(0);
})().catch((err) => { console.error(err); if (server) server.close(); process.exit(1); });
