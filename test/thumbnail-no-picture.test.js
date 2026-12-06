'use strict';
/**
 * POST /api/thumbnails/generate/clip/:id when OpenVibe.Media answers with neither a picture nor a job, or its job fails
 * (5xx): no picture yet,
 * answered 200 with thumbnail_url null and remembered for a while (Media is not asked again at once), never a 500 in
 * every visitor's console (the browser check of release 35d02c6b found one on /@goosely, clip 455).
 *
 *   node --import ./test/helpers/pg-preload.mjs test/thumbnail-no-picture.test.js
 */
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
console.warn = () => {};

(async () => {
    const media = require('../server/media-client');
    const access = require('../server/media-proxy/access');
    let asked = 0;
    media.getClip = async (id) => ({ id: Number(id), user_id: 1, visibility: 'public', thumbnail_url: null });
    media.generateThumbnail = async () => { asked++; return {}; };
    media.publicUrl = (u) => u || null;
    access.canView = async () => true;
    const auth = require('../server/auth/auth');
    auth.optionalAuth = (req, res, next) => next();

    const express = require('express');
    const app = express();
    app.use('/api/thumbnails', require('../server/media-proxy/thumbnails'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const post = async (p) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method: 'POST' }); return { status: r.status, json: await r.json() }; };

    const first = await post('/api/thumbnails/generate/clip/455');
    assert.deepStrictEqual([first.status, first.json], [200, { thumbnail_url: null }]);
    const again = await post('/api/thumbnails/generate/clip/455');
    assert.strictEqual(again.status, 200);
    assert.strictEqual(asked, 1, 'remembered: Media is not asked again at once');

    // Media's thumbnail job failing (it answers 500 with its job id): no picture for now, remembered, never the 500.
    media.generateThumbnail = async () => {
        asked++;
        const err = new Error('Failed to generate thumbnail');
        Object.assign(err, { name: 'MediaApiError', status: 500, body: { error: 'Failed to generate thumbnail', job_id: 'mjob_x' } });
        throw err;
    };
    const failed = await post('/api/thumbnails/generate/clip/456');
    assert.deepStrictEqual([failed.status, failed.json], [200, { thumbnail_url: null }]);
    await post('/api/thumbnails/generate/clip/456');
    assert.strictEqual(asked, 2, 'a failed job is remembered too');

    // An audio-only recording (404 media.no_video) is remembered for a day; another 404 for an hour.
    const realNow = Date.now;
    const notFound = (code) => async () => {
        asked++;
        const err = new Error('no picture');
        Object.assign(err, { name: 'MediaApiError', status: 404, body: { error: 'no picture', code } });
        throw err;
    };
    media.generateThumbnail = notFound('media.no_video');
    await post('/api/thumbnails/generate/clip/457');
    media.generateThumbnail = notFound('media.not_found');
    await post('/api/thumbnails/generate/clip/458');
    assert.strictEqual(asked, 4);
    Date.now = () => realNow() + 2 * 60 * 60 * 1000;   // two hours later
    media.generateThumbnail = notFound('media.no_video');
    await post('/api/thumbnails/generate/clip/457');
    assert.strictEqual(asked, 4, 'audio only: still remembered after two hours');
    media.generateThumbnail = notFound('media.not_found');
    await post('/api/thumbnails/generate/clip/458');
    assert.strictEqual(asked, 5, 'another 404: asked again after an hour');
    Date.now = realNow;

    // A recording whose file is gone (Media's 404 media.unavailable, or its words "Media file unavailable" before it named
    // the code) is remembered for a day too (2026-12-06: one such recording cost Media 172 jobs in a week, one an hour).
    const gone = (body) => async () => { asked++; const err = new Error('gone'); Object.assign(err, { name: 'MediaApiError', status: 404, body }); throw err; };
    media.generateThumbnail = gone({ error: 'Media file unavailable', code: 'media.unavailable' });
    await post('/api/thumbnails/generate/clip/459');
    media.generateThumbnail = gone({ error: 'Media file unavailable', job_id: 'mjob_y' });
    await post('/api/thumbnails/generate/clip/460');
    assert.strictEqual(asked, 7);
    Date.now = () => realNow() + 2 * 60 * 60 * 1000;
    await post('/api/thumbnails/generate/clip/459');
    await post('/api/thumbnails/generate/clip/460');
    assert.strictEqual(asked, 7, 'a gone file: still remembered after two hours, by code or by words');
    Date.now = realNow;

    // A VOD still recording: no Media job (it fails on a file still being written), a quiet empty answer.
    media.getVod = async (id) => ({ id: Number(id), user_id: 1, visibility: 'public', thumbnail_url: null, is_recording: 1 });
    let jobs = 0;
    media.generateThumbnail = async () => { jobs++; return {}; };
    const live = await post('/api/thumbnails/generate/vod/5833');
    assert.deepStrictEqual([live.status, live.json, jobs], [200, { thumbnail_url: null }, 0], 'a recording VOD asks Media for nothing');

    // The same recording's job failing again and again (VOD 1803, 32 times in three hours on 2026-11-02): each failure
    // doubles the wait, from 5 minutes up to a day; a picture resets it.
    const backoff = require('../server/media-proxy/thumbnails')._failedAgain;
    const waits = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(() => backoff('vod:9999') / 60000);
    assert.deepStrictEqual(waits, [5, 10, 20, 40, 80, 160, 320, 640, 1280, 1440], 'minutes: doubling, a day at most');
    media.getVod = async (id) => ({ id: Number(id), user_id: 1, visibility: 'public', thumbnail_url: null });
    let fails = 0;
    media.generateThumbnail = async () => {
        fails++;
        const err = new Error('Failed to generate thumbnail');
        Object.assign(err, { name: 'MediaApiError', status: 500, body: { error: 'Failed to generate thumbnail' } });
        throw err;
    };
    const t0 = realNow();
    Date.now = () => t0;
    await post('/api/thumbnails/generate/vod/1803');
    Date.now = () => t0 + 6 * 60 * 1000;    // 6 minutes: past the first 5-minute wait
    await post('/api/thumbnails/generate/vod/1803');
    Date.now = () => t0 + 12 * 60 * 1000;   // 12 minutes: within the second, 10-minute wait
    await post('/api/thumbnails/generate/vod/1803');
    assert.strictEqual(fails, 2, 'the second failure waits twice as long');
    Date.now = realNow;

    server.close();
    console.log('thumbnail no-picture: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
