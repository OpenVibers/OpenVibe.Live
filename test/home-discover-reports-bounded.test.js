/**
 * The home's Discover panel (GET /api/home/discover) checks each after-show report with OpenVibe.Media before it shows it
 * (recap.listRecentRecaps → recap.shownToEveryone → server/media-proxy/hidden-streams.js). A silent Media does not hold
 * the panel: the reports get the 900 ms the digest's report links have, one not answered by then is left out, and that
 * shorter answer is kept neither here for the next minute nor by the browser, so the report is back once Media answers.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/home-discover-reports-bounded.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OV_NETWORK_INTERNAL_URL = 'http://127.0.0.1:9';
const say = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) say(...a); };
console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');

(async () => {
    await db.initDb();
    await db.createUser({ username: 'wren', email: 'wren@x', password_hash: 'x', display_name: 'Wren', stream_key: 'wren'.padEnd(32, '0') });
    const uid = (await db.get('SELECT id FROM users WHERE username = ?', ['wren'])).id;
    await db.ensureChannel(uid);
    const channel = await db.getChannelByUserId(uid);
    const sid = Number((await db.createStream({ user_id: uid, channel_id: channel.id, title: 'Night', protocol: 'rtmp' })).lastInsertRowid);
    await db.endStream(sid);
    await db.run("UPDATE streams SET started_at = datetime('now', '-3 hours'), duration_seconds = 3600 WHERE id = ?", [sid]);
    await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 3600, 71)", [sid]);
    await require('../server/rundown/visibility').noteVodVisibility(sid, 'public');
    const json = { stream: { id: sid, title: 'Night', duration_seconds: 3600, peak_viewers: 4, ended_at: '2026-12-20 10:00:00' },
        write: { headline: 'Wren went an hour', summary: 's', grade: 'A' }, chat: { messages: 3 }, vod: null, streamer: { id: uid, username: 'wren', display_name: 'Wren' } };
    await db.run(`INSERT INTO stream_recaps (stream_id, user_id, json, ai, created_at) VALUES (?, ?, ?, 1, datetime('now', '-5 minutes'))`, [sid, uid, JSON.stringify(json)]);

    // OpenVibe.Media: the recording is public. `silent` makes the per-streamer list (what hidden-streams asks) never answer.
    const media = require('../server/media-client');
    const vods = { vods: [{ id: 71, user_id: uid, stream_id: sid, visibility: 'public', is_public: true, status: 'ready' }], total: 1 };
    let silent = false;
    const waiting = [];
    media.listVods = (q = {}) => (silent && q.include_private ? new Promise((resolve) => { waiting.push(resolve); }) : Promise.resolve(vods));
    media.listClips = async () => ({ clips: [], total: 0 });

    const express = require('express');
    const app = express();
    app.use('/api/home', require('../server/home/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const discover = (channel) => fetch(`http://127.0.0.1:${server.address().port}/api/home/discover?channel=${channel}`)
        .then(async (r) => ({ ...(await r.json()), cache: r.headers.get('cache-control') }));
    const hidden = require('../server/media-proxy/hidden-streams');
    try {
        const shown = await discover('first');
        assert.deepStrictEqual(shown.recaps.map((r) => Number(r.stream_id)), [sid], 'Media answers: the report is on Discover');

        // Media goes silent (it would wait 5 s a page, and here it never answers).
        hidden._reset();
        silent = true;
        const t0 = Date.now();
        const slow = await Promise.race([discover('later'), new Promise((r) => setTimeout(r, 4000, null).unref())]);
        const took = Date.now() - t0;
        assert.ok(slow, `a silent Media does not hold the Discover panel (no answer in ${took} ms)`);
        assert.ok(took < 3000, `the panel answers within the reports' budget (${took} ms)`);
        assert.ok(waiting.length > 0, 'Media was asked');
        assert.deepStrictEqual(slow.recaps, [], 'a report Media did not vouch for in time is not shown');
        assert.strictEqual(slow.cache, 'no-store', 'nor kept by the browser or a cache on the way');

        // Media answers late: the next reader of the same panel gets the report, not the shorter answer kept for a minute.
        silent = false;
        for (const resolve of waiting) resolve(vods);
        await new Promise((r) => setTimeout(r, 50));
        const after = await discover('later');
        assert.deepStrictEqual(after.recaps.map((r) => Number(r.stream_id)), [sid], 'the cut-short answer was not kept');
        // A full answer is kept as before (60 s).
        hidden._reset();
        silent = true;
        const kept = await discover('later');
        assert.deepStrictEqual(kept.recaps.map((r) => Number(r.stream_id)), [sid], 'a full answer is kept');
        assert.strictEqual(kept.cache, 'public, max-age=30');
        silent = false;
        for (const resolve of waiting) resolve(vods);
    } finally { server.close(); }

    say('home discover: a silent Media costs the reports 900 ms, not the panel, and the cut answer is not kept');
    process.exit(0);
})().catch((err) => { say(err); process.exit(1); });
