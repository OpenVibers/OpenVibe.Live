/**
 * Two /media/start calls arriving together start only one request.
 *
 * The real /api/media routes run on the test database. Calls are sent at the same moment:
 *  - two (and five) /media/start: one request plays, every answer names it, "now playing" goes out once,
 *    and the rest of the queue stays pending in order 1, 2, …
 *  - /media/start beside /media/advance, and beside /queue/:id/play: never two playing at once.
 *  - a request removed just before the start is passed over for the one after it.
 *
 *   ov test test/media-start-once.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.LIVE_DRILL = '1';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');

(async () => {
    assert.ok(globalThis.__ovLiveTestDb, 'use the isolated Live test database (ov test test/media-start-once.test.js)');
    await db.initDb();
    const raw = db.getDb();
    // A database across a network answers each media_requests statement a few ms later (the embedded PGlite answers at
    // once, which hides two calls overlapping). Every statement compiled from here on goes through this.
    const prepare = raw.prepare.bind(raw);
    const later = () => new Promise((resolve) => setTimeout(resolve, 2 + Math.floor(Math.random() * 4)));
    raw.prepare = (sql) => {
        const st = prepare(sql);
        if (!/media_requests/.test(sql)) return st;
        const slow = Object.create(st);
        for (const m of ['run', 'get', 'all']) slow[m] = async (...args) => { await later(); return st[m](...args); };
        return slow;
    };
    auth.requireAuth = (req, res, next) => {
        const id = Number(req.headers['x-test-user'] || 0);
        db.getUserById(id).then((u) => { if (!u) return res.status(401).json({ error: 'Authentication required' }); req.user = u; next(); }).catch(next);
    };
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES
        (2, 'viewer', 'viewer', 'viewer@x', 'x', 'user'), (3, 'streamer', 'streamer', 'streamer@x', 'x', 'streamer')`).run();
    await db.ensureChannel(3);

    const mq = require('../server/media/media-queue');
    const nowPlaying = [];
    mq.broadcastQueueUpdate = () => {};
    mq.broadcastNowPlaying = (_streamer, request) => { nowPlaying.push(request.id); };
    mq.extractStreamUrlForRequest = async () => {};

    let n = 0;
    const queue = async (count) => {
        const ids = [];
        for (let i = 0; i < count; i++) {
            n++;
            ids.push(Number((await db.createMediaRequest({ streamer_id: 3, user_id: 2, username: 'viewer', input: `clip ${n}`,
                canonical_url: `https://media.example/${n}.mp4`, provider: 'video', title: `clip ${n}`, cost: 0, currency: 'free',
                queue_position: i + 1, status: 'pending' })).lastInsertRowid));
        }
        return ids;
    };
    const reset = async () => {
        await raw.prepare("UPDATE media_requests SET status = 'removed', ended_at = ov_now() WHERE streamer_id = 3 AND status IN ('pending', 'playing')").run();
        nowPlaying.length = 0;
    };
    const rows = (status) => db.all('SELECT id, queue_position FROM media_requests WHERE streamer_id = 3 AND status = ? ORDER BY queue_position, id', [status]);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/media', require('../server/media/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const call = (p, body = {}) => new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: `/api/media${p}`, method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-test-user': '3' } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => {
                let data = {};
                try { data = JSON.parse(text); } catch { /* not json */ }
                if (res.statusCode >= 400) reject(new Error(`${p}: ${res.statusCode} ${data.error || text}`));
                else resolve(data);
            });
        });
        req.on('error', reject);
        req.end(payload);
    });
    const together = (count, p) => Promise.all(Array.from({ length: count }, () => call(p)));

    let failures = 0;
    const check = async (name, fn) => {
        try { await reset(); await fn(); quiet('  ✓', name); } catch (e) { failures++; quiet('  ✗', name, '\n     ', e && e.stack ? e.stack.split('\n').slice(0, 8).join('\n      ') : e); }
    };

    try {
        await check('two /media/start at once start one request', async () => {
            const [first, second, third] = await queue(3);
            const answers = await together(2, '/start');
            assert.deepStrictEqual((await rows('playing')).map((r) => Number(r.id)), [first], 'only the first in the queue plays');
            assert.deepStrictEqual(answers.map((a) => Number(a.request && a.request.id)), [first, first], 'both answers name the one playing');
            assert.deepStrictEqual(nowPlaying.map(Number), [first], '"now playing" goes out once');
            assert.deepStrictEqual((await rows('pending')).map((r) => [Number(r.id), Number(r.queue_position)]), [[second, 1], [third, 2]]);
        });

        await check('five /media/start at once, three times over, still one request each time', async () => {
            const ids = await queue(4);
            for (let round = 0; round < 3; round++) {
                await together(5, '/start');
                const playing = (await rows('playing')).map((r) => Number(r.id));
                assert.deepStrictEqual(playing, [ids[round]], `round ${round + 1}: one playing`);
                await raw.prepare("UPDATE media_requests SET status = 'played', ended_at = ov_now() WHERE id = ?").run(ids[round]);
            }
            assert.deepStrictEqual(nowPlaying.map(Number), ids.slice(0, 3), 'one "now playing" a round');
        });

        await check('/media/start beside /media/advance leaves one playing', async () => {
            const [first, second] = await queue(3);
            await call('/start');
            nowPlaying.length = 0;
            await Promise.all([call('/advance', { status: 'skipped' }), call('/start'), call('/start')]);
            assert.deepStrictEqual((await rows('playing')).map((r) => Number(r.id)), [second]);
            assert.strictEqual((await db.getMediaRequestById(first)).status, 'skipped');
            assert.deepStrictEqual(nowPlaying.map(Number), [second]);
        });

        await check('/media/start beside /queue/:id/play leaves one playing', async () => {
            const [, , third] = await queue(3);
            const results = await Promise.allSettled([call(`/queue/${third}/play`), call('/start')]);
            const playing = await rows('playing');
            assert.strictEqual(playing.length, 1, `one playing (${results.map((r) => r.status).join(', ')})`);
            assert.strictEqual(nowPlaying.length, 1);
        });

        await check('a request removed just before the start is passed over', async () => {
            const [first, second] = await queue(2);
            await call(`/queue/${first}/skip`);
            const answers = await together(2, '/start');
            assert.deepStrictEqual((await rows('playing')).map((r) => Number(r.id)), [second]);
            assert.deepStrictEqual(answers.map((a) => Number(a.request.id)), [second, second]);
            assert.strictEqual((await db.getMediaRequestById(first)).status, 'removed');
        });

        await check('an empty queue starts nothing', async () => {
            const answers = await together(2, '/start');
            assert.deepStrictEqual(answers.map((a) => a.request), [null, null]);
            assert.strictEqual(nowPlaying.length, 0);
        });
    } finally {
        server.close();
    }
    if (failures) { quiet(`media-start-once: ${failures} failed`); process.exit(1); }
    quiet('media-start-once: all passed');
    process.exit(0);
})().catch((err) => {
    quiet(err);
    process.exit(1);
});
