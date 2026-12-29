/**
 * #1655 review of c4a19b70, point 6: after a recording was made private in Media, its stream's moment JPEG still passed
 * the picture gate at +1 s and only went 404 at +61 s: server/media-proxy/hidden-streams.js keeps each person's answer
 * 60 s, and nothing dropped it when Live heard of the change. Now every path by which Live hears that a recording changed
 * who may see it (rundown/visibility.js noteVodChange: Media's object.visibility_changed event, Live's own VOD pages in
 * media-proxy/vods.js, an agent stream's recordings made private in agent-streams/recording-privacy.js) drops the
 * owner's kept answer first, so the very next request asks Media. No clock is moved: on the old code each 404 below is
 * a 200 for another minute.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/moment-picture-follows-recording.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
const say = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) say(...a); };
console.warn = () => {};

const db = require('../server/db/database');

(async () => {
    await db.initDb();
    for (const [id, name] of [[981, 'piccaro'], [982, 'picdana']]) {
        await db.getDb().prepare('INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)')
            .run(id, name, name, name.padEnd(32, 'k'));
    }
    const pictures = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-picture-follows-'));
    const FRAME = '20-3f2b8c1e-9a4d-4e7b-8c21-5d6f7a8b9c0d.jpg';
    const past = '2026-12-20 10:00:00';
    const stream = async (userId, vodId) => {
        const id = Number((await db.run('INSERT INTO streams (user_id, is_live, title, started_at, ended_at) VALUES (?, 0, ?, ?, ?) RETURNING id',
            [userId, `stream of vod ${vodId}`, past, past])).lastInsertRowid);
        await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 600, ?)", [id, vodId]);
        fs.mkdirSync(path.join(pictures, String(id)));
        fs.writeFileSync(path.join(pictures, String(id), '20.jpg'), 'jpeg');
        fs.writeFileSync(path.join(pictures, String(id), FRAME), 'jpeg');
        return id;
    };
    const A = await stream(981, 9101), B = await stream(981, 9102), C = await stream(981, 9103), D = await stream(982, 9201);

    // OpenVibe.Media, as the recordings are now.
    const media = require('../server/media-client');
    const vis = { 9101: 'public', 9102: 'public', 9103: 'public', 9201: 'public' };
    const streamOf = { 9101: A, 9102: B, 9103: C, 9201: D };
    const owner = { 9101: 981, 9102: 981, 9103: 981, 9201: 982 };
    const asked = { 981: 0, 982: 0 };
    media.listVods = async (q = {}) => {
        if (q.include_private) asked[Number(q.user_id)] = (asked[Number(q.user_id)] || 0) + 1;
        const list = Object.keys(vis).map(Number).filter((id) => owner[id] === Number(q.user_id) && (q.include_private || vis[id] === 'public'))
            .map((id) => ({ id, user_id: owner[id], stream_id: streamOf[id], visibility: vis[id], is_public: vis[id] === 'public', status: 'ready' }));
        return { vods: list.slice(Number(q.offset) || 0, (Number(q.offset) || 0) + (Number(q.limit) || 50)), total: list.length };
    };

    const hidden = require('../server/media-proxy/hidden-streams');
    const outcomes = require('../server/media-proxy/outcomes');
    const visibility = require('../server/rundown/visibility');
    const express = require('express');
    const app = express();
    app.use('/data/ai-moments', hidden.pictureGate, express.static(pictures, { maxAge: '5m', index: false }));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const get = async (p) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`); await r.text(); return { status: r.status, cache: r.headers.get('cache-control') }; };
    const both = async (sid) => [(await get(`/data/ai-moments/${sid}/20.jpg`)).status, (await get(`/data/ai-moments/${sid}/${FRAME}`)).status];
    const gone = async (sid, why) => {
        for (const name of ['20.jpg', FRAME]) {
            const r = await get(`/data/ai-moments/${sid}/${name}`);
            assert.strictEqual(r.status, 404, `${why}: ${name} is not served on the kept answer`);
            assert.strictEqual(r.cache, 'no-store', `${why}: and not kept by a cache either`);
        }
    };
    let n = 0;
    const evt = () => `evt_01HQZX9K3M5N7P8R9T0V1W${String(n++).padStart(2, '0')}`;

    try {
        // Every picture is public, and the answer is kept (a repeat does not ask Media again).
        for (const sid of [A, B, C, D]) assert.deepStrictEqual(await both(sid), [200, 200], `stream ${sid} public`);
        const keptAsks = asked[981];
        assert.deepStrictEqual(await both(A), [200, 200]);
        assert.strictEqual(asked[981], keptAsks, 'a repeat inside 60 s is answered from the kept answer');

        // 1. Media's event, naming the stream: the next request already gets 404.
        vis[9101] = 'private';
        const heard = await outcomes.handle({ event: 'object.visibility_changed', eventId: evt(),
            data: { kind: 'vod', object_id: 9101, stream_id: A, visibility: 'private' } });
        assert.strictEqual(heard.applied, true);
        await gone(A, 'made private in Media (its event)');
        assert.deepStrictEqual(await both(B), [200, 200], 'the person\'s other public stream still shows');

        // Only the owner's answer went: another person's kept answer stays (no extra Media ask for them).
        const otherAsks = asked[982];
        assert.deepStrictEqual(await both(D), [200, 200]);
        assert.strictEqual(asked[982], otherAsks, 'another person\'s kept answer is kept');

        // 2. Media's event without the stream: the part named in stream_history finds the owner.
        vis[9102] = 'unlisted';
        await outcomes.handle({ event: 'object.visibility_changed', eventId: evt(), data: { kind: 'vod', object_id: 9102, visibility: 'unlisted' } });
        await gone(B, 'made link-only in Media, event without its stream');

        // 3. Live's own pages and an agent stream made private call noteVodChange after Media took the change.
        vis[9103] = 'private';
        await visibility.noteVodChange(9103, C, 'private', []);
        await gone(C, 'made private on Live\'s own VOD page');

        // 3b. The change lands while a read that began before it is still waiting on Media: that read's (older) answer
        // is never kept for the requests after the change.
        vis[9101] = 'public'; vis[9102] = 'public'; vis[9103] = 'public';
        hidden._reset();
        const realList = media.listVods;
        let release; const held = new Promise((r) => { release = r; });
        let entered; const inside = new Promise((r) => { entered = r; });
        media.listVods = async (q) => { const answer = await realList(q); entered(); await held; return answer; };
        const before = get(`/data/ai-moments/${A}/20.jpg`);
        await inside;                         // Media has answered "public" for that read; it is not done yet
        media.listVods = realList;
        vis[9101] = 'private';
        await outcomes.handle({ event: 'object.visibility_changed', eventId: evt(), data: { kind: 'vod', object_id: 9101, stream_id: A, visibility: 'private' } });
        release();
        assert.strictEqual((await before).status, 200, 'the request made before the change is answered as it was asked');
        await gone(A, 'made private while an older read was on its way');

        // 4. The owner cannot be read: every kept answer goes, never "nobody's".
        assert.deepStrictEqual(await both(D), [200, 200], 'the other person\'s picture is public and kept');
        vis[9201] = 'private';
        const realGet = db.get;
        db.get = async (sql, ...rest) => {
            if (/FROM streams WHERE id = \?/.test(sql) && !/streams s/.test(sql) && db.get.failOnce) { db.get.failOnce = false; throw new Error('database unreachable'); }
            return realGet(sql, ...rest);
        };
        db.get.failOnce = true;
        try { await hidden.forgetRecording(9201, D); } finally { db.get = realGet; }
        await gone(D, 'owner lookup failed');

        // A recording Live knows nothing of: also every kept answer.
        vis[9201] = 'public';
        hidden._reset();
        assert.deepStrictEqual(await both(D), [200, 200], 'public again, asked again');
        vis[9201] = 'private';
        await hidden.forgetRecording(999999, null);
        await gone(D, 'a recording of no known stream');
    } finally {
        server.close();
        fs.rmSync(pictures, { recursive: true, force: true });
    }
    say('moment-picture-follows-recording: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
