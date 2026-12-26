/**
 * Private VODs and clips are missing to everyone but their owners and staff.
 *
 * GET /api/vods/:id used to answer an anonymous caller with a stub carrying a private VOD's title,
 * username and avatar; its companions (live-info, memories, context), the clip-from-VOD, publish,
 * edit and thumbnail routes answered 403, which confirms the id; comments on private items were
 * readable; the batch transcript endpoint returned any VOD's transcript; the server-rendered
 * /vod/:id and /clip/:id pages put a private item's title and overview into shared HTML; and the
 * recently-ended list carried a private legacy VOD's id and thumbnail (it now asks Media, public only). Every one of those now gives
 * the exact answer an unknown id gets.
 *
 * The real routers run on the test database with Media stubbed in-process and sign-in stubbed by an
 * `x-test-user` header (as in authorization.test.js).
 *
 *   node test/media-privacy.test.js
 */
'use strict';
const assert = require('assert');
const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', e.message); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();

    // ── Sign-in stub (before any router captures the middleware) ──
    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    const addUser = (id, username, role) => raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', ?, '2025-01-01 00:00:00')`).run(id, username, username, `${username}@x`, role);
    await addUser(1, 'admin', 'admin');
    await addUser(3, 'alice', 'streamer');      // owns the private VOD; her channel was clipped
    await addUser(5, 'carol', 'user');          // clipped alice's stream (the private clip's creator)
    await addUser(6, 'mod', 'global_mod');      // staff
    await addUser(7, 'mallory', 'user');        // nobody special
    await addUser(8, 'eve', 'user');            // nobody special, second account (clip cooldowns are per user)
    await db.ensureChannel(3);
    const chanA = await db.getChannelByUserId(3);
    const streamA = Number((await db.createStream({ user_id: 3, channel_id: chanA.id, title: 'A', protocol: 'webrtc' })).lastInsertRowid);

    // ── Media stub ──
    const media = require('../server/media-client');
    const VODS = {
        100: { id: 100, user_id: 3, title: 'Public VOD', visibility: 'public', is_public: 1, status: 'ready' },
        101: { id: 101, user_id: 3, stream_id: streamA, title: 'Secret VOD', visibility: 'private', is_public: 0, status: 'ready', description: 'secret description' },
        102: { id: 102, user_id: 3, title: 'Legacy hidden', is_public: 0, status: 'ready' },          // no visibility: legacy private
        103: { id: 103, user_id: 3, title: 'Unlisted VOD', visibility: 'unlisted', is_public: 0, status: 'ready' },
    };
    const CLIPS = {
        200: { id: 200, user_id: 5, vod_id: 100, title: 'Public clip', visibility: 'public', is_public: 1, status: 'ready' },
        201: { id: 201, user_id: 5, channel_user_id: 3, stream_id: streamA, vod_id: 101, title: 'Secret clip', visibility: 'private', is_public: 0, status: 'ready' },
        202: { id: 202, user_id: 5, vod_id: 555, title: 'Clip of a deleted VOD', visibility: 'public', is_public: 1, status: 'ready' },   // VOD 555 is gone
    };
    const missing = (what) => new media.MediaApiError(`${what} not found`, 404, { error: `${what} not found` });
    media.getVod = async (id) => { const v = VODS[Number(id)]; if (!v) throw missing('VOD'); return { ...v }; };
    media.getClip = async (id) => { const c = CLIPS[Number(id)]; if (!c) throw missing('Clip'); return { ...c }; };
    media.listClips = async () => ({ clips: [] });
    media.listVods = async () => ({ vods: [] });
    media.generateThumbnail = async () => ({ url: '/t/x.jpg' });
    media.createClip = async () => ({ id: 999, status: 'processing' });
    media.updateVod = async () => ({});
    // A private clip's bytes are signed (Media's unsigned /c/:id is its missing-clip 404). Media signs any clip it has;
    // a refused or failed signing is "try again" on the clip page, never the plain URL, so the stub signs like Media.
    const signedClips = [];
    media.signedMediaUrl = async (kind, id, ttl) => {
        if (kind === 'clip' && !CLIPS[Number(id)]) throw missing('Clip');
        signedClips.push([kind, Number(id), ttl]);
        return { url: `/c/${id}?exp=9999999999&sig=stub`, expires_at: '9999-01-01T00:00:00Z' };
    };
    // The object-id projection's resolver (M41): owning-tenant v2 reads by legacy ref.
    const OBJECT_IDS = { 'legacy:live:vod:100': 'med_01M41V0D100ABJECT000000001', 'legacy:live:vod:101': 'med_01M41V0D101ABJECT000000002', 'legacy:live:vod:102': 'med_01M41V0D102ABJECT000000006', 'legacy:live:vod:103': 'med_01M41V0D103ABJECT000000003', 'legacy:live:clip:200': 'med_01M41C11P200ABJECT00000004', 'legacy:live:clip:201': 'med_01M41C11P201ABJECT00000005' };
    let objectResolveFails = false;
    let objectHang = false;
    let lastObjectTimeoutMs = null;
    media.getObjectV2 = async (ref, opts = {}) => {
        if (objectResolveFails) throw new Error('media v2 down');
        lastObjectTimeoutMs = opts.timeoutMs ?? null;
        if (objectHang) { await new Promise((r) => setTimeout(r, opts.timeoutMs || 30000)); throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }
        const id = OBJECT_IDS[String(ref)];
        if (!id) throw missing('Object');
        return { id };
    };
    // Current Media access decision for the transcript source: the viewer is the forwarded Authorization token, and
    // Media decides each exact legacy VOD object (not Live's legacy ownership fields).
    const transcriptAccessCalls = [];
    let transcriptAccessHook = null;
    media.transcriptAccess = async (items, opts = {}) => {
        const m = /^Bearer test-user-(\d+)$/.exec(String(opts.authorization || ''));
        const viewer = m ? Number(m[1]) : null;
        const round = transcriptAccessCalls.length + 1;
        transcriptAccessCalls.push({ refs: items.map((it) => it.legacy_ref || it.object_id), auth: opts.authorization || null });
        return items.map((it) => {
            if (transcriptAccessHook) { const hooked = transcriptAccessHook(it, viewer, round); if (hooked) return hooked; }
            const id = Number((/^legacy:live:vod:(\d+)$/.exec(it.legacy_ref || '') || [])[1] || 0);
            const allowed = viewer === 3 || viewer === 6 || viewer === 1 ? [100, 101, 102].includes(id) : id === 100;
            return allowed
                ? { allowed: true, object_id: OBJECT_IDS[it.legacy_ref], app_id: 'live', kind: 'vod', legacy_ref: it.legacy_ref }
                : { allowed: false };
        });
    };
    media.updateClip = async () => ({});
    media.deleteClip = async () => ({});
    // Comments are OpenVibe.Community threads: a stub Community (started below) and a stub service token.
    const principal = require('../server/net/network-principal');
    principal.serviceHeaders = async () => ({ Authorization: 'Bearer test-service-token' });
    const { startCommunityStub } = require('./community-stub');
    for (const [id, n] of [[1, 'A'], [3, 'B'], [5, 'C'], [6, 'D'], [7, 'E'], [8, 'F']]) {
        await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?)").run(id, String(100 + id), `usr_01JAB2C3D4E5F6G7H8J9K0MNP${n}`);
    }
    const recorder = require('../server/streaming/recorder');
    recorder.getActiveRecording = (sid) => (Number(sid) === streamA ? { vodId: 101, startedAt: Date.now() - 60000 } : null);

    await raw.prepare('INSERT INTO vod_ai_state (vod_id, ai_overview_short, ai_transcript_json) VALUES (?, ?, ?)')
        .run(101, 'secret overview', JSON.stringify([{ start: 0, end: 1, text: 'secret words' }]));
    await raw.prepare('INSERT INTO vod_ai_state (vod_id, ai_overview_short, ai_transcript_json) VALUES (?, ?, ?)')
        .run(100, 'public overview', JSON.stringify([{ start: 0, end: 1, text: 'public words' }]));

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/vods', require('../server/media-proxy/vods'));
    app.use('/api/clips', require('../server/media-proxy/clips'));
    app.use('/api/comments', require('../server/media-proxy/comments'));
    app.use('/api/thumbnails', require('../server/media-proxy/thumbnails'));
    app.use('/api/chat-ai', require('../server/ai/chat-ai-routes'));
    const server = http.createServer(app).listen(0);

    let ipSeq = 0;
    function call(method, p, user, body) {
        return new Promise((resolve, reject) => {
            const data = body ? JSON.stringify(body) : null;
            const headers = { 'content-type': 'application/json', 'cf-connecting-ip': `10.0.0.${++ipSeq}` };
            if (user) { headers['x-test-user'] = String(user); headers.authorization = `Bearer test-user-${user}`; }
            const req = http.request({ port: server.address().port, path: p, method, headers }, (res) => {
                let text = '';
                res.on('data', (c) => { text += c; });
                res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json, text, headers: res.headers }); });
            });
            req.on('error', reject);
            if (data) req.write(data);
            req.end();
        });
    }
    /** The refused answer must be byte-for-byte the missing-id answer. */
    async function sameAsMissing(method, hidden, missingPath, user, body) {
        const a = await call(method, hidden, user, body);
        const b = await call(method, missingPath, user, body);
        assert.deepStrictEqual([a.status, a.text], [b.status, b.text], `${method} ${hidden} (user ${user || 'anon'}) must look like ${missingPath}`);
        assert.strictEqual(a.status, 404, `${method} ${hidden} → 404`);
        assert.ok(!/Secret|secret/.test(a.text), 'nothing of the private item leaks');
        return a;
    }

    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const community = await startCommunityStub();
    process.env.OV_COMMUNITY_INTERNAL_URL = community.url;

    await check('object_id projection: authorized viewers get the med_ id on VOD and clip detail (M41)', async () => {
        const pub = await call('GET', '/api/vods/100', null);
        assert.strictEqual(pub.status, 200);
        assert.strictEqual(pub.json.vod.object_id, 'med_01M41V0D100ABJECT000000001', 'public VOD carries its object id');
        const asOwner = await call('GET', '/api/vods/101', 3);
        assert.strictEqual(asOwner.status, 200);
        assert.strictEqual(asOwner.json.vod.object_id, 'med_01M41V0D101ABJECT000000002', 'the owner gets the private VOD object id');
        const clip = await call('GET', '/api/clips/200', null);
        assert.strictEqual(clip.status, 200);
        assert.strictEqual(clip.json.clip.object_id, 'med_01M41C11P200ABJECT00000004', 'public clip carries its object id');
        const privClip = await call('GET', '/api/clips/201', 3);
        assert.strictEqual(privClip.json.clip.object_id, 'med_01M41C11P201ABJECT00000005', 'the channel owner gets the private clip object id');
        assert.ok(lastObjectTimeoutMs && lastObjectTimeoutMs <= 5000, `the optional lookup carries a short deadline (${lastObjectTimeoutMs} ms)`);
        objectResolveFails = true;
        try {
            const degraded = await call('GET', '/api/vods/100', null);
            assert.strictEqual(degraded.status, 200, 'detail still answers when the projection cannot resolve');
            assert.ok(!degraded.json.vod.object_id, 'no object id is invented on failure');
        } finally { objectResolveFails = false; }
        objectHang = true;
        try {
            const started = Date.now();
            const hung = await call('GET', '/api/vods/100', null);
            const elapsed = Date.now() - started;
            assert.strictEqual(hung.status, 200, 'detail answers while Media hangs');
            assert.ok(!hung.json.vod.object_id, 'no object id from a hung lookup');
            assert.ok(elapsed < 10000, `the hang does not stall the detail (${elapsed} ms)`);
        } finally { objectHang = false; }
    });

    await check('VOD detail: private and legacy-private look missing to anonymous and other users', async () => {
        for (const user of [null, 7, 5]) {
            await sameAsMissing('GET', '/api/vods/101', '/api/vods/999', user);
            await sameAsMissing('GET', '/api/vods/102', '/api/vods/999', user);
        }
    });

    await check('VOD detail: owner and staff see a private VOD, with a non-shareable Cache-Control', async () => {
        for (const user of [3, 6, 1]) {
            const r = await call('GET', '/api/vods/101', user);
            assert.strictEqual(r.status, 200, `user ${user}`);
            assert.strictEqual(r.json.vod.title, 'Secret VOD');
            assert.strictEqual(r.headers['cache-control'], 'private, no-store');
        }
        assert.strictEqual((await call('GET', '/api/vods/100')).status, 200, 'public VOD');
        assert.strictEqual((await call('GET', '/api/vods/103')).status, 200, 'unlisted VOD by direct link');
    });

    await check('VOD companions: live-info, memories, context look missing', async () => {
        for (const sub of ['live-info', 'memories', 'context']) {
            await sameAsMissing('GET', `/api/vods/101/${sub}`, `/api/vods/999/${sub}`, null);
            await sameAsMissing('GET', `/api/vods/102/${sub}`, `/api/vods/999/${sub}`, 7);
            assert.strictEqual((await call('GET', `/api/vods/101/${sub}`, 3)).status, 200, `owner: ${sub}`);
        }
    });

    await check('live recording of a stream: a private VOD is not handed to viewers', async () => {
        const anon = await call('GET', `/api/vods/stream/${streamA}/live`);
        const none = await call('GET', '/api/vods/stream/424242/live');
        assert.deepStrictEqual([anon.status, anon.text], [none.status, none.text]);
        assert.strictEqual((await call('GET', `/api/vods/stream/${streamA}/live`, 3)).status, 200, 'the streamer still gets it');
    });

    await check('VOD writes by strangers: 404 (not 403) for a private VOD', async () => {
        await sameAsMissing('PUT', '/api/vods/101', '/api/vods/999', 7, { title: 'x' });
        await sameAsMissing('DELETE', '/api/vods/101', '/api/vods/999', 7);
        await sameAsMissing('POST', '/api/vods/101/publish', '/api/vods/999/publish', 7);
        assert.strictEqual((await call('PUT', '/api/vods/100', 7, { title: 'x' })).status, 403, 'a public VOD may still say 403');
    });

    await check('clipping someone else\'s private VOD looks like clipping a missing one', async () => {
        const a = await call('POST', '/api/vods/clips', 7, { vod_id: 101, start_time: 0, end_time: 5 });
        const b = await call('POST', '/api/vods/clips', 8, { vod_id: 999, start_time: 0, end_time: 5 });
        assert.deepStrictEqual([a.status, a.text], [b.status, b.text]);
        assert.strictEqual(a.status, 404);
        assert.strictEqual((await call('POST', '/api/vods/clips', 3, { vod_id: 101, start_time: 0, end_time: 5 })).status, 201, 'the owner may clip it');
    });

    await check('clip detail: private looks missing; clipper, channel owner and staff see it', async () => {
        for (const user of [null, 7]) await sameAsMissing('GET', '/api/clips/201', '/api/clips/999', user);
        for (const user of [5, 3, 6]) {
            const r = await call('GET', '/api/clips/201', user);
            assert.strictEqual(r.status, 200, `user ${user}`);
            assert.strictEqual(r.json.clip.title, 'Secret clip');
            assert.ok(/[?&]sig=stub/.test(r.json.clip.playback_url) && /[?&]sig=stub/.test(r.json.clip.file_url),
                `user ${user}: the private clip's player gets the signed URL, not Media's missing-clip /c/:id`);
        }
        assert.ok(signedClips.length && signedClips.every(([kind, id]) => kind === 'clip' && id === 201), 'only the private clip is signed');
        const pub = await call('GET', '/api/clips/200', 7);
        assert.strictEqual(pub.status, 200);
        assert.strictEqual(pub.json.clip.vod_available, true);
        const own = await call('GET', '/api/clips/201', 5);
        assert.strictEqual(own.json.clip.vod_available, false, 'the clipper may not see the source VOD, so it is not offered');
        // vod_visible tells the clip page whether /api/vods/:id/context can answer (it 404s exactly when false).
        assert.strictEqual(pub.json.clip.vod_visible, true);
        assert.strictEqual(own.json.clip.vod_visible, false, 'a hidden source VOD is absent: no context request');
        assert.strictEqual((await call('GET', '/api/vods/101/context', 5)).status, 404);
        const orphan = await call('GET', '/api/clips/202', null);
        assert.strictEqual(orphan.status, 200);
        assert.deepStrictEqual([orphan.json.clip.vod_available, orphan.json.clip.vod_visible], [false, false], 'a deleted source VOD is absent');
        assert.strictEqual((await call('GET', '/api/vods/555/context', null)).status, 404);
    });

    await check('clip writes by strangers: 404 (not 403) for a private clip', async () => {
        await sameAsMissing('PUT', '/api/clips/201/title', '/api/clips/999/title', 7, { title: 'x' });
        await sameAsMissing('PUT', '/api/clips/201/visibility', '/api/clips/999/visibility', 7, { visibility: 'public' });
        await sameAsMissing('DELETE', '/api/clips/201', '/api/clips/999', 7);
        await sameAsMissing('POST', '/api/clips/201/recut', '/api/clips/999/recut', 7);
    });

    await check('thumbnail regeneration: a private item looks missing', async () => {
        await sameAsMissing('POST', '/api/thumbnails/generate/vod/101', '/api/thumbnails/generate/vod/999', null);
        await sameAsMissing('POST', '/api/thumbnails/generate/clip/201', '/api/thumbnails/generate/clip/999', 7);
    });

    await check('thumbnail regeneration: a recording with no picture answers 200 with none, and Media is asked once an hour', async () => {
        const realGenerate = media.generateThumbnail;
        let asked = 0;
        media.generateThumbnail = async () => { asked++; throw new media.MediaApiError('The recording has no video', 404, { error: 'The recording has no video', code: 'media.no_video' }); };
        try {
            for (let i = 0; i < 3; i++) {
                const r = await call('POST', '/api/thumbnails/generate/vod/100', null);
                assert.deepStrictEqual([r.status, r.json && r.json.thumbnail_url], [200, null], r.text);
            }
            assert.strictEqual(asked, 1, 'the answer is remembered');
            await sameAsMissing('POST', '/api/thumbnails/generate/vod/101', '/api/thumbnails/generate/vod/999', null);
        } finally { media.generateThumbnail = realGenerate; }
    });

    await check('thumbnail regeneration: Media\'s full job queue (429) is no picture yet, not an error, and is not asked again at once', async () => {
        const realGenerate = media.generateThumbnail;
        VODS[104] = { id: 104, user_id: 3, title: 'Brand new VOD', visibility: 'public', is_public: 1, status: 'ready' };
        let asked = 0;
        media.generateThumbnail = async () => { asked++; throw new media.MediaApiError('At most 50 jobs may be queued or running per tenant', 429, { error: 'At most 50 jobs may be queued or running per tenant' }); };
        try {
            for (let i = 0; i < 3; i++) {
                const r = await call('POST', '/api/thumbnails/generate/vod/104', null);
                assert.deepStrictEqual([r.status, r.json && r.json.thumbnail_url], [200, null], r.text);
            }
            assert.strictEqual(asked, 1, 'a busy answer is remembered for a while');
        } finally { media.generateThumbnail = realGenerate; delete VODS[104]; }
    });

    await check('thumbnail by id (image URLs): the current thumbnail of a visible item, a private one looks missing', async () => {
        for (const id of [100, 101, 102, 103]) VODS[id].thumbnail_url = `/t/vod-${id}-7.jpg`;
        CLIPS[200].thumbnail_url = '/t/clip-200-7.jpg';
        CLIPS[201].thumbnail_url = '/t/clip-201-7.jpg';
        try {
            const pub = await call('GET', '/api/thumbnails/generate/vod/100', null);
            assert.deepStrictEqual([pub.status, pub.headers.location], [302, media.publicUrl('/t/vod-100-7.jpg')]);
            const unlisted = await call('GET', '/api/thumbnails/generate/vod/103', null);
            assert.deepStrictEqual([unlisted.status, unlisted.headers.location], [302, media.publicUrl('/t/vod-103-7.jpg')], 'unlisted: whoever has the link');
            const clip = await call('GET', '/api/thumbnails/generate/clip/200', null);
            assert.deepStrictEqual([clip.status, clip.headers.location], [302, media.publicUrl('/t/clip-200-7.jpg')]);
            await sameAsMissing('GET', '/api/thumbnails/generate/vod/101', '/api/thumbnails/generate/vod/999', null);
            await sameAsMissing('GET', '/api/thumbnails/generate/vod/102', '/api/thumbnails/generate/vod/999', 7);
            await sameAsMissing('GET', '/api/thumbnails/generate/clip/201', '/api/thumbnails/generate/clip/999', 7);
            assert.strictEqual((await call('GET', '/api/thumbnails/generate/vod/abc', null)).status, 400);
        } finally {
            for (const id of [100, 101, 102, 103]) delete VODS[id].thumbnail_url;
            delete CLIPS[200].thumbnail_url;
            delete CLIPS[201].thumbnail_url;
        }
    });

    await check('player file sources: by id, straight to Media (which applies visibility)', async () => {
        const v = await call('GET', '/api/vods/100/file?t=5', null);
        assert.deepStrictEqual([v.status, v.headers.location], [302, media.vodPlaybackUrl(100)]);
        const c = await call('GET', '/api/clips/200/file', null);
        assert.deepStrictEqual([c.status, c.headers.location], [302, media.clipUrl(200)]);
        assert.match(c.headers['cache-control'], /max-age=0/);
        assert.strictEqual((await call('GET', '/api/clips/x1/file', null)).status, 400);
    });

    await check('comments on a private item: unreadable and unpostable for strangers', async () => {
        const posted = await call('POST', '/api/comments/vod/101', 3, { message: 'secret note' });
        assert.strictEqual(posted.status, 201, 'the owner may comment');
        await sameAsMissing('GET', '/api/comments/vod/101', '/api/comments/vod/999', null);
        await sameAsMissing('GET', '/api/comments/clip/201', '/api/comments/clip/999', 7);
        await sameAsMissing('POST', '/api/comments/vod/101', '/api/comments/vod/999', 7, { message: 'hi' });
        await sameAsMissing('GET', `/api/comments/${posted.json.comment.id}/replies`, '/api/comments/999999/replies', null);
        await sameAsMissing('PUT', `/api/comments/${posted.json.comment.id}`, '/api/comments/999999', 7, { message: 'mine now' });
        await sameAsMissing('DELETE', `/api/comments/${posted.json.comment.id}`, '/api/comments/999999', 7);
        assert.strictEqual((await call('GET', `/api/comments/${posted.json.comment.id}/replies`, 3)).status, 200, 'the owner reads them');
        const own = await call('GET', '/api/comments/vod/101', 3);
        assert.strictEqual(own.json.thread, undefined, 'a private item\'s thread is never linked on Community');
        assert.strictEqual((await call('GET', '/api/comments/vod/101', 6)).status, 200, 'staff read them');
        assert.strictEqual((await call('GET', '/api/comments/vod/100')).status, 200, 'public item comments stay open');
    });

    await check('batch transcripts leave private VODs out', async () => {
        const before = transcriptAccessCalls.length;
        const r = await call('GET', '/api/chat-ai/vod-transcripts?ids=100,101,102,999');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(Object.keys(r.json.transcripts), ['100']);
        assert.strictEqual(r.json.transcripts['100'].object_id, 'med_01M41V0D100ABJECT000000001', 'the physical part carries the Media object id from its access decision');
        assert.strictEqual(r.headers['cache-control'], 'private, no-store', 'the batch source is never shared by a cache');
        assert.ok(!/secret/.test(r.text));
        assert.strictEqual(transcriptAccessCalls[before].auth, null, 'anonymous asks Media anonymously');
        assert.deepStrictEqual(transcriptAccessCalls[before].refs, ['legacy:live:vod:100', 'legacy:live:vod:101', 'legacy:live:vod:102', 'legacy:live:vod:999']);
    });

    await check('batch transcripts: the verified owner and staff read private parts; others do not', async () => {
        const owner = await call('GET', '/api/chat-ai/vod-transcripts?ids=100,101,102,999', 3);
        assert.strictEqual(owner.status, 200);
        assert.deepStrictEqual(Object.keys(owner.json.transcripts), ['100', '101', '102'], 'the forwarded viewer decision reaches Media for private parts');
        assert.strictEqual(owner.json.transcripts['101'].object_id, 'med_01M41V0D101ABJECT000000002', 'each physical part keeps its own object id');
        assert.deepStrictEqual(owner.json.transcripts['101'].segments.map((s) => s.text), ['secret words']);
        assert.strictEqual(owner.headers['cache-control'], 'private, no-store', 'an owner-only transcript is never publicly cached');
        assert.strictEqual(transcriptAccessCalls[transcriptAccessCalls.length - 1].auth, 'Bearer test-user-3', 'the caller Authorization reaches Media as the forwarded viewer');
        const staff = await call('GET', '/api/chat-ai/vod-transcripts?ids=101', 6);
        assert.deepStrictEqual(Object.keys(staff.json.transcripts), ['101'], 'staff allowed by Media read private transcripts');
        const stranger = await call('GET', '/api/chat-ai/vod-transcripts?ids=100,101,102,999', 7);
        assert.deepStrictEqual(Object.keys(stranger.json.transcripts), ['100'], 'another person still sees only the public part');
        assert.ok(!/secret/.test(stranger.text));
    });

    await check('batch transcripts trust only the exact Media access decision (object id, kind, legacy ref)', async () => {
        transcriptAccessHook = (it) => ({ allowed: true, object_id: OBJECT_IDS['legacy:live:vod:100'], app_id: 'live', kind: 'clip', legacy_ref: it.legacy_ref });
        let r = await call('GET', '/api/chat-ai/vod-transcripts?ids=100');
        assert.deepStrictEqual(Object.keys(r.json.transcripts), [], 'a result for another kind is ignored');
        transcriptAccessHook = (it) => ({ allowed: true, object_id: OBJECT_IDS['legacy:live:vod:101'], app_id: 'live', kind: 'vod', legacy_ref: it.legacy_ref });
        r = await call('GET', '/api/chat-ai/vod-transcripts?ids=100');
        assert.deepStrictEqual(Object.keys(r.json.transcripts), [], 'a result for another physical object is ignored');
        transcriptAccessHook = (it) => ({ allowed: true, object_id: OBJECT_IDS['legacy:live:vod:100'], app_id: 'live', kind: 'vod', legacy_ref: 'legacy:live:vod:101' });
        r = await call('GET', '/api/chat-ai/vod-transcripts?ids=100');
        assert.deepStrictEqual(Object.keys(r.json.transcripts), [], 'a result for another legacy ref is ignored');
        transcriptAccessHook = () => ({ allowed: false });
        r = await call('GET', '/api/chat-ai/vod-transcripts?ids=100');
        assert.deepStrictEqual(Object.keys(r.json.transcripts), [], 'Media denial wins even for a legacy-public VOD');
        transcriptAccessHook = null;
        // Access withdrawn while the transcript data is being read is rechecked on the same source ids before responding.
        let seenRounds = [];
        transcriptAccessHook = (it, viewer, round) => {
            if (it.legacy_ref !== 'legacy:live:vod:100') return undefined;
            seenRounds.push(round);
            return seenRounds.length === 1
                ? { allowed: true, object_id: OBJECT_IDS['legacy:live:vod:100'], app_id: 'live', kind: 'vod', legacy_ref: it.legacy_ref }
                : { allowed: false };
        };
        r = await call('GET', '/api/chat-ai/vod-transcripts?ids=100');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(Object.keys(r.json.transcripts), [], 'a recheck denial withholds the transcript fetched earlier');
        assert.ok(seenRounds.length >= 2, 'the source ids were authorized again before responding');
        transcriptAccessHook = null;
        const saved = media.transcriptAccess;
        media.transcriptAccess = async () => { throw new media.MediaApiError('media down', 503); };
        try {
            r = await call('GET', '/api/chat-ai/vod-transcripts?ids=100');
            assert.strictEqual(r.status, 503, 'an unavailable Media decision fails closed');
        } finally { media.transcriptAccess = saved; }
    });

    await check('/vod/:id and /clip/:id are OpenVibe.Video\'s pages: Live renders none of them, private or public', async () => {
        const seo = require('../server/seo');
        for (const p of ['/vod/101', '/vod/102', '/clip/201', '/vod/999', '/vod/100', '/clip/200']) assert.strictEqual(await seo._pageMeta(p), null, p);
    });

    await check('recently-ended streams: only a public VOD from Media rides along', async () => {
        await db.endStream(streamA);
        const lookups = require('../server/media-proxy/lookups');
        const saved = media.listVods;
        const asked = [];
        let answer = [
            { id: 101, stream_id: streamA, user_id: 3, visibility: 'private', is_public: 0, thumbnail_url: 'https://media.test/t/secret.jpg', duration_seconds: 9 },
            { id: 103, stream_id: streamA, user_id: 3, visibility: 'unlisted', is_public: 0, thumbnail_url: 'https://media.test/t/unlisted.jpg', duration_seconds: 9 },
            { id: 102, stream_id: streamA, user_id: 3, is_public: 0, thumbnail_url: 'https://media.test/t/legacy.jpg' },   // legacy private
        ];
        media.listVods = async (q) => { asked.push(q); return { vods: answer }; };
        try {
            let row = (await lookups.attachPublicVods(await db.getRecentStreams(10))).find((s) => s.id === streamA);
            assert.ok(row, 'the stream is listed');
            assert.strictEqual(row.vod_id, null, 'no private or unlisted VOD id');
            assert.strictEqual(row.vod_thumbnail_url, null, 'no private or unlisted VOD thumbnail');
            assert.strictEqual(row.vod_preview_url, null, 'no private or unlisted VOD preview');
            assert.ok(asked.length && asked.every((q) => !q.include_private), 'never asks Media for hidden VODs');
            lookups._resetCaches();
            answer = [{ id: 100, stream_id: streamA, user_id: 3, visibility: 'public', is_public: 1, thumbnail_url: 'https://media.test/t/pub.jpg', duration_seconds: 42, preview_url: 'https://media.test/t/pub.mp4', preview_webm_url: 'https://media.test/t/pub.webm' }];
            row = (await lookups.attachPublicVods(await db.getRecentStreams(10))).find((s) => s.id === streamA);
            assert.strictEqual(row.vod_id, 100, 'a public VOD is attached');
            assert.strictEqual(row.vod_is_public, 1);
            assert.strictEqual(row.vod_thumbnail_url, 'https://media.test/t/pub.jpg');
            assert.strictEqual(row.vod_duration, 42);
            assert.strictEqual(row.vod_preview_url, 'https://media.test/t/pub.mp4', 'its preview, for the card');
            assert.strictEqual(row.vod_preview_webm_url, 'https://media.test/t/pub.webm');
        } finally { media.listVods = saved; lookups._resetCaches(); }
    });

    server.close();
    await community.close();
    if (failures) { quiet(`\n${failures} check(s) failed`); process.exit(1); }
    quiet('media privacy: all checks passed');
    process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
