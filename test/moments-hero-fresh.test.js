'use strict';
/**
 * The home's AI moments follow the same freshness policy as every automated cutter (clip-policy.js), and every reader
 * honours it.
 *
 * The plan (316, HANDOFF 10-29): "Homepage moments still selected old material; apply the same freshness policy." The
 * moments job kept every earlier moment whenever a run found fewer than four, and kept the whole set untouched when no
 * source was fresh, so months-old footage stayed on an active site's home.
 *
 *   newest-invalid-empty   a malformed Media answer is unknown, never "no VODs" (the set is left alone), while a real
 *                          empty list prunes; a quiet channel's archive pick is its newest ELIGIBLE VOD (a newer
 *                          private one does not count, a newer public one retires the pick), in the picker and for a
 *                          carried moment.
 *   cold-warm-deadline     a moment leaves every reader at its deadline (48 hours after its stream ended) with no job
 *                          run between, and at once when the job removes it, the channel opts out, or the VOD or its
 *                          paste is withdrawn: /api/home/hero and /api/home/pulse with their caches warm, and a page
 *                          painted from an earlier answer (app-home.js) retires it on time.
 *
 *   node test/moments-hero-fresh.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const HOUR = 3600_000, DAY = 24 * HOUR;
const text = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();

    // ── Stand-ins: Media's lists (the site's, a channel's, a stream's parts) and Community's pastes ──
    const media = require('../server/media-client');
    let siteList = { vods: [] };
    const userLists = new Map();     // user id → answer
    const streamParts = new Map();   // stream id → answer
    const answer = (a) => { if (a instanceof Error) throw a; return typeof a === 'function' ? a() : a; };
    media.listVods = async (q = {}) => {
        if (q.stream_id != null) return answer(streamParts.has(Number(q.stream_id)) ? streamParts.get(Number(q.stream_id)) : { vods: [] });
        if (q.user_id != null) return answer(userLists.has(Number(q.user_id)) ? userLists.get(Number(q.user_id)) : { vods: [] });
        return answer(siteList);
    };
    media.listClips = async () => ({ clips: [] });
    media.getVod = async () => { throw new media.MediaApiError('stubbed', 0, null); };
    media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };
    media.viewLiveNow = async () => null;
    media.viewNetworkPeople = async () => null;
    const pastes = require('../server/pastes-client');
    const pasteAnswers = new Map();   // slug → row | Error
    pastes.getPaste = async (slug) => answer(pasteAnswers.has(slug) ? pasteAnswers.get(slug) : { slug, visibility: 'public' });
    pastes.listPastes = async () => ({ pastes: [] });

    const moments = require('../server/ai/ai-moments-job');
    const { LEASE_MS } = moments._internals;
    const pub = (id, streamId, extra = {}) => ({ id, stream_id: streamId, user_id: 3, title: `VOD ${id}`, visibility: 'public', is_public: true, status: 'ready', duration_seconds: 600, view_count: 1, ...extra });

    const addUser = async (id, username) => await raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', 'streamer', '2025-01-01 00:00:00')`).run(id, username, username, `${username}@x`);
    if (!await db.getUserById(3)) { await addUser(3, 'alice'); await db.ensureChannel(3); }
    const ch = await db.getChannelByUserId(3);
    const mkStream = async (startedMs, endedMs) => {
        const id = Number((await db.createStream({ user_id: 3, channel_id: ch.id, title: 'stream', protocol: 'rtmp' })).lastInsertRowid);
        await db.run('UPDATE streams SET started_at = ?, is_live = 0, ended_at = ? WHERE id = ?', [text(startedMs), text(endedMs), id]);
        return id;
    };
    const reset = async ({ pageviewAgo = HOUR } = {}) => {
        await raw.prepare('DELETE FROM analytics_events').run();
        await raw.prepare('DELETE FROM streams').run();
        await db.run('UPDATE channels SET ai_derivation_enabled = 1 WHERE user_id = 3');
        await db.setState('auto_clip_log', '[]');
        require('../server/ai/clip-policy')._resetArchiveReservation();
        siteList = { vods: [] }; userLists.clear(); streamParts.clear(); pasteAnswers.clear();
        await db.run(`INSERT INTO analytics_events (service, event_type, is_bot, created_at) VALUES ('live', 'pageview', 0, ?)`, [text(Date.now() - pageviewAgo)]);
    };
    const stored = async () => JSON.parse(await db.getState('home_hero_moments'));
    const store = async (list, extra = {}) => db.setState('home_hero_moments', JSON.stringify({ moments: list, usedVods: [7], updated_at: Date.now(), ...extra }));
    const m = (vodId, stamp = {}) => ({ vodId, offset: 10, title: `Moment ${vodId}`, pasteSlug: `p-${vodId}`, username: 'alice', thumbnail: `https://cdn.example/${vodId}.jpg`, ...stamp });

    let failed = 0;
    const check = async (name, fn) => {
        try { await fn(); quiet(`  ok  ${name}`); } catch (e) { failed++; quiet(`  FAIL ${name}\n${e && e.stack}`); }
    };

    // ════════════════════════════════════════════════════════════════════════════════════════════════════════════
    await check('newest-invalid-empty: a malformed Media answer judges nothing; a real empty list prunes', async () => {
        await reset();
        const now = Date.now();
        await mkStream(now - 5 * DAY, now - 2 * HOUR);   // the site's footage and visitors are known: an active site
        const before = [m(1, { userId: 3, streamId: 90, endedAt: now - 30 * DAY, capturedAt: now - 30 * DAY, freshUntil: now - 28 * DAY }), m(3)];
        for (const bad of [{}, { vods: 'nope' }, { error: 'upstream exploded' }, { vods: null }]) {
            siteList = bad;
            await store(before, { updated_at: now - 7 * HOUR });
            await moments.tick({ force: true });
            assert.deepStrictEqual((await stored()).moments, before, `${JSON.stringify(bad)} is not "no VODs": the set is left alone`);
        }
        // Media really answered "nothing new": the stale and the unstamped moment both go, the rest of the state stays.
        siteList = { vods: [] };
        await store(before, { updated_at: now - 7 * HOUR });
        await moments.tick({ force: true });
        const after = await stored();
        assert.deepStrictEqual(after.moments, [], 'a verified empty list prunes what the policy no longer allows');
        assert.deepStrictEqual([after.usedVods, after.updated_at], [[7], now - 7 * HOUR], 'the run time and the rest are kept');
    });

    await check('newest-invalid-empty: the picker takes a quiet channel\'s newest ELIGIBLE VOD, never a private one', async () => {
        await reset();
        const now = Date.now();
        const s1 = await mkStream(now - 7 * DAY, now - 6 * DAY);
        const s2 = await mkStream(now - 5 * DAY - HOUR, now - 5 * DAY);   // the channel's last stream: quiet for 5 days
        // Newest first: the private recording of the last stream, then the public one before it.
        siteList = { vods: [pub(41, s2, { visibility: 'private', is_public: false }), pub(40, s1)] };
        const pool = await moments._internals.momentPool(10);
        assert.deepStrictEqual(pool.map((v) => [v.vod_id, v.archival]), [[40, true]], 'the newest eligible VOD is the archive pick; the private one is never picked');
        // A newer public VOD makes the older one no longer the channel's newest.
        const s3 = await mkStream(now - 3 * DAY - HOUR, now - 3 * DAY);
        siteList = { vods: [pub(42, s3), pub(40, s1)] };
        require('../server/ai/clip-policy')._resetArchiveReservation();
        assert.deepStrictEqual((await moments._internals.momentPool(10)).map((v) => v.vod_id), [42]);
    });

    await check('newest-invalid-empty: a carried archive pick goes once its quiet channel has a newer eligible VOD', async () => {
        await reset();
        const now = Date.now();
        const s1 = await mkStream(now - 7 * DAY, now - 6 * DAY);
        const s3 = await mkStream(now - 3 * DAY - HOUR, now - 3 * DAY);   // newer, and still 72 h ago: the channel stays quiet
        const pick = m(40, { userId: 3, streamId: s1, endedAt: now - 6 * DAY, capturedAt: now - 6 * DAY - HOUR, archival: true, freshUntil: now + 5 * 60_000 });
        siteList = { vods: [pub(40, s1)] };               // Media healthy
        streamParts.set(s1, { vods: [pub(40, s1)] });     // still published
        // Between runs (not due): the job confirms the set again every five minutes.
        // The newer VOD is private: the pick is still the newest eligible one, and its lease is renewed.
        userLists.set(3, { vods: [pub(42, s3, { visibility: 'private', is_public: false }), pub(40, s1)] });
        await store([pick]);
        await moments.tick();
        let after = (await stored()).moments;
        assert.deepStrictEqual(after.map((x) => x.vodId), [40], 'still the newest eligible: it stays');
        assert.ok(after[0].freshUntil > pick.freshUntil && after[0].freshUntil <= Date.now() + LEASE_MS, 'its lease is renewed, never past LEASE_MS');
        // Media's answer for the channel is malformed: unknown, so the pick stays stored but its lease is not extended.
        userLists.set(3, { error: 'later' });
        await store([pick]);
        await moments.tick();
        after = (await stored()).moments;
        assert.deepStrictEqual(after.map((x) => [x.vodId, x.freshUntil]), [[40, pick.freshUntil]], 'unknown: kept as it was, not extended');
        // The newer VOD is public: the pick is no longer the channel's newest, and it leaves the home.
        userLists.set(3, { vods: [pub(42, s3), pub(40, s1)] });
        await store([pick]);
        await moments.tick();
        assert.deepStrictEqual((await stored()).moments, [], 'a newer eligible VOD retires the archive pick');
    });

    // ════════════════════════════════════════════════════════════════════════════════════════════════════════════
    // The readers: /api/home/hero (kept 15 s, older answers up to 120 s) and /api/home/pulse (kept 30 s, up to 10 min).
    const realNow = Date.now;
    db.getHomeStats = async () => ({ streams: 1 });
    db.getViewerTrend = async () => [];
    db.getConcurrencyBaseline = async () => null;
    db.getHomePulse = async () => ({});
    require('../server/media-proxy/lookups').withArchiveStats = async (s) => s;
    require('../server/monetization/wallet-client').networkCoinStats = async () => null;
    require('../server/monetization/billing-stats').counts = async () => null;
    const reads = require('../server/chat/chat-reads');
    reads.windowStats = async () => null; reads.firstChats = async () => null;
    require('../server/home/daily-quest').readDailyQuest = async () => null;
    require('../server/auth/identity-sync').attachSubjects = async () => {};
    const express = require('express');
    const app = express();
    app.use('/api/home', require('../server/home/routes'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((ok) => server.on('listening', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = (p) => new Promise((resolve, reject) => {
        http.get(base + p, (res) => { let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(body || 'null') })); }).on('error', reject);
    });
    const { heroMoments } = require('../server/home/routes');
    const heroShows = async () => {
        const r = (await get('/api/home/hero')).json;
        return { moments: r.moments.map((x) => x.href), collage: r.media.filter((x) => x.kind === 'moment').map((x) => x.href), raw: r };
    };
    const pulseShows = async () => { const r = await get('/api/home/pulse'); return { moments: r.json.moments.map((x) => x.href), maxAge: r.headers['cache-control'] }; };

    try {
        await check('cold-warm-deadline: a moment leaves every reader at its 48-hour deadline, with no job run between', async () => {
            await reset();
            const now = realNow();
            // The stream ended 47 h 59 m 55 s ago: the policy's deadline (and so freshUntil) is five seconds away.
            const ended = now - 48 * HOUR + 5000;
            await store([m(50, { userId: 3, streamId: 9, endedAt: ended, capturedAt: ended - HOUR, freshUntil: ended + 48 * HOUR })]);
            let hero = await heroShows();
            assert.strictEqual(hero.moments.length, 1, 'shown before its deadline');
            assert.deepStrictEqual(hero.collage, hero.moments, 'in the collage too');
            assert.ok(hero.raw.moments[0].expires_in > 0 && hero.raw.moments[0].expires_in <= 5000, 'it says how long it may be shown');
            let pulse = await pulseShows();
            assert.strictEqual(pulse.moments.length, 1);
            assert.match(pulse.maxAge, /max-age=[0-5]$/, 'no cache keeps the pulse past the moment\'s deadline');
            // Six seconds later, both answers still warm in their caches: the moment is gone from all of them.
            Date.now = () => realNow() + 6000;
            hero = await heroShows();
            assert.deepStrictEqual([hero.moments, hero.collage], [[], []], 'the warm hero answer no longer shows it');
            assert.deepStrictEqual((await pulseShows()).moments, [], 'the warm pulse no longer shows it');
            assert.deepStrictEqual(await heroMoments(), [], 'nor does any other reader (the SEO home page reads heroMoments)');
            Date.now = realNow;
            // A moment without freshUntil (stored before this change) has no confirmed deadline: never shown.
            await store([m(51, { userId: 3, endedAt: realNow() - HOUR })]);
            assert.deepStrictEqual(await heroMoments(), [], 'an unconfirmed moment is not shown');
        });

        await check('cold-warm-deadline: the last pick removed, or the channel opting out, empties the warm answers at once', async () => {
            await reset();
            const now = realNow();
            const shown = m(60, { userId: 3, streamId: 9, endedAt: now - HOUR, capturedAt: now - 2 * HOUR, freshUntil: now + 10 * 60_000 });
            await store([shown]);
            assert.strictEqual((await heroShows()).moments.length, 1);
            assert.strictEqual((await pulseShows()).moments.length, 1);
            await store([]);   // the job retired the last pick
            let hero = await heroShows();
            assert.deepStrictEqual([hero.moments, hero.collage], [[], []], 'the hero answer is empty at once');
            assert.deepStrictEqual((await pulseShows()).moments, [], 'the pulse too');
            await store([shown]);
            assert.strictEqual((await heroShows()).moments.length, 1);
            await db.run('UPDATE channels SET ai_derivation_enabled = 0 WHERE user_id = 3');   // the channel turns the AI off
            hero = await heroShows();
            assert.deepStrictEqual([hero.moments, hero.collage], [[], []], 'an opted-out channel\'s moment is not shown, cache or not');
            assert.deepStrictEqual((await pulseShows()).moments, []);
            await moments.tick();   // and the job drops it from the stored set
            assert.deepStrictEqual((await stored()).moments, [], 'opted out: gone from the stored set');
        });

        await check('cold-warm-deadline: a withdrawn VOD or paste leaves the set; an outage lets the lease run out', async () => {
            await reset();
            const now = realNow();
            const s = await mkStream(now - 3 * HOUR, now - HOUR);
            const shown = m(70, { userId: 3, streamId: s, endedAt: now - HOUR, capturedAt: now - 3 * HOUR, freshUntil: now + 60_000 });
            siteList = { vods: [pub(70, s)] };
            streamParts.set(s, { vods: [pub(70, s)] });
            await store([shown]);
            await moments.tick();
            assert.ok((await stored()).moments[0].freshUntil > now + 60_000, 'confirmed: the lease is renewed');
            // The paste is deleted.
            pasteAnswers.set('p-70', new pastes.CommunityApiError(404, { error: 'not found' }));
            await store([shown]);
            await moments.tick();
            assert.deepStrictEqual((await stored()).moments, [], 'a deleted paste takes the moment with it');
            pasteAnswers.clear();
            // The VOD is made private: Media's fresh list of the stream's public parts no longer has it.
            streamParts.set(s, { vods: [pub(70, s, { visibility: 'private', is_public: false })] });
            await store([shown]);
            await moments.tick();
            assert.deepStrictEqual((await stored()).moments, [], 'a withdrawn VOD leaves the home');
            // Media down: nothing is judged, the moment stays stored, and its lease is not extended, so readers drop it.
            siteList = new Error('Media down');
            streamParts.set(s, new Error('Media down'));
            await store([shown]);
            await moments.tick();
            assert.deepStrictEqual((await stored()).moments.map((x) => [x.vodId, x.freshUntil]), [[70, shown.freshUntil]], 'kept, not extended');
            Date.now = () => realNow() + 61_000;
            assert.deepStrictEqual(await heroMoments(), [], 'unconfirmed past its lease: no reader shows it');
            Date.now = realNow;
        });

        await check('cold-warm-deadline: a page painted from an earlier answer retires a moment at its deadline', async () => {
            const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
            const start = src.indexOf("let _heroMediaKey = '';");
            const end = src.indexOf('\n}\n', src.indexOf('function _renderHeroData(')) + 3;
            let clock = 1_000_000;
            const painted = [], timers = [];
            const ctx = {
                renderHeroStats() {}, renderHeroCollage(media) { painted.push({ collage: media.map((x) => x.href) }); },
                renderHeroBackground(media, ms) { painted.push({ background: (ms || []).map((x) => x.href) }); },
                document: { querySelector: () => ({}) },
                setTimeout(fn, ms) { timers.push({ fn, at: clock + ms }); return timers.length; }, clearTimeout() {},
                Date: { now: () => clock },
            };
            vm.createContext(ctx);
            vm.runInContext(src.slice(start, end), ctx);
            const render = (d, at) => vm.runInContext('_renderHeroData', ctx)(d, at);
            const moment = { kind: 'moment', title: 'M', thumbnail: 'https://cdn.example/m.jpg', href: '/v/1', expires_in: 5 * 60_000 };
            const live = { kind: 'live', title: 'L', thumbnail: 'https://cdn.example/l.jpg', href: '/@ann' };
            const answer = { media: [live, moment], moments: [{ ...moment }] };
            // Last visit's copy, received ten minutes ago: its moment ran out five minutes ago and is not painted.
            render(answer, clock - 10 * 60_000);
            assert.deepStrictEqual(painted.splice(0), [{ background: [] }, { collage: ['/@ann'] }], 'a run-out moment is never painted');
            // A copy without expires_in (from before this change) is not painted either.
            render({ media: [live, { ...moment, expires_in: undefined }], moments: [{ ...moment, expires_in: undefined }] }, clock);
            assert.deepStrictEqual(painted.splice(0), [], 'the same pictures: nothing drawn again');
            // A fresh answer: painted, and retired at its deadline on a page left open.
            render(answer, clock);
            assert.deepStrictEqual(painted.splice(0), [{ background: ['/v/1'] }, { collage: ['/@ann', '/v/1'] }]);
            const retire = timers.filter((t) => t.at >= clock + 5 * 60_000).pop();
            assert.ok(retire, 'a retire is scheduled at the deadline');
            clock = retire.at;
            retire.fn();
            assert.deepStrictEqual(painted.splice(0), [{ background: [] }, { collage: ['/@ann'] }], 'at its deadline it leaves the page');
            // The same answer again a moment later (its remaining time differs): the same pictures, no redraw.
            render({ media: [live], moments: [] }, clock);
            assert.deepStrictEqual(painted.splice(0), []);
        });
    } finally {
        Date.now = realNow;
        server.close();
    }

    console.log = quiet;
    if (failed) { console.error(`moments-hero-fresh: ${failed} check(s) failed`); process.exit(1); }
    console.log('home moments follow the freshness policy at every reader: all checks passed');
    process.exit(0);
})().catch((e) => { console.log = quiet; console.error(e); process.exit(1); });
