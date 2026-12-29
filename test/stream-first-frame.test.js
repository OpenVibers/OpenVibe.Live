'use strict';
// A stream's first frame (12-16, the owner on an ended "went live" card in the feed: "so it doesnt look empty, add earliest
// thumbnail available from that stream itself, have it update if empty at first"):
//   - the first live thumbnail a stream gets (2 KB or more) is kept apart, once; a later one never replaces it;
//   - /api/thumbnails/first-<id>.jpg serves it, cached ten minutes;
//   - without one: the stream's frame now, else its recording's picture, else a 404 nobody caches (the card shows the site's
//     art and asks again);
//   - kept frames go after 30 days.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-first-frame-'));
console.warn = () => {};
console.log = () => {};

(async () => {
    const media = require('../server/media-client');
    media.publicUrl = (u) => (u ? `https://media.example/${String(u).replace(/^\//, '')}` : null);
    const liveThumbs = require('../server/media-proxy/live-thumbs');
    const jpeg = (n) => Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(n, 7)]);
    fs.mkdirSync(liveThumbs.THUMB_DIR, { recursive: true });
    fs.writeFileSync(path.join(liveThumbs.THUMB_DIR, 'stream-42-1.jpg'), jpeg(5000));
    fs.writeFileSync(path.join(liveThumbs.THUMB_DIR, 'stream-42-2.jpg'), jpeg(9000));
    fs.writeFileSync(path.join(liveThumbs.THUMB_DIR, 'stream-44-1.jpg'), jpeg(100));

    // 1. Kept once, from a real picture only.
    assert.strictEqual(liveThumbs.keepFirstThumb(42, 'stream-42-1.jpg'), true, 'the first frame is kept');
    assert.strictEqual(liveThumbs.keepFirstThumb(42, 'stream-42-2.jpg'), false, 'a later frame never replaces it');
    assert.strictEqual(fs.statSync(liveThumbs.firstThumbPath(42)).size, 5004, 'the first one');
    assert.strictEqual(liveThumbs.keepFirstThumb(44, 'stream-44-1.jpg'), false, 'a blank (tiny) frame is not kept');
    assert.strictEqual(liveThumbs.keepFirstThumb('x', 'stream-42-1.jpg'), false);
    assert.strictEqual(liveThumbs.keepFirstThumb(45, '../../etc/passwd'), false, 'never a path outside the thumbnails');
    const src = fs.readFileSync(path.join(__dirname, '../server/media-proxy/live-thumbs.js'), 'utf8');
    assert.match(src, /UPDATE streams SET thumbnail_url = \? WHERE id = \?', \[thumbUrl, streamId\]\);\n\s+keepFirstThumb\(streamId, filename\);/, 'every new live thumbnail offers itself');

    // 2. Served, and the fallbacks.
    const states = { 43: { exists: true, thumbUrl: '/api/thumbnails/stream-43-9.jpg' } };
    liveThumbs.getStreamThumbnailState = async (id) => states[id] || { exists: false, thumbUrl: null, filePath: null };
    const lookups = require('../server/media-proxy/lookups');
    lookups.publicVodsForStreams = async (ids) => new Map(ids.filter((id) => id === 46).map((id) => [id, { id: 9, thumbnail_url: '/t/vod-9.jpg' }]));
    const auth = require('../server/auth/auth');
    auth.optionalAuth = (req, res, next) => next();
    // These streams have no rows; each reads as a public one (who may see a picture: thumbnail-visibility.test.js).
    require('../server/db/database').getStreamPictureGate = async (id) => ({ id, user_id: 1, unlisted: false, slot_kind: 'normal', agent_visibility: null });
    const express = require('express');
    const app = express();
    app.use('/api/thumbnails', require('../server/media-proxy/thumbnails'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const get = (p) => fetch(`http://127.0.0.1:${server.address().port}${p}`, { redirect: 'manual' });
    try {
        const kept = await get('/api/thumbnails/first-42.jpg');
        assert.strictEqual(kept.status, 200);
        assert.strictEqual(kept.headers.get('content-type'), 'image/jpeg');
        assert.match(kept.headers.get('cache-control'), /max-age=600\b/, 'cached for minutes: it goes when the recording is deleted');
        assert.strictEqual(Buffer.from(await kept.arrayBuffer()).length, 5004);
        const live = await get('/api/thumbnails/first-43.jpg');
        assert.deepStrictEqual([live.status, live.headers.get('location')], [302, '/api/thumbnails/stream-43-9.jpg'], 'none kept, still live: its frame now');
        const rec = await get('/api/thumbnails/first-46.jpg');
        assert.deepStrictEqual([rec.status, rec.headers.get('location')], [302, 'https://media.example/t/vod-9.jpg'], 'ended: its recording\'s picture');
        const none = await get('/api/thumbnails/first-47.jpg');
        assert.strictEqual(none.status, 404, 'nothing yet: the card keeps its art');
        assert.strictEqual(none.headers.get('cache-control'), 'no-cache', 'and asks again later');
    } finally { server.close(); }

    // 3. After 30 days they go.
    const old = (Date.now() - 31 * 24 * 3600 * 1000) / 1000;
    fs.utimesSync(liveThumbs.firstThumbPath(42), old, old);
    liveThumbs.cleanupOldThumbnails();
    assert.strictEqual(fs.existsSync(liveThumbs.firstThumbPath(42)), false, 'a month-old first frame is deleted');
    process.stdout.write('stream-first-frame: kept once, served, falls back, and goes after 30 days\n');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e && e.stack || e}\n`); process.exit(1); });
