'use strict';
/**
 * DVR hover pictures through the real routes, on the real schema (streaming/routes.js GET /api/streams/:id/dvr-frames/
 * :vod[/:file], media-proxy/vods.js live-info frames_url, live-dvr-frames.js checkAccess):
 *   - Media cannot vouch for the recording (down): no index, no picture (503, never stored), even on a slot whose
 *     default is public: the slot's default is not the VOD's own setting;
 *   - a recording shared with named people that still says visibility 'public' shows strangers nothing; its owner
 *     still gets the pictures, never cached shared;
 *   - a named unlisted slot with a public recording: its owner's read is never cached shared;
 *   - a public recording on a listed slot: shared for a minute, never a year;
 *   - the part is in every URL: part 2's sheet-0.jpg is its own picture under its own URL, part 1's URL answers 404 once
 *     part 2 records, and the old part-less URL answers nothing;
 *   - a slot hidden while Media answered: 404.
 * Media and the recorder are stand-ins; the pictures are real files pressed by the module.
 *
 *   node test/live-dvr-frames-routes.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-dvr-frames-routes-'));
process.env.DATA_DIR = tmp;
process.env.NODE_ENV = 'test';
console.warn = () => {};
console.error = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const db = require('../server/db/database');
let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); } catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 4).join('\n      ')); }
}

(async () => {
    await db.initDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    const run = Date.now().toString(36).slice(-6);
    const mk = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = (await db.getUserByUsername(username)).id; await db.ensureChannel(id); return id;
    };
    const ann = await mk(`dfann${run}`), bob = await mk(`dfbob${run}`);
    const slot = Number((await db.run(`INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, created_at, updated_at)
        VALUES (?, ?, 'Main', 'webrtc', ?, ov_now(), ov_now()) RETURNING id`, [ann, `main${run}`, `${ann}main${run}`.padEnd(40, 'a')])).lastInsertRowid);
    const sid = Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at, created_at)
        VALUES (?, ?, 'Ann plays', 'webrtc', 1, datetime('now', '-30 minutes'), ov_now()) RETURNING id`, [ann, slot])).lastInsertRowid);
    const setUnlisted = (on) => db.run('UPDATE managed_streams SET unlisted = ? WHERE id = ?', [on, slot]);

    // The pictures: two parts, each a sheet of two tiles of its own colour.
    const frames = require('../server/streaming/live-dvr-frames');
    frames.config.sheetCols = 2; frames.config.sheetRows = 1;
    const sharp = require('sharp');
    const T0 = Date.now() - 10 * 60 * 1000;
    const press = async (vod, colour) => {
        const src = path.join(tmp, `src-${vod}.jpg`);
        await sharp({ create: { width: 640, height: 360, channels: 3, background: colour } }).jpeg().toFile(src);
        for (const at of [1000, 31000]) await frames.noteThumbnail(sid, src, { vodId: vod, partStartMs: T0, now: T0 + at });
    };

    const recorder = require('../server/streaming/recorder');
    let active = { vodId: 100, mediaStartedAt: T0, startedAt: T0 };
    recorder.getActiveRecording = (id) => (Number(id) === sid ? active : null);
    const media = require('../server/media-client');
    let vodRow = (id) => ({ id: Number(id), stream_id: sid, user_id: ann, visibility: 'public', status: 'recording', is_recording: 1 });
    media.getVod = async (id) => vodRow(id);

    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    app.use('/api/vods', require('../server/media-proxy/vods'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (p, as = null) => {
        const r = await fetch(`${base}${p}`, { headers: as ? { 'x-test-user': String(as) } : {} });
        return { status: r.status, cache: r.headers.get('cache-control'), body: Buffer.from(await r.arrayBuffer()) };
    };
    const idx = (vod) => `/api/streams/${sid}/dvr-frames/${vod}`;
    const pic = (vod) => `/api/streams/${sid}/dvr-frames/${vod}/sheet-0.jpg`;

    try {
        await press(100, { r: 200, g: 20, b: 20 });
        quiet('DVR hover pictures through the routes');

        await check('a public recording on a listed slot: 200, shared for a minute, never a year', async () => {
            const i = await call(idx(100));
            assert.strictEqual(i.status, 200);
            assert.strictEqual(i.cache, 'public, max-age=10');
            const body = JSON.parse(i.body.toString());
            assert.strictEqual(body.frames.sheets[0].url, pic(100), 'the index names the part in the picture URL');
            const p = await call(pic(100));
            assert.strictEqual(p.status, 200);
            assert.strictEqual(p.cache, 'public, max-age=60');
            const info = JSON.parse((await call('/api/vods/100/live-info')).body.toString());
            assert.strictEqual(info.frames_url, `${base}${idx(100)}`, 'live-info hands the bar the part\'s own index');
        });

        await check('Media down: no index and no picture, also on a public-default slot', async () => {
            const was = media.getVod;
            media.getVod = async () => { throw new Error('Media unreachable'); };
            try {
                assert.strictEqual(await db.resolveStreamVodVisibility(await db.getStreamById(sid)), 'public', 'the slot default is public');
                for (const p of [idx(100), pic(100)]) {
                    for (const as of [null, bob]) {
                        const r = await call(p, as);
                        assert.strictEqual(r.status, 503, `${p} as ${as || 'nobody'}: ${r.status}`);
                        assert.strictEqual(r.cache, 'no-store', `${p}: a refusal is never stored`);
                    }
                }
            } finally { media.getVod = was; }
        });

        await check('shared with named people but visibility public: strangers get nothing, the owner never a shared cache', async () => {
            const was = vodRow;
            vodRow = (id) => ({ ...was(id), visibility: 'public', audience: 'people' });
            try {
                for (const p of [idx(100), pic(100)]) {
                    for (const as of [null, bob]) assert.strictEqual((await call(p, as)).status, 404, `${p} as ${as || 'nobody'}`);
                }
                const own = await call(pic(100), ann);
                assert.strictEqual(own.status, 200, 'the owner still sees the pictures');
                assert.strictEqual(own.cache, 'private, no-store', 'never cached shared');
                assert.strictEqual((await call(idx(100), ann)).cache, 'private, no-store');
            } finally { vodRow = was; }
        });

        await check('a named unlisted slot with a public recording: the owner\'s read is never cached shared', async () => {
            await setUnlisted(true);
            try {
                assert.strictEqual((await call(pic(100))).status, 404, 'its number alone opens nothing');
                const own = await call(pic(100), ann);
                assert.strictEqual(own.status, 200);
                assert.strictEqual(own.cache, 'private, no-store');
                const named = await call(`${pic(100)}?slot=main${run}`);
                assert.strictEqual(named.status, 200, 'a read naming the slot opens it');
                assert.strictEqual(named.cache, 'private, no-store', 'and is not cached shared either');
            } finally { await setUnlisted(false); }
        });

        await check('a slot hidden while Media answered: 404', async () => {
            const was = media.getVod;
            media.getVod = async (id) => { await setUnlisted(true); return vodRow(id); };
            try {
                assert.strictEqual((await call(pic(100))).status, 404);
                assert.strictEqual((await call(idx(100))).status, 404);
            } finally { media.getVod = was; await setUnlisted(false); }
        });

        await check('a new part: its own URL and picture; part 1\'s URL and the part-less URL answer 404', async () => {
            const first = (await call(pic(100))).body;
            active = { vodId: 101, mediaStartedAt: T0, startedAt: T0 };
            await press(101, { r: 20, g: 20, b: 200 });
            const next = await call(pic(101));
            assert.strictEqual(next.status, 200);
            assert.ok(!next.body.equals(first), 'part 2\'s sheet is its own picture');
            const old = await call(pic(100));
            assert.strictEqual(old.status, 404, 'part 1\'s URL names no picture of part 2');
            assert.strictEqual(old.cache, 'no-store');
            assert.strictEqual((await call(idx(100))).status, 404, 'part 1\'s index is gone');
            assert.strictEqual(JSON.parse((await call(idx(101))).body.toString()).frames.sheets[0].url, pic(101));
            const bare = await call(`/api/streams/${sid}/dvr-frames/sheet-0.jpg`);
            assert.strictEqual(bare.status, 404, 'a URL without the part answers nothing');
            assert.strictEqual(bare.cache, 'no-store');
            const info = JSON.parse((await call('/api/vods/101/live-info')).body.toString());
            assert.strictEqual(info.frames_url, `${base}${idx(101)}`);
        });
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    quiet(failures ? `\n${failures} failed` : '\nall passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet(e); process.exit(1); });
