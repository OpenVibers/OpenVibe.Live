'use strict';
// The server-rendered home's first frame (heroImage: preloaded and painted with the HTML, which is then kept five
// minutes) must not be a moment whose recording was withdrawn, also right after a restart, when no reader has asked
// Media yet: the page asks Media itself (server/home/routes.js heroShownMoments), it does not wait for a hero reader.
//   node --import ./test/helpers/pg-preload.mjs test/home-moments-first-frame-restart.test.js
const assert = require('node:assert/strict');
console.warn = () => {};
const log = console.log;
console.log = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare("INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (8811, 'rfern', 'Fern', ?) ON CONFLICT (id) DO NOTHING")
        .run('rfern'.padEnd(32, 'k'));
    await db.run('DELETE FROM stream_history WHERE vod_id BETWEEN 41 AND 43');
    const streamOf = new Map();
    for (const vod of [41, 42, 43]) {
        const stream = Number((await db.run('INSERT INTO streams (user_id) VALUES (?) RETURNING id', [8811])).lastInsertRowid);
        streamOf.set(vod, stream);
        await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 10, ?)", [stream, vod]);
    }
    const media = require('../server/media-client');
    // Every other Media read of the page fails at once: only the first frame matters here.
    media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };
    media.listVods = async () => { throw new media.MediaApiError('stubbed', 0, null); };
    media.listClips = async () => { throw new media.MediaApiError('stubbed', 0, null); };
    require('../server/pastes-client').listPastes = async () => ({ pastes: [] });
    require('../server/media-proxy/lookups').withArchiveStats = async (s) => s;
    let proofs = {};
    let asked = 0;
    media.rundownSourceAuthority = async (stream, vod) => {
        asked++;
        if (streamOf.get(vod) !== stream) return null;
        const p = proofs[vod];
        return p === undefined ? { exists: true, visibility: 'public' } : p;
    };
    const shot = (vod) => `https://img.example/${vod}.jpg`;
    await db.setState('home_hero_moments', JSON.stringify({ updated_at: Date.now(), usedVods: [], moments: [41, 42, 43].map((vodId) => (
        { vodId, offset: 3, title: `Moment ${vodId}`, thumbnail: shot(vodId), userId: 8811, pasteSlug: `r-${vodId}` })) }));

    const home = require('../server/home/routes');
    const pages = require('../server/seo/pages');

    // ── A fresh process (no reader has asked yet): 41 was made private, 42 deleted since the pick ──
    proofs = { 41: { exists: true, visibility: 'private' }, 42: { exists: false, visibility: null } };
    const meta = await pages._pageMeta('/');
    assert.equal(meta.heroImage, shot(43), 'the first frame after a restart is not a withdrawn recording');
    assert.ok(asked >= 3, 'the first frame asked Media about the recordings it had no answer for');
    assert.deepEqual((await home.heroShownMoments()).map((m) => m.vodId), [43]);

    // ── Made public again: the first frame takes it back ──
    proofs = {};
    pages._clearCache();
    assert.equal((await pages._pageMeta('/')).heroImage, shot(41));

    log('home moments first frame after a restart: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
