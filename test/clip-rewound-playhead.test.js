/**
 * A rewound viewer's Clip button clips the stretch up to where they are watching, not the live edge (plan 48, MEDIA-04).
 *
 * The player's Clip button sent { live: true, duration } and the server always cut the last seconds of the active
 * recording: a viewer watching minute 6 of a stream at minute 16 got minute 16. With LIVE_DVR_PLAYHEAD_CLIPS=1 the
 * button's playhead (stream seconds) is the clip's end:
 *   - inside one part, that part's clip in its own time (an earlier part too, not the one recording now);
 *   - across a reconnect, the stream's joined Media recording in recording time (recording_time), so the clip crosses
 *     the join and keeps the recording's scope (its first part's VOD, the stream's clip visibility, its access check);
 *   - a join Media has not prepared yet is Media's to wait for: its processing clip with `pending: true` is passed on
 *     as 202 { clip, job_id, pending } (main's rule for every clip way, sendMadeClip), and the player follows that job;
 *     Media refusing (409) stays an error; never a shorter or a live clip in its place;
 *   - a closed agent stream is clipped by its owner only, asked again right before Media is (agentClipRefused);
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
    await addUser(4, 'mod', 'global_mod');   // staff: may see a private part
    for (let i = 0; i < 40; i++) await addUser(20 + i, `viewer${i}`, 'user');   // one per clip: the per-person cooldown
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
    let pendingJoin = false;
    let made = [];
    media.getVod = async (id) => { const v = VODS[Number(id)]; if (!v) throw missing('VOD'); return { ...v }; };
    media.getRecording = async (key) => { if (!joined || key !== RECORDING.key) throw missing('Recording'); return JSON.parse(JSON.stringify(RECORDING)); };
    media.createClip = async (body) => {
        made.push(body);
        if (notReady && body.recording_time) {
            throw new media.MediaApiError('not ready', 409, { error: 'This recording is still being prepared', code: 'media.recording.not_ready' });
        }
        if (pendingJoin && body.recording_time) return { id: 950, status: 'processing', pending: true, code: 'media.recording.pending', job_id: 'mjob_01REWOUNDPENDINGAAAAAAAAAA' };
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

    await check('a join Media has not prepared stays pending: 202 with its job, no shorter or live clip instead', async () => {
        pendingJoin = true;
        try {
            const r = await clip(620);
            assert.strictEqual(r.status, 202, `→ ${r.status} ${r.text}`);
            assert.deepStrictEqual([r.json.job_id, r.json.pending, r.json.clip.id, r.json.recording_time, Number(r.json.vod_id)],
                ['mjob_01REWOUNDPENDINGAAAAAAAAAA', true, 950, true, 7001], r.text);
            assert.strictEqual(made.length, 1, 'one attempt, nothing cut in its place');
        } finally { pendingJoin = false; }
    });

    await check('pending-is-202-refusal-is-error: Media refusing a join (409) is an error, never pending', async () => {
        notReady = true;
        try {
            const r = await clip(620);
            assert.strictEqual(r.status, 409, `→ ${r.status} ${r.text}`);
            assert.strictEqual(r.json.code, 'media.recording.not_ready');
            assert.ok(!r.json.pending && !r.json.clip && !r.json.job_id, `a refusal is not a clip to wait for: ${r.text}`);
            assert.ok(!r.json.no_recording, 'the player must not fall back to its live-edge buffer');
            assert.strictEqual(made.length, 1, 'one attempt, nothing cut in its place');
        } finally { notReady = false; }
    });

    // main's owner-only rule for a private or unlisted agent stream: every clip way asks it again right before Media
    // is asked (agentClipRefused). The rewound way did not, so a guest whose stream closed meanwhile still got a clip.
    await check('agent-owner-only-rewound: a closed agent stream refuses the rewound clip right before Media, over every VOD it covers', async () => {
        const agents = require('../server/agent-streams/service');
        const clipClosedFor = agents.clipClosedFor;
        const asked = [];
        agents.clipClosedFor = async (user, ids) => { asked.push(ids); return true; };
        try {
            let r = await clip(620);
            assert.strictEqual(r.status, 404, `rewound across the join → ${r.status} ${r.text}`);
            assert.strictEqual(made.length, 0, 'nothing cut');
            assert.ok(asked.length === 1, 'asked once');
            const vids = asked[0].vodIds.map(Number);
            assert.ok(vids.includes(7001) && vids.includes(7002), `every VOD the recording clip covers: ${JSON.stringify(asked[0])}`);
            assert.ok(asked[0].streamIds.map(Number).includes(streamId));
            asked.length = 0; made = [];
            r = await call('POST', '/api/vods/clips', nextViewer(), { vod_id: 7001, recording_time: 1, start_time: 590, end_time: 615 });
            assert.strictEqual(r.status, 404, `VOD clip in recording time → ${r.status} ${r.text}`);
            assert.strictEqual(made.length, 0, 'nothing cut');
            const vv = asked[0].vodIds.map(Number);
            assert.ok(vv.includes(7001) && vv.includes(7002), `the recording's parts too: ${JSON.stringify(asked[0])}`);
        } finally { agents.clipClosedFor = clipClosedFor; }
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

    // At, and just after, part 2's start (stream 610): part 2 recorded under a second of the window, part 1 the rest.
    // The valid stretch stays: one recording-time clip on the joined recording, else part 1's last seconds.
    await check('joined-at-and-just-after-boundary: the window ending at part 2\u2019s start keeps what was recorded', async () => {
        for (const [playhead, from, to] of [[610, 580, 600], [610.5, 580.5, 600.5]]) {
            const r = await clip(playhead);
            assert.strictEqual(r.status, 201, `${playhead} → ${r.status} ${r.text}`);
            assert.strictEqual(made.length, 1, `${playhead}: one clip`);
            assert.strictEqual(Number(made[0].vod_id), 7001, `${playhead}: the recording\u2019s own VOD`);
            assert.strictEqual(Number(made[0].recording_time), 1, `${playhead}: on the joined recording`);
            near(made[0].start_s, from, `${playhead} start`); near(made[0].end_s, to, `${playhead} end`);
        }
        joined = false;
        try {
            for (const playhead of [610, 610.5]) {
                const r = await clip(playhead);
                assert.strictEqual(r.status, 201, `${playhead} without a join → ${r.status} ${r.text}`);
                assert.strictEqual(Number(made[0].vod_id), 7001, `${playhead} without a join: part 1 recorded it`);
                assert.ok(!made[0].recording_time);
                near(made[0].end_s, 600, `${playhead} without a join: end`);
                assert.ok(Number(made[0].end_s) - Number(made[0].start_s) >= 1, 'a real stretch');
            }
        } finally { joined = true; }
    });

    await check('known-replaced-and-unknown-playhead (server): a rewound player that cannot tell where gets no live-edge clip', async () => {
        const r = await clip('unknown');
        assert.strictEqual(r.status, 409, `→ ${r.status} ${r.text}`);
        assert.strictEqual(r.json.playhead_unknown, true);
        assert.ok(!r.json.no_recording, 'the player must not fall back to its live-edge buffer');
        assert.strictEqual(made.length, 0, 'nothing cut');
    });

    // The joined recording carries a window only for a caller who may see every part it covers: part 2 private, a
    // stranger clipping across the join got one recording-time clip over part 2's seconds (201), though a clip inside
    // part 2 alone is 404. Media takes a recording clip's visibility as sent, so it is the most hidden covered part's.
    await check('hidden-part-across-join: no recording clip over a part the caller cannot see, nor more visible than it', async () => {
        VODS[7002].visibility = 'private'; VODS[7002].is_public = 0;
        try {
            const r = await clip(620);
            assert.strictEqual(r.status, 404, `a stranger across a private part 2 → ${r.status} ${r.text} (made ${JSON.stringify(made)})`);
            assert.strictEqual(made.length, 0, 'nothing cut');
            made = [];
            const own = await call('POST', '/api/vods/clips', 3, { stream_id: streamId, live: true, duration: 30, playhead: 620 });
            assert.strictEqual(own.status, 201, `the streamer → ${own.status} ${own.text}`);
            assert.strictEqual(Number(made[0].recording_time), 1, 'the streamer may clip across the join');
            assert.strictEqual(made[0].visibility, 'private', 'never more visible than its private part');
        } finally { VODS[7002].visibility = 'public'; VODS[7002].is_public = 1; }
        VODS[7002].visibility = 'unlisted';
        try {
            const r = await clip(620);
            assert.strictEqual(r.status, 201, `across an unlisted part 2 → ${r.status} ${r.text}`);
            assert.strictEqual(Number(made[0].recording_time), 1);
            assert.strictEqual(made[0].visibility, 'unlisted', `an unlisted part's seconds stay unlisted, got ${made[0].visibility}`);
        } finally { VODS[7002].visibility = 'public'; }
        VODS[7001].visibility = 'private'; VODS[7001].is_public = 0;
        try {
            const r = await clip(620);
            assert.strictEqual(r.status, 201, `part 1 private, part 2 public → ${r.status} ${r.text}`);
            assert.strictEqual(Number(made[0].vod_id), 7002, 'what the stranger may see: part 2\u2019s own seconds');
            assert.ok(!made[0].recording_time, 'not the recording over the private part 1');
            near(made[0].start_s, 0, 'start'); near(made[0].end_s, 10, 'end');
        } finally { VODS[7001].visibility = 'public'; VODS[7001].is_public = 1; }
    });

    // The same decision on the VOD clip route: { vod_id, recording_time: 1 } puts a clip on the joined recording too, and
    // Media takes its visibility as sent. Only the recording's own VOD was checked: with part 2 private, a stranger got a
    // public clip over part 2's seconds (201), and an unlisted part 2 came out public.
    await check('recording-time-twin: a VOD clip in recording time keeps the same scope as the rewound one', async () => {
        const vodClip = async (user, start, end) => { made = []; return call('POST', '/api/vods/clips', user, { vod_id: 7001, recording_time: 1, start_time: start, end_time: end }); };
        VODS[7002].visibility = 'private'; VODS[7002].is_public = 0;
        try {
            const r = await vodClip(nextViewer(), 590, 615);
            assert.strictEqual(r.status, 404, `a stranger across a private part 2 → ${r.status} ${r.text} (made ${JSON.stringify(made)})`);
            assert.strictEqual(made.length, 0, 'nothing cut');
            const inside = await vodClip(nextViewer(), 100, 130);
            assert.strictEqual(inside.status, 201, `inside part 1 only → ${inside.status} ${inside.text}`);
            assert.strictEqual(made[0].visibility, 'public', 'part 1 alone is public');
            const own = await vodClip(4, 590, 615);
            assert.strictEqual(own.status, 201, `staff, who may see part 2 → ${own.status} ${own.text}`);
            assert.strictEqual(made[0].visibility, 'private', 'never more visible than its private part');
        } finally { VODS[7002].visibility = 'public'; VODS[7002].is_public = 1; }
        VODS[7002].visibility = 'unlisted';
        try {
            const r = await vodClip(nextViewer(), 590, 615);
            assert.strictEqual(r.status, 201, `across an unlisted part 2 → ${r.status} ${r.text}`);
            assert.strictEqual(made[0].visibility, 'unlisted', `an unlisted part's seconds stay unlisted, got ${made[0].visibility}`);
        } finally { VODS[7002].visibility = 'public'; }
    });

    // Media failing to answer is not "no joined recording" nor "a hidden part": a recording read that answered 503 cut
    // part 2's 10 s alone (201), as if the stream had no join; so did a part lookup that failed while checking the scope.
    await check('media-failure-not-none: a failed recording or part read cuts nothing in its place', async () => {
        const getRecording = media.getRecording;
        const getVod = media.getVod;
        const down = () => new media.MediaApiError('Media unavailable', 503, { error: 'Media unavailable' });
        try {
            media.getRecording = async () => { throw down(); };
            let r = await clip(620);
            assert.strictEqual(r.status, 503, `rewound, recording read 503 → ${r.status} ${r.text} (made ${JSON.stringify(made)})`);
            assert.strictEqual(made.length, 0, 'nothing cut');
            made = [];
            r = await call('POST', '/api/vods/clips', nextViewer(), { vod_id: 7001, recording_time: 1, start_time: 590, end_time: 615 });
            assert.strictEqual(r.status, 503, `VOD clip in recording time, recording read 503 → ${r.status} ${r.text}`);
            assert.strictEqual(made.length, 0, 'nothing cut');
            media.getRecording = getRecording;
            let first = true;
            media.getVod = async (id) => { if (Number(id) === 7001 && first) { first = false; throw down(); } return getVod(id); };
            r = await clip(620);
            assert.strictEqual(r.status, 503, `rewound, a part read 503 → ${r.status} ${r.text} (made ${JSON.stringify(made)})`);
            assert.strictEqual(made.length, 0, 'nothing cut');
        } finally { media.getRecording = getRecording; media.getVod = getVod; }
    });

    await check('switch off: the playhead is ignored and the live edge is clipped, as before', async () => {
        delete process.env.LIVE_DVR_PLAYHEAD_CLIPS;
        const r = await clip(400);
        assert.strictEqual(r.status, 201, `→ ${r.status} ${r.text}`);
        assert.strictEqual(Number(made[0].vod_id), 7002, 'the active recording');
        assert.ok(Number(made[0].end_s) > 380, `the live edge, got ${made[0].end_s}`);
        const u = await clip('unknown');
        assert.strictEqual(u.status, 201, `an unknown playhead with the switch off → ${u.status} ${u.text}`);
        assert.strictEqual(Number(made[0].vod_id), 7002, 'the live edge, as before');
    });

    server.close();

    // ── The player: the Clip button sends where a rewound viewer is watching, and nothing while live ──
    const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/stream-player.js'), 'utf8');
    await check('the player sends the rewound playhead in stream seconds, and none while live', async () => {
        const fn = src.match(/function _clipPlayhead\(\) \{[\s\S]*?\n\}/);
        assert.ok(fn, '_clipPlayhead must exist');
        const OVDvrTime = require('../public/js/dvr-time.js');
        const video = { currentTime: 42.34 };
        const earlier = { vodId: 7001, at: 0, end: 600, playable: true };
        const dvrState = { active: true, isLive: false, playingPart: earlier, activeAt: 610, earlier: [earlier] };
        const ctx = {
            Number, Math, OVDvrTime, dvrState,
            document: { getElementById: (id) => (id === 'video-element' ? video : null) },
            _dvrModel: () => OVDvrTime.model({ parts: dvrState.earlier, recordingStart: dvrState.activeAt != null ? dvrState.activeAt : 0, recorded: 300, liveEdge: 1000 }),
        };
        vm.createContext(ctx);
        const run = () => { vm.runInContext('this.out = _clipPlayhead();', ctx); return ctx.out; };
        vm.runInContext(fn[0], ctx);
        assert.strictEqual(run(), 42.3, 'an earlier part\u2019s own time is its stream time');
        dvrState.playingPart = null;
        assert.strictEqual(run(), 652.3, 'the recording part starts at 610');
        dvrState.isLive = true;
        assert.strictEqual(run(), null, 'live: no playhead, the live edge');
    });

    await check('known-replaced-and-unknown-playhead (player): an unknown place is unknown, never another time', async () => {
        const fn = src.match(/function _clipPlayhead\(\) \{[\s\S]*?\n\}/);
        const OVDvrTime = require('../public/js/dvr-time.js');
        const video = { currentTime: 42.34 };
        const first = { vodId: 7001, at: 100, end: 600, playable: true };
        const dvrState = { active: true, isLive: false, playingPart: first, activeAt: 610, earlier: [first] };
        const ctx = {
            Number, Math, OVDvrTime, dvrState,
            document: { getElementById: (id) => (id === 'video-element' ? video : null) },
            _dvrModel: () => OVDvrTime.model({ parts: dvrState.earlier, recordingStart: dvrState.activeAt != null ? dvrState.activeAt : 0, recorded: 300, liveEdge: 1000 }),
        };
        vm.createContext(ctx);
        vm.runInContext(fn[0], ctx);
        const run = () => { vm.runInContext('this.out = _clipPlayhead();', ctx); return ctx.out; };
        assert.strictEqual(run(), 142.3, 'known: the part\u2019s place plus its own time');
        dvrState.earlier = [{ vodId: 7001, at: 100, end: 600, playable: true }];   // a poll rebuilt the parts
        assert.strictEqual(run(), 142.3, 'replaced: the same VOD in a new object is the same place');
        dvrState.earlier = [{ vodId: 7005, at: 300, end: 600, playable: true }];   // the playing part is no longer reported
        assert.strictEqual(run(), 'unknown', 'a part the stream no longer reports: unknown, not the recording part\u2019s time');
        dvrState.earlier = [];
        dvrState.playingPart = { vodId: null, at: 100, end: 600 };
        assert.strictEqual(run(), 'unknown', 'an earlier part with no VOD that is not among the parts: unknown');
        dvrState.playingPart = null;
        dvrState.activeAt = null;
        assert.strictEqual(run(), 'unknown', 'the recording part with no start in the history: unknown, not its own seconds');
        dvrState.activeAt = 610;
        video.currentTime = NaN;
        assert.strictEqual(run(), 'unknown', 'no playable time: unknown');
        const attempt = src.match(/async function _serverLiveClipAttempt[\s\S]*?\n\}/);
        assert.ok(attempt && /_clipPlayhead\(\)/.test(attempt[0]) && /\{ playhead \}/.test(attempt[0]), 'the request must carry the playhead');
    });

    await check('the player follows a rewound clip Media still waits for (202 pending), and opens no editor', async () => {
        const attempt = src.match(/async function _serverLiveClipAttempt[\s\S]*?\n\}/)[0];
        const playheadFn = src.match(/function _clipPlayhead\(\) \{[\s\S]*?\n\}/)[0];
        const follower = src.slice(src.indexOf('function _followClipCut('), src.indexOf('\n', src.indexOf('function _followClipCut(')));
        const log = [];
        let sent = null;
        const w = {
            streamRef: { id: streamId }, CLIP_BUFFER_SECONDS: 30, localStorage: { getItem: () => 't' }, _clipCutHandlers: {},
            dvrState: { active: true, isLive: false, playingPart: null, activeAt: 610 }, Number, Math,
            document: { getElementById: () => ({ currentTime: 10 }) },
            toast: (m, kind) => log.push(['toast', kind]), openClipTrimEditor: (id) => log.push(['editor', id]),
            fetch: async (u, o) => { sent = JSON.parse(o.body); return { ok: true, status: 202, json: async () => ({ clip: { id: 950, status: 'processing', pending: true, job_id: 'mjob_X' }, job_id: 'mjob_X', pending: true, recording_time: true }) }; },
            setTimeout, clearTimeout,
        };
        w.window = w;
        w.OVClipJobs = { follow: (id, job, h, kind, by, opts) => log.push(['follow', id, job, by, !!(opts && opts.pending)]) };
        vm.runInNewContext(`${playheadFn}\n${attempt}\n${follower}\nthis.press = _serverLiveClipAttempt;`, w);
        assert.strictEqual(await w.press(false, '25'), 'ok');
        assert.strictEqual(sent.playhead, 620, 'the rewound playhead is sent');
        assert.deepStrictEqual(log.filter((e) => e[0] !== 'toast'), [['follow', 950, 'mjob_X', '25', true]], JSON.stringify(log));
    });

    quiet(failures ? `\n${failures} check(s) failed\n` : '\nall checks passed\n');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet('test error:', e && e.stack || e); process.exit(1); });
