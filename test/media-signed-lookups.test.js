'use strict';
// Live's signed Media lookups stay bounded and truthful (plan card 117, server/media-client.js). After a restart a
// private proxy re-signed the same items on every read, spent Media's per-service request budget, and its 429s reached
// the browser as the private clip's missing-clip 404. What this proves:
//   - identical signed lookups in flight are one call to Media, and a signed URL is kept while it has life left;
//   - a URL near its expiry, a failed lookup, a read for a person and a public object's answer are never kept;
//   - a write to the item forgets its signed URL; each caller gets its own copy;
//   - a kept URL is reused only in its first five minutes, so a caller gets nearly the life it asked for;
//   - a 429 keeps Media's Retry-After, and GET /api/clips/:id/file answers 503 + Retry-After, not a 302 to a 404;
//     any other signing failure is 502, and only Media's own 404 is the plain (missing-clip) URL.
const assert = require('assert');
const http = require('http');

process.env.MEDIA_URL = 'http://media.test';
process.env.MEDIA_PUBLIC_URL = 'http://public.test';
console.warn = () => {};

const auth = require('../server/auth/auth');
const OWNER = { id: 5, username: 'carol', role: 'user' };
auth.optionalAuth = (req, res, next) => { if (req.headers['x-test-owner']) req.user = OWNER; next(); };

const media = require('../server/media-client');

(async () => {
    const calls = [];
    let mode = 'ok';
    let lifeS = 900;
    let gate = null;
    globalThis.fetch = async (url, opts = {}) => {
        const u = new URL(url);
        calls.push(`${opts.method || 'GET'} ${u.pathname}`);
        if (gate) await gate;
        if (mode === 'limited') return new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '7' } });
        if (mode === 'broken') return new Response(JSON.stringify({ error: 'boom' }), { status: 500, headers: { 'content-type': 'application/json' } });
        if (mode === 'html') return new Response('<html>a proxy page</html>', { status: 200, headers: { 'content-type': 'text/html' } });
        if (mode === 'gone') return new Response(JSON.stringify({ error: 'Clip not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
        const expires = new Date(Date.now() + lifeS * 1000).toISOString();
        let body = {};
        if (u.pathname.endsWith('/signed-url')) body = { url: `/c/${u.pathname.split('/')[5]}?exp=1&sig=s${calls.length}`, expires_at: expires };
        else if (u.pathname.includes('/objects/') && u.pathname.includes('priv')) body = { url: `http://public.test${u.pathname}?sig=o${calls.length}`, expires_at: expires, public: false };
        else if (u.pathname.includes('/objects/')) body = { url: 'http://public.test/c/1', expires_at: null, public: true };
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const count = (s) => calls.filter((c) => c.includes(s)).length;
    media._reset();

    // In flight and kept.
    let open;
    gate = new Promise((r) => { open = r; });
    const pending = [media.signedMediaUrl('clip', 7, 900), media.signedMediaUrl('clip', 7, 900), media.signedMediaUrl('clip', 7, 900)];
    await new Promise((r) => setImmediate(r));
    open(); gate = null;
    const three = await Promise.all(pending);
    assert.strictEqual(count('/clips/7/signed-url'), 1, 'three identical lookups at once are one call');
    assert.ok(three.every((s) => s.url === three[0].url), 'all three get the same signed URL');
    three[0].url = 'changed by one caller';
    const later = await media.signedMediaUrl('clip', 7, 900);
    assert.strictEqual(count('/clips/7/signed-url'), 1, 'a signed URL with life left is kept');
    assert.notStrictEqual(later.url, 'changed by one caller', 'each caller has its own copy');

    await media.signedMediaUrl('clip', 7, 3600);
    assert.strictEqual(count('/clips/7/signed-url'), 2, 'a different life is its own lookup');
    await media.signedMediaUrl('vod', 7, 900);
    assert.strictEqual(count('/vods/7/signed-url'), 1, 'a VOD and a clip with the same id are apart');

    // Never kept: close to expiry, for a person, after a write.
    lifeS = 120;
    await media.signedMediaUrl('clip', 8, 900);
    await media.signedMediaUrl('clip', 8, 900);
    assert.strictEqual(count('/clips/8/signed-url'), 2, 'a URL with under half its asked life left is not kept');
    lifeS = 900;
    await media.signedMediaUrl('clip', 9, 900, { actingUser: 5 });
    await media.signedMediaUrl('clip', 9, 900, { actingUser: 5 });
    assert.strictEqual(count('/clips/9/signed-url'), 2, 'a lookup for a person is never kept');
    await media.deleteClip(7);
    await media.signedMediaUrl('clip', 7, 900);
    assert.strictEqual(count('/clips/7/signed-url'), 3, 'a write to the clip forgets its signed URL');

    // A long ask gets nearly the life it asked for: a kept URL is reused only in its first five minutes (an AI
    // transcript pass asks six hours and needs them; it was handed one with three hours left).
    lifeS = 6 * 3600;
    const realNow = Date.now;
    const t0 = realNow();
    try {
        await media.signedMediaUrl('vod', 40, 6 * 3600);
        Date.now = () => t0 + 4 * 60 * 1000;
        const early = await media.signedMediaUrl('vod', 40, 6 * 3600);
        assert.strictEqual(count('/vods/40/signed-url'), 1, 'reused within its first five minutes');
        assert.ok(Date.parse(early.expires_at) - Date.now() >= (6 * 3600 - 300) * 1000);
        Date.now = () => t0 + (2 * 3600 + 59 * 60) * 1000;
        const late = await media.signedMediaUrl('vod', 40, 6 * 3600);
        assert.strictEqual(count('/vods/40/signed-url'), 2, 'a six-hour ask three hours on is signed afresh');
        assert.ok(Date.parse(late.expires_at) - Date.now() >= (6 * 3600 - 300) * 1000, 'and has nearly six hours left, not three');
        Date.now = () => t0 + 3 * 60 * 1000;
        await media.signedMediaUrl('clip', 41, 900);
        Date.now = () => t0 + 8 * 60 * 1000;
        const player = await media.signedMediaUrl('clip', 41, 900);
        assert.strictEqual(count('/clips/41/signed-url'), 2, "a player's 15-minute URL is not reused once five minutes old");
        assert.ok(Date.parse(player.expires_at) - Date.now() >= 600 * 1000);
    } finally {
        Date.now = realNow;
    }
    lifeS = 900;

    // Objects: a private object's signed URL is kept, a public answer is not.
    lifeS = 3600;
    await media.signedObjectUrl('med_priv_1', 3600);
    const priv = await media.signedObjectUrl('med_priv_1', 3600);
    assert.strictEqual(count('/objects/med_priv_1/download'), 1, 'a private object signed URL is kept');
    assert.strictEqual(priv.public, false);
    await media.signedObjectUrl('med_pub_1', 3600);
    const pub = await media.signedObjectUrl('med_pub_1', 3600);
    assert.strictEqual(count('/objects/med_pub_1/download'), 2, 'a public object answer is not kept');
    assert.strictEqual(pub.url, 'http://public.test/o/med_pub_1');
    lifeS = 900;

    // A refusal is not kept, and keeps Media's Retry-After.
    mode = 'limited';
    const refused = await media.signedMediaUrl('clip', 10, 900).catch((e) => e);
    assert.strictEqual(refused.status, 429);
    assert.strictEqual(refused.retryAfterS, 7, "Media's Retry-After is kept on the error");
    assert.ok(media.isTemporaryRefusal(refused), 'a 429 is a temporary refusal');
    assert.ok(!media.isTemporaryRefusal(new media.MediaApiError('gone', 404)), 'a 404 is not');
    assert.strictEqual(media.retryAfterSeconds(refused), 7);
    assert.strictEqual(media.retryAfterSeconds(new media.MediaApiError('x', 503)), 5, 'no hint: 5 s');
    mode = 'ok';
    await media.signedMediaUrl('clip', 10, 900);
    assert.strictEqual(count('/clips/10/signed-url'), 2, 'a failed lookup is not kept');

    // The player's file route: a private clip whose signing Media refuses for now is "try again", not missing.
    media.getClip = async (id) => ({ id: Number(id), user_id: OWNER.id, visibility: 'private', is_public: 0, status: 'ready' });
    const express = require('express');
    const app = express();
    app.use('/api/clips', require('../server/media-proxy/clips'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const get = (p, headers = {}) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path: p, headers }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        }).on('error', reject);
    });
    try {
        mode = 'limited';
        const busy = await get('/api/clips/11/file', { 'x-test-owner': '1' });
        assert.strictEqual(busy.status, 503, 'a rate-limited signing is 503, not a redirect to a missing-clip 404');
        assert.strictEqual(busy.headers['retry-after'], '7');
        assert.strictEqual(busy.headers.location, undefined);
        const stranger = await get('/api/clips/11/file');
        assert.strictEqual(stranger.status, 404, 'a stranger still gets the missing-clip answer, before any signing');
        // Any other failure is not "gone" either: a 5xx or an answer with no URL is 502, only Media's 404 is the plain URL.
        mode = 'broken';
        const broken = await get('/api/clips/12/file', { 'x-test-owner': '1' });
        assert.strictEqual(broken.status, 502, "Media's 500 on signing is 502, not a redirect to a missing-clip 404");
        assert.strictEqual(broken.headers.location, undefined);
        mode = 'html';
        const odd = await get('/api/clips/13/file', { 'x-test-owner': '1' });
        assert.strictEqual(odd.status, 502, 'an answer with no signed URL is 502, not a redirect to a missing-clip 404');
        assert.strictEqual(odd.headers.location, undefined);
        mode = 'gone';
        const gone = await get('/api/clips/14/file', { 'x-test-owner': '1' });
        assert.strictEqual(gone.status, 302, 'a clip Media says is gone goes to its plain URL (the missing-clip answer)');
        assert.strictEqual(gone.headers.location, 'http://public.test/c/14');
        mode = 'ok';
        const ok = await get('/api/clips/11/file', { 'x-test-owner': '1' });
        assert.strictEqual(ok.status, 302);
        assert.match(ok.headers.location, /^http:\/\/public\.test\/c\/11\?exp=1&sig=/, 'the owner is sent to the signed URL');
        await get('/api/clips/11/file', { 'x-test-owner': '1' });
        assert.strictEqual(count('/clips/11/signed-url'), 2, 'the second play reuses the kept signed URL');
    } finally {
        server.close();
    }

    console.log('media signed lookups: shared in flight, kept within expiry, refusals kept apart and answered as try again');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
