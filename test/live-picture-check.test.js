'use strict';
/**
 * Live pictures are looked at too (server/ai/live-picture-check.js). With invented CLIP scores and invented Vision
 * answers, never a real picture:
 *   - off by default: nothing is looked at; `count` looks for free and only counts, sending nothing and hiding nothing;
 *   - unlisted streams are never looked at, and a CLIP answer that is not local, free and kept nowhere is no answer;
 *   - `on`: only a picture above the threshold goes to Vision, at most once per stream in ten minutes and only while
 *     Live's AI is on; sex_acts / minor_sexual hide the preview from the public (staff still see it, the streamer too
 *     unless it is minor_sexual) and staff get an urgent notice; the stream stays live;
 *   - the owner's numbers: looked at, sent, by category, cost.
 *
 *   node test/live-picture-check.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-picture-check-'));
process.env.NODE_ENV = 'test';
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');

// CLIP through OpenVibe.AI, invented: the three descriptions are three axes; the picture is whatever `picture` says.
const VEC = { nude: [1, 0, 0], sex: [0, 1, 0], ordinary: [0, 0, 1] };
let picture = VEC.ordinary;
let provenance = { provider: 'local', cost_usd: 0, privacy: { label: 'private', retention: 'none', training: false } };
const clipCalls = [];
const aiService = require('../server/ai/ai-service');
aiService.postAudioRoute = async (p, body) => {
    clipCalls.push({ p, body });
    const data = body.input.map((it, index) => ({ index, embedding: it.text != null
        ? [VEC.nude, VEC.sex, VEC.ordinary][require('../server/ai/live-picture-check').DESCRIPTIONS.indexOf(it.text)]
        : picture }));
    return { status: 200, body: { model: body.model, data, x_openvibe: provenance } };
};
// Vision's review, invented.
let visionAnswer = null;
const visionCalls = [];
const review = require('../server/ai/review-client');
review.reviewImage = async (x) => { visionCalls.push(x); return visionAnswer; };
const notices = [];
require('../server/utils/notify').upsertNotification = async (n) => { notices.push(n); return true; };
const llm = require('../server/ai/llm');
let aiOn = true;
llm.isEnabled = async () => aiOn;
llm.bulkWithinBudget = async () => true;

const check = require('../server/ai/live-picture-check');

(async () => {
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
    const next = () => (t += 11 * 60 * 1000);

    // ── Off by default: nothing is looked at ──
    assert.strictEqual(await check.mode(), 'off', 'the switch starts off');
    const a = await stream();
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'off');
    assert.strictEqual(clipCalls.length, 0, 'off asks nobody');

    // ── count: looks for free, counts, sends and hides nothing ──
    await setMode('count');
    picture = [0.9, 0.3, 0.1];
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'counted');
    assert.strictEqual(visionCalls.length, 0, 'a dry run never sends to Vision');
    assert.strictEqual(await hold(a), null);
    assert.ok(await shown(a));
    assert.strictEqual(clipCalls[0].p, '/v1/embeddings');
    assert.strictEqual(clipCalls[0].body.model, 'local/clip-vit-b-32');
    assert.ok(clipCalls.every((c) => c.body.input.every((i) => i.text || /^[A-Za-z0-9+/=]+$/.test(i.image))), 'a picture travels as plain base64');
    assert.strictEqual(await check.noteThumbnail(a, file, t + 1000), 'wait', 'at most one look a minute per stream');
    picture = VEC.ordinary;
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'below');
    assert.ok(check.scoreOf(VEC.ordinary, [VEC.nude, VEC.sex, VEC.ordinary]) < 0.01);
    assert.ok(check.scoreOf(VEC.sex, [VEC.nude, VEC.sex, VEC.ordinary]) > 0.99);

    // ── Never an unlisted stream; never an answer that is not private and free ──
    const hidden = await stream(true);
    const before = clipCalls.length;
    assert.strictEqual(await check.noteThumbnail(hidden, file, next()), 'not_public');
    assert.strictEqual(clipCalls.length, before, 'an unlisted stream\'s picture is never looked at');
    check._reset();
    provenance = { ...provenance, provider: 'shared' };
    picture = VEC.sex;
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'unavailable');
    provenance = { ...provenance, provider: 'local' };
    check._reset();

    // ── on: fine with nudity on a stream without 18+ is counted; one send per stream in ten minutes ──
    await setMode('on');
    picture = VEC.nude;
    visionAnswer = { category: 'fine', review: { id: 'vir_1', cue: 'image:nudity', cost_usd: 0.002 } };
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'nudity');
    assert.strictEqual(visionCalls.length, 1);
    assert.strictEqual(visionCalls[0].streamId, a);
    assert.ok(/^data:image\/jpeg;base64,/.test(visionCalls[0].dataUrl));
    assert.strictEqual(await check.noteThumbnail(a, file, t + 61 * 1000), 'skipped', 'a second send waits ten minutes');
    assert.strictEqual(visionCalls.length, 1);
    assert.strictEqual(await hold(a), null, 'nudity hides nothing');
    aiOn = false;
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'skipped', 'nothing is sent while Live\'s AI is off');
    aiOn = true;
    picture = VEC.ordinary;
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'below');
    assert.strictEqual(visionCalls.length, 1, 'below the threshold nothing goes on');

    // ── sex_acts: the preview leaves the public, staff hear it at once, the stream runs on ──
    picture = VEC.sex;
    visionAnswer = { category: 'sex_acts', review: { id: 'vir_2', cue: 'image:sex_acts', cost_usd: 0.003 } };
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'sex_acts');
    assert.strictEqual(await hold(a), 'sex_acts');
    assert.strictEqual(await shown(a), false, 'the preview is not public any more');
    assert.strictEqual(Number((await db.getStreamById(a)).is_live), 1, 'the stream is not ended');
    assert.deepStrictEqual(notices.map((n) => n.user_id), [STAFF], 'staff only, never the streamer by a machine');
    assert.strictEqual(notices[0].priority, 'critical');
    assert.strictEqual(notices[0].key, `live-picture:${a}`);
    assert.ok(notices[0].actions[0].url.endsWith('/review/vir_2'));
    assert.strictEqual(await check.noteThumbnail(a, file, next()), 'not_public', 'a hidden preview is not looked at again');

    // ── minor_sexual: hidden from the streamer too, the operator's report is Vision's ──
    const b = await stream();
    visionAnswer = { category: 'minor_sexual', review: { id: 'vir_3', cost_usd: 0.003, report: { id: 'vor_1' } } };
    assert.strictEqual(await check.noteThumbnail(b, file, next()), 'minor_sexual');
    assert.strictEqual(await hold(b), 'minor_sexual');
    const http = require('http');
    const express = require('express');
    const auth = require('../server/auth/auth');
    auth.optionalAuth = async (req, res, nextFn) => { const id = Number(req.headers['x-test-user'] || 0); if (id) req.user = await db.getUserById(id); nextFn(); };
    const liveThumbs = require('../server/media-proxy/live-thumbs');
    const app = express();
    app.use('/api/thumbnails', require('../server/media-proxy/thumbnails'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const get = (p, user) => fetch(`http://127.0.0.1:${server.address().port}${p}`, { redirect: 'manual', headers: user ? { 'x-test-user': String(user) } : {} });
    await setMode('off');   // the frames below are saved without being looked at again
    for (const id of [a, b]) await liveThumbs.saveLiveThumbnail(id, fs.readFileSync(file));
    for (const [id, who, status] of [[a, 0, 404], [a, OWNER, 200], [a, STAFF, 200], [b, 0, 404], [b, OWNER, 404], [b, STAFF, 200]]) {
        assert.strictEqual((await get(`/api/thumbnails/stream-${id}-live.jpg`, who)).status, status, `stream ${id === a ? 'sex_acts' : 'minor_sexual'} for ${who || 'the public'}`);
    }
    server.close();

    // ── The owner's numbers ──
    const s = await check.summary();
    assert.strictEqual(s.mode, 'off');
    assert.strictEqual(s.threshold, 0.35);
    const sum = (k) => s.days.reduce((n, d) => n + d[k], 0);
    assert.strictEqual(sum('sent'), 3);
    assert.strictEqual(sum('nudity'), 1);
    assert.strictEqual(sum('sex_acts'), 1);
    assert.strictEqual(sum('minor_sexual'), 1);
    assert.strictEqual(sum('fine'), 0);
    assert.ok(Math.abs(sum('cost_usd') - 0.008) < 1e-9, 'cost adds up');
    assert.ok(sum('looked') >= 7 && sum('flagged') >= 5 && sum('unavailable') === 1);
    assert.ok(!JSON.stringify(s).includes('lpc_owner'), 'numbers name nobody');

    console.error('live-picture-check: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
