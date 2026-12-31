/**
 * A media request leaves the server without its file path and without raw yt-dlp output.
 *
 * The queue state (GET /api/media/channel/:username) already dropped file_path and last_error, but
 * the manager routes answered with the raw media_requests row: a channel mod pressing Refund got
 * the server's cache path and yt-dlp's error text (hosts, ports, HTTP errors) in the JSON, and so
 * did /fail, /start, /advance, /queue/:id/play|skip|move and DELETE /queue/:id. The "now playing"
 * chat frame, sent to every viewer, carried the raw row too.
 *
 * The real /api/media routes run on the test database; sign-in is an `x-test-user` header and the
 * one moderator check is stubbed. Every answer and the now-playing frame must have no file_path,
 * no last_error and say `failed: true` for a request with an error.
 *
 *   ov test test/media-request-public-answers.test.js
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
const permissions = require('../server/auth/permissions');

const SERVER_PATH = '/var/lib/openvibe/media-cache/req-secret-7f3a.mp4';
const RAW_ERROR = 'ERROR: [generic] Unable to download webpage: HTTP Error 403: Forbidden (caused by <urlopen 10.0.0.7:8080>)';

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', e.message); }
}

/** No file path and no raw error anywhere in what was sent. */
function assertPublic(label, value) {
    const text = JSON.stringify(value);
    assert.ok(!text.includes(SERVER_PATH), `${label}: carries the server file path`);
    assert.ok(!text.includes('HTTP Error 403') && !text.includes('10.0.0.7'), `${label}: carries the raw yt-dlp error`);
    assert.ok(!text.includes('"file_path"'), `${label}: has a file_path key`);
    assert.ok(!text.includes('"last_error"'), `${label}: has a last_error key`);
}

(async () => {
    assert.ok(globalThis.__ovLiveTestDb, 'use the isolated Live test database (ov test test/media-request-public-answers.test.js)');
    await db.initDb();
    const raw = db.getDb();
    auth.requireAuth = (req, res, next) => {
        const id = Number(req.headers['x-test-user'] || 0);
        db.getUserById(id).then((u) => { if (!u) return res.status(401).json({ error: 'Authentication required' }); req.user = u; next(); }).catch(next);
    };
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES
        (2, 'viewer', 'viewer', 'viewer@x', 'x', 'user'), (3, 'streamer', 'streamer', 'streamer@x', 'x', 'streamer'),
        (4, 'mod', 'mod', 'mod@x', 'x', 'user')`).run();
    const channel = await db.ensureChannel(3);
    const channelId = Number(channel?.id || (await db.getChannelByUserId(3)).id);
    // User 4 moderates streamer 3's channel (Chat owns the moderator list; its client is not under test).
    permissions.canModerateChannel = async (user, id) => Number(user?.id) === 4 && Number(id) === channelId;

    const mq = require('../server/media/media-queue');
    const frames = [];
    mq.broadcast = async (_streamerId, payload) => { frames.push(payload); };
    mq.extractStreamUrlForRequest = async () => {};

    let n = 0;
    // A request paid in channel points whose download failed: the row holds a cache path and yt-dlp's text.
    const request = async ({ status = 'pending' } = {}) => {
        n++;
        const id = Number((await db.createMediaRequest({ streamer_id: 3, user_id: 2, username: 'viewer', input: `clip ${n}`,
            canonical_url: `https://media.example/${n}.mp4`, provider: 'video', title: `clip ${n}`, cost: 10, queue_position: n,
            currency: 'points', status })).lastInsertRowid);
        await db.updateMediaRequest(id, { file_path: SERVER_PATH, last_error: RAW_ERROR });
        return id;
    };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/media', require('../server/media/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const call = (p, { method = 'POST', body } = {}) => new Promise((resolve, reject) => {
        const payload = body ? JSON.stringify(body) : '';
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: `/api/media${p}`, method,
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-test-user': '4' } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => {
                let data = {};
                try { data = JSON.parse(text); } catch { /* not json */ }
                if (res.statusCode >= 400) reject(new Error(`${method} ${p}: ${res.statusCode} ${data.error || text}`));
                else resolve(data);
            });
        });
        req.on('error', reject);
        req.end(payload);
    });

    try {
        await check('a mod refunds a request: the refund answer has no file path and no raw error', async () => {
            const id = await request();
            const r = await call(`/queue/${id}/refund`);
            assert.strictEqual(r.refunded, 10);
            assert.strictEqual(Number(r.request.refunded), 1);
            assert.strictEqual(r.request.failed, true);
            assertPublic('refund', r);
            // The row itself is unchanged: the player still needs its file, the managers' stream-url still has the reason.
            assert.strictEqual((await db.getMediaRequestById(id)).file_path, SERVER_PATH);
        });

        await check('a failure report answers with the public shape', async () => {
            const id = await request();
            const r = await call(`/queue/${id}/fail`, { body: { error: 'Playback failed' } });
            assert.strictEqual(r.request.status, 'failed');
            assert.strictEqual(r.request.failed, true);
            assertPublic('fail', r);
        });

        await check('move, skip and remove answer with the public shape', async () => {
            const a = await request();
            await request();
            assertPublic('move', await call(`/queue/${a}/move?streamer=3`, { body: { direction: 'down' } }));
            assertPublic('skip', await call(`/queue/${a}/skip?streamer=3`));
            const c = await request();
            assertPublic('remove', await call(`/queue/${c}?streamer=3`, { method: 'DELETE' }));
        });

        await check('start, play and advance answer with the public shape, and so does the now-playing frame', async () => {
            frames.length = 0;
            const started = await call('/start?streamer=3');
            assert.ok(started.request && started.request.status === 'playing', 'something started');
            assertPublic('start', started);
            const next = await request();
            const advanced = await call('/advance?streamer=3', { body: { status: 'skipped' } });
            assert.ok(advanced.ended, 'the one playing ended');
            assertPublic('advance', advanced);
            // /play needs nothing playing: take off the one /advance started.
            const active = await db.getActiveMediaRequestByStreamer(3);
            if (active) await call(`/queue/${active.id}/skip?streamer=3`);
            const later = await request();
            const played = await call(`/queue/${later}/play?streamer=3`);
            assert.strictEqual(played.request.id, later);
            assertPublic('play', played);
            await new Promise((resolve) => setImmediate(resolve));
            const nowPlaying = frames.filter((f) => f.type === 'media_now_playing');
            assert.ok(nowPlaying.length >= 2, 'now-playing frames were sent');
            for (const f of nowPlaying) {
                assert.strictEqual(f.request.failed, true);
                assertPublic('media_now_playing', f);
            }
            void next;
        });
    } finally {
        server.close();
    }
    if (failures) { quiet(`media-request-public-answers: ${failures} failed`); process.exit(1); }
    quiet('media-request-public-answers: ok');
    process.exit(0);
})().catch((err) => {
    quiet(err);
    process.exit(1);
});
