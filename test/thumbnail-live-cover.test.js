'use strict';
// A live cover asks /api/thumbnails/stream-<id>-<ts>.jpg?live=1 (the Kick card's fallback, review 12-21): it gets the
// stream's live frame while the stream is live, the current frame after a rotation, and otherwise a 404 the card
// handles - never the recording's picture or the owner's avatar the plain name falls back to for an ended stream.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
console.warn = () => {};

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-cover-'));
    const frame = path.join(tmp, 'stream-41-222.jpg');
    fs.writeFileSync(frame, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const media = require('../server/media-client');
    media.publicUrl = (u) => (u ? `https://media.example/${String(u).replace(/^\//, '')}` : null);
    const liveThumbs = require('../server/media-proxy/live-thumbs');
    const state = {
        41: { exists: true, thumbUrl: '/api/thumbnails/stream-41-222.jpg', filePath: frame },          // live, rotated to 222
        42: { exists: false, thumbUrl: '/api/thumbnails/stream-42-1.jpg', filePath: null },           // ended, frames gone
        43: { exists: false, thumbUrl: null, filePath: null },                                          // live, no frame yet
        44: { exists: false, thumbUrl: 'https://media.example/t/vod-1.jpg', filePath: null },          // live, a Media picture
    };
    liveThumbs.getStreamThumbnailState = async (id) => state[id] || { exists: false, thumbUrl: null, filePath: null };
    const lookups = require('../server/media-proxy/lookups');
    const asked = [];
    lookups.publicVodsForStreams = async (ids) => { asked.push(...ids); return new Map(ids.map((id) => [id, { id: 9000 + id, thumbnail_url: `/t/vod-${id}.jpg` }])); };
    const db = require('../server/db/database');
    const streams = { 41: { id: 41, user_id: 7, is_live: 1 }, 42: { id: 42, user_id: 7, is_live: 0 }, 43: { id: 43, user_id: 7, is_live: 1 }, 44: { id: 44, user_id: 7, is_live: 1 } };
    db.getStreamById = async (id) => streams[id] || null;
    db.getUserById = async (id) => ({ id, avatar_url: 'https://openvibe.network/avatars/7.png' });
    // Who may see a picture (main's rule, thumbnail-visibility.test.js): these streams have no rows; 46 is unlisted.
    streams[46] = { id: 46, user_id: 7, is_live: 1 };
    state[46] = { exists: true, thumbUrl: '/api/thumbnails/stream-46-222.jpg', filePath: frame.replace('41-222', '46-222') };
    fs.writeFileSync(state[46].filePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    db.getStreamPictureGate = async (id) => (streams[id] ? { id, user_id: 7, unlisted: id === 46, slot_kind: 'normal', agent_visibility: null } : null);
    const auth = require('../server/auth/auth');
    auth.optionalAuth = (req, res, next) => { if (req.headers && req.headers['x-test-user']) req.user = { id: Number(req.headers['x-test-user']), role: 'streamer' }; next(); };

    const app = require('express')();
    app.use('/api/thumbnails', require('../server/media-proxy/thumbnails'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const get = (p, user) => fetch(`http://127.0.0.1:${server.address().port}${p}`, { redirect: 'manual', headers: user ? { 'x-test-user': String(user) } : {} });
    try {
        // The plain name keeps its archive fallbacks for the pages that want them (thumbnail-ended-stream.test.js).
        const plain = await get('/api/thumbnails/stream-42-1.jpg');
        assert.strictEqual(plain.status, 302);
        assert.strictEqual(plain.headers.get('location'), 'https://media.example/t/vod-42.jpg', 'the plain name: the recording');
        asked.length = 0;

        const ended = await get('/api/thumbnails/stream-42-1.jpg?live=1');
        assert.strictEqual(ended.status, 404, 'an ended stream\'s live cover: gone, never its recording\'s picture or the owner\'s avatar');
        assert.strictEqual(ended.headers.get('location'), null);
        assert.match(ended.headers.get('cache-control') || '', /no-cache/);

        const rotated = await get('/api/thumbnails/stream-41-111.jpg?live=1');
        assert.strictEqual(rotated.status, 302, 'a rotated frame follows to the current one');
        assert.strictEqual(rotated.headers.get('location'), '/api/thumbnails/stream-41-222.jpg?live=1', 'and stays a live-only ask');

        const now = await get('/api/thumbnails/stream-41-222.jpg?live=1');
        assert.strictEqual(now.status, 200, 'the current frame of a live stream');
        assert.strictEqual(now.headers.get('content-type'), 'image/jpeg');
        assert.strictEqual(now.headers.get('cache-control'), 'private, max-age=30');
        assert.strictEqual(Buffer.from(await now.arrayBuffer()).length, 4);

        assert.strictEqual((await get('/api/thumbnails/stream-43-5.jpg?live=1')).status, 404, 'live with no frame yet: 404, the card asks again later');
        assert.strictEqual((await get('/api/thumbnails/stream-44-5.jpg?live=1')).status, 404, 'a picture that is not its own local live frame: 404');
        assert.strictEqual((await get('/api/thumbnails/stream-45-5.jpg?live=1')).status, 404, 'no such stream');
        assert.strictEqual((await get('/api/thumbnails/vod-5.jpg?live=1')).status, 404, 'not a live frame name at all');
        // An unlisted stream's live frame is its streamer's and staff's only (main #1931), live cover or not.
        const hidden = await get('/api/thumbnails/stream-46-222.jpg?live=1');
        assert.strictEqual(hidden.status, 404, 'an unlisted stream\'s live cover: nothing to a signed-out reader');
        assert.strictEqual(hidden.headers.get('cache-control'), 'no-store');
        assert.strictEqual((await get('/api/thumbnails/stream-46-222.jpg?live=1', 8)).status, 404, 'nor to someone else');
        const mine = await get('/api/thumbnails/stream-46-222.jpg?live=1', 7);
        assert.strictEqual(mine.status, 200, 'its streamer still sees it');
        assert.strictEqual(mine.headers.get('cache-control'), 'private, no-store', 'never cached');
        await mine.arrayBuffer();
        const mineOld = await get('/api/thumbnails/stream-46-111.jpg?live=1', 7);
        assert.strictEqual(mineOld.status, 302);
        assert.strictEqual(mineOld.headers.get('cache-control'), 'private, no-store', 'its rotation redirect is not cached either');
        assert.deepStrictEqual(asked, [], 'a live cover never asks Media for a recording');
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('thumbnail-live-cover: a live cover is the live frame or nothing, never an archive picture');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
