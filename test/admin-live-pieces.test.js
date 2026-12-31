'use strict';
// The admin page for live speech pieces (GET /api/admin/ai/live-pieces, server/admin/routes.js; live-pieces.js ids()
// and stats()): for each stream the pieces hold now, the delay from speech to words (p50, p95) and its pieces sent,
// cached, silent and failed, with the streamer's name. Real cutter, joiner and live-pieces with a stub decoder and a
// moved clock, the real admin router and the real test database:
//   node --import ./test/helpers/pg-preload.mjs test/admin-live-pieces.test.js
// Checked here: only an admin reads it; a stream dropped while the page is read is left out, not shown as zeros; a
// name lookup that fails says so and still shows the numbers; the switch reads as it is set and is never changed.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const STREAMER = 9741, ADMIN = 9742, VIEWER = 9743;
    for (const [id, name] of [[STREAMER, 'piecestreamer'], [ADMIN, 'pieceadmin'], [VIEWER, 'pieceviewer']]) {
        await raw.prepare('INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)')
            .run(id, name, name, name.padEnd(32, 'k'));
    }
    await raw.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(ADMIN);
    const sid = Number((await raw.prepare("INSERT INTO streams (user_id, title, is_live) VALUES (?, 'pieces', 1) RETURNING id").get(STREAMER)).id);
    const GONE = sid + 100000;   // a stream the pieces hold that has no row (deleted): shown by its id

    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = (req, res, next) => { signIn(req).then((u) => (u ? next() : res.status(401).json({ error: 'Authentication required' }))).catch(next); };

    // Real pieces, a stub decoder that hears one word per voiced piece, and a clock the test moves.
    const { wavBuffer } = require('../server/ai/caption-sessions');
    const { RATE } = require('../server/ai/speech-pieces');
    const livePieces = require('../server/ai/live-pieces');
    let clock = 1_000_000, failNext = false;
    const stub = {
        phrasesOfWords: require('../server/ai/transcribe').phrasesOfWords,
        async transcribeWavDetailed() {
            if (failNext) { failNext = false; return { ok: false, error: 'the node did not answer' }; }
            return { ok: true, cached: false, words: [{ t0: 0.5, t1: 1, text: 'hello' }] };
        },
    };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-admin-pieces-'));
    const held = livePieces.createLivePieces({ transcribe: () => stub, now: () => clock, tmpDir: tmp });
    livePieces.live = () => held;
    // 10 s: 7 s of talk then 3 s of quiet (one voiced piece ends at the pause), or 10 s of quiet.
    let n = 0;
    const seg = (k, talk, endedAtMs) => {
        const pcm = Buffer.alloc(10 * RATE * 2);
        if (talk) for (let i = 0; i < 7 * RATE; i++) pcm.writeInt16LE(i % 2 ? 9000 : -9000, i * 2);
        const file = path.join(tmp, `seg-${++n}.wav`);
        fs.writeFileSync(file, wavBuffer(pcm));
        return { path: file, index: k, offsetSec: k * 10, endedAtMs };
    };

    const express = require('express');
    const http = require('http');
    const app = express();
    app.use('/api/admin', require('../server/admin/routes'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const get = (user) => new Promise((resolve, reject) => {
        http.get({ port: server.address().port, path: '/api/admin/ai/live-pieces', headers: { 'x-test-user': String(user || '') } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json, cache: res.headers['cache-control'] }); });
        }).on('error', reject);
    });

    const before = process.env.LIVE_ASR_CUT;
    try {
        // ── Nothing held, the switch off: an empty list that says the switch is off ──
        delete process.env.LIVE_ASR_CUT;
        let r = await get(ADMIN);
        assert.strictEqual(r.status, 200, `the admin reads it, not ${r.status}`);
        assert.deepStrictEqual(r.json, { cut: 'off', names_read: true, streams: [] });
        assert.strictEqual(r.cache, 'no-store');

        // ── Only an admin ──
        assert.strictEqual((await get(VIEWER)).status, 403, 'a viewer is refused');
        assert.strictEqual((await get(null)).status, 401, 'nobody signed in is refused');

        // ── Two streams with pieces: each one's own numbers and name ──
        process.env.LIVE_ASR_CUT = 'silence';
        // Stream sid: talk heard 2 s after its sound ended, one silent piece, then a piece the node failed.
        clock = 1_000_000;
        await held.take(sid, seg(0, true, clock - 2000));
        await held.take(sid, seg(1, false, clock));
        failNext = true;
        await held.take(sid, seg(2, true, clock + 10000));
        await held.take(sid, seg(3, false, clock + 20000));
        // Stream GONE: one piece sent.
        await held.take(GONE, seg(0, true, clock - 4000));
        await held.take(GONE, seg(1, false, clock));
        const want = { [sid]: held.stats(sid), [GONE]: held.stats(GONE) };
        assert.ok(want[sid].sent >= 1 && want[sid].silent >= 1 && want[sid].failed === 1, `stream ${sid} has sent, silent and failed pieces: ${JSON.stringify(want[sid])}`);
        assert.ok(want[sid].p50Ms > 0 && want[GONE].p50Ms > want[sid].p50Ms, 'the delays differ per stream');

        r = await get(ADMIN);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json.cut, 'silence', 'the switch reads as it is set');
        assert.strictEqual(r.json.names_read, true);
        assert.deepStrictEqual(r.json.streams, [
            { stream_id: sid, username: 'piecestreamer', is_live: true, stats: want[sid] },
            { stream_id: GONE, username: null, is_live: null, stats: want[GONE] },
        ], 'each stream with its own stats; one with no row is shown by its id');
        assert.strictEqual(process.env.LIVE_ASR_CUT, 'silence', 'reading the page changes no switch');

        // ── A stream dropped between the list and its stats is left out, not shown as zeros ──
        const realIds = held.ids;
        held.ids = () => { const ids = realIds(); held.drop(GONE); return ids; };
        r = await get(ADMIN);
        held.ids = realIds;
        assert.deepStrictEqual(r.json.streams.map((s) => s.stream_id), [sid], 'the dropped stream is not on the page');

        // ── drop-during-names: a stream dropped while the names are read is left out, not shown with its old stats ──
        // The names query is held at its await, GONE is dropped, then the query goes on; once when it answers and once
        // when it fails.
        const realAll = db.all;
        for (const fails of [false, true]) {
            await held.take(GONE, seg(0, true, clock - 4000));
            await held.take(GONE, seg(1, false, clock));
            assert.ok(held.stats(GONE), 'GONE is held again');
            let reached, release;
            const atQuery = new Promise((res) => { reached = res; });
            const gate = new Promise((res) => { release = res; });
            db.all = async (sql, ...a) => {
                if (!/FROM streams s JOIN users u/.test(sql)) return realAll(sql, ...a);
                reached();
                await gate;
                if (fails) throw new Error('the database is down');
                return realAll(sql, ...a);
            };
            const warn = console.warn; console.warn = () => {};
            try {
                const pending = get(ADMIN);
                await atQuery;
                held.drop(GONE);
                release();
                r = await pending;
            } finally { db.all = realAll; console.warn = warn; }
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.json.names_read, !fails, 'the lookup reads as it went');
            assert.deepStrictEqual(r.json.streams.map((s) => s.stream_id), [sid],
                `a stream dropped while the names were read is not on the page (lookup ${fails ? 'failed' : 'answered'})`);
            assert.deepStrictEqual(r.json.streams[0].stats, held.stats(sid));
        }

        // ── The name lookup fails: the page says so, and the numbers are still there ──
        db.all = async (sql, ...a) => { if (/FROM streams s JOIN users u/.test(sql)) throw new Error('the database is down'); return realAll(sql, ...a); };
        const warn = console.warn; console.warn = () => {};
        try { r = await get(ADMIN); } finally { db.all = realAll; console.warn = warn; }
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json.names_read, false, 'a failed lookup is not read as "no name"');
        assert.deepStrictEqual(r.json.streams, [{ stream_id: sid, username: null, is_live: null, stats: want[sid] }]);

        // ── The stream is written and dropped: it leaves the page ──
        held.drop(sid);
        r = await get(ADMIN);
        assert.deepStrictEqual(r.json.streams, []);
        console.log('admin-live-pieces: ok');
    } finally {
        if (before === undefined) delete process.env.LIVE_ASR_CUT; else process.env.LIVE_ASR_CUT = before;
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
