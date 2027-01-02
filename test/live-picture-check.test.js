'use strict';
/**
 * Live pictures are looked at too (server/ai/live-picture-check.js), through Live's real Vision client
 * (review-client.js reviewImage) against a fake OpenVibe.Vision that answers the way Vision #504's first look does,
 * with invented answers, never a real picture:
 *   - off by default: nothing is sent; `count` asks Vision's free first look with send: false, sends nothing to the paid
 *     review and hides nothing; the request is Vision's first look (first_look, live.stream, the stream's id, a JPEG
 *     data URL, Live's service token); no CLIP model is called by Live;
 *   - unlisted streams are never sent; an answer that is not a first look (an old Vision, a 403) is no answer;
 *   - `on`: send: false while Live's AI is off; only `reviewed` acts: sex_acts / minor_sexual hide the preview from the
 *     public (staff still see it, the streamer too unless it is minor_sexual) and staff get an urgent notice; the stream
 *     stays live; ordinary, doubtful and limited change nothing;
 *   - a held stream's pictures: a cache keeps a live stream's first frame 30 s, not 10 minutes;
 *   - staff lift a hold (DELETE /api/admin/live-pictures/hold/:id): admins only, the picture is public again, a second
 *     lift is a 404;
 *   - the owner's numbers: looked at, sent, by category, cost (a replayed verdict is not sent or paid twice).
 *
 *   node test/live-picture-check.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-picture-check-'));
process.env.NODE_ENV = 'test';
console.log = () => {};
console.warn = () => {};

// A fake OpenVibe.Vision (and Network's token endpoint): `vision(body)` → [status, answer].
const calls = [];
let tokens = 0;
let vision = () => [200, { first_look: { outcome: 'ordinary', score: 0.01, threshold: 0.15, cost_usd: 0 } }];
const fake = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
        const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
        if (req.url === '/oauth/token') { tokens++; return send(200, { access_token: 'svc-live-vision', token_type: 'Bearer', expires_in: 300 }); }
        if (req.url === '/api/v1/review' && req.method === 'POST') {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            calls.push({ auth: req.headers.authorization, body });
            const [status, answer] = vision(body);
            return send(status, answer);
        }
        send(404, {});
    });
});

const reviewed = (category, id, extra = {}) => () => [200, {
    first_look: { outcome: 'reviewed', score: 0.9, threshold: 0.15, cost_usd: 0.003, ...extra },
    review: { id, category, cue: `image:${category === 'fine' ? 'nudity' : category}`, cost_usd: 0.003, report: category === 'minor_sexual' ? { id: 'vor_1' } : null },
    category, report: category === 'minor_sexual' ? { id: 'vor_1' } : null,
}];
// As Vision does it: a doubtful picture with send: false is `doubtful`, else it is reviewed.
const doubtful = (thenReviewed) => (body) => (body.send === false
    ? [200, { first_look: { outcome: 'doubtful', score: 0.6, threshold: 0.15, cost_usd: 0 } }] : thenReviewed(body));

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const user = async (req) => { const id = Number(req.headers['x-test-user'] || 0); if (id) req.user = await db.getUserById(id); };
auth.optionalAuth = async (req, res, next) => { await user(req); next(); };
auth.requireAuth = async (req, res, next) => { await user(req); return req.user ? next() : res.status(401).json({ error: 'Sign in' }); };
// Live never calls a CLIP model itself any more.
const aiService = require('../server/ai/ai-service');
let clipCalls = 0;
aiService.postAudioRoute = async () => { clipCalls++; return { status: 403, body: null }; };
const notices = [];
require('../server/utils/notify').upsertNotification = async (n) => { notices.push(n); return true; };
const llm = require('../server/ai/llm');
let aiOn = true;
llm.isEnabled = async () => aiOn;
llm.bulkWithinBudget = async () => true;

const check = require('../server/ai/live-picture-check');

(async () => {
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${fake.address().port}`;
    process.env.VISION_URL = base;
    process.env.OV_NETWORK_INTERNAL_URL = base;
    process.env.OV_OAUTH_CLIENT_ID = 'live';
    process.env.OV_OAUTH_CLIENT_SECRET = 'live-secret';

    await db.initDb();
    const OWNER = 41, STAFF = 42;
    for (const [id, name, role] of [[OWNER, 'lpc_owner', 'streamer'], [STAFF, 'lpc_staff', 'admin']]) {
        await db.run(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
            VALUES (?, ?, ?, ?, 'x', ?, '2025-01-01 00:00:00')`, [id, name, name, `${name}@example.test`, role]);
    }
    const ch = await db.ensureChannel(OWNER);
    const stream = async (unlisted = false) => {
        const msId = Number((await db.run(`INSERT INTO managed_streams (user_id, channel_id, title, protocol, unlisted, stream_key, slug)
            VALUES (?, ?, 'S', 'webrtc', ?, ?, ?) RETURNING id`,
        [OWNER, ch.id, unlisted, `k${Math.random().toString(36).slice(2)}`.padEnd(40, 'x'), unlisted ? `hidden-${Math.random().toString(36).slice(2, 8)}` : null])).lastInsertRowid);
        return Number((await db.createStream({ user_id: OWNER, channel_id: ch.id, managed_stream_id: msId, title: 'T', protocol: 'webrtc' })).lastInsertRowid);
    };
    const file = path.join(process.env.DATA_DIR, 'frame.jpg');
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(3000, 7)]));
    const setMode = (v) => db.run("UPDATE site_settings SET value = ? WHERE key = 'live_picture_check'", [v]);
    const hold = async (id) => (await db.get('SELECT preview_hold FROM streams WHERE id = ?', [id])).preview_hold;
    const shown = async (id) => db.picturePublic(await db.getStreamPictureGate(id));
    let t = 1e12;
    const next = () => (t += 2 * 60 * 1000);

    // ── Off by default: nothing is sent; the switch's text says how to start it ──
    assert.strictEqual(await check.mode(), 'off', 'the switch starts off');
    const text = (await db.get("SELECT description FROM site_settings WHERE key = 'live_picture_check'")).description;
    assert.strictEqual(text.split('\n').length, 2, 'two lines');
    assert.match(text.split('\n')[1], /^To start: on OpenVibe\.Vision set VISION_FIRST_LOOK=1 .*then set this to count, then on\.$/);
    assert.ok(!/grant/i.test(text), 'no grant to ask for');
    assert.strictEqual(await db.get("SELECT key FROM site_settings WHERE key = 'live_picture_check_threshold'"), undefined, 'Vision owns the threshold');
    const a = await stream();
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'off');
    assert.strictEqual(calls.length, 0, 'off asks nobody');

    // ── count: Vision's free first look with send: false; nothing paid, nothing hidden ──
    await setMode('count');
    vision = doubtful(reviewed('sex_acts', 'vir_never'));
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'counted');
    const first = calls[0];
    assert.deepStrictEqual([first.body.first_look, first.body.send, first.body.object_type, first.body.object_id], [true, false, 'live.stream', String(a)]);
    assert.ok(/^data:image\/jpeg;base64,/.test(first.body.image), 'the picture travels as a JPEG data URL');
    assert.strictEqual(first.auth, 'Bearer svc-live-vision', 'with Live\'s service token (vision.image.review)');
    assert.strictEqual(await hold(a), null);
    assert.ok(await shown(a));
    assert.strictEqual(await check.noteThumbnail(a, file, t + 1000), 'wait', 'at most one look a minute per stream');
    vision = () => [200, { first_look: { outcome: 'ordinary', score: 0.01, threshold: 0.15, cost_usd: 0 } }];
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'below');

    // ── Never an unlisted stream; never an answer that is not a first look ──
    const hidden = await stream(true);
    const before = calls.length;
    assert.strictEqual(await check.noteThumbnail(hidden, file, next()), 'not_public');
    assert.strictEqual(calls.length, before, 'an unlisted stream\'s picture is never sent');
    vision = () => [201, { review: { id: 'vir_old', category: 'sex_acts' }, category: 'sex_acts' }];
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'unavailable', 'a Vision without the first look is no answer');
    vision = () => [403, { code: 'vision.first_look_service_only' }];
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'unavailable');
    vision = () => [200, { first_look: { outcome: 'unavailable', reason: 'off', threshold: 0.15, cost_usd: 0 } }];
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'unavailable', 'Vision\'s first look switched off');
    assert.strictEqual(await hold(a), null);

    // ── on: Live's AI off sends send: false; fine with nudity on a stream without 18+ is counted ──
    await setMode('on');
    aiOn = false;
    vision = doubtful(reviewed('sex_acts', 'vir_never'));
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'skipped', 'nothing is paid while Live\'s AI is off');
    assert.strictEqual(calls[calls.length - 1].body.send, false);
    aiOn = true;
    vision = doubtful(reviewed('fine', 'vir_1'));
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'nudity');
    assert.strictEqual(calls[calls.length - 1].body.send, true);
    assert.strictEqual(await hold(a), null, 'nudity hides nothing');
    vision = () => [200, { first_look: { outcome: 'limited', reason: 'object_recent', score: 0.7, threshold: 0.15, cost_usd: 0 } }];
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'skipped', 'Vision\'s ten minutes: nothing changes');
    assert.strictEqual(await hold(a), null);

    // ── sex_acts: the preview leaves the public, staff hear it at once, the stream runs on ──
    vision = reviewed('sex_acts', 'vir_2');
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'sex_acts');
    assert.strictEqual(await hold(a), 'sex_acts');
    assert.strictEqual(await shown(a), false, 'the preview is not public any more');
    assert.strictEqual(Number((await db.getStreamById(a)).is_live), 1, 'the stream is not ended');
    assert.deepStrictEqual(notices.map((n) => n.user_id), [STAFF], 'staff only, never the streamer by a machine');
    assert.strictEqual(notices[0].priority, 'critical');
    assert.strictEqual(notices[0].key, `live-picture:${a}`);
    assert.ok(notices[0].actions[0].url.endsWith('/review/vir_2'));
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'not_public', 'a hidden preview is not looked at again');

    // ── minor_sexual: hidden from the streamer too, the operator's report is Vision's; a replay is not paid twice ──
    const b = await stream();
    vision = reviewed('minor_sexual', 'vir_3', { replay: true, cost_usd: 0 });
    assert.strictEqual(await check.noteThumbnail(b, file, next()), 'minor_sexual');
    assert.strictEqual(await hold(b), 'minor_sexual');
    assert.strictEqual(clipCalls, 0, 'Live called no CLIP model itself');

    // ── Who sees the pictures, how long a cache keeps a live one, and staff lifting a hold ──
    const express = require('express');
    const liveThumbs = require('../server/media-proxy/live-thumbs');
    const app = express();
    app.use(express.json());
    app.use('/api/thumbnails', require('../server/media-proxy/thumbnails'));
    app.use('/api/admin', require('../server/admin/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const call = (method, p, who) => fetch(`http://127.0.0.1:${server.address().port}${p}`, { method, redirect: 'manual', headers: who ? { 'x-test-user': String(who) } : {} });
    await setMode('off');   // the frames below are saved without being looked at again
    const c = await stream();
    for (const id of [a, b, c]) {
        await liveThumbs.saveLiveThumbnail(id, fs.readFileSync(file));
        if (!fs.existsSync(liveThumbs.firstThumbPath(id))) { fs.mkdirSync(path.dirname(liveThumbs.firstThumbPath(id)), { recursive: true }); fs.copyFileSync(file, liveThumbs.firstThumbPath(id)); }
    }
    for (const [id, who, status] of [[a, 0, 404], [a, OWNER, 200], [a, STAFF, 200], [b, 0, 404], [b, OWNER, 404], [b, STAFF, 200]]) {
        assert.strictEqual((await call('GET', `/api/thumbnails/stream-${id}-live.jpg`, who)).status, status, `stream ${id === a ? 'sex_acts' : 'minor_sexual'} for ${who || 'the public'}`);
    }
    let r = await call('GET', `/api/thumbnails/first-${c}.jpg`);
    assert.deepStrictEqual([r.status, r.headers.get('cache-control')], [200, 'public, max-age=30'], 'a live stream\'s first frame may still be held: 30 s in a cache');
    await db.run('UPDATE streams SET is_live = 0 WHERE id = ?', [c]);
    r = await call('GET', `/api/thumbnails/first-${c}.jpg`);
    assert.deepStrictEqual([r.status, r.headers.get('cache-control')], [200, 'public, max-age=600'], 'an ended stream\'s first frame keeps its 10 minutes');
    assert.strictEqual((await call('GET', `/api/thumbnails/first-${a}.jpg`)).headers.get('cache-control'), 'no-store', 'a held one is never cached for the public');

    assert.strictEqual((await call('DELETE', `/api/admin/live-pictures/hold/${a}`, OWNER)).status, 403, 'the streamer cannot lift it');
    assert.strictEqual((await call('DELETE', `/api/admin/live-pictures/hold/${a}`, 0)).status, 401);
    assert.strictEqual(await hold(a), 'sex_acts');
    r = await call('DELETE', `/api/admin/live-pictures/hold/${a}`, STAFF);
    assert.strictEqual(r.status, 200, 'staff lift it');
    assert.strictEqual(await hold(a), null);
    assert.ok(await shown(a), 'the preview is public again');
    assert.strictEqual((await call('GET', `/api/thumbnails/stream-${a}-live.jpg`)).status, 200, 'the public sees it again');
    assert.strictEqual((await call('DELETE', `/api/admin/live-pictures/hold/${a}`, STAFF)).status, 404, 'a second lift: nothing held');
    assert.strictEqual((await call('DELETE', `/api/admin/live-pictures/hold/${c}`, STAFF)).status, 404, 'a stream never held');
    assert.strictEqual(await hold(b), 'minor_sexual', 'another stream\'s hold stays');
    r = await call('GET', '/api/admin/live-pictures', STAFF);
    const s = await r.json();
    server.close();

    // ── The owner's numbers ──
    assert.strictEqual(s.mode, 'off');
    assert.strictEqual(s.threshold, undefined, 'the threshold is Vision\'s');
    const sum = (k) => s.days.reduce((n, d) => n + d[k], 0);
    assert.strictEqual(sum('sent'), 2, 'the replayed verdict was not sent again');
    assert.strictEqual(sum('nudity'), 1);
    assert.strictEqual(sum('sex_acts'), 1);
    assert.strictEqual(sum('minor_sexual'), 1);
    assert.strictEqual(sum('fine'), 0);
    assert.ok(Math.abs(sum('cost_usd') - 0.006) < 1e-9, 'cost adds up');
    assert.strictEqual(sum('unavailable'), 3);
    assert.strictEqual(sum('looked'), 7);
    assert.strictEqual(sum('flagged'), 6);
    assert.ok(!JSON.stringify(s).includes('lpc_owner'), 'numbers name nobody');
    assert.strictEqual(tokens, 1, 'one service token, reused');

    fake.close();
    console.error('live-picture-check: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
