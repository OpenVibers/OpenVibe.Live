/**
 * A clip Media still has to make is followed until it is ready or failed (plan card 48, MEDIA-04).
 *
 * Media answers POST /clips with 202 { id, status: 'processing', job_id } for a clip it still has to cut, and with
 * `pending: true` for one over a recording whose parts are not prepared yet (it waits for them: OpenVibe.Media
 * docs/recordings.md §4). Live's POST /api/vods/clips used to answer 201 { clip } either way.
 *
 *   - The real router, on the test database, with Media stubbed in-process: a clip Media still makes is 202 with
 *     `job_id` and `pending` at the top, on every way a clip is made here (a VOD's window, the live edge, the studio's
 *     stream time); a clip made at once is 201 as before; a repeat of a pending clip is the same job and does not tell
 *     the streamer twice; Media's refusal (409) or its absence stays an error, never a made clip.
 *   - public/js/ov-clip-jobs.js, with a stand-in clock: a pending clip is still followed after 30 minutes and across a
 *     reload, polled when Media looks again (run_after), its waits are not announced as retries, and it ends on ready or
 *     failed. One stored before this change (no `pending`) is dropped after 30 minutes, as before.
 *   - The player's Clip button and the studio's: a 202 pending answer is followed as pending, and never opens the editor
 *     on a clip that is not there yet, a repeat included.
 *
 *   node test/clip-pending-job.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  \u2713', name); } catch (e) { failures++; quiet('  \u2717', name, '\n     ', e.stack || e.message); }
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
    const addUser = (id, username) => raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', 'user', '2025-01-01 00:00:00') ON CONFLICT DO NOTHING`).run(id, username, username, `${username}@x`);   // a database kept from an earlier run
    await addUser(3, 'streamer');
    for (let i = 20; i < 40; i++) await addUser(i, `viewer${i}`);   // one viewer per clip: the clip cooldown is per person
    await db.ensureChannel(3);
    const chan = await db.getChannelByUserId(3);
    const streamId = Number((await db.createStream({ user_id: 3, channel_id: chan.id, title: 'Show', protocol: 'webrtc' })).lastInsertRowid);
    await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [streamId]);

    // ── Media stand-in: a recording in parts (VOD 600 is part 1) ──
    const media = require('../server/media-client');
    media.getVod = async (id) => ({ id: Number(id), user_id: 3, stream_id: streamId, title: 'Show', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 900 });
    // The stream's joined recording: a clip in recording time is checked over every part it covers (Media failing that
    // read is an error, never "no join"), so the stand-in answers it as Media would.
    media.getRecording = async (key) => {
        if (key !== `stream:${streamId}`) throw new media.MediaApiError('Recording not found', 404, { error: 'Recording not found' });
        return { key, state: 'open', vod_id: 600, duration_ms: 900000, parts: [
            { vod_id: 600, start_ms: 0, duration_ms: 600000, gap_before_ms: 0, stream_offset_ms: 0 },
            { vod_id: 601, start_ms: 600000, duration_ms: 300000, gap_before_ms: 0, stream_offset_ms: 600000 },
        ] };
    };
    let answer = null;            // what Media's POST /clips answers next: a body, or an error to throw
    const asked = [];
    media.createClip = async (body) => { asked.push(body); if (answer instanceof Error) throw answer; return structuredClone(answer); };
    const recorder = require('../server/streaming/recorder');
    recorder.getActiveRecording = (id) => (Number(id) === streamId ? { vodId: 601, part: 2, startedAt: Date.now() - 120000, mediaStartedAt: Date.now() - 120000 } : null);
    const history = require('../server/streaming/stream-history');
    history.partAt = async () => ({ vod_id: 600, part: 1, at: 0, end: 600 });
    const notify = require('../server/utils/notify');
    const told = [];
    notify.pushNotification = (p) => { told.push(p); return Promise.resolve(true); };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/vods', require('../server/media-proxy/vods'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    let who = 20, ip = 0;
    async function clip(body) {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/vods/clips`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': String(who++), 'cf-connecting-ip': `10.9.0.${++ip}` }, body: JSON.stringify(body),
        });
        return { status: r.status, body: await r.json().catch(() => null) };
    }
    const JOB = 'mjob_01PENDINGAAAAAAAAAAAAAAAA';
    const PENDING = { id: 70, status: 'processing', pending: true, code: 'media.recording.pending', job_id: JOB, recovering: [601] };
    const vodWindow = { vod_id: 600, start_time: 590, end_time: 620, recording_time: 1, title: 'Across the join' };

    await check('a clip over parts not prepared yet: 202 with its job and pending, at the top', async () => {
        answer = PENDING; told.length = 0;
        const r = await clip(vodWindow);
        assert.strictEqual(r.status, 202, JSON.stringify(r.body));
        assert.deepStrictEqual([r.body.job_id, r.body.pending, r.body.clip.id, r.body.clip.status], [JOB, true, 70, 'processing']);
        assert.strictEqual(asked.at(-1).recording_time, 1, 'the window is in the recording\u2019s time');
        assert.strictEqual(told.length, 1, 'the streamer is told once');
    });

    await check('a repeat of that clip is the same job, and the streamer is not told again', async () => {
        answer = { id: 70, status: 'processing', deduplicated: true, job_id: JOB }; told.length = 0;
        const r = await clip(vodWindow);
        assert.deepStrictEqual([r.status, r.body.job_id, r.body.clip.id, r.body.clip.deduplicated], [202, JOB, 70, true], JSON.stringify(r.body));
        assert.strictEqual(told.length, 0, 'no second "clipped your stream"');
    });

    await check('a cut Media queued (not pending): 202 with its job, pending false', async () => {
        answer = { id: 71, status: 'processing', job_id: 'mjob_01CUTAAAAAAAAAAAAAAAAAAAA' };
        const r = await clip({ vod_id: 600, start_time: 10, end_time: 40 });
        assert.deepStrictEqual([r.status, r.body.job_id, r.body.pending], [202, 'mjob_01CUTAAAAAAAAAAAAAAAAAAAA', false], JSON.stringify(r.body));
    });

    await check('a clip Media made at once: 201 { clip }, as before', async () => {
        answer = { id: 72, status: 'ready', duration_seconds: 30 };
        const r = await clip({ vod_id: 600, start_time: 10, end_time: 40 });
        assert.deepStrictEqual([r.status, r.body], [201, { clip: { id: 72, status: 'ready', duration_seconds: 30 } }]);
        answer = { id: 72, status: 'ready', deduplicated: true };
        assert.strictEqual((await clip({ vod_id: 600, start_time: 10, end_time: 40 })).status, 201, 'a repeat of a made clip too');
    });

    await check('across two parts: a queued cut and a completed cut keep the full recording window', async () => {
        const cutJob = 'mjob_01JOINCUTAAAAAAAAAAAAAAAA';
        const windowOf = body => [body.vod_id, body.start_s, body.end_s, body.recording_time];
        const expected = [600, 590, 620, 1]; // 600s joins the two parts in the fixture above
        answer = { id: 73, status: 'processing', job_id: cutJob };
        const queued = await clip(vodWindow);
        assert.deepStrictEqual([queued.status, queued.body.job_id, queued.body.pending, queued.body.clip.status], [202, cutJob, false, 'processing']);
        assert.deepStrictEqual(windowOf(asked.at(-1)), expected, 'queued window stays on the whole recording');
        answer = { id: 74, status: 'ready', duration_seconds: 30 };
        const finished = await clip(vodWindow);
        assert.deepStrictEqual([finished.status, finished.body.clip], [201, answer]);
        assert.deepStrictEqual(windowOf(asked.at(-1)), expected, 'completed window stays on the whole recording');
    });

    await check('Media refusing (a part with no verified copy) or gone is an error, never a made clip', async () => {
        answer = new media.MediaApiError('This recording is still being prepared', 409, { error: 'This recording is still being prepared', code: 'media.recording.not_ready' });
        let r = await clip(vodWindow);
        assert.strictEqual(r.status, 409, JSON.stringify(r.body));
        assert.ok(!r.body.clip && !r.body.job_id);
        answer = new media.MediaApiError('Media unreachable', 0, null);
        r = await clip(vodWindow);
        assert.ok(r.status >= 500 && !r.body.clip, `${r.status} ${JSON.stringify(r.body)}`);
    });

    await check('the twin ways: the live edge and the studio\u2019s stream time answer 202 the same way', async () => {
        answer = PENDING;
        let r = await clip({ stream_id: streamId, live: true, duration: 30 });
        assert.deepStrictEqual([r.status, r.body.job_id, r.body.pending], [202, JOB, true], `live: ${JSON.stringify(r.body)}`);
        r = await clip({ stream_id: streamId, stream_time: true, start_time: 100, end_time: 130 });
        assert.deepStrictEqual([r.status, r.body.job_id, r.body.pending, r.body.vod_id, r.body.part], [202, JOB, true, 600, 1], `stream time: ${JSON.stringify(r.body)}`);
        answer = { id: 73, status: 'ready' };
        r = await clip({ stream_id: streamId, stream_time: true, start_time: 100, end_time: 130 });
        assert.deepStrictEqual([r.status, r.body.vod_id, r.body.job_id], [201, 600, undefined]);
    });
    server.close();

    // ── The page's follower, with a clock the test moves ──
    const src = fs.readFileSync(path.join(__dirname, '../public/js/ov-clip-jobs.js'), 'utf8');
    const store = new Map();
    let now = Date.parse('2026-12-24T12:00:00Z');
    class FakeDate extends Date { constructor(...a) { super(...(a.length ? a : [now])); } static now() { return now; } }
    const plain = (v) => JSON.parse(JSON.stringify(v));
    function page(script) {
        const timers = [];
        const w = {
            localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
            fetch: async () => { const next = script.shift() || { job: { status: 'queued', attempts: 1, max_attempts: 10 } }; return { status: 200, ok: true, json: async () => next }; },
            setTimeout: (fn, ms) => { timers.push([fn, ms]); return timers.length; },
            Date: FakeDate,
        };
        w.window = w;
        vm.runInNewContext(src, w);
        const settle = () => new Promise((r) => setImmediate(() => setImmediate(r)));
        // Run the next poll after its delay (the clock moves on by it, or by `jump`).
        w.step = async (jump) => { const t = timers.shift(); if (!t) return null; now += jump == null ? t[1] : jump; t[0](); await settle(); return t[1]; };
        w.timers = timers; w.settle = settle;
        return w;
    }

    await check('a pending clip is followed past 30 minutes, paced by run_after, with no retry notices, to ready', async () => {
        store.clear();
        const seen = [];
        const h = { onReady: (c) => seen.push(['ready', c.id]), onFailed: (m) => seen.push(['failed', m]), onRetry: (j) => seen.push(['retry', j.attempts]) };
        const script = [
            { job: { status: 'queued', attempts: 1, max_attempts: 10, run_after: new Date(now + 120000).toISOString() } },
            { job: { status: 'queued', attempts: 2, max_attempts: 10, run_after: now + 60000 + 20000 } },   // asked 60 s on
        ];
        const w = page(script);
        w.OVClipJobs.follow(70, JOB, h, undefined, '', { pending: true });
        await w.settle();
        assert.strictEqual(w.timers[0][1], 60000, 'Media looks again in 2 minutes: ask again in at most 60 s');
        await w.step();
        assert.strictEqual(w.timers[0][1], 20000, 'run_after as a number of ms');
        await w.step(45 * 60 * 1000);             // the clock moves on 45 minutes: a plain cut would be given up
        assert.ok(w.timers.length === 1, 'still followed after 45 minutes');
        assert.deepStrictEqual(plain(w.OVClipJobs.pending()).map((e) => [e.jobId, e.pending]), [[JOB, true]], 'kept, as pending');
        script.push({ outcome: 'ready', job: { status: 'succeeded', attempts: 3 }, clip: { id: 70, status: 'ready' } });
        await w.step();
        assert.deepStrictEqual(seen, [['ready', 70]], 'ready, and no "attempt 2 of 10" on the way');
        assert.deepStrictEqual(plain(w.OVClipJobs.pending()), [], 'forgotten once ready');
    });

    await check('a reload resumes a pending clip as pending, aged from when it was asked for, to failed', async () => {
        store.clear();
        const first = page([{ job: { status: 'queued', attempts: 1, max_attempts: 10 } }]);
        const asked = now;
        first.OVClipJobs.follow(70, JOB, {}, undefined, '', { pending: true });
        await first.settle();
        now += 2 * 60 * 60 * 1000;                // the page is gone; two hours later another opens
        const seen = [];
        const again = page([{ outcome: 'failed', job: { status: 'failed', attempts: 10, error: 'A part of the recording could not be prepared' } }]);
        assert.deepStrictEqual(plain(again.OVClipJobs.pending()).map((e) => [e.jobId, e.pending, e.at]), [[JOB, true, asked]]);
        again.OVClipJobs.resume({ onFailed: (m) => seen.push(m) });
        await again.settle();
        assert.deepStrictEqual(seen, ['A part of the recording could not be prepared']);
        // Past 6 hours from the first ask, a reload does not take it up again.
        store.clear();
        const late = page([]);
        late.OVClipJobs.follow(71, 'mjob_01LATEAAAAAAAAAAAAAAAAAAA', {}, undefined, '', { pending: true });
        await late.settle();
        now += 6 * 60 * 60 * 1000 + 1000;
        assert.deepStrictEqual(plain(page([]).OVClipJobs.pending()), [], 'too old: dropped');
    });

    await check('a cut stored before this change (no pending) is still given up after 30 minutes', async () => {
        store.clear();
        store.set('ov_clip_jobs', JSON.stringify([{ clipId: 9, jobId: 'mjob_01OLDAAAAAAAAAAAAAAAAAAAA', at: now - 31 * 60 * 1000 }]));
        assert.deepStrictEqual(plain(page([]).OVClipJobs.pending()), []);
        const w = page([]);
        w.OVClipJobs.follow(9, 'mjob_01OLDBBBBBBBBBBBBBBBBBBBB', {});
        await w.settle();
        await w.step(31 * 60 * 1000);
        assert.strictEqual(w.timers.length, 0, 'a plain cut stops after 30 minutes');
    });

    // ── The Clip buttons ──
    await check('the player\u2019s Clip button follows a 202 pending answer as pending and opens no editor', async () => {
        const player = fs.readFileSync(path.join(__dirname, '../public/js/stream-player.js'), 'utf8');
        const fn = (name) => { const a = player.indexOf(`async function ${name}(`); return player.slice(a, player.indexOf('\n}\n', a) + 2); };
        const follower = player.slice(player.indexOf('function _followClipCut('), player.indexOf('\n', player.indexOf('function _followClipCut(')));
        for (const [body, dedup] of [[{ clip: PENDING, job_id: JOB, pending: true }, false], [{ clip: { id: 70, status: 'processing', deduplicated: true, job_id: JOB }, job_id: JOB, pending: true }, true]]) {
            const log = [];
            const w = {
                streamRef: { id: streamId }, CLIP_BUFFER_SECONDS: 30, localStorage: { getItem: () => 't' }, _clipCutHandlers: {},
                _clipPlayhead: () => null,   // watching live: no rewound playhead
                toast: (m, kind) => log.push(['toast', kind]), openClipTrimEditor: (id) => log.push(['editor', id]),
                fetch: async () => ({ ok: true, status: 202, json: async () => body }), setTimeout, clearTimeout,
            };
            w.window = w;
            w.OVClipJobs = { follow: (id, job, h, kind, by, opts) => log.push(['follow', id, job, by, !!(opts && opts.pending)]) };
            vm.runInNewContext(`${fn('_serverLiveClipAttempt')}\n${follower}\nthis.press = _serverLiveClipAttempt;`, w);
            assert.strictEqual(await w.press(false, '25'), 'ok');
            assert.deepStrictEqual(log.filter((e) => e[0] !== 'toast'), [['follow', 70, JOB, '25', true]], `${dedup ? 'a repeat' : 'the first press'}: ${JSON.stringify(log)}`);
        }
    });

    await check('the studio\u2019s Clip button follows a 202 pending answer as pending', async () => {
        const studio = fs.readFileSync(path.join(__dirname, '../public/js/broadcast.js'), 'utf8');
        const code = studio.slice(studio.indexOf('async function createBroadcastClip'), studio.indexOf('const CLIP_NAME_SECONDS'));
        const log = [];
        const w = { console, currentUser: { id: 7 }, _bcClipStart: 0, _bcClipEnd: 30, _getBroadcastUptimeSeconds: () => 60, _updateBroadcastClipUI() {},
            getActiveStreamState: () => ({ streamData: { id: 5 } }), document: { getElementById: () => null }, toast: (m) => log.push(['toast', m]),
            _offerClipName: () => null };
        w.window = w;
        w.OVClipJobs = { follow: (id, job, h, kind, by, opts) => log.push(['follow', id, job, by, !!(opts && opts.pending)]) };
        w.fetch = async () => ({ ok: true, status: 202, json: async () => ({ clip: PENDING, job_id: JOB, pending: true }) });
        vm.runInNewContext(`${code}\nthis.press = createBroadcastClip;`, w);
        assert.strictEqual((await w.press()).id, 70);
        assert.deepStrictEqual(log.filter((e) => e[0] === 'follow'), [['follow', 70, JOB, '7', true]]);
        assert.ok(/waits for the recording/.test(log.find((e) => e[0] === 'toast')[1]), 'it says it waits for the recording');
    });

    quiet(failures ? `\n${failures} failed` : '\nall passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet(e.stack || e); process.exit(1); });
