'use strict';
// GET /api/streams/states (server/streaming/routes.js, db.getBroadcastLiveStates): whether the stream a chat "went
// live" line announced is still on (12-23, the owner: Watch still stood on lines of streams over for hours).
//   - a live stream is live; an ended one is not, with its public recording that has a length, or none;
//   - a reconnect that resumed the broadcast in a newer row keeps the first part's line live;
//   - another, later broadcast of the same channel does not;
//   - Media failing is "recording not known yet" (not settled), never "no recording" for good;
//   - a recent end is not settled (a reconnect may still resume it); a failed database read is a 500, never "over".
//   node --import ./test/helpers/pg-preload.mjs test/stream-states-route.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
const quietErr = console.error;

const db = require('../server/db/database');

(async () => {
    await db.initDb();
    // A database kept from an earlier run already has these people: each run's names are its own.
    const run = Date.now().toString(36).slice(-5);
    const mk = async (base) => { const username = `${base}_${run}`; await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') }); return (await db.get('SELECT id FROM users WHERE username = ?', [username])).id; };
    // Live keeps these stamps as UTC text (ov_now()), whatever the session's time zone.
    const at = "to_char((now() AT TIME ZONE 'UTC') - make_interval(mins => ?), 'YYYY-MM-DD HH24:MI:SS')";
    const stream = async (uid, { live = false, startedAgo, endedAgo = null, broadcast = null }) => Number((await db.run(
        `INSERT INTO streams (user_id, title, protocol, is_live, viewer_count, started_at, ended_at, broadcast_id, created_at)
         VALUES (?, 'x', 'webrtc', ?, 0, ${at}, ${live ? 'NULL' : at}, ?, ov_now()) RETURNING id`,
        live ? [uid, 1, startedAgo, broadcast] : [uid, 0, startedAgo, endedAgo, broadcast])).lastInsertRowid);

    const a = await mk('stillon'), b = await mk('overhours'), c = await mk('resumer'), d = await mk('again'), e = await mk('justended');
    const liveId = await stream(a, { live: true, startedAgo: 20 });
    const overVod = await stream(b, { startedAgo: 300, endedAgo: 240 });
    const overNone = await stream(b, { startedAgo: 600, endedAgo: 550 });
    // A broadcast that dropped and came back: the first part ended, a newer row carries the same broadcast.
    const first = await stream(c, { startedAgo: 90, endedAgo: 60 });
    await db.run('UPDATE streams SET broadcast_id = ? WHERE id = ?', [first, first]);
    await stream(c, { live: true, startedAgo: 59, broadcast: first });
    // A row from before broadcast_id, then the same channel live again in a broadcast of its own.
    const oldOne = await stream(d, { startedAgo: 400, endedAgo: 380 });
    await stream(d, { live: true, startedAgo: 5 });
    const recent = await stream(e, { startedAgo: 30, endedAgo: 4 });

    const lookups = require('../server/media-proxy/lookups');
    let asked = null, mediaDown = false;
    lookups.publicPartsForStreams = async (ids, opts) => {
        assert.strictEqual(opts.requireFresh, true, 'the recording is re-authorized now');
        asked = ids;
        if (mediaDown) throw new Error('media down');
        return new Map([[overVod, [{ id: 0, duration_seconds: 0 }, { id: 71, duration_seconds: 3600 }]], [overNone, []], [oldOne, []], [recent, []]]);
    };

    const app = express();
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const get = async (q) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/states?ids=${q}`); return { status: r.status, body: await r.json() }; };
    try {
        const all = [liveId, overVod, overNone, first, oldOne, recent, 999999];
        const r = await get(all.join(','));
        assert.strictEqual(r.status, 200);
        const s = r.body.streams;
        assert.deepStrictEqual(s[liveId], { live: true });
        assert.deepStrictEqual(s[overVod], { live: false, vod_id: 71, settled: true }, 'over, with its recording that has a length');
        assert.deepStrictEqual(s[overNone], { live: false, vod_id: null, settled: true }, 'over hours ago, no recording');
        assert.deepStrictEqual(s[first], { live: true }, 'a resumed broadcast keeps its first line live');
        assert.strictEqual(s[oldOne].live, false, 'a later broadcast of the same channel is not this one');
        assert.deepStrictEqual(s[recent], { live: false, vod_id: null, settled: false }, 'just ended: a reconnect may still resume it');
        assert.strictEqual(s[999999], undefined, 'a stream that does not exist is left out');
        assert.deepStrictEqual([...asked].sort((x, y) => x - y), [overVod, overNone, oldOne, recent].sort((x, y) => x - y), 'Media is asked about ended streams only');

        mediaDown = true;
        const down = (await get(String(overNone))).body.streams[overNone];
        assert.deepStrictEqual(down, { live: false, vod_id: null, settled: false }, 'Media down: not known yet, asked again');
        mediaDown = false;

        assert.strictEqual((await get('x,-1')).status, 400);
        assert.strictEqual(Object.keys((await get(Array.from({ length: 40 }, (_, i) => liveId + i).join(','))).body.streams).length <= 24, true, 'at most 24 a read');

        const real = db.getBroadcastLiveStates;
        db.getBroadcastLiveStates = async () => { throw new Error('db down'); };
        console.error = () => {};
        const failed = await get(String(overVod));
        console.error = quietErr;
        db.getBroadcastLiveStates = real;
        assert.strictEqual(failed.status, 500, 'a failed read is an error, never "over"');
        assert.strictEqual(failed.body.streams, undefined);
        console.log('stream-states-route: live, over with and without a recording, resumed, Media down, db down');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
