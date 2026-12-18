'use strict';
/**
 * The authority detail read (GET /api/vods/:id?fresh=1 and /api/clips/:id?fresh=1): other
 * services gate serve-time decisions on it, so it must (a) bypass media-client's shared-read
 * cache -- any header opts out -- by passing a header-carrying read, and (b) record no view.
 * The visibility rule is unchanged: fresh only changes freshness and counting.
 *
 *   node test/vod-detail-fresh-read.test.js
 */
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const vodBacking = { id: 300, app_id: 'live', user_id: 3, stream_id: null, title: 'Authority VOD', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 60, created_at: '2026-10-26T11:00:00.000Z' };
const clipBacking = { id: 400, app_id: 'live', user_id: 3, channel_user_id: 3, stream_id: null, vod_id: 300, title: 'Authority clip', visibility: 'public', is_public: 1, status: 'ready', start_time: 3, end_time: 15, duration_seconds: 12, created_at: '2026-10-26T11:00:00.000Z' };
const seenOpts = { vod: [], clip: [] };

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)`)
        .run(3, 'alice', 'alice', 'a'.repeat(32));

    const media = require('../server/media-client');
    const notFound = (what) => new media.MediaApiError(`${what} not found`, 404, { error: `${what} not found` });
    media.getVod = async (id, opts) => { seenOpts.vod.push(opts); if (Number(id) !== 300) throw notFound('VOD'); return { ...vodBacking }; };
    media.getClip = async (id, opts) => { seenOpts.clip.push(opts); if (Number(id) !== 400) throw notFound('Clip'); return { ...clipBacking }; };
    media.listClips = async () => ({ clips: [] });
    media.viewCounts = async () => ({});

    // Comment-count resolution is observable: threadFor can CREATE a Community thread on a
    // miss, so an authority read must never reach it (00:45).
    let commentCalls = 0;
    const commentsPath = require.resolve('../server/media-proxy/comments');
    require.cache[commentsPath] = { id: commentsPath, filename: commentsPath, loaded: true, exports: { commentCount: async () => { commentCalls++; return 7; } } };

    const express = require('express');
    const app = express();
    app.use('/api/vods', require('../server/media-proxy/vods'));
    app.use('/api/clips', require('../server/media-proxy/clips'));
    app.use('/api/rundown', require('../server/rundown/routes'));
    const server = http.createServer(app).listen(0);
    await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
    const get = (path, ip) => new Promise((resolve, reject) => {
        http.get({ port: server.address().port, path, headers: { 'cf-connecting-ip': ip, 'x-forwarded-for': ip } }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }).on('error', reject);
    });
    const views = async (kind, id) => Number((await db.get('SELECT COUNT(*) AS n FROM content_views WHERE content_type = ? AND content_id = ?', [kind, id])).n);

    // A normal detail read records a view for its address, with the plain shared read.
    let r = await get('/api/vods/300', '203.0.113.1');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(await views('vod', 300), 1, 'the normal read recorded one view');
    assert.strictEqual(commentCalls, 1, 'the normal read resolves the comment count');
    assert.ok(!seenOpts.vod.at(-1) || !seenOpts.vod.at(-1).headers, 'the normal read carries no bypass header');

    // Revoked: the authority read sees the revocation at once, and records nothing.
    vodBacking.visibility = 'private'; vodBacking.is_public = 0;
    r = await get('/api/vods/300?fresh=1', '203.0.113.2');
    assert.strictEqual(r.status, 404, 'fresh read after revocation: the missing-VOD answer');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'the fresh 404 is never stored by any cache');
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1', 'the fresh 404 carries the freshness proof header');
    assert.strictEqual(await views('vod', 300), 1, 'the authority read recorded no view');
    assert.strictEqual(commentCalls, 1, 'the authority read resolved no comment count (no thread-creation path)');
    assert.deepStrictEqual(seenOpts.vod.at(-1) && seenOpts.vod.at(-1).headers, { 'x-ov-fresh-read': '1' }, 'the authority read opts out of the shared Media read');

    // Public again: the authority read serves, still counting nothing from its new address.
    vodBacking.visibility = 'public'; vodBacking.is_public = 1;
    r = await get('/api/vods/300?fresh=1', '203.0.113.3');
    assert.strictEqual(r.status, 200, 'fresh read serves the public recording');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'the fresh 200 is never stored by any cache');
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1', 'the fresh 200 carries the freshness proof header');
    assert.strictEqual(await views('vod', 300), 1, 'still no authority-read view row');

    // Clips likewise.
    r = await get('/api/clips/400', '203.0.113.4');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(await views('clip', 400), 1, 'the normal clip read recorded one view');
    assert.strictEqual(commentCalls, 2, 'the normal clip read resolves the comment count');
    clipBacking.visibility = 'private'; clipBacking.is_public = 0;
    r = await get('/api/clips/400?fresh=1', '203.0.113.5');
    assert.strictEqual(r.status, 404, 'fresh clip read after revocation: 404');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'the fresh clip 404 is never stored either');
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1', 'the fresh clip 404 carries the proof header too');
    assert.strictEqual(await views('clip', 400), 1, 'the clip authority read recorded no view');
    assert.strictEqual(commentCalls, 2, 'the clip authority read resolved no comment count');
    assert.deepStrictEqual(seenOpts.clip.at(-1) && seenOpts.clip.at(-1).headers, { 'x-ov-fresh-read': '1' });

    // The chapter producers carry the same proof (06:06): MediaHub's sweep gates its
    // fresh memories / agent-steps / Rundown reads on x-ov-fresh-read, so each route
    // must actually send it -- on the 200 and on the gated 404 alike.
    r = await get('/api/vods/300/memories', '203.0.113.6');
    assert.strictEqual(r.status, 200, 'the normal memories read serves');
    assert.ok(!r.headers['x-ov-fresh-read'], 'the normal memories read carries no proof');
    r = await get('/api/vods/300/memories?fresh=1', '203.0.113.7');
    assert.strictEqual(r.status, 200, 'the fresh memories read serves');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'the fresh memories read is never stored');
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1', 'the fresh memories read carries the proof');
    assert.deepStrictEqual(seenOpts.vod.at(-1) && seenOpts.vod.at(-1).headers, { 'x-ov-fresh-read': '1' }, 'the fresh memories read bypasses the shared Media read');
    assert.strictEqual(await views('vod', 300), 1, 'the fresh memories read records no view');
    r = await get('/api/vods/300/agent-steps?fresh=1', '203.0.113.8');
    assert.strictEqual(r.status, 404, 'no agent steps for this recording');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'the fresh agent-steps 404 is never stored');
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1', 'the fresh agent-steps 404 carries the proof');
    assert.deepStrictEqual(seenOpts.vod.at(-1) && seenOpts.vod.at(-1).headers, { 'x-ov-fresh-read': '1' }, 'the fresh agent-steps read bypasses the shared Media read');
    r = await get('/api/rundown/e/424242', '203.0.113.9');
    assert.strictEqual(r.status, 404, 'no such episode');
    assert.ok(!r.headers['x-ov-fresh-read'], 'the normal Rundown read carries no proof');
    r = await get('/api/rundown/e/424242?fresh=1', '203.0.113.10');
    assert.strictEqual(r.status, 404, 'no such episode, fresh');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'the fresh Rundown 404 is never stored');
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1', 'the fresh Rundown 404 carries the proof');

    server.close();
    console.log('vod-detail-fresh-read: authority reads bypass the shared cache, record no view, visibility unchanged');
})().catch((e) => { console.error(e); process.exit(1); });
