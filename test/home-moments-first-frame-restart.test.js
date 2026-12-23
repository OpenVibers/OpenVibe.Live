'use strict';
// The server-rendered home's first frame (heroImage: preloaded and painted with the HTML, which is then kept five
// minutes) must not be a moment whose recording was withdrawn, also right after a restart, when no reader has asked
// Media yet. Before this, the first frame trusted only remembered verdicts: the first page after every deploy painted a
// recording made private (or deleted) since its pick, and kept that page for five minutes.
// A slow Media is bounded (the page never waits past its read budget) and an unanswered read is not a withdrawal.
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
    media.rundownSourceAuthority = async (stream, vod, { signal } = {}) => {
        asked++;
        if (streamOf.get(vod) !== stream) return null;
        const p = proofs[vod];
        return typeof p === 'function' ? p(signal) : (p === undefined ? { exists: true, visibility: 'public' } : p);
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
    assert.deepEqual((await home.heroMomentPicks()).map((m) => m.vodId), [43]);

    // ── Made public again: the first frame takes it back ──
    proofs = {};
    assert.deepEqual((await home.heroMomentPicks()).map((m) => m.vodId), [41, 42, 43]);

    // ── Media down: an unanswered read is not a withdrawal, and a known withdrawal is not forgotten ──
    proofs = { 41: { exists: true, visibility: 'link' } };
    assert.deepEqual((await home.heroMomentPicks()).map((m) => m.vodId), [42, 43]);
    proofs = { 41: null, 42: null, 43: null };
    assert.deepEqual((await home.heroMomentPicks()).map((m) => m.vodId), [42, 43]);

    // ── Media slow: the read is cut at the page's budget, and the page still renders with the frames it knows ──
    const hang = (signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve(null), { once: true }));
    proofs = { 41: hang, 42: hang, 43: hang };
    const picks = await home.heroMomentPicks({ signal: AbortSignal.timeout(30) });
    assert.deepEqual(picks.map((m) => m.vodId), [42, 43], 'a hung read ends with the signal and changes no verdict');
    pages._clearCache();
    const slow = await pages._pageMeta('/');
    assert.equal(slow.heroImage, shot(42), 'the page is not held by a hung Media read');

    log('home moments first frame after a restart: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
