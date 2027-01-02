'use strict';
/**
 * An offline channel's "Top content" (GET /api/streams/channel/:username/popular: `clip`, `clips` and the week, month
 * and all-time `ranges`) lists an AI clip only while the recording it was cut from is public now, as the channel page's
 * AI list does (recording-shown.aiClipsShown). Private, deleted, a row with no recording id, or Media not answering:
 * the AI clip is left out and people's clips stay. An answer that left one out because Media did not say is kept 10 s,
 * not a minute; when the recording is public again, the clip comes back.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/channel-popular-ai-clips.test.js
 */
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;
const later = (ms) => { shift += ms; };

const NOW = new Date().toISOString();
const PUBLIC_VODS = [{ id: 402, user_id: 0, title: 'Open night', visibility: 'public', view_count: 5, status: 'ready', created_at: NOW }];
const CLIPS = [
    { id: 501, title: 'AI moment from the private night', vod_id: 401, auto_generated: true, visibility: 'public', view_count: 900, created_at: NOW },
    { id: 502, title: 'AI moment from the open night', vod_id: 402, auto_generated: 1, visibility: 'public', view_count: 500, created_at: NOW },
    { id: 503, title: 'AI moment with no recording id', auto_generated: true, visibility: 'public', view_count: 800, created_at: NOW },
    { id: 504, title: 'AI moment from a deleted night', vod_id: 403, auto_generated: true, visibility: 'public', view_count: 700, created_at: NOW },
    { id: 505, title: 'A clip a person took', vod_id: 401, auto_generated: false, visibility: 'public', view_count: 100, created_at: NOW },
];
const HIDDEN = ['AI moment from the private night', 'AI moment with no recording id', 'AI moment from a deleted night'];

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    if (!await db.getUserByUsername('aimoments')) await db.createUser({ username: 'aimoments', email: 'aim@x', password_hash: 'x', display_name: 'aimoments', stream_key: 'a'.repeat(32) });
    const owner = await db.getUserByUsername('aimoments');
    const media = require('../server/media-client');
    const byViews = (rows, q) => (q.order === 'views' ? [...rows].sort((a, b) => b.view_count - a.view_count) : rows);
    media.listVods = async (q = {}) => ({ vods: byViews(PUBLIC_VODS, q).slice(0, q.limit || 100).map((v) => ({ ...v, user_id: owner.id })) });
    media.listClips = async (q = {}) => ({ clips: byViews(CLIPS, q).slice(0, q.limit || 100).map((c) => ({ ...c, user_id: owner.id, channel_user_id: owner.id })) });
    // What Media says about each recording now.
    const audience = { 401: 'private', 402: 'public' };
    // These recording-list fixtures use an independent in-memory stream decision.
    const streamPolicy = require('../server/media-proxy/hidden-streams');
    const realIsHidden = streamPolicy.isHidden;
    streamPolicy.isHidden = (id) => id === 1401 || id === 1402 ? Promise.resolve(false) : realIsHidden(id);
    let mediaHangs = false;
    media.getVod = async (id) => {
        if (mediaHangs) return new Promise(() => {});
        if (!audience[id]) throw new media.MediaApiError('not found', 404, null);
        return { id, user_id: owner.id, stream_id: id + 1000, visibility: audience[id], status: 'ready' };
    };

    const express = require('express');
    const app = express();
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const get = async () => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/channel/aimoments/popular`);
        return { status: r.status, json: await r.json() };
    };
    const rangeClips = (j) => ['week', 'month', 'all'].map((k) => j.ranges && j.ranges[k] && j.ranges[k].clip && j.ranges[k].clip.id);

    await check('an AI clip of a private, deleted or unknown recording is not in Top content; the others are', async () => {
        const { status, json } = await get();
        assert.strictEqual(status, 200);
        assert.deepStrictEqual(json.clips.map((c) => c.id), [502, 505]);
        assert.strictEqual(json.clip.id, 502, 'the most-watched AI clip of the private recording is not the lead card');
        assert.deepStrictEqual(rangeClips(json), [502, 502, 502], 'week, month and all time pick the next clip that may be shown');
        const text = JSON.stringify(json);
        for (const w of HIDDEN) assert.ok(!text.includes(w), `"${w}" is not in the answer`);
    });

    await check('the recording made public again: its AI clip comes back after the minute', async () => {
        audience[401] = 'public';
        later(61_000);
        const { json } = await get();
        assert.deepStrictEqual(json.clips.map((c) => c.id), [501, 502, 505]);
        assert.deepStrictEqual(rangeClips(json), [501, 501, 501]);
    });

    await check('Media does not answer: no AI clip, people\'s clip kept, answered in time and kept only 10 s', async () => {
        require('../server/media-proxy/recording-shown')._reset();
        mediaHangs = true;
        later(61_000);
        const t0 = realNow();
        const { status, json } = await get();
        assert.strictEqual(status, 200);
        assert.ok(realNow() - t0 < 2500, `answered in ${realNow() - t0} ms`);
        assert.deepStrictEqual(json.clips.map((c) => c.id), [505]);
        assert.deepStrictEqual(rangeClips(json), [505, 505, 505]);
        mediaHangs = false;
        require('../server/media-proxy/recording-shown')._reset();
        later(11_000);
        const again = await get();
        assert.deepStrictEqual(again.json.clips.map((c) => c.id), [501, 502, 505], 'the answer without them was not kept a minute');
    });

    server.close();
    Date.now = realNow;
    console.log = quiet;
    if (failures) { console.log(`channel popular AI clips: ${failures} failed`); process.exit(1); }
    console.log('channel popular AI clips: all checks passed');
    process.exit(0);
})().catch((e) => { quiet(e); process.exit(1); });
