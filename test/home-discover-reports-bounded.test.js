/**
 * The home's Discover panel (GET /api/home/discover) checks each after-show report with OpenVibe.Media before it shows it
 * (recap.listRecentRecaps → recap.shownToEveryone → server/media-proxy/hidden-streams.js). A silent Media does not hold
 * the panel: the reports get the 900 ms the digest's report links have, one not answered by then (or one Media answered
 * an error for) is left out, and that shorter answer is kept neither here for the next minute nor by the browser, so the
 * report is back once Media answers. The clips row gets the same 900 ms and the same rule.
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

    // A second streamer's report, only for everyoneOnly below (inserted without a stream_recaps row: Discover never sees it).
    await db.createUser({ username: 'moss', email: 'moss@x', password_hash: 'x', display_name: 'Moss', stream_key: 'moss'.padEnd(32, '0') });
    const uid2 = (await db.get('SELECT id FROM users WHERE username = ?', ['moss'])).id;
    await db.ensureChannel(uid2);
    const sid2 = Number((await db.createStream({ user_id: uid2, channel_id: (await db.getChannelByUserId(uid2)).id, title: 'Day', protocol: 'rtmp' })).lastInsertRowid);
    await db.endStream(sid2);
    await require('../server/rundown/visibility').noteVodVisibility(sid2, 'public');

    // OpenVibe.Media: the recording is public. `silent` makes the per-streamer list (what hidden-streams asks) never answer.
    const media = require('../server/media-client');
    const vods = { vods: [{ id: 71, user_id: uid, stream_id: sid, visibility: 'public', is_public: true, status: 'ready' }], total: 1 };
    let silent = false, failing = false, clipsSilent = false, clipsFailing = false;
    const waiting = [];
    media.listVods = (q = {}) => {
        if ((failing === true || failing === Number(q.user_id)) && q.include_private) return Promise.reject(Object.assign(new Error('Media answered 503'), { status: 503 }));
        return silent && q.include_private ? new Promise((resolve) => { waiting.push(resolve); }) : Promise.resolve(vods);
    };
    const clipRows = { clips: [{ id: 5, title: 'Wave', status: 'ready', visibility: 'public', is_public: true, user_id: uid, created_at: '2026-12-30 10:00:00' }], total: 1 };
    let clipsBody;   // set: Media's next clip-list answer, once (null = an HTTP 200 whose body did not parse, media-client.js request)
    media.listClips = () => (clipsBody !== undefined ? Promise.resolve((() => { const b = clipsBody; clipsBody = undefined; return b; })())
        : clipsFailing ? Promise.reject(Object.assign(new Error('Media answered 502'), { status: 502 }))
        : clipsSilent ? new Promise(() => {}) : Promise.resolve(clipRows));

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
        await hidden.forUser(uid);   // the ask on its way when Media answered, now kept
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
        await hidden.forUser(uid);

        // Media answers an error (a restart refuses, a 503): the report is left out the same way, and that answer is not
        // kept either, so it is back once Media answers.
        hidden._reset();
        failing = true;
        const failed = await discover('errored');
        assert.deepStrictEqual(failed.recaps, [], 'a report Media answered an error for is not shown');
        assert.strictEqual(failed.cache, 'no-store', 'an answer cut short by a Media error is not kept by the browser');
        failing = false;
        const back = await discover('errored');
        assert.deepStrictEqual(back.recaps.map((r) => Number(r.stream_id)), [sid], 'nor here: the report is back once Media answers');

        // Media's clip list does not answer: it does not hold the panel either (its own wait is 30 s), and the empty row is not kept.
        hidden._reset();
        clipsSilent = true;
        const c0 = Date.now();
        const noClips = await Promise.race([discover('clips'), new Promise((r) => setTimeout(r, 4000, null).unref())]);
        const clipsTook = Date.now() - c0;
        assert.ok(noClips, `a silent Media clip list does not hold the Discover panel (no answer in ${clipsTook} ms)`);
        assert.ok(clipsTook < 3000, `the panel answers within the clips' budget (${clipsTook} ms)`);
        assert.deepStrictEqual(noClips.clips, [], 'no clips while Media is silent');
        assert.deepStrictEqual(noClips.recaps.map((r) => Number(r.stream_id)), [sid], 'the reports are still there');
        assert.strictEqual(noClips.cache, 'no-store', 'the empty clips row is not kept by the browser');
        clipsSilent = false;
        const clipsBack = await discover('clips');
        assert.deepStrictEqual(clipsBack.clips.map((c) => Number(c.id)), [5], 'nor here: the clips are back once Media answers');
        assert.strictEqual(clipsBack.cache, 'public, max-age=30');
        clipsFailing = true;
        const clipsErr = await discover('clips-error');
        assert.deepStrictEqual(clipsErr.clips, [], 'a clip list Media answered an error for shows no clips');
        assert.strictEqual(clipsErr.cache, 'no-store', 'and that answer is not kept');
        clipsFailing = false;
        assert.deepStrictEqual((await discover('clips-error')).clips.map((c) => Number(c.id)), [5], 'the clips are back once Media answers');

        // unreadable-clips: Media answers 200 with a body that does not parse (media-client.js gives null). That is no clip
        // list, not an empty one: the row is empty this time and not kept, so the clip is there a second later.
        clipsBody = null;
        const unreadable = await discover('clips-unreadable');
        assert.deepStrictEqual(unreadable.clips, [], 'an unreadable clip list shows no clips');
        assert.deepStrictEqual(unreadable.recaps.map((r) => Number(r.stream_id)), [sid], 'the reports are complete');
        assert.strictEqual(unreadable.cache, 'no-store', 'an unreadable clip list is not kept by the browser');
        assert.deepStrictEqual((await discover('clips-unreadable')).clips.map((c) => Number(c.id)), [5], 'nor here: the clip is back on the next request');
        clipsBody = { total: 3 };
        assert.strictEqual((await discover('clips-no-list')).cache, 'no-store', 'an answer without a clips list is not kept either');
        // A real empty list is an answer: kept as before.
        clipsBody = { clips: [], total: 0 };
        const none = await discover('clips-none');
        assert.deepStrictEqual(none.clips, []);
        assert.strictEqual(none.cache, 'public, max-age=30', 'Media saying there are no clips is kept');

        // audience-read-recovery: Media answers, but Live's own read of the recording's audience fails once. That is not
        // known, not Only me: the report is left out this time and the answer is not kept, so it is back on the next request.
        const realGet = db.get;
        let throwsLeft = 1;
        db.get = function (sql, ...rest) {
            if (throwsLeft > 0 && /SELECT vod_audience FROM rundown_visibility/.test(String(sql))) { throwsLeft -= 1; return Promise.reject(new Error('connection reset')); }
            return realGet.call(this, sql, ...rest);
        };
        try {
            const unread = await discover('audience');
            assert.strictEqual(throwsLeft, 0, 'the audience read failed');
            assert.deepStrictEqual(unread.recaps, [], 'a report whose audience could not be read is not shown');
            assert.strictEqual(unread.cache, 'no-store', 'and that shorter list is not kept by the browser');
            const recovered = await discover('audience');
            assert.deepStrictEqual(recovered.recaps.map((r) => Number(r.stream_id)), [sid], 'nor here: the report is back once the read works');
        } finally { db.get = realGet; }
        // The fail-closed answer for everyone else is unchanged: a failed read still reads as Only me.
        throwsLeft = 1;
        db.get = function (sql, ...rest) {
            if (throwsLeft > 0 && /SELECT vod_audience FROM rundown_visibility/.test(String(sql))) { throwsLeft -= 1; return Promise.reject(new Error('connection reset')); }
            return realGet.call(this, sql, ...rest);
        };
        try {
            assert.strictEqual((await require('../server/rundown/visibility').effective(sid)).audience, 'private', 'effective() still fails closed');
        } finally { db.get = realGet; }
        // A confirmed Only me recording is left out and that answer is kept: it is the whole list.
        await db.run("UPDATE rundown_visibility SET vod_audience = 'private' WHERE stream_id = ?", [sid]);
        const privateOne = await discover('audience-private');
        assert.deepStrictEqual(privateOne.recaps, [], 'an Only me report is not shown');
        assert.strictEqual(privateOne.cache, 'public, max-age=30', 'and that answer is kept');
        await db.run("UPDATE rundown_visibility SET vod_audience = 'public' WHERE stream_id = ?", [sid]);

        // everyoneOnly: a report it knows is not everyone's (no such stream) does not make a list short, and neither does
        // an unanswered one after `limit` shown rows; an unanswered one inside them does.
        const { everyoneOnly } = require('../server/recap/recap');
        let lateCalls = 0;
        const onLate = () => { lateCalls += 1; };
        hidden._reset();
        assert.deepStrictEqual((await everyoneOnly([{ stream_id: sid }, { stream_id: 999999 }], 6, { budgetMs: 900, onLate })).map((r) => r.stream_id), [sid]);
        assert.strictEqual(lateCalls, 0, 'a report that is not everyone\'s does not cut the list short');
        await hidden.forUser(uid);
        failing = true;
        hidden._reset();
        await everyoneOnly([{ stream_id: sid }], 6, { budgetMs: 900, onLate });
        assert.strictEqual(lateCalls, 1, 'a report Media answered an error for cuts the list short');
        hidden._reset();
        failing = Number(uid2);
        assert.deepStrictEqual((await everyoneOnly([{ stream_id: sid }, { stream_id: sid2 }], 1, { budgetMs: 900, onLate })).map((r) => r.stream_id), [sid]);
        assert.strictEqual(lateCalls, 1, 'an unanswered report after the shown ones changes nothing');
        assert.deepStrictEqual((await everyoneOnly([{ stream_id: sid2 }, { stream_id: sid }], 1, { budgetMs: 900, onLate })).map((r) => r.stream_id), [sid]);
        assert.strictEqual(lateCalls, 2, 'one before them does');
        failing = false;
    } finally { server.close(); }

    say('home discover: a silent or failing Media costs the reports and clips 900 ms, not the panel, and the cut answer is not kept');
    process.exit(0);
})().catch((err) => { say(err); process.exit(1); });
