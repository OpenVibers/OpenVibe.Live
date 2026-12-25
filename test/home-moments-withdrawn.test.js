'use strict';
// The moments job (ai-moments-job tick()) carries the last set over to fill a short or empty run, but not a moment whose
// recording was withdrawn after the pick (deleted, or made private, link-only or people-only). An unknown answer (Media
// down, no finished recording binding) is not a withdrawal: the moment stays stored, and the home asks Media again
// before showing it (its own rule, test/home-hero-private-drops.test.js). Before, the job kept a withdrawn moment in
// home_hero_moments run after run.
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
        return p === undefined ? PUBLIC : p;
    };
    const m = (vodId) => ({ vodId, offset: 7, title: `Moment ${vodId}`, thumbnail: `https://img.example/${vodId}.jpg`, userId: 8801, pasteSlug: `p-${vodId}` });
    const store = (ids, extra = {}) => db.setState('home_hero_moments', JSON.stringify({ moments: ids.map(m), usedVods: [], updated_at: Date.now(), ...extra }));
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

    // ── what the job kept, the home still asks about before showing (server/home/routes.js heroShownMoments): ──
    // a public answer shows it, and an outage does not show one never confirmed public.
    const home = require('../server/home/routes');
    proofs = { ...withdrawn };
    await store([31, 32, 33, 34]);
    await job.tick({ force: true, target: 4 });
    assert.deepEqual(await stored(), [31, 34]);
    assert.deepEqual((await home.heroShownMoments()).map((x) => x.vodId), [31], 'the unknown one kept in store is not shown');

    log('home moments withdrawn: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
