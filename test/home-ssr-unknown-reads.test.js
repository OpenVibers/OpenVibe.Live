'use strict';
/**
 * OPS-06 follow-up: the server-rendered home tells apart "nobody is live" (a read that answered, empty) from "not known"
 * (a read that stalled or failed), and its optional reads share one bound.
 *   - a live-streams read that stalls or rejects must not print "No one is streaming right now", and the page is cached
 *     only briefly (a rejected read used to be cached the full five minutes with that claim);
 *   - a read that answered with no streams still says so, and is cached normally (the recovery control);
 *   - healthy home stats with a stalled viewer count keep the stats and the archive line, with the stored viewers sum;
 *   - archive counts and the channel names behind VODs/clips are read together: stalled, the page is out in about one
 *     LIST_WAIT_MS round, not one round per group.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/home-ssr-unknown-reads.test.js
 */
const assert = require('node:assert/strict');

const hang = () => new Promise(() => {});

(async () => {
    const db = require('../server/db/database');
    await db.initDb();   // the hero frame's check (7) binds a recording to its stream in the database
    const media = require('../server/media-client');
    const pastes = require('../server/pastes-client');
    const lookups = require('../server/media-proxy/lookups');
    const totals = require('../server/streaming/viewer-totals');
    const pages = require('../server/seo/pages');
    const SHORT = 30_000;
    const NO_ONE = /No one is streaming right now/;

    const vodRow = { id: 7, user_id: 41, title: 'A night VOD', duration_seconds: 90, is_public: 1 };
    media.listVods = async () => ({ vods: [vodRow] });
    media.listClips = async () => ({ clips: [{ id: 8, user_id: 42, title: 'A clip', duration_seconds: 20, is_public: 1 }] });
    pastes.listPastes = async () => ({ pastes: [] });
    db.getHomeStats = async () => ({ streamers: 3, liveNow: 0, viewersNow: 5 });
    lookups.withArchiveStats = async (stats) => Object.assign(stats, { vods: 11, clips: 12, pastes: 13 });
    db.getLiveStreams = async () => [];
    totals.liveTotal = async () => 0;
    const render = async () => { pages._clearCache(); const m = await pages._pageMeta('/'); return m; };

    // 1. Channel names and archive counts stalled together: one bound, not one per group (was 4.5 s+ in sequence).
    db.getUserById = hang;
    lookups.withArchiveStats = hang;
    let t0 = Date.now();
    let meta = await render();
    const took = Date.now() - t0;
    assert.ok(took < 2500, `the archive counts and owner names waited ${took} ms in turn`);
    assert.match(meta.snapshot, /A night VOD/, 'the VOD still listed, without its owner');
    assert.equal(meta.cacheTtlMs, SHORT, 'a page missing parts is cached briefly');
    lookups.withArchiveStats = async (stats) => Object.assign(stats, { vods: 11, clips: 12, pastes: 13 });
    db.getUserById = async (id) => ({ id, username: `user${id}` });
    meta = await render();
    assert.match(meta.snapshot, /by user41/, 'owner names come from the concurrent lookup');
    assert.match(meta.snapshot, /by user42/);

    // 2. Control: a live read that answered with nothing says so, and the page is cached for the usual time.
    meta = await render();
    assert.match(meta.snapshot, NO_ONE, 'an answered, empty read says no one is streaming');
    assert.equal(meta.liveNow, 0);
    assert.equal(meta.cacheTtlMs, undefined, 'a complete page keeps the normal cache time');

    // 3. A live read that stalls: no claim, no count, a short cache.
    db.getLiveStreams = hang;
    meta = await render();
    assert.doesNotMatch(meta.snapshot, NO_ONE, 'a stalled read is not "no one is streaming"');
    assert.equal(meta.liveNow, null, 'the server-rendered grid is not sized from an unknown count');
    assert.equal(meta.cacheTtlMs, SHORT);

    // 4. A live read that fails: the same, and not cached for five minutes.
    db.getLiveStreams = async () => { throw new Error('pool closed'); };
    meta = await render();
    assert.doesNotMatch(meta.snapshot, NO_ONE, 'a failed read is not "no one is streaming"');
    assert.equal(meta.liveNow, null);
    assert.equal(meta.cacheTtlMs, SHORT, 'a failed read does not cache its gap for the full five minutes');

    // 5. Recovery: the next render with the read back lists the stream.
    db.getLiveStreams = async () => [{ id: 1, user_id: 41, username: 'streamer', title: 'Back online', is_live: 1, viewer_count: 1 }];
    meta = await render();
    assert.match(meta.snapshot, /Back online/);
    assert.doesNotMatch(meta.snapshot, NO_ONE);
    assert.equal(meta.liveNow, 1);
    assert.equal(meta.cacheTtlMs, undefined);
    db.getLiveStreams = async () => [];

    // 6. Healthy stats, stalled viewer count: the stats and archive line stay, with the stored viewers sum.
    totals.liveTotal = hang;
    t0 = Date.now();
    meta = await render();
    assert.ok(Date.now() - t0 < 2500, 'one stalled count does not hold the page past one bound');
    assert.ok(meta.homeStats, 'the stats survive a stalled viewer count');
    assert.equal(meta.homeStats.viewersNow, 5, 'the stored sum stays');
    assert.equal(meta.homeStats.streamers, 3);
    assert.match(meta.snapshot, /hosts 3 streamers, 11 VODs, 12 clips, 13 pastes/, 'the archive line stays');
    assert.equal(meta.cacheTtlMs, SHORT);
    totals.liveTotal = async () => 9;
    meta = await render();
    assert.equal(meta.homeStats.viewersNow, 9, 'a count that answers replaces the stored sum');

    // 7. The hero's first frame is the first moment that may be shown now (home/routes.js heroFrames: the job's
    //    freshUntil, the channel's opt-out, a recording Media confirms public), put in when the page is sent and never
    //    kept with the cached page; it does not come from the credited moments: a stalled credit lookup must neither drop
    //    the preloaded frame nor mark the page partial.
    const owner = Number((await db.run("INSERT INTO users (username, password_hash) VALUES ('ssr-frame-owner', 'x') RETURNING id")).lastInsertRowid);
    const stream = Number((await db.run('INSERT INTO streams (user_id) VALUES (?) RETURNING id', [owner])).lastInsertRowid);
    await db.run("INSERT INTO stream_history (stream_id, vod_id, kind, at_sec, end_sec) VALUES (?, 22, 'part', 0, 10)", [stream]);
    media.rundownSourceAuthority = async (streamId, vodId) => (streamId === stream && vodId === 22 ? { exists: true, visibility: 'public' } : null);
    const getState = db.getState;
    db.getState = async (key) => key === 'home_hero_moments'
        ? JSON.stringify({ moments: [{ vodId: 22, title: 'Workshop moment', thumbnail: 'https://img.example/frame.jpg', userId: owner, freshUntil: Date.now() + 600_000 }] })
        : getState(key);
    db.getChannelsByUserIds = async () => ({});
    db.getPeopleByIds = hang;
    meta = await render();
    assert.ok(!('heroImage' in meta), 'the cached page never carries the frame');
    assert.equal(meta.cacheTtlMs, undefined, 'no part of the page is missing');
    t0 = Date.now();
    assert.equal(await pages._homeHeroImage(), 'https://img.example/frame.jpg', 'the first pick is preloaded');
    assert.ok(Date.now() - t0 < 1000, 'the hero frame does not wait on the credits');
    db.getState = getState;

    // 8. The hero frame is checked (heroMomentFrames, Live#1659) for each page sent, through main's per-send frame
    //    (_homeHeroImage → heroFrames → heroShownMoments): the cached page never reads the frames, so a stalled check
    //    cannot hold or mark it; a frame the check withholds is never named; a checked one is, and so is a selected local
    //    frame (/data/ai-moments/hero/…), still only within its freshUntil.
    const homeRoutes = require('../server/home/routes');
    const frames = homeRoutes.heroMomentFrames;
    let frameReads = 0;
    homeRoutes.heroMomentFrames = () => { frameReads++; return hang(); };
    pages._clearCache();
    t0 = Date.now();
    meta = await render();
    assert.ok(Date.now() - t0 < 2500, 'a stalled hero frame check does not hold the page');
    assert.equal(frameReads, 0, 'the cached page does not read the frames at all');
    assert.ok(!('heroImage' in meta), 'no frame is named in the cached page');
    assert.equal(meta.cacheTtlMs, undefined, 'the page is not partial for it');
    assert.match(meta.snapshot, /hosts 3 streamers/, 'the rest of the page is there');
    homeRoutes.heroMomentFrames = async () => { frameReads++; return []; };
    assert.equal(await pages._homeHeroImage(), null, 'a frame the check withholds is not preloaded');
    assert.ok(frameReads > 0, 'the page as sent asks the frame check');
    const local = '/data/ai-moments/hero/22-0123abcd-0123-4abc-8def-0123456789ab.jpg';
    homeRoutes.heroMomentFrames = async () => [{ vodId: 22, userId: owner, thumbnail: 'https://img.example/checked.jpg', freshUntil: Date.now() + 600_000 }];
    assert.equal(await pages._homeHeroImage(), 'https://img.example/checked.jpg', 'the first checked frame is preloaded');
    homeRoutes.heroMomentFrames = async () => [{ vodId: 22, userId: owner, thumbnail: local, freshUntil: Date.now() + 600_000 }];
    assert.equal(await pages._homeHeroImage(), local, 'a checked local frame is preloaded');
    homeRoutes.heroMomentFrames = async () => [{ vodId: 22, userId: owner, thumbnail: local, freshUntil: Date.now() - 1 }];
    assert.equal(await pages._homeHeroImage(), null, 'past its freshUntil it is not named, checked or not');
    homeRoutes.heroMomentFrames = async () => [{ vodId: 22, userId: owner, thumbnail: '/data/ai-moments/hero/x.jpg"><b>', freshUntil: Date.now() + 600_000 }];
    assert.equal(await pages._homeHeroImage(), null, 'only a well-formed local frame or plain https URL is named');
    homeRoutes.heroMomentFrames = frames;

    console.log('home SSR unknown reads: checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
