'use strict';
/**
 * An unlisted or non-public agent stream's live picture stays with its streamer and staff on the two paths besides
 * /api/thumbnails (test/thumbnail-visibility.test.js):
 *   - a recording that finished without a picture takes the stream's last frame (live-picture-fallback.js) only when
 *     the stream is public; not for an unlisted slot's, a kept-unlisted session's, or an agent slot's that is private,
 *     unlisted or has no agent row; not when the lookup fails; not when it was made private while Media answered;
 *   - GET /api/streams/:id leaves thumbnail_url out for those streams, unless the reader is the streamer or staff, and
 *     the answer is not cached; checked after the route's waits, and left out when the lookup fails.
 *
 *   node test/stream-picture-private.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-pic-private-'));
process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.optionalAuth = async (req, res, next) => {
    const id = Number(req.headers['x-test-user'] || 0);
    const u = id ? await db.getUserById(id) : null;
    if (u) req.user = u;
    next();
};
const media = require('../server/media-client');
const uploads = [];
let onGetVod = async () => {};
let vodStream = 0;
media.getVod = async (id) => { await onGetVod(); return { id, stream_id: vodStream, thumbnail_url: null, audio_only: 0 }; };
media.uploadThumbnail = async (kind, id) => { uploads.push(`${kind}:${id}`); return { url: `/t/${kind}-${id}.jpg` }; };
let onViewCounts = async () => {};
media.viewCounts = async () => { await onViewCounts(); return {}; };
const liveThumbs = require('../server/media-proxy/live-thumbs');
const fallback = require('../server/media-proxy/live-picture-fallback');

const OWNER = 41, OTHER = 42, STAFF = 43;
const jpeg = (n) => Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(n, 7)]);

(async () => {
    await db.initDb();
    for (const [id, name, role] of [[OWNER, 'pp_owner', 'streamer'], [OTHER, 'pp_other', 'streamer'], [STAFF, 'pp_staff', 'admin']]) {
        await db.run(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
            VALUES (?, ?, ?, ?, 'x', ?, '2025-01-01 00:00:00')`, [id, name, name, `${name}@example.test`, role]);
    }
    const ch = await db.ensureChannel(OWNER);
    const slot = async ({ kind = 'normal', unlisted = false, agent = null, slug = unlisted }) => {
        const msId = Number((await db.run(`INSERT INTO managed_streams (user_id, channel_id, title, protocol, kind, unlisted, stream_key, public_id, slug)
            VALUES (?, ?, 'S', 'webrtc', ?, ?, ?, ?, ?) RETURNING id`,
        [OWNER, ch.id, kind, unlisted, kind === 'agent' ? null : `k${Math.random().toString(36).slice(2)}`.padEnd(40, 'x'),
            kind === 'agent' ? `ags_01J${String(Math.random()).slice(2, 25).padEnd(23, '0')}` : null,
            slug ? `hidden-${Math.random().toString(36).slice(2, 8)}` : null])).lastInsertRowid);
        if (agent) await db.run("INSERT INTO agent_streams (managed_stream_id, task, visibility) VALUES (?, '{}'::jsonb, ?)", [msId, agent]);
        const sid = Number((await db.createStream({ user_id: OWNER, channel_id: ch.id, managed_stream_id: msId, title: 'T', protocol: 'webrtc' })).lastInsertRowid);
        await liveThumbs.saveLiveThumbnail(sid, jpeg(3000));
        await db.run('UPDATE streams SET is_live = 0, ended_at = ov_now() WHERE id = ?', [sid]);   // ended: its last frame stays
        const ms = await db.get('SELECT slug FROM managed_streams WHERE id = ?', [msId]);
        return { msId, sid, slug: ms && ms.slug };
    };
    const pub = await slot({});
    const unl = await slot({ unlisted: true });
    const unlNoName = await slot({ unlisted: true, slug: false });
    const agentPrivate = await slot({ kind: 'agent', agent: 'private' });
    const agentUnlisted = await slot({ kind: 'agent', agent: 'unlisted' });
    const agentNoRow = await slot({ kind: 'agent' });
    const agentPublic = await slot({ kind: 'agent', agent: 'public' });
    const kept = await slot({ unlisted: true });
    await db.deleteManagedStream(kept.msId, OWNER);   // the slot goes, its session stays kept_unlisted

    let vod = 7000;
    const adopt = async (s) => { vodStream = s.sid; uploads.length = 0; const out = await fallback.adoptForVod(++vod, {}); return { ...out, uploads: uploads.length }; };

    // 1. The recording's picture: a public stream's last frame, nobody else's.
    assert.deepStrictEqual(await adopt(pub), { adopted: true, uploads: 1 }, 'a public stream gives its recording its last frame');
    assert.deepStrictEqual(await adopt(agentPublic), { adopted: true, uploads: 1 }, 'a public agent stream too');
    for (const [name, s] of Object.entries({ unl, unlNoName, agentPrivate, agentUnlisted, agentNoRow, kept })) {
        assert.deepStrictEqual(await adopt(s), { adopted: false, reason: 'not_public', uploads: 0 }, `${name}: its frame is not sent to Media`);
    }
    const realGate = db.getStreamPictureGate;
    db.getStreamPictureGate = async () => { throw new Error('pool exhausted'); };
    assert.deepStrictEqual(await adopt(pub), { adopted: false, reason: 'lookup_failed', uploads: 0 }, 'a failed lookup sends nothing');
    db.getStreamPictureGate = realGate;
    onGetVod = async () => { await db.run("UPDATE agent_streams SET visibility = 'private' WHERE managed_stream_id = ?", [agentPublic.msId]); };
    assert.deepStrictEqual(await adopt(agentPublic), { adopted: false, reason: 'not_public', uploads: 0 }, 'made private while Media answered: nothing sent');
    onGetVod = async () => {};
    await db.run("UPDATE agent_streams SET visibility = 'public' WHERE managed_stream_id = ?", [agentPublic.msId]);

    // 2. GET /api/streams/:id
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const get = async (p, user) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: user ? { 'x-test-user': String(user) } : {} });
        return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() };
    };
    const picture = (sid) => `/api/streams/${sid}`;
    try {
        for (const s of [pub, agentPublic]) {
            const r = await get(picture(s.sid));
            assert.strictEqual(r.status, 200);
            assert.match(String(r.body.stream.thumbnail_url), new RegExp(`^/api/thumbnails/stream-${s.sid}-\\d+\\.jpg$`), `public ${s.sid}: its picture as before`);
            assert.notStrictEqual(r.cache, 'private, no-store', `public ${s.sid}: caching unchanged`);
        }
        // An unlisted slot opened by its address: the stream, without its picture, not cached.
        for (const [name, p] of [['named, by ?slot=', `${picture(unl.sid)}?slot=${unl.slug}`]]) {
            for (const who of [0, OTHER]) {
                const r = await get(p, who);
                assert.strictEqual(r.status, 200, `${name}: still opens`);
                assert.ok(!('thumbnail_url' in r.body.stream), `${name} to ${who || 'a signed-out reader'}: no thumbnail_url`);
                assert.strictEqual(r.cache, 'private, no-store', `${name}: not cached`);
            }
        }
        // By its number it opens to nobody else, with a name or without one.
        for (const s of [unl, unlNoName]) for (const who of [0, OTHER]) assert.strictEqual((await get(picture(s.sid), who)).status, 404, `${s.sid} by number to ${who || 'a signed-out reader'}`);
        // Its streamer and staff keep it.
        for (const who of [OWNER, STAFF]) {
            for (const s of [unl, unlNoName, agentPrivate]) {
                const r = await get(picture(s.sid), who);
                assert.strictEqual(r.status, 200);
                assert.match(String(r.body.stream.thumbnail_url), /^\/api\/thumbnails\/stream-/, `${s.sid} to ${who}: its picture`);
                assert.strictEqual(r.cache, 'private, no-store', `${s.sid} to ${who}: not cached`);
            }
        }
        // Made private while the answer was built: the session is looked at again before it leaves, so nothing goes out.
        onViewCounts = async () => { await db.run("UPDATE agent_streams SET visibility = 'private' WHERE managed_stream_id = ?", [agentPublic.msId]); };
        const during = await get(picture(agentPublic.sid));
        onViewCounts = async () => {};
        assert.strictEqual(during.status, 404, 'made private during the read: closed, though it passed the first gate');
        assert.ok(!during.body.stream, 'made private during the read: no stream, so no picture');
        await db.run("UPDATE agent_streams SET visibility = 'public' WHERE managed_stream_id = ?", [agentPublic.msId]);
        // A lookup that fails leaves it out.
        db.getStreamPictureGate = async () => { throw new Error('pool exhausted'); };
        const failed = await get(picture(pub.sid));
        db.getStreamPictureGate = realGate;
        assert.strictEqual(failed.status, 200, 'the stream still answers');
        assert.ok(!('thumbnail_url' in failed.body.stream), 'a failed lookup: no thumbnail_url');
    } finally {
        server.close();
    }
    quiet('✅ stream picture private checks passed');
    process.exit(0);
})().catch((e) => { quiet(e); process.exit(1); });
