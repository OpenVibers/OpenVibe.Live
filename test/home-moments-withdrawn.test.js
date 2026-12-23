'use strict';
// A home AI moment whose recording was withdrawn after the pick (deleted, or made private, link-only or people-only)
// leaves every place that shows it, and the moments job no longer carries it over to fill a short or empty run:
//   - heroMoments (the hero's `moments`, and /api/home/pulse's AI Moments row)
//   - the hero collage's moment cards (/api/home/hero `media`)
//   - the server-rendered first frame (heroMomentPicks), asked fresh, the last answer when that read goes unanswered
//   - ai-moments-job tick(): the last set's moments carried over to the target
// An unknown answer (Media down, no finished recording binding) is not a withdrawal: the moment stays, unnamed.
//   node --import ./test/helpers/pg-preload.mjs test/home-moments-withdrawn.test.js
const assert = require('node:assert/strict');
const http = require('node:http');
console.warn = () => {};
const log = console.log;
console.log = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    // Rerunnable on a kept database (plain `node`, ./data): the same person, and no binding left from an earlier run.
    await raw.prepare("INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (8801, 'wdana', 'Dana', ?) ON CONFLICT (id) DO NOTHING")
        .run('wdana'.padEnd(32, 'k'));
    await db.run('DELETE FROM stream_history WHERE vod_id BETWEEN 31 AND 37');

    // Recordings 31-34 are bound to a finished stream part; 35 has no binding (an older pick: unknown).
    const streamOf = new Map();
    for (const vod of [31, 32, 33, 34]) {
        const stream = Number((await db.run('INSERT INTO streams (user_id) VALUES (?) RETURNING id', [8801])).lastInsertRowid);
        streamOf.set(vod, stream);
        await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 10, ?)", [stream, vod]);
    }
    const media = require('../server/media-client');
    let proofs = {};
    const PUBLIC = { exists: true, visibility: 'public' };
    media.rundownSourceAuthority = async (stream, vod) => {
        if (streamOf.get(vod) !== stream) return null;
        const p = proofs[vod];
        return typeof p === 'function' ? p() : (p === undefined ? PUBLIC : p);
    };
    const m = (vodId) => ({ vodId, offset: 7, title: `Moment ${vodId}`, thumbnail: `https://img.example/${vodId}.jpg`, userId: 8801, pasteSlug: `p-${vodId}` });
    const store = (ids, extra = {}) => db.setState('home_hero_moments', JSON.stringify({ moments: ids.map(m), usedVods: [], updated_at: Date.now(), ...extra }));
    const vodOf = (href) => Number(/\/v\/(\d+)/.exec(String(href))?.[1]);
    const withdrawn = {
        32: { exists: true, visibility: 'private' },
        33: { exists: false, visibility: null },   // deleted
        34: null,                                  // Media did not answer: unknown
        36: { exists: true, visibility: 'link' },
        37: { exists: true, visibility: 'people' },
    };
    for (const vod of [36, 37]) {
        const stream = Number((await db.run('INSERT INTO streams (user_id) VALUES (?) RETURNING id', [8801])).lastInsertRowid);
        streamOf.set(vod, stream);
        await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 10, ?)", [stream, vod]);
    }

    const home = require('../server/home/routes');
    const source = require('../server/home/moment-source');

    // ── heroMoments: the withdrawn recordings leave; the public one is named, the unknown ones stay unnamed ──
    proofs = { ...withdrawn };
    await store([31, 32, 33, 34, 35, 36, 37]);
    const shown = await home.heroMoments();
    assert.deepEqual(shown.map((x) => vodOf(x.href)), [31, 34, 35], 'private, deleted, link-only and people-only recordings are not shown');
    assert.deepEqual(shown.map((x) => [x.display_name, x.credit_status || null]), [['Dana', null], [null, 'unavailable'], [null, 'unavailable']]);

    // ── the server-rendered first frame skips what the last answer said is withdrawn ──
    assert.deepEqual((await home.heroMomentPicks()).map((x) => x.vodId), [31, 34, 35]);
    // made public again: the next fresh answer brings it back to the first frame too
    proofs = { ...withdrawn, 32: PUBLIC };
    assert.deepEqual((await home.heroMoments()).map((x) => vodOf(x.href)), [31, 32, 34, 35]);
    assert.deepEqual((await home.heroMomentPicks()).map((x) => x.vodId), [31, 32, 34, 35]);
    // an unknown answer later neither withdraws nor clears a verdict
    proofs = { ...withdrawn };
    await home.heroMoments();
    proofs = { 31: null, 32: null, 33: null, 34: null, 36: null, 37: null };
    assert.deepEqual((await home.heroMoments()).map((x) => vodOf(x.href)), [31, 32, 33, 34, 35, 36, 37], 'an outage is not a withdrawal');
    assert.deepEqual((await home.heroMomentPicks()).map((x) => x.vodId), [31, 34, 35], 'nor does it forget the last withdrawal');

    // ── a late, older answer never overwrites a newer one ──
    let release;
    proofs = { 31: () => new Promise((resolve) => { release = () => resolve(PUBLIC); }) };
    const older = source.momentOwners([31]);
    await new Promise((resolve) => setImmediate(resolve));
    proofs = { 31: { exists: true, visibility: 'private' } };
    const newer = await source.momentOwners([31]);
    assert.equal(newer.get(31), null);
    release();
    assert.equal((await older).get(31), 8801);
    assert.equal(source.knownWithdrawn(31), true, 'the recording made private after the older read stays withdrawn');
    proofs = {};
    await source.momentOwners([31]);
    assert.equal(source.knownWithdrawn(31), false);

    // ── the job: a run that finds nothing carries over only what is still shown ──
    const ai = require('../server/ai/ai-analysis');
    ai.isEnabled = async () => false;
    require('../server/ai/slogan-job').tick = async () => {};
    const clipPolicy = require('../server/ai/clip-policy');
    clipPolicy.classifySource = () => ({ ok: true, archival: false, capturedAt: Date.now(), ageHours: 1 });
    media.listVods = async () => ({ vods: [{ id: 90, user_id: 8801, title: 'Quiet one', ai_overview_short: 'An overview long enough to rank the recording', duration_seconds: 600 }] });
    const job = require('../server/ai/ai-moments-job');
    const stored = async () => JSON.parse(await db.getState('home_hero_moments')).moments.map((x) => x.vodId);

    proofs = { ...withdrawn };
    await store([31, 32, 33, 34, 35, 36, 37]);
    await job.tick({ force: true, target: 4 });
    assert.deepEqual(await stored(), [31, 34, 35], 'withdrawn recordings are not kept to fill the hero');
    // Media down for the whole run: nothing is judged withdrawn, so the set is carried over as it was
    proofs = { 31: null, 32: null, 33: null, 34: null, 36: null, 37: null };
    await store([31, 32, 33, 34]);
    await job.tick({ force: true, target: 4 });
    assert.deepEqual(await stored(), [31, 32, 33, 34], 'an outage keeps the last set');

    // ── the hero route (collage and moments) and the pulse route ──
    db.getHomeStats = async () => ({ streams: 1 });
    db.getViewerTrend = async () => [];
    db.getConcurrencyBaseline = async () => null;
    db.getHomePulse = async () => ({});
    media.listVods = async () => ({ vods: [] });
    media.listClips = async () => ({ clips: [] });
    media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };
    media.viewLiveNow = async () => null;
    media.viewNetworkPeople = async () => null;
    require('../server/pastes-client').listPastes = async () => ({ pastes: [] });
    require('../server/media-proxy/lookups').withArchiveStats = async (s) => s;
    require('../server/monetization/wallet-client').networkCoinStats = async () => null;
    require('../server/monetization/billing-stats').counts = async () => null;
    const reads = require('../server/chat/chat-reads');
    reads.windowStats = async () => null; reads.firstChats = async () => null; reads.homeCounts = async () => ({});
    require('../server/home/daily-quest').readDailyQuest = async () => null;
    require('../server/auth/identity-sync').attachSubjects = async () => {};
    const express = require('express');
    const app = express();
    app.use('/api/home', home);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((ok) => server.on('listening', ok));
    const get = (p) => new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${server.address().port}${p}`, (res) => {
            let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(body || 'null') }));
        }).on('error', reject);
    });
    try {
        proofs = { ...withdrawn };
        await store([31, 32, 33, 34, 35, 36, 37]);
        const hero = await get('/api/home/hero');
        assert.equal(hero.status, 200);
        const sorted = (list) => list.map(vodOf).sort((a, b) => a - b);
        assert.deepEqual(sorted(hero.json.media.filter((x) => x.kind === 'moment').map((x) => x.href)), [31, 34, 35], 'the collage drops them too');
        assert.deepEqual(sorted(hero.json.moments.map((x) => x.href)), [31, 34, 35]);
        const pulse = await get('/api/home/pulse');
        assert.equal(pulse.status, 200);
        assert.deepEqual(sorted(pulse.json.moments.map((x) => x.href)), [31, 34, 35], 'and the AI Moments row');
    } finally { server.close(); }

    log('home moments withdrawn: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
