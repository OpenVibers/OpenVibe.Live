/**
 * A silent OpenVibe.Media does not hold the channel's report list or a report's "more" (server/recap/routes.js): each
 * report a stranger sees is checked with Media (recap.shownToEveryone), and those checks get a time budget
 * (recap.everyoneOnlyWithin). What this proves, over HTTP:
 *   - while Media answers, both lists are whole and the channel list is publicly cacheable;
 *   - while Media is silent, the list and the streamer's own private report answer within the budget, show no report
 *     that was not checked, and a cut list is kept by no shared cache; two lists at once ask Media once;
 *   - Media's late answer is not used for the answer already sent, and the next reader gets the whole list;
 *   - a budget-cut row counts against `complete` only when it could have been among the first `limit`;
 *   - a row Media failed on (503, or no list) or whose audience could not be read is left out and also makes the list
 *     not whole; a deleted stream is a known no;
 *   - a negative `limit` and a failed read answer instead of leaving the request open.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/recap-lists-media-budget.test.js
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
    require('../server/chat/chat-reads').streamStats = async () => ({ messages: 0, chatters: 0, sounds: 0 });
    require('../server/chat/chat-reads').topChatters = async () => [];
    const visibility = require('../server/rundown/visibility');
    const person = async (id, username) => {
        await db.getDb().prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
            VALUES (?, ?, ?, ?, 'x', 'streamer', '2025-01-01 00:00:00')`).run(id, username, username, `${username}@x`);
        await db.ensureChannel(id);
        return (await db.getChannelByUserId(id)).id;
    };
    let minutes = 0;
    const night = async (uid, channelId, audience) => {
        const id = Number((await db.createStream({ user_id: uid, channel_id: channelId, title: 'Night', protocol: 'rtmp' })).lastInsertRowid);
        await db.endStream(id);
        await db.run("UPDATE streams SET started_at = datetime('now', '-3 hours'), duration_seconds = 3600 WHERE id = ?", [id]);
        await visibility.noteVodVisibility(id, audience);
        const json = { stream: { id, title: 'Night', duration_seconds: 3600, peak_viewers: 2, ended_at: '2026-12-20 10:00:00' },
            write: { headline: `Night ${id}`, summary: 's', grade: 'B' }, chat: { messages: 1 }, vod: null, streamer: { id: uid, username: 'x', display_name: 'x' } };
        minutes += 1;
        await db.run(`INSERT INTO stream_recaps (stream_id, user_id, json, ai, created_at) VALUES (?, ?, ?, 1, datetime('now', ?))`, [id, uid, JSON.stringify(json), `-${100 - minutes} minutes`]);   // made later, newer
        return id;
    };
    const gale = await person(82, 'gale'), hale = await person(83, 'hale');
    const open = [await night(82, gale, 'public'), await night(82, gale, 'public'), await night(82, gale, 'public')];
    const own = await night(82, gale, 'private');   // the streamer's own report: Only me
    const haleOpen = await night(83, hale, 'public');

    // OpenVibe.Media: nothing was recorded, so nothing is hidden; `silent` holds a person's asks until they are let go.
    const media = require('../server/media-client');
    const silent = new Set(), waiting = [];
    let asked = 0;
    media.listVods = (q = {}) => {
        if (q.include_private) asked++;
        if (q.include_private && silent.has(Number(q.user_id))) return new Promise((resolve) => { waiting.push(resolve); });
        return Promise.resolve({ vods: [], total: 0 });
    };
    media.listClips = async () => ({ clips: [], total: 0 });
    const hidden = require('../server/media-proxy/hidden-streams');

    const express = require('express');
    const app = express();
    app.use((req, res, next) => { if (req.headers['x-as']) req.user = { id: Number(req.headers['x-as']) }; next(); });
    app.use('/api/recap', require('../server/recap/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const get = async (p, as) => {
        const t0 = Date.now();
        const out = await Promise.race([
            fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: as ? { 'x-as': String(as) } : {} })
                .then(async (r) => ({ status: r.status, cache: r.headers.get('cache-control'), body: await r.json() })),
            new Promise((r) => setTimeout(r, 4000, null).unref()),
        ]);
        assert.ok(out, `${p} answered (it waited ${Date.now() - t0} ms)`);
        return { ...out, ms: Date.now() - t0 };
    };
    const ids = (list) => list.map((r) => Number(r.stream_id));
    const newestFirst = [...open].reverse();

    try {
        // Media answers: the whole lists.
        let list = await get('/api/recap/channel/gale');
        assert.deepStrictEqual(ids(list.body.recaps), newestFirst, 'the channel list, newest first');
        assert.strictEqual(list.cache, 'public, max-age=60', 'a whole list may be kept a minute');
        let report = await get(`/api/recap/${own}`, 82);
        assert.strictEqual(report.status, 200);
        assert.deepStrictEqual(ids(report.body.more), newestFirst, '"more" beside the streamer\'s own report');
        report = await get(`/api/recap/${open[2]}`);
        assert.strictEqual(report.status, 200);
        assert.deepStrictEqual(ids(report.body.more), [open[1], open[0]]);
        assert.strictEqual(report.cache, 'public, max-age=120', 'a report everybody reads, with its whole "more", is cacheable');

        // Media goes silent (it would wait 5 s a page). Two lists at once: both answer within the budget, show nothing
        // unchecked, are cached nowhere shared, and ask Media once between them.
        hidden._reset(); silent.add(82); asked = 0;
        const [a, b] = await Promise.all([get('/api/recap/channel/gale'), get('/api/recap/channel/gale')]);
        for (const r of [a, b]) {
            assert.ok(r.ms < 3000, `a silent Media does not hold the channel list (${r.ms} ms)`);
            assert.strictEqual(r.status, 200);
            assert.deepStrictEqual(r.body.recaps, [], 'no report that was not checked');
            assert.strictEqual(r.cache, 'private, no-store', 'a cut list is kept by no shared cache');
        }
        assert.strictEqual(asked, 1, 'two lists at once ask Media once');

        // The streamer's own private report needs no Media for itself; its "more" does, and gets the same budget.
        report = await get(`/api/recap/${own}`, 82);
        assert.ok(report.ms < 3000, `a silent Media does not hold the report's "more" (${report.ms} ms)`);
        assert.strictEqual(report.status, 200);
        assert.strictEqual(Number(report.body.recap.stream.id), own, 'the report itself is there');
        assert.deepStrictEqual(report.body.more, [], 'and "more" shows nothing unchecked');
        assert.strictEqual(report.cache, 'private, no-store');

        // Media answers late: the next reader gets the whole list (the late answer was kept), cacheable again.
        silent.delete(82);
        for (const resolve of waiting.splice(0)) resolve({ vods: [], total: 0 });
        await new Promise((r) => setTimeout(r, 50));
        list = await get('/api/recap/channel/gale');
        assert.deepStrictEqual(ids(list.body.recaps), newestFirst, 'the list is whole once Media answers');
        assert.strictEqual(list.cache, 'public, max-age=60');

        // `complete`: one streamer answers, one is silent. A cut row after the first `limit` shown ones changes nothing.
        const recap = require('../server/recap/recap');
        hidden._reset(); silent.add(83);
        const row = (id) => ({ stream_id: id });
        let got = await recap.everyoneOnlyWithin([row(open[2]), row(open[1]), row(haleOpen)], 2, { budgetMs: 200 });
        assert.deepStrictEqual(ids(got.rows), [open[2], open[1]]);
        assert.strictEqual(got.complete, true, 'the cut row could not have been shown');
        got = await recap.everyoneOnlyWithin([row(haleOpen), row(open[2])], 2, { budgetMs: 200 });
        assert.deepStrictEqual(ids(got.rows), [open[2]], 'the unanswered row is left out');
        assert.strictEqual(got.complete, false, 'and the list says it is not whole');
        assert.deepStrictEqual(ids(await recap.everyoneOnly([row(haleOpen), row(open[2])], 2, { budgetMs: 200 })), [open[2]], 'everyoneOnly keeps its answer');
        silent.delete(83);
        for (const resolve of waiting.splice(0)) resolve({ vods: [], total: 0 });

        // Media fails at once (503) or answers something that is not a list: the rows are left out as when it is silent,
        // and the shorter list is not a whole one either: no shared cache keeps an empty channel list for a minute.
        const answering = media.listVods;
        for (const [what, fake] of [
            ['503', async (q = {}) => { if (q.include_private) { const e = new Error('Media 503'); e.status = 503; throw e; } return { vods: [] }; }],
            ['not a list', async (q = {}) => (q.include_private ? { error: 'busy' } : { vods: [] })],
        ]) {
            hidden._reset(); media.listVods = fake;
            list = await get('/api/recap/channel/gale');
            assert.strictEqual(list.status, 200);
            assert.deepStrictEqual(list.body.recaps, [], `Media ${what}: no report that was not checked`);
            assert.strictEqual(list.cache, 'private, no-store', `Media ${what}: the cut list is kept by no shared cache`);
            got = await recap.everyoneOnlyWithin([row(open[2])], 2);
            assert.deepStrictEqual(got.rows, []);
            assert.strictEqual(got.complete, false, `Media ${what}: the list says it is not whole, with no budget too`);
        }
        media.listVods = answering; hidden._reset();
        // A failed read of Live's own audience row is not known either: effective() answers null for it when asked with
        // `unknownAsNull` (and its fail-closed Only me otherwise).
        const effective = visibility.effective;
        visibility.effective = async (id, opts = {}) => (Number(id) === open[2]
            ? (opts.unknownAsNull ? null : { audience: 'private', members: [], following_vod: false, vod: 'private', member_count: 0 })
            : effective(id, opts));
        got = await recap.everyoneOnlyWithin([row(open[2]), row(open[1])], 2);
        assert.deepStrictEqual(ids(got.rows), [open[1]], 'the row whose audience could not be read is left out');
        assert.strictEqual(got.complete, false, 'and the list is not whole');
        visibility.effective = effective;
        // A report whose stream row is gone is a known no: the list stays whole.
        got = await recap.everyoneOnlyWithin([row(987654), row(open[2])], 2);
        assert.deepStrictEqual(ids(got.rows), [open[2]]);
        assert.strictEqual(got.complete, true, 'a deleted stream is not "not known"');
        assert.strictEqual(await recap.shownToEveryone(987654, { exact: true }), false);

        // A negative limit reached the database as LIMIT -8: the request was never answered (Express 4 drops a rejected
        // handler). It is read as 1 now; a failed read answers 500, not silence.
        list = await get('/api/recap/channel/gale?limit=-5');
        assert.strictEqual(list.status, 200);
        assert.deepStrictEqual(ids(list.body.recaps), [open[2]], 'limit -5 is limit 1');
        const listRecaps = recap.listRecaps;
        recap.listRecaps = async () => { throw new Error('database down'); };
        list = await get('/api/recap/channel/gale');
        recap.listRecaps = listRecaps;
        assert.strictEqual(list.status, 500, 'a failed read answers');
        assert.strictEqual(list.cache, 'private, no-store');
    } finally { server.close(); }

    say('recap lists: a silent Media costs the channel list and "more" their unchecked rows, not the answer, and a cut list is not cached');
    process.exit(0);
})().catch((e) => { say(e); process.exit(1); });
