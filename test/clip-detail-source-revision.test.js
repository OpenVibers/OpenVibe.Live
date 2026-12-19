'use strict';
/**
 * The clip snapshot stamp (GET /api/clips/:id): Live binds the clip id and its exact
 * presented window to the source recording's verified revision (#692 clip gating --
 * the VOD stamp alone proves nothing about a clip's window). Complete bounded proof
 * or no stamp: slow Media, a changed plan mid-proof, a bad window, a detached clip
 * or a missing source revision all answer unstamped, and a Media-sent stamp is
 * stripped (only Live issues the field). A stamp is content identity, never access.
 *
 *   node test/clip-detail-source-revision.test.js
 */
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const REV_B = 'b'.repeat(64);
const REV_C = 'c'.repeat(64);
const vodBacking = { id: 301, app_id: 'live', user_id: 3, stream_id: 910, title: 'Stamp source', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 60, content_revision: REV_B, created_at: '2026-10-26T11:00:00.000Z' };
const clipBacking = { id: 401, app_id: 'live', user_id: 3, channel_user_id: 3, stream_id: null, vod_id: 301, title: 'Stamp clip', visibility: 'public', is_public: 1, status: 'ready', start_time: 3, end_time: 15, duration_seconds: 12, created_at: '2026-10-26T11:00:00.000Z' };
let slowProofReads = false;
let trimOnProofReads = false;
let replaceClipObjectOnProof = false;
let revokeClipOnProof = false;
let revokeSourceOnProof = false;
let objectUnverified = false;
let vodSignalReads = 0;
let finalSourceMode = null;   // null | '404' | 'replace' -- acted on from the 4th proof (signal) read, the final one
const MED_ID = 'med_' + '0'.repeat(26);
const CLIP_HASH = 'd'.repeat(64);

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)`).run(3, 'alice', 'alice', 'a'.repeat(32));
    await db.run("INSERT INTO streams (id, user_id, title, started_at, ended_at) OVERRIDING SYSTEM VALUE VALUES (910, 3, 'stamp stream', '2026-10-26 11:00:00', '2026-10-26 11:01:00')");

    const media = require('../server/media-client');
    const notFound = (what) => new media.MediaApiError(`${what} not found`, 404, { error: `${what} not found` });
    media.getVod = async (id, opts) => {
        if (Number(id) !== 301) throw notFound('VOD');
        if (revokeSourceOnProof && opts?.signal) return { ...vodBacking, visibility: 'private', is_public: 0 };
        if (opts?.signal) {
            vodSignalReads += 1;
            if (finalSourceMode && vodSignalReads >= 4) {
                if (finalSourceMode === '404') throw notFound('VOD');
                return { ...vodBacking, content_revision: 'c'.repeat(64) };
            }
        }
        if (slowProofReads && opts?.signal) await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 3000);
            opts.signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
        });
        return { ...vodBacking };
    };
    media.getClip = async (id, opts) => {
        if (Number(id) !== 401) throw notFound('Clip');
        if (revokeClipOnProof && opts?.signal) return { ...clipBacking, visibility: 'private', is_public: 0 };
        const clip = { ...clipBacking };
        if (trimOnProofReads && opts?.signal) { clip.start_time = 9; clip.end_time = 21; }
        return clip;
    };
    media.listClips = async () => ({ clips: [] });
    media.viewCounts = async () => ({});
    media.getObjectV2 = async (ref, opts) => ({ id: MED_ID, content_hash: replaceClipObjectOnProof && opts?.signal ? 'e'.repeat(64) : CLIP_HASH, readiness: { bytes_verified: true, hash_verified: !objectUnverified } });

    const commentsPath = require.resolve('../server/media-proxy/comments');
    require.cache[commentsPath] = { id: commentsPath, filename: commentsPath, loaded: true, exports: { commentCount: async () => 0 } };

    const express = require('express');
    const app = express();
    app.use('/api/vods', require('../server/media-proxy/vods'));
    app.use('/api/clips', require('../server/media-proxy/clips'));
    const server = http.createServer(app).listen(0);
    await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
    const get = (path) => new Promise((resolve, reject) => {
        http.get({ port: server.address().port, path, headers: { 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '203.0.113.9' } }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body || '{}') }));
        }).on('error', reject);
    });
    const { clipSourceRevisionOf } = require('../server/media-proxy/source-revision');
    const clipNow = () => ({ id: clipBacking.id, vod_id: clipBacking.vod_id, start_time: clipBacking.start_time, end_time: clipBacking.end_time });

    try {
        // Happy path: the clip stamp binds id + exact window + the source's verified stamp.
        let r = await get('/api/vods/301?fresh=1');
        assert.strictEqual(r.status, 200, 'source detail serves');
        const vodStamp = r.body.vod.source_revision;
        assert.match(vodStamp, /^[0-9a-f]{64}$/, 'the source recording stamps');
        r = await get('/api/clips/401?fresh=1');
        assert.strictEqual(r.status, 200, 'clip detail serves');
        assert.strictEqual(r.body.clip.source_revision, clipSourceRevisionOf(clipNow(), { id: MED_ID, content_hash: CLIP_HASH }, vodStamp), 'clip stamp binds id + window + verified clip object + source revision');
        const firstStamp = r.body.clip.source_revision;

        // A re-trim moves the clip stamp; the source stamp does not move.
        clipBacking.start_time = 8; clipBacking.end_time = 20;
        r = await get('/api/clips/401?fresh=1');
        assert.strictEqual(r.body.clip.source_revision, clipSourceRevisionOf(clipNow(), { id: MED_ID, content_hash: CLIP_HASH }, vodStamp), 'the re-trimmed window stamps at its new bounds');
        assert.notStrictEqual(r.body.clip.source_revision, firstStamp, 'and differs from the old window stamp');

        // A replaced source file moves both stamps together.
        vodBacking.content_revision = REV_C;
        const r3 = await get('/api/vods/301?fresh=1');
        assert.notStrictEqual(r3.body.vod.source_revision, vodStamp, 'source replacement moved the VOD stamp');
        r = await get('/api/clips/401?fresh=1');
        assert.strictEqual(r.body.clip.source_revision, clipSourceRevisionOf(clipNow(), { id: MED_ID, content_hash: CLIP_HASH }, r3.body.vod.source_revision), 'clip stamp follows the new source revision');

        // No complete proof, no stamp.
        delete vodBacking.content_revision;
        r = await get('/api/clips/401?fresh=1');
        assert.ok(!('source_revision' in r.body.clip), 'source without a content revision: unstamped');
        clipBacking.source_revision = 'f'.repeat(64);
        r = await get('/api/clips/401?fresh=1');
        assert.ok(!('source_revision' in r.body.clip), 'a Media-sent stamp is stripped, never echoed');
        delete clipBacking.source_revision;
        vodBacking.content_revision = REV_B;

        clipBacking.end_time = clipBacking.start_time;
        r = await get('/api/clips/401?fresh=1');
        assert.ok(!('source_revision' in r.body.clip), 'an empty window stamps nothing');
        clipBacking.end_time = 20;

        const savedVodId = clipBacking.vod_id;
        clipBacking.vod_id = null;
        r = await get('/api/clips/401?fresh=1');
        assert.ok(!('source_revision' in r.body.clip), 'a detached clip stamps nothing');
        clipBacking.vod_id = savedVodId;

        // The presented plan changed during the proof (trimmed between reads): no stamp.
        trimOnProofReads = true;
        r = await get('/api/clips/401?fresh=1');
        trimOnProofReads = false;
        assert.ok(!('source_revision' in r.body.clip), 'a window changed mid-proof stamps nothing');

        // Slow Media proof reads: the detail still answers, unstamped, inside the budget.
        slowProofReads = true;
        const t0 = Date.now();
        r = await get('/api/clips/401?fresh=1');
        const elapsed = Date.now() - t0;
        slowProofReads = false;
        assert.strictEqual(r.status, 200, 'slow proof reads never fail the detail');
        assert.ok(!('source_revision' in r.body.clip), 'a proof that outlives the deadline stamps nothing');
        assert.ok(elapsed < 2200, `the detail answered inside the proof budget (${elapsed}ms)`);

        // A same-window replacement of the clip's own bytes during the proof: no stamp.
        replaceClipObjectOnProof = true;
        r = await get('/api/clips/401?fresh=1');
        replaceClipObjectOnProof = false;
        assert.ok(!('source_revision' in r.body.clip), 'clip object replaced mid-proof (same window): unstamped');
        objectUnverified = true;
        r = await get('/api/clips/401?fresh=1');
        objectUnverified = false;
        assert.ok(!('source_revision' in r.body.clip), 'an unverified clip object stamps nothing');

        // Revoked during the proof: the final reads fail access, so no stamp leaks --
        // the detail itself (authorized at presented-read time) still answers.
        revokeClipOnProof = true;
        r = await get('/api/clips/401?fresh=1');
        revokeClipOnProof = false;
        assert.strictEqual(r.status, 200, 'clip revoked mid-proof: detail still answers');
        assert.ok(!('source_revision' in r.body.clip), 'clip revoked during the proof: unstamped');
        revokeSourceOnProof = true;
        r = await get('/api/clips/401?fresh=1');
        revokeSourceOnProof = false;
        assert.strictEqual(r.status, 200, 'source revoked mid-proof: detail still answers');
        assert.ok(!('source_revision' in r.body.clip), 'source revoked during the proof: unstamped');

        // The FINAL source read fails or returns a replacement: unstamped either way --
        // a missing final read verifies nothing, and a same-ID replacement never rides
        // the earlier proof (plan mismatch on the final read).
        vodSignalReads = 0; finalSourceMode = '404';
        r = await get('/api/clips/401?fresh=1');
        finalSourceMode = null;
        assert.strictEqual(r.status, 200, 'final source 404: detail still answers');
        assert.ok(!('source_revision' in r.body.clip), 'failed final source read: unstamped');
        vodSignalReads = 0; finalSourceMode = 'replace';
        r = await get('/api/clips/401?fresh=1');
        finalSourceMode = null;
        assert.ok(!('source_revision' in r.body.clip), 'source replaced by the final read: unstamped');

        // And the happy path still stamps afterwards (no sticky state).
        r = await get('/api/vods/301?fresh=1');
        const vodStamp2 = r.body.vod.source_revision;
        r = await get('/api/clips/401?fresh=1');
        assert.strictEqual(r.body.clip.source_revision, clipSourceRevisionOf(clipNow(), { id: MED_ID, content_hash: CLIP_HASH }, vodStamp2), 'stamping recovers once proof completes again');
        console.log('clip-detail-source-revision: clip id + exact window + verified clip object bound to the verified source revision; unstamped without complete bounded proof or final-read access');
    } finally {
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
