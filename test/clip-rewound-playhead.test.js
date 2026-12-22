/**
 * A rewound viewer's Clip button clips the stretch up to where they are watching, not the live edge (plan 48, MEDIA-04).
 *
 * The player's Clip button sent { live: true, duration } and the server always cut the last seconds of the active
 * recording: a viewer watching minute 6 of a stream at minute 16 got minute 16. With LIVE_DVR_PLAYHEAD_CLIPS=1 the
 * button's playhead (stream seconds) is the clip's end:
 *   - inside one part, that part's clip in its own time (an earlier part too, not the one recording now);
 *   - across a reconnect, the stream's joined Media recording in recording time (recording_time), so the clip crosses
 *     the join and keeps the recording's scope (its first part's VOD, the stream's clip visibility, its access check);
 *   - a join Media has not prepared yet answers 409 pending: true, never a shorter or a live clip;
 *   - with the switch off, nothing changes: the live edge, as before.
 * The real router runs on the test database, Media and the recorder stubbed in-process, sign-in by `x-test-user`.
 *
 *   node test/clip-rewound-playhead.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  \u2713', name); }
    catch (e) { failures++; quiet('  \u2717', name, '\n     ', e.message); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();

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
    await addUser(3, 'alice', 'streamer');
    for (let i = 0; i < 12; i++) await addUser(20 + i, `viewer${i}`, 'user');   // one per clip: the per-person cooldown
    let viewer = 20;
    const nextViewer = () => viewer++;
    await db.ensureChannel(3);
    const chan = await db.getChannelByUserId(3);
    const streamId = Number((await db.createStream({ user_id: 3, channel_id: chan.id, title: 'Rewind', protocol: 'webrtc' })).lastInsertRowid);
    // Live for 1000 s. Part 1 (VOD 7001) recorded 0–600, the broadcaster dropped, part 2 (VOD 7002) records from 610.
    const startedMs = Math.floor(Date.now() / 1000) * 1000 - 1000 * 1000;   // whole seconds: the stored start has no ms
    const stamp = new Date(startedMs).toISOString().replace('T', ' ').slice(0, 19);
    await db.run('UPDATE streams SET is_live = 1, started_at = ? WHERE id = ?', [stamp, streamId]);
    await db.run(`INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id, detail) VALUES (?, 'part', 0, 600, 7001, '{"part":1}')`, [streamId]);
    await db.run(`INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id, detail) VALUES (?, 'part', 610, NULL, 7002, '{"part":2}')`, [streamId]);

    const recorder = require('../server/streaming/recorder');
    recorder.getActiveRecording = (id) => (Number(id) === streamId ? { vodId: 7002, part: 2, mediaStartedAt: startedMs + 610 * 1000, startedAt: startedMs + 610 * 1000 } : null);
    recorder.isActivelyRecording = () => true;
    recorder.reconcileLiveRecordings = () => {};

    const media = require('../server/media-client');
    const VODS = {
        7001: { id: 7001, user_id: 3, stream_id: streamId, title: 'Rewind', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 600 },
        7002: { id: 7002, user_id: 3, stream_id: streamId, title: 'Rewind', visibility: 'public', is_public: 1, status: 'recording', is_recording: 1 },
    };
    const RECORDING = {
        id: 'med_01J0000000000000000000000A', key: `stream:${streamId}`, state: 'open', vod_id: 7001, duration_ms: 990000,
        parts: [
            { vod_id: 7001, start_ms: 0, duration_ms: 600000, gap_before_ms: 0, stream_offset_ms: 0 },
            { vod_id: 7002, start_ms: 600000, duration_ms: 390000, gap_before_ms: 10000, stream_offset_ms: 610000 },
        ],
    };
    const missing = (what) => new media.MediaApiError(`${what} not found`, 404, { error: `${what} not found` });
    let joined = true;
    let notReady = false;
    let made = [];
    media.getVod = async (id) => { const v = VODS[Number(id)]; if (!v) throw missing('VOD'); return { ...v }; };
    media.getRecording = async (key) => { if (!joined || key !== RECORDING.key) throw missing('Recording'); return JSON.parse(JSON.stringify(RECORDING)); };
    media.createClip = async (body) => {
        made.push(body);
        if (notReady && body.recording_time) {
            throw new media.MediaApiError('not ready', 409, { error: 'This recording is still being prepared; a clip across its parts works in a few minutes.', code: 'media.recording.not_ready' });
        }
        return { id: 900 + made.length, status: 'ready' };
    };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/vods', require('../server/media-proxy/vods'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));

    let ipSeq = 0;
    function call(method, p, user, body) {
        return new Promise((resolve, reject) => {
            const data = body ? JSON.stringify(body) : null;
            const headers = { 'content-type': 'application/json', 'cf-connecting-ip': `10.9.0.${++ipSeq}` };
            if (user) headers['x-test-user'] = String(user);
            const req = http.request({ port: server.address().port, path: p, method, headers }, (res) => {
                let text = '';
                res.on('data', (c) => { text += c; });
                res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json, text }); });
            });
            req.on('error', reject);
            if (data) req.write(data);
            req.end();
        });
    }
    const clip = async (playhead, extra = {}) => {
        made = [];
        return call('POST', '/api/vods/clips', nextViewer(), { stream_id: streamId, live: true, duration: 30, title: 'Clip from stream', ...(playhead != null ? { playhead } : {}), ...extra });
    };
    const near = (a, b, what) => assert.ok(Math.abs(Number(a) - b) <= 0.2, `${what}: expected ${b}, got ${a}`);

    process.env.LIVE_DVR_PLAYHEAD_CLIPS = '1';

    await check('rewound into an earlier part: that part\u2019s clip up to the playhead, not the live edge', async () => {
        const r = await clip(400);
        assert.strictEqual(r.status, 201, `→ ${r.status} ${r.text}`);
        assert.strictEqual(made.length, 1);
        assert.strictEqual(Number(made[0].vod_id), 7001, `must cut part 1, got VOD ${made[0].vod_id}`);
        near(made[0].start_s, 370, 'start'); near(made[0].end_s, 400, 'end');
        assert.ok(!made[0].recording_time, 'a window inside one part is that part\u2019s own time');
    });

    await check('rewound inside the recording part: its own seconds', async () => {
        const r = await clip(700);
        assert.strictEqual(r.status, 201, `→ ${r.status} ${r.text}`);
        assert.strictEqual(Number(made[0].vod_id), 7002);
        near(made[0].start_s, 60, 'start'); near(made[0].end_s, 90, 'end');
    });

    await check('across the reconnect: one clip on the joined recording, in recording time', async () => {
        const r = await clip(620);
        assert.strictEqual(r.status, 201, `→ ${r.status} ${r.text}`);
        assert.strictEqual(made.length, 1);
        const b = made[0];
        assert.strictEqual(Number(b.vod_id), 7001, 'the recording\u2019s own VOD (its first part) keeps the clip in its scope');
        assert.strictEqual(Number(b.recording_time), 1, 'Media must place it on the recording');
        near(b.start_s, 590, 'start (stream 590 = part 1\u2019s 590)'); near(b.end_s, 610, 'end (stream 620 = recording 610)');
        assert.strictEqual(b.visibility, 'public');
        assert.strictEqual(Number(b.stream_id), streamId);
        assert.strictEqual(r.json.recording_time, true);
    });

    await check('a join Media has not prepared stays pending: no shorter or live clip instead', async () => {
        notReady = true;
        try {
            const r = await clip(620);
            assert.strictEqual(r.status, 409, `→ ${r.status} ${r.text}`);
            assert.strictEqual(r.json.pending, true);
            assert.strictEqual(r.json.code, 'media.recording.not_ready');
            assert.ok(!r.json.no_recording, 'the player must not fall back to its live-edge buffer');
            assert.strictEqual(made.length, 1, 'one attempt, nothing cut in its place');
        } finally { notReady = false; }
    });

    await check('no joined recording yet: the part holding the playhead, its recorded seconds only', async () => {
        joined = false;
        try {
            const r = await clip(620);
            assert.strictEqual(r.status, 201, `→ ${r.status} ${r.text}`);
            assert.strictEqual(Number(made[0].vod_id), 7002);
            near(made[0].start_s, 0, 'start'); near(made[0].end_s, 10, 'end');
            assert.ok(!made[0].recording_time);
        } finally { joined = true; }
    });

    await check('a playhead in the gap between parts: what part 1 recorded last', async () => {
        const r = await clip(605);
        assert.strictEqual(r.status, 201, `→ ${r.status} ${r.text}`);
        assert.strictEqual(Number(made[0].vod_id), 7001);
        near(made[0].end_s, 600, 'end');
    });

    await check('a playhead past the live edge is held to flushed footage', async () => {
        const r = await clip(5000);
        assert.strictEqual(r.status, 201, `→ ${r.status} ${r.text}`);
        assert.strictEqual(Number(made[0].vod_id), 7002);
        assert.ok(Number(made[0].end_s) <= (Date.now() - startedMs) / 1000 - 610 - 1.4, `end ${made[0].end_s} must stay behind the live edge`);
    });

    await check('a private recording: a stranger gets the missing answer, nothing is cut', async () => {
        VODS[7001].visibility = 'private'; VODS[7001].is_public = 0;
        try {
            const r = await clip(400);
            assert.strictEqual(r.status, 404, `→ ${r.status} ${r.text}`);
            assert.strictEqual(made.length, 0);
        } finally { VODS[7001].visibility = 'public'; VODS[7001].is_public = 1; }
    });

    await check('switch off: the playhead is ignored and the live edge is clipped, as before', async () => {
        delete process.env.LIVE_DVR_PLAYHEAD_CLIPS;
        const r = await clip(400);
        assert.strictEqual(r.status, 201, `→ ${r.status} ${r.text}`);
        assert.strictEqual(Number(made[0].vod_id), 7002, 'the active recording');
        assert.ok(Number(made[0].end_s) > 380, `the live edge, got ${made[0].end_s}`);
    });

    server.close();

    // ── The player: the Clip button sends where a rewound viewer is watching, and nothing while live ──
    const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/stream-player.js'), 'utf8');
    await check('the player sends the rewound playhead in stream seconds, and none while live', async () => {
        const fn = src.match(/function _clipPlayhead\(\) \{[\s\S]*?\n\}/);
        assert.ok(fn, '_clipPlayhead must exist');
        const video = { currentTime: 42.34 };
        const earlier = { vodId: 7001, at: 0, end: 600 };
        const ctx = {
            Number, Math,
            dvrState: { active: true, isLive: false, playingPart: earlier },
            document: { getElementById: (id) => (id === 'video-element' ? video : null) },
            _dvrModel: () => ({ at: (part, local) => (part === earlier ? 0 : 610) + local }),
        };
        vm.createContext(ctx);
        vm.runInContext(`${fn[0]}; this.out = _clipPlayhead();`, ctx);
        assert.strictEqual(ctx.out, 42.3, 'an earlier part\u2019s own time is its stream time');
        ctx.dvrState.playingPart = null;
        vm.runInContext('this.out = _clipPlayhead();', ctx);
        assert.strictEqual(ctx.out, 652.3, 'the recording part starts at 610');
        ctx.dvrState.isLive = true;
        vm.runInContext('this.out = _clipPlayhead();', ctx);
        assert.strictEqual(ctx.out, null, 'live: no playhead, the live edge');
        const attempt = src.match(/async function _serverLiveClipAttempt[\s\S]*?\n\}/);
        assert.ok(attempt && /_clipPlayhead\(\)/.test(attempt[0]) && /\{ playhead \}/.test(attempt[0]), 'the request must carry the playhead');
        assert.ok(/data\.pending/.test(attempt[0]), 'a pending join must be told, not retried as a live clip');
    });

    quiet(failures ? `\n${failures} check(s) failed\n` : '\nall checks passed\n');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet('test error:', e && e.stack || e); process.exit(1); });
