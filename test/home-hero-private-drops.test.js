'use strict';
// A recording made private leaves the Home hero (plan 68): its AI moment drops out of the hero's moments, the pulse, the
// kept collage and the server-rendered first frame at the next ask, and while Media cannot be asked a moment stays at
// most 15 minutes after its recording was last confirmed public. One never confirmed public is not shown.
//   node --import ./test/helpers/pg-preload.mjs test/home-hero-private-drops.test.js
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const media = require('../server/media-client');
    const pastes = require('../server/pastes-client');
    media.listVods = async () => ({ vods: [] });
    media.listClips = async () => ({ clips: [] });
    pastes.listPastes = async () => ({ pastes: [] });
    media.getVod = async () => { throw new Error('unexpected VOD detail read'); };

    const owner = Number((await db.run("INSERT INTO users (username, display_name, stream_key) VALUES ('fogmaker', 'Fog Maker', ?) RETURNING id", ['f'.repeat(32)])).lastInsertRowid);
    const stream = Number((await db.run('INSERT INTO streams (user_id) VALUES (?) RETURNING id', [owner])).lastInsertRowid);
    await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 10, 31)", [stream]);
    await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 10, 32)", [stream]);
    const frame = 'https://img.example/fog.jpg';
    // Stamped by the moments job (freshUntil: until when it may be shown, well past every instant asked below).
    const freshUntil = Date.now() + 3_600_000;
    await db.setState('home_hero_moments', JSON.stringify({ moments: [
        { vodId: 31, title: 'Kitchen Fog', thumbnail: frame, userId: owner, offset: 40, freshUntil },
        { vodId: 32, title: 'Second Fog', thumbnail: 'https://img.example/two.jpg', userId: owner, offset: 7, freshUntil },
        { vodId: 33, title: 'Unbound', thumbnail: 'https://img.example/three.jpg', userId: owner, offset: 1, freshUntil },   // no recording binding
    ] }));
    const audience = new Map([[31, 'public'], [32, 'public']]);
    let mediaUp = true;
    media.rundownSourceAuthority = async (streamId, vodId) => (mediaUp && streamId === stream && audience.has(vodId)
        ? { exists: true, visibility: audience.get(vodId) } : null);

    const home = require('../server/home/routes');
    const pages = require('../server/seo/pages');
    const app = express();
    app.use('/api/home', home);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/home`;
    const get = async (path) => { const r = await fetch(base + path); assert.equal(r.status, 200, path); return r.json(); };
    const titles = (list) => (list || []).map((m) => m.title).sort();
    const collage = (hero) => titles(hero.media.filter((it) => it.kind === 'moment'));

    try {
        // Both public: shown everywhere, credited; the unbound one never shows.
        let hero = await get('/hero');
        assert.deepEqual(titles(hero.moments), ['Kitchen Fog', 'Second Fog']);
        assert.deepEqual(collage(hero), ['Kitchen Fog', 'Second Fog'], 'the collage has the public moments');
        assert.ok(hero.moments.every((m) => m.display_name === 'Fog Maker' && !m.credit_status));
        assert.deepEqual(titles((await get('/pulse')).moments), ['Kitchen Fog', 'Second Fog']);
        assert.equal(await pages._homeHeroImage(), frame, 'the server-rendered first frame (read when the page is sent)');

        // The owner makes the first recording private: it leaves at the next ask, kept collage included.
        for (const visibility of ['private', 'link', 'people']) {
            audience.set(31, visibility);
            hero = await get('/hero');
            assert.deepEqual(titles(hero.moments), ['Second Fog'], `${visibility}: gone from the hero's moments`);
            assert.deepEqual(collage(hero), ['Second Fog'], `${visibility}: gone from the kept collage`);
            assert.deepEqual(titles((await get('/pulse')).moments), ['Second Fog'], `${visibility}: gone from the pulse`);
            assert.deepEqual(titles(await home.heroShownMoments()), ['Second Fog'], `${visibility}: not the first frame`);
        }
        audience.delete(31);   // deleted: Media says it is gone
        media.rundownSourceAuthority = async (streamId, vodId) => (vodId === 31 ? { exists: false, visibility: null }
            : mediaUp && audience.has(vodId) ? { exists: true, visibility: audience.get(vodId) } : null);
        assert.deepEqual(titles(await home.heroMoments()), ['Second Fog'], 'a deleted recording is gone');

        // Media goes down: a moment confirmed public stays for 15 minutes, uncredited, then leaves.
        mediaUp = false;
        const t0 = Date.now();
        assert.deepEqual(titles(await home.heroShownMoments({ now: t0 + 14 * 60_000 })), ['Second Fog'], 'kept through a short outage');
        assert.ok((await home.heroMoments()).every((m) => m.credit_status === 'unavailable' && m.display_name === null));
        assert.deepEqual(await home.heroShownMoments({ now: t0 + 16 * 60_000 }), [], 'past 15 minutes of outage it is gone');
        assert.deepEqual(await home.heroShownMoments(), [], 'and stays gone until Media confirms it again');
        assert.equal(await pages._homeHeroImage(), null, 'no unconfirmed first frame');
        mediaUp = true;
        assert.deepEqual(titles(await home.heroShownMoments()), ['Second Fog'], 'back once Media confirms it public');

        // A recording made private during the outage window cannot ride the grace: its private answer clears it.
        audience.set(32, 'private');
        assert.deepEqual(await home.heroShownMoments(), []);
        mediaUp = false;
        assert.deepEqual(await home.heroShownMoments(), [], 'a private answer is not undone by a later outage');
        assert.deepEqual((await get('/hero')).moments, [], 'an emptied set is empty');
        console.log('home-hero-private-drops: ok');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
