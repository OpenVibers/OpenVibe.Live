'use strict';
/**
 * A stream's pictures by its number (/api/thumbnails/stream-<id>-live.jpg, first-<id>.jpg, stream-<id>-<ts>.jpg) are
 * shown only for a stream anyone may find. An unlisted slot's, a kept-unlisted session's and an agent slot's whose
 * visibility is not public answer 404 to a signed-out reader and to anyone else who is not its streamer or staff;
 * those two still get them, never cached. A public stream keeps its pictures and their caching. A lookup that fails
 * shows no picture; a stream made private while Media was being asked shows none either.
 *
 *   node test/thumbnail-visibility.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-thumb-vis-'));
process.env.NODE_ENV = 'test';
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
// Sign-in stubbed by a header; the router asks only when a stream is not public.
let signIns = 0;
auth.optionalAuth = async (req, res, next) => {
    signIns++;
    const id = Number(req.headers['x-test-user'] || 0);
    const u = id ? await db.getUserById(id) : null;
    if (u) req.user = u;
    next();
};
const media = require('../server/media-client');
media.publicUrl = (u) => (u ? `https://media.example/${String(u).replace(/^\//, '')}` : null);
const lookups = require('../server/media-proxy/lookups');
let onMediaAsk = async () => {};
lookups.publicVodsForStreams = async (ids) => {
    await onMediaAsk(ids);
    return new Map(ids.map((id) => [id, { id: 9000 + id, thumbnail_url: `/t/vod-${id}.jpg` }]));
};
const liveThumbs = require('../server/media-proxy/live-thumbs');

const OWNER = 31, OTHER = 32, STAFF = 33;
const jpeg = (n) => Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(n, 7)]);

(async () => {
    await db.initDb();
    for (const [id, name, role] of [[OWNER, 'vis_owner', 'streamer'], [OTHER, 'vis_other', 'streamer'], [STAFF, 'vis_staff', 'admin']]) {
        await db.run(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
            VALUES (?, ?, ?, ?, 'x', ?, '2025-01-01 00:00:00')`, [id, name, name, `${name}@example.test`, role]);
    }
    const ch = await db.ensureChannel(OWNER);
    const slot = async ({ kind = 'normal', unlisted = false, agent = null }) => {
        const msId = Number((await db.run(`INSERT INTO managed_streams (user_id, channel_id, title, protocol, kind, unlisted, stream_key, public_id, slug)
            VALUES (?, ?, 'S', 'webrtc', ?, ?, ?, ?, ?) RETURNING id`,
        [OWNER, ch.id, kind, unlisted, kind === 'agent' ? null : `k${Math.random().toString(36).slice(2)}`.padEnd(40, 'x'),
            kind === 'agent' ? `ags_01J${String(Math.random()).slice(2, 25).padEnd(23, '0')}` : null,
            unlisted ? `hidden-${Math.random().toString(36).slice(2, 8)}` : null])).lastInsertRowid);
        if (agent) await db.run("INSERT INTO agent_streams (managed_stream_id, task, visibility) VALUES (?, '{}'::jsonb, ?)", [msId, agent]);
        const sid = Number((await db.createStream({ user_id: OWNER, channel_id: ch.id, managed_stream_id: msId, title: 'T', protocol: 'webrtc' })).lastInsertRowid);
        await liveThumbs.saveLiveThumbnail(sid, jpeg(5000));   // a live frame, and the first frame kept from it
        return { msId, sid, file: path.basename((await liveThumbs.getStreamThumbnailState(sid)).thumbUrl) };
    };
    const pub = await slot({});
    const unl = await slot({ unlisted: true });
    const agentPrivate = await slot({ kind: 'agent', agent: 'private' });
    const agentUnlisted = await slot({ kind: 'agent', agent: 'unlisted' });
    const agentPublic = await slot({ kind: 'agent', agent: 'public' });
    const agentNoRow = await slot({ kind: 'agent' });
    const agentGone = await slot({ kind: 'agent', agent: 'private' });
    await db.run('UPDATE streams SET is_live = 0 WHERE id = ?', [agentGone.sid]);
    await db.deleteManagedStream(agentGone.msId, OWNER);   // the slot and its agent row go; the session stays

    const express = require('express');
    const app = express();
    app.use('/api/thumbnails', require('../server/media-proxy/thumbnails'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const get = (p, user) => fetch(`http://127.0.0.1:${server.address().port}${p}`, { redirect: 'manual', headers: user ? { 'x-test-user': String(user) } : {} });
    const names = (s) => [`stream-${s.sid}-live.jpg`, `first-${s.sid}.jpg`, s.file, `stream-${s.sid}-1700000000000.jpg`];
    try {
        // 1. Public streams: every name still answers, cached as before, and nobody is asked to sign in.
        for (const s of [pub, agentPublic]) {
            const [live, first, current, old] = names(s);
            const a = await get(`/api/thumbnails/${live}`);
            assert.deepStrictEqual([a.status, a.headers.get('cache-control')], [200, 'no-cache'], `public ${s.sid}: live frame`);
            const b = await get(`/api/thumbnails/${first}`);
            assert.deepStrictEqual([b.status, b.headers.get('cache-control')], [200, 'public, max-age=86400'], `public ${s.sid}: first frame`);
            const c = await get(`/api/thumbnails/${current}`);
            assert.deepStrictEqual([c.status, c.headers.get('cache-control')], [200, 'public, max-age=30'], `public ${s.sid}: current file`);
            const d = await get(`/api/thumbnails/${old}`);
            assert.deepStrictEqual([d.status, d.headers.get('location')], [302, `/api/thumbnails/${current}`], `public ${s.sid}: an old name goes on to the frame now`);
        }
        assert.strictEqual(signIns, 0, 'a public picture never costs a sign-in check');

        // 2. Not public: 404 signed out and to another streamer, nothing cached, nothing told.
        for (const s of [unl, agentPrivate, agentUnlisted, agentNoRow, agentGone]) {
            for (const name of names(s)) {
                for (const who of [0, OTHER]) {
                    const r = await get(`/api/thumbnails/${name}`, who);
                    assert.strictEqual(r.status, 404, `${name} to ${who || 'a signed-out reader'}`);
                    assert.strictEqual(r.headers.get('cache-control'), 'no-store', `${name}: the refusal is not cached`);
                    assert.ok(!/image/.test(r.headers.get('content-type') || '') && !r.headers.get('location'), `${name}: no picture, no address`);
                }
            }
        }

        // 3. Its streamer and staff still see it, never cached.
        for (const who of [OWNER, STAFF]) {
            for (const s of [unl, agentPrivate]) {
                const [live, first, current, old] = names(s);
                for (const name of [live, first, current]) {
                    const r = await get(`/api/thumbnails/${name}`, who);
                    assert.deepStrictEqual([r.status, r.headers.get('cache-control')], [200, 'private, no-store'], `${name} to ${who}`);
                }
                const r = await get(`/api/thumbnails/${old}`, who);
                assert.deepStrictEqual([r.status, r.headers.get('cache-control')], [302, 'private, no-store'], `${old} to ${who}`);
            }
        }

        // 4. Made private while Media was asked: no recording picture, no avatar.
        await db.run('UPDATE streams SET thumbnail_url = NULL, is_live = 0 WHERE id = ?', [agentPublic.sid]);
        fs.rmSync(liveThumbs.firstThumbPath(agentPublic.sid), { force: true });
        const before = await get(`/api/thumbnails/stream-${agentPublic.sid}-1700000000001.jpg`);
        assert.deepStrictEqual([before.status, before.headers.get('location')], [302, `https://media.example/t/vod-${agentPublic.sid}.jpg`], 'public: its recording\'s picture');
        onMediaAsk = async () => { await db.run("UPDATE agent_streams SET visibility = 'private' WHERE managed_stream_id = ?", [agentPublic.msId]); };
        const during = await get(`/api/thumbnails/stream-${agentPublic.sid}-1700000000001.jpg`);
        assert.deepStrictEqual([during.status, during.headers.get('location')], [404, null], 'made private while Media answered: nothing');
        await db.run("UPDATE agent_streams SET visibility = 'public' WHERE managed_stream_id = ?", [agentPublic.msId]);
        const firstDuring = await get(`/api/thumbnails/first-${agentPublic.sid}.jpg`);
        assert.deepStrictEqual([firstDuring.status, firstDuring.headers.get('location')], [404, null], 'first frame: the same');
        onMediaAsk = async () => {};

        // 5. A lookup that fails shows no picture.
        const real = db.getStreamPictureGate;
        db.getStreamPictureGate = async () => { throw new Error('pool exhausted'); };
        const failed = await get(`/api/thumbnails/first-${pub.sid}.jpg`);
        db.getStreamPictureGate = real;
        assert.deepStrictEqual([failed.status, failed.headers.get('cache-control')], [503, 'no-store'], 'a failed lookup: no picture, not cached');

        // 6. No such stream: 404.
        assert.strictEqual((await get('/api/thumbnails/first-999999.jpg')).status, 404);
        assert.strictEqual((await get('/api/thumbnails/stream-999999-live.jpg')).status, 404);
    } finally {
        server.close();
    }
    process.stdout.write('thumbnail-visibility: unlisted and non-public agent streams show their pictures to their streamer and staff only\n');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e && e.stack || e}\n`); process.exit(1); });
