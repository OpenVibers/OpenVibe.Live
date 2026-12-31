'use strict';
// GET /api/streams/recently-online cards (server/streaming/routes.js): a replay row's picture is its
// recording's durable thumbnail — streams.thumbnail_url is the stream's last live capture
// (/api/thumbnails/stream-*.jpg), deleted when the stream ends, so every replay row named a 404
// (owner, 2026-11-10). With no recording the row carries nulls instead of an address that fails;
// a live row keeps its capture. Every card carries the same five numbers, present or null, and its
// line in the one channel shape (server/ai/channel-line.js).
//   node --import ./test/helpers/pg-preload.mjs test/recently-online-cards.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const db = require('../server/db/database');
const { CHANNEL_LINE_RE } = require('../server/ai/channel-line');
const KEYS = ['streams_this_week', 'hours_this_week', 'usual_time', 'days_in_a_row', 'last_stream_seconds'];

(async () => {
    await db.initDb();
    const mk = async (username) => { await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') }); const id = (await db.get('SELECT id FROM users WHERE username = ?', [username])).id; await db.ensureChannel(id); return id; };
    const pic = await mk('picasso'), nov = await mk('novod'), liv = await mk('liveone'), probe = await mk('ovprobe_recently');
    const slot = async (uid, slug) => Number((await db.run('INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ov_now(), ov_now()) RETURNING id', [uid, slug, `${slug} title`, 'webrtc', `${slug}-key-${uid}`])).lastInsertRowid);
    const picSlot = await slot(pic, 'main'), livSlot = await slot(liv, 'main'), probeSlot = await slot(probe, 'main');
    // A test account (OpenVibe.Network users.is_test) with a stream must never be a public card.
    await db.run('UPDATE users SET is_test = 1 WHERE id = ?', [probe]);
    const at = "to_char(now() - make_interval(mins => ?), 'YYYY-MM-DD HH24:MI:SS')";
    // media: false is a "Go live" press whose camera or screen never sent anything (streams.media_seen_at IS NULL).
    const stream = async (uid, ms, { live = false, startedAgo, endedAgo = null, thumb = null, media = true }) => await db.run(
        `INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, viewer_count, started_at, ended_at, thumbnail_url, media_seen_at, created_at)
         VALUES (?, ?, ?, 'webrtc', ?, 0, ${at}, ${live ? 'NULL' : at}, ?, ${media ? at : 'NULL'}, ov_now()) RETURNING id`,
        (() => { const args = [uid, ms, live ? 'LIVE NOW' : 'old', live ? 1 : 0, startedAgo]; if (!live) args.push(endedAgo); args.push(thumb); if (media) args.push(startedAgo); return args; })());
    // Ended streams whose stored picture is the deleted live capture, on one slot.
    const picOld = Number((await stream(pic, picSlot, { startedAgo: 3000, endedAgo: 2900, thumb: '/api/thumbnails/stream-9101-1.jpg' })).lastInsertRowid);
    const picNew = Number((await stream(pic, picSlot, { startedAgo: 600, endedAgo: 500, media: false, thumb: '/api/thumbnails/stream-9102-2.jpg' })).lastInsertRowid);
    const picThird = Number((await stream(pic, picSlot, { startedAgo: 3200, endedAgo: 3194, media: false })).lastInsertRowid);
    // An ended stream with no slot and no recording anywhere.
    const novId = Number((await stream(nov, null, { startedAgo: 700, endedAgo: 650, thumb: '/api/thumbnails/stream-9103-3.jpg' })).lastInsertRowid);
    // 11-20 (RePlayer009, VOD 6632): recorded, then the streamer deleted the replay (the delete route notes it).
    const del = await mk('deleter');
    const delId = Number((await stream(del, null, { startedAgo: 800, endedAgo: 780 })).lastInsertRowid);
    await db.run("UPDATE streams SET replay_removed_at = ov_now(), replay_removed_by = 'streamer' WHERE id = ?", [delId]);
    // 12-17: a "Go live" press whose camera never sent anything is not a stream that was not recorded.
    const nope = await mk('nopicture');
    const nopeId = Number((await stream(nope, null, { startedAgo: 900, endedAgo: 899, media: false })).lastInsertRowid);
    // Media holds an empty file for one that never started (the source sent nothing): still "Didn't start", and the
    // row opens nothing.
    const empty = await mk('emptyfile');
    const emptyId = Number((await stream(empty, null, { startedAgo: 950, endedAgo: 949, media: false })).lastInsertRowid);
    // A live stream: its capture still exists.
    await stream(liv, livSlot, { live: true, startedAgo: 10, thumb: '/api/thumbnails/stream-9104-live.jpg' });
    await stream(probe, probeSlot, { startedAgo: 400, endedAgo: 350, thumb: '/api/thumbnails/stream-9105-probe.jpg' });

    // A stored card line in the old shape (name first, colon, two sentences), written from public pastes only.
    await db.run(`INSERT INTO streamer_overviews (user_id, overview, overview_short, model, sources, generated_at) VALUES (?, ?, ?, 'x', '{"public_pastes":true}', ov_now())`,
        [pic, 'picasso streams late-night Rust raids with the whole crew: zergs, door-camping and betrayals. The chat runs the raid targets.', 'picasso streams late-night Rust raids with the whole crew: zergs, door-camping and betrayals.']);

    // The stored old-shape line is refreshed by the job that rewrites stored overviews (no AI call).
    assert.ok(await db.shapeStoredStreamerOverviewShorts(50) >= 1);
    assert.match((await db.getStreamerOverview(pic)).overview_short, CHANNEL_LINE_RE, 'stored line reshaped in place');

    // Media: the slot's newest recording (VOD 9) is the newer stream's. The older stream was recorded in two parts
    // (a reconnect), the first with no picture yet; the loose stream has none, and Media says so.
    const media = require('../server/media-client');
    // Every recording of these streamers is public (media-proxy/hidden-streams.js asks before a card shows its overview).
    media.listVods = async () => ({ vods: [], total: 0 });
    media.request = async (method, p) => {
        assert.strictEqual(p, '/vods/latest-thumbs');
        return { thumbs: { [picSlot]: { vod_id: 9, thumbnail_url: '/t/vod-9-new.jpg', audio_only: true, picture_dark: true } } };
    };
    const lookups = require('../server/media-proxy/lookups');
    const loadParts = lookups.publicPartsForStreams;
    let asked = null;
    let missThird = false;
    lookups.publicPartsForStreams = async (ids, { budgetMs, requireFresh }) => {
        assert.strictEqual(budgetMs, 3000);
        assert.strictEqual(requireFresh, true, 'cards need current public authority');
        asked = ids;
        return new Map([
            [picOld, [{ id: 7, duration_seconds: 40, thumbnail_url: null, audio_only: false, picture_dark: true }, { id: 8, duration_seconds: 20.4, thumbnail_url: '/t/vod-8.jpg', audio_only: false, picture_dark: false }]],
            [picNew, [{ id: 9, duration_seconds: 32, thumbnail_url: '/t/vod-9-new.jpg', audio_only: true, picture_dark: true }]],
            ...(!missThird && ids.includes(picThird) ? [[picThird, [{ id: 10, duration_seconds: 12.5 }]]] : []),
            [novId, []],
            [delId, []],
            [nopeId, []],
            [emptyId, [{ id: 11, duration_seconds: 0, thumbnail_url: '/t/empty.jpg', audio_only: false }]],
        ]);
    };
    lookups.publicVodsForStreams = async () => new Map();

    const app = express();
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const fixtureOrigin = `http://127.0.0.1:${server.address().port}`;
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = (input, opts) => {
        const url = new URL(typeof input === 'string' ? input : input.url || String(input));
        if (url.origin !== fixtureOrigin) throw Error('External request blocked by card fixture');
        return nativeFetch(input, opts);
    };
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/recently-online?limit=10`);
        assert.strictEqual(res.status, 200);
        const body = await res.json();
        const by = (u) => body.streamers.find((s) => s.username === u);
        const p = by('picasso'), n = by('novod'), l = by('liveone');
        assert.ok(p && n && l, JSON.stringify(body.streamers.map((s) => s.username)));
        assert.strictEqual(by('ovprobe_recently'), undefined, 'a test account is never on Recently Online');
        assert.ok(!JSON.stringify(body).includes('ovprobe_recently'), 'the test account is nowhere in the public read');
        assert.strictEqual(body.streamers.length, 6, 'the probe is counted out too');

        // Media is asked about the ended rows only, by their own stream ids.
        assert.deepStrictEqual([...asked].sort((a, b) => a - b), [picOld, picNew, picThird, novId, delId, nopeId, emptyId].sort((a, b) => a - b));
        assert.strictEqual(asked.at(-1), picThird, 'lookup for a historical missing stamp follows the visible tiles');
        // A replay its streamer deleted says so; a stream never recorded says nothing of the kind.
        const d = by('deleter').recent_facts.streams[0];
        assert.deepStrictEqual([d.recorded, d.replay_removed], [false, 'streamer'], 'deleted by the streamer, not "Not recorded"');
        assert.strictEqual(n.recent_facts.streams[0].replay_removed, undefined);
        // A stream nothing ever reached says "Didn't start" (didnt_start), not "Not recorded", and is not counted.
        const np = by('nopicture');
        assert.deepStrictEqual([np.recent_facts.streams[0].recorded, np.recent_facts.streams[0].didnt_start], [false, true]);
        assert.deepStrictEqual([np.recent_facts.streams_this_week, np.recent_facts.last_stream_seconds], [0, null]);
        assert.strictEqual(n.recent_facts.streams[0].didnt_start, false, 'a stream that had media and no recording is still "Not recorded"');
        assert.strictEqual(d.didnt_start, false);
        const ef = by('emptyfile').recent_facts.streams[0];
        assert.deepStrictEqual([ef.recorded, ef.recorded_seconds, ef.didnt_start, ef.vod_id, ef.thumbnail_url], [true, 0, true, null, null], 'an empty file is not a replay');
        // The card's words fit a phone's 100 px thumbnail in three lines (11-20: the longer label lost its first word).
        const homeJs = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
        assert.ok(homeJs.includes("removed === 'streamer' ? 'Deleted by streamer' : 'Replay removed'"), 'the short label');
        assert.ok(homeJs.includes(': didntStart ? "Didn\'t start"'), 'a stream that never started says so');
        // Each replay row is its own stream's recording, never the slot's newest (Maticus, 2026-11-17).
        assert.strictEqual(p.recent_facts.streams.length, 2);
        const [newer, older] = p.recent_facts.streams;
        assert.deepStrictEqual([newer.id, older.id], [picNew, picOld]);
        assert.ok(String(newer.thumbnail_url).endsWith('/t/vod-9-new.jpg'), newer.thumbnail_url);
        assert.strictEqual(p.managed_streams.find(m=>Number(m.managed_stream_id)===picSlot).picture_dark, true, 'the latest thumbnail carries its confirmed dark status');
        assert.strictEqual(newer.picture_dark, true, 'the visible replay row carries its selected dark picture');

        assert.deepStrictEqual([newer.vod_id, newer.recorded, newer.recorded_seconds, newer.audio_only, newer.didnt_start, newer.media_seen_at],
            [9, true, 32, true, false, null], 'verified partial audio-only replay still plays with no ingest stamp');
        assert.deepStrictEqual([p.recent_facts.streams_this_week, p.recent_facts.hours_this_week, p.recent_facts.last_stream_seconds],
            [3, 3.4, 6000], 'visible partial replay and verified third row count in the totals');
        // Two parts: the row opens the first and counts both; the picture is the first part that has one.
        assert.deepStrictEqual([older.vod_id, older.recorded, older.recorded_seconds, older.audio_only], [7, true, 60, false]);
        assert.ok(String(older.thumbnail_url).endsWith('/t/vod-8.jpg'), older.thumbnail_url);
        assert.strictEqual(older.picture_dark, false, 'the selected second part has a usable picture even if the first part is marked dark');
        // No recording: Media's "none" is said; nulls, never a dead address.
        assert.strictEqual(n.recent_facts.streams.length, 1);
        assert.deepStrictEqual(
            [n.recent_facts.streams[0].thumbnail_url, n.recent_facts.streams[0].vod_id, n.recent_facts.streams[0].audio_only, n.recent_facts.streams[0].recorded],
            [null, null, null, false]);
        // Live: the capture stays.
        const liveRow = l.recent_facts.streams.find((h) => h.is_live);
        assert.ok(liveRow, 'the live row is listed');
        assert.strictEqual(liveRow.thumbnail_url, '/api/thumbnails/stream-9104-live.jpg');
        assert.strictEqual(liveRow.picture_dark, null, 'the live capture never inherits the recording’s darkness');
        assert.strictEqual(n.recent_facts.streams[0].picture_dark, null, 'no picture decision is unknown');
        assert.strictEqual(liveRow.audio_only, null, 'a live row never borrows an old recording\u2019s flag');
        assert.deepStrictEqual([liveRow.vod_id, liveRow.recorded], [null, null], 'a live row claims no recording');

        // The same five numbers on every card, present or null.
        for (const s of body.streamers) {
            for (const k of KEYS) assert.ok(s.recent_facts[k] !== undefined, `${s.username}.${k}`);
            assert.ok(Array.isArray(s.recent_facts.streams) && s.recent_facts.streams.length <= 2);
        }
        assert.strictEqual(typeof p.recent_facts.streams_this_week, 'number');
        assert.strictEqual(n.recent_facts.usual_time, null, 'one stream: no usual time');
        assert.strictEqual(n.recent_facts.days_in_a_row, null, 'one stream: no streak');

        // The stored old-shape line is shaped on read.
        assert.match(p.ai_overview_short, CHANNEL_LINE_RE, p.ai_overview_short);
        assert.ok(!p.ai_overview_short.toLowerCase().startsWith('picasso'), p.ai_overview_short);
        assert.match(n.ai_overview_short, CHANNEL_LINE_RE, 'no stored overview: the fallback shape');

        missThird = true;
        const histRes = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/recently-online?limit=10`);
        assert.strictEqual(histRes.status, 200);
        const incomplete = (await histRes.json()).streamers.find(s => s.username === 'picasso').recent_facts;
        assert.deepStrictEqual(KEYS.map(k => incomplete[k]), KEYS.map(() => null), 'unverified history is not advertised as exact');
        assert.deepStrictEqual(incomplete.streams.map(h => h.vod_id), [9, 7], 'independently verified tiles remain playable');

        // The real loader drives the real page: the only playable part is beyond page one.
        const zeros = Array.from({ length: 20 }, (_, i) => ({ id: i + 100, duration_seconds: 0, visibility: 'public', stream_id: nopeId }));
        media.listVods = async ({ stream_id, limit, offset = 0 }) => {
            if (stream_id !== nopeId) return { vods: [], total: 0, hasMore: false };
            const parts = [...zeros, { id: 120, duration_seconds: 12, visibility: 'public', stream_id: nopeId }];
            return { vods: parts.slice(offset, offset + limit), total: parts.length, hasMore: offset + limit < parts.length };
        };
        lookups.publicPartsForStreams = loadParts;
        const readNoPicture = async () => {
            const r = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/recently-online?limit=10`);
            assert.strictEqual(r.status, 200);
            return (await r.json()).streamers.find(s => s.username === 'nopicture').recent_facts;
        };
        const unknown = await readNoPicture();
        assert.deepStrictEqual([unknown.streams[0].didnt_start, unknown.streams[0].recorded, unknown.streams[0].vod_id],
            [false, null, null], 'an incomplete page without proof must not claim Didn\'t start or Not recorded');
        assert.deepStrictEqual(KEYS.map(k => unknown[k]), KEYS.map(() => null), 'unknown replay evidence cannot lower the totals');
        zeros[19] = { ...zeros[19], duration_seconds: 2 };
        const found = await readNoPicture();
        assert.deepStrictEqual([found.streams[0].didnt_start, found.streams[0].recorded, found.streams[0].vod_id, found.streams[0].recorded_seconds],
            [false, true, 119, null], 'positive first-page evidence opens the replay but does not claim final recorded seconds');
        assert.strictEqual(found.streams_this_week, 1);
        // Over 60 historical candidates: at most 60 extra lookups across the whole request. Others remain unknown.
        const capUsers = [await mk('historycapone'), await mk('historycaptwo')];
        const capIds = [];
        for (const uid of capUsers) {
            for (let age = 1; age <= 40; age++) {
                capIds.push(Number((await stream(uid, null, { startedAgo: age + 5, endedAgo: age + 4, media: false })).lastInsertRowid));
            }
        }
        lookups.publicPartsForStreams = async (ids, { budgetMs, requireFresh }) => {
            assert.strictEqual(budgetMs, 3000);
            assert.strictEqual(requireFresh, true);
            asked = ids;
            return new Map(ids.map(id => [id, []]));
        };
        const capRes = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/recently-online?limit=10`);
        assert.strictEqual(capRes.status, 200);
        const capped = (await capRes.json()).streamers.filter(s => s.username.startsWith('historycap'));
        assert.strictEqual(capped.length, 2);
        assert.ok(asked.includes(capIds[0]) && asked.includes(capIds[40]), 'visible rows are never dropped for history');
        assert.strictEqual(asked.filter(id => capIds.includes(id)).length, 63, 'four visible rows plus at most 60 additional candidates shared with the old miss');
        for (const row of capped) {
            assert.deepStrictEqual(KEYS.map(k => row.recent_facts[k]), KEYS.map(() => null), 'capped history is not an exact aggregate');
        }

        // The actual loader must not promote a previously public VOD after Media revokes it.
        let upstream = { vods: [{ id: 99, stream_id: picThird, duration_seconds: 20, visibility: 'public' }] };
        media.listVods = async () => upstream;
        assert.strictEqual((await loadParts([picThird])).get(picThird)[0].id, 99, 'seed another caller’s public cache');
        upstream = { vods: [{ id: 99, stream_id: picThird, duration_seconds: 20, visibility: 'private' }] };
        assert.deepStrictEqual((await loadParts([picThird], { requireFresh: true })).get(picThird), [], 'fresh authority excludes a revoked part');
        upstream = {};
        assert.strictEqual((await loadParts([picThird], { requireFresh: true })).has(picThird), false, 'malformed response is not a confirmed empty list');

        console.log('recently-online cards: all checks passed');
    } finally { globalThis.fetch = nativeFetch; server.close(); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
