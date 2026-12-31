/**
 * What happened during a live stream (server/streaming/stream-history.js, migration 0020_stream_history), and what uses it.
 *
 * Stream 2795 (Maticus, 2026-10-26): its broadcaster reconnected 11 minutes in, so it was recorded in two parts, VODs
 * 6025 and 6026, and nothing remembered where part 2 began. The studio's clip panel sent stream times to part 1 ("Start
 * time exceeds video duration"), the rewind could not reach part 1, and part 2's transcript pointed 11 minutes late.
 *
 * - Parts, shapes and reconnects are kept in stream time; a burst of shape changes is written at most every 2 s.
 * - A stream-time clip (the studio's) goes to the part that recorded its end, in that part's time; across a reconnect it
 *   keeps the part's side; before any recording it is refused.
 * - GET /api/streams/:id/history lists the parts (a finished one with its source), shapes and reconnects.
 * - Transcript times (stream time) are moved into a part's own time; the stream transcript lists the parts.
 * - The speech capture's segment offsets are stream time across a capture restart.
 *
 *   node test/stream-history.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', e.stack || e.message); }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// The clip cooldown and the shape throttle compare Date.now() (in-process), so advancing an
// offset past them exercises the same expiry as waiting — without spending the seconds. The
// burst test below still waits for real, because it asserts the pending-shape timer flush.
const realNow = Date.now;
let nowOffset = 0;
Date.now = () => realNow() + nowOffset;
const advance = (ms) => { nowOffset += ms; };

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

    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
                       VALUES (80, 'maticus', 'Maticus', 'm@x', 'x', 'streamer', '2025-01-01 00:00:00')`).run();
    await db.ensureChannel(80);
    const chan = await db.getChannelByUserId(80);
    const sid = Number((await db.createStream({ user_id: 80, channel_id: chan.id, title: 'BIRD DRAMA', protocol: 'webrtc' })).lastInsertRowid);
    const startMs = Math.floor(Date.now() / 1000) * 1000 - 1600 * 1000;   // whole seconds: started_at keeps no fraction
    const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    await raw.prepare('UPDATE streams SET is_live = 1, started_at = ? WHERE id = ?').run(stamp(startMs), sid);
    const stream = await db.getStreamById(sid);

    const history = require('../server/streaming/stream-history');
    const recorder = require('../server/streaming/recorder');
    recorder.getActiveRecording = (s) => (Number(s) === sid ? { vodId: 6026, part: 2, startedAt: startMs + 707000, mediaStartedAt: startMs + 709000 } : null);

    // Part 1 from 28 s to 706 s, part 2 from 709 s (the broadcaster re-produced its video), still recording.
    await history.partStarted(stream, { vodId: 6025, part: 1, atMs: startMs + 28000 });
    await history.partEnded(sid, 6025, startMs + 706000);
    await history.partStarted(stream, { vodId: 6026, part: 2, why: 'the broadcaster re-produced video on a new transport', atMs: startMs + 709000 });

    await check('parts are kept in stream time', async () => {
        const h = await history.forStream(sid);
        assert.deepStrictEqual(h.parts.map((p) => [p.part, p.vod_id, p.at, p.end]), [[1, 6025, 28, 706], [2, 6026, 709, null]]);
        assert.strictEqual(h.parts[1].why, 'the broadcaster re-produced video on a new transport');
        assert.strictEqual((await history.partAt(sid, 800)).vod_id, 6026);
        assert.strictEqual((await history.partAt(sid, 100)).vod_id, 6025);
        assert.strictEqual(await history.partAt(sid, 10), null, 'nothing before the first part');
        const off = await history.vodOffsets([6025, 6026, 1]);
        assert.deepStrictEqual([...off.entries()], [[6025, 28], [6026, 709]]);
        assert.deepStrictEqual(await history.partForVod(6026), { stream_id: sid, vod_id: 6026, part: 2, at: 709, end: null });
        assert.strictEqual(history.vodTime(700, 709), 0, 'never before the VOD starts');
    });

    await check('concurrent finalized import inserts only one complete part and can repair an earlier start', async () => {
        const sid2 = Number((await db.createStream({ user_id: 80, channel_id: chan.id, title: 'Mirror', protocol: 'webrtc' })).lastInsertRowid);
        await raw.prepare('UPDATE streams SET started_at = ? WHERE id = ?').run(stamp(startMs), sid2);
        const mirrorStream = await db.getStreamById(sid2);
        const a = { vodId: 6040, startMs: startMs + 20000, endMs: startMs + 41000 };
        assert.deepStrictEqual(await Promise.all(Array.from({ length: 8 }, () => history.partRecorded(sid2, a))), Array(8).fill(true));
        await history.partStarted(mirrorStream, { vodId: 6041, part: 2, atMs: startMs + 60000 });
        const b = { vodId: 6041, startMs: startMs + 60000, endMs: startMs + 83000 };
        assert.strictEqual(await history.partRecorded(sid2, b), true);
        const { parts } = await history.forStream(sid2);
        assert.deepStrictEqual(parts.map(p => [p.part, p.vod_id, p.at, p.end]), [[1, 6040, 20, 41], [2, 6041, 60, 83]]);
    });

    await check('a burst of shape changes is written at most every 2 s, the last one kept; the same shape adds nothing', async () => {
        assert.strictEqual(history.shape(sid, 720, 1280), true);
        await wait(50);
        assert.strictEqual(history.shape(sid, 1280, 720), true);
        assert.strictEqual(history.shape(sid, 960, 540), true);
        assert.strictEqual(history.shape(sid, 'big', 5), false, 'not a size');
        await wait(50);
        assert.strictEqual((await history.forStream(sid)).shapes.length, 1, 'only the first so far');
        await wait(history.SHAPE_MIN_MS + 200);
        history.shape(sid, 960, 540);
        await wait(50);
        const shapes = (await history.forStream(sid)).shapes;
        assert.deepStrictEqual(shapes.map((s) => [s.width, s.height, s.vod_id]), [[720, 1280, 6026], [960, 540, 6026]]);
        const nowS = (Date.now() - startMs) / 1000;   // seconds into the stream now: a busy machine gets here late (1603.8 on 12-22)
        assert.ok(shapes.every((s) => s.at >= 1599 && s.at <= nowS + 0.1), `in stream time (${shapes.map((s) => s.at)}, now ${nowS})`);
    });

    await check('a reconnect is kept with its gap', async () => {
        history.broadcasterLeft(sid);
        await wait(120);
        assert.strictEqual(await history.broadcasterBack(sid), true);
        assert.strictEqual(await history.broadcasterBack(sid), false, 'once');
        const r = (await history.forStream(sid)).reconnects;
        assert.strictEqual(r.length, 1);
        assert.ok(r[0].gap_s >= 0.1 && r[0].gap_s < 2, `gap ${r[0].gap_s}`);
    });

    // ── Routes ──
    const media = require('../server/media-client');
    const VODS = {
        6025: { id: 6025, user_id: 80, stream_id: sid, title: 'BIRD DRAMA', visibility: 'public', is_public: 1, status: 'ready', hls_url: '/o/med_1/master.m3u8' },
        6026: { id: 6026, user_id: 80, stream_id: sid, title: 'BIRD DRAMA (Part 2)', visibility: 'public', is_public: 1, status: 'recording', is_recording: 1 },
    };
    media.getVod = async (id) => { const v = VODS[Number(id)]; if (!v) throw new media.MediaApiError('VOD not found', 404, { error: 'VOD not found' }); return { ...v }; };
    const VOD_OBJECTS = { 6025: 'med_01M41V0D6025ABJECT00000001', 6026: 'med_01M41V0D6026ABJECT00000002' };
    media.getObjectV2 = async (ref) => {
        const id = VOD_OBJECTS[Number((/^legacy:live:vod:(\d+)$/.exec(String(ref)) || [])[1] || 0)];
        if (!id) throw new media.MediaApiError('Object not found', 404);
        return { id };
    };
    media.transcriptAccess = async (items) => items.map((it) => {
        const m = /^legacy:live:vod:(\d+)$/.exec(it.legacy_ref || '');
        const id = m ? Number(m[1]) : 0;
        return VODS[id] && (VODS[id].visibility || 'public') === 'public'
            ? { allowed: true, object_id: VOD_OBJECTS[id], app_id: 'live', kind: 'vod', legacy_ref: it.legacy_ref }
            : { allowed: false };
    });
    const made = [];
    media.createClip = async (body) => { made.push(body); return { id: 900 + made.length, status: 'processing' }; };
    media.listVods = async () => ({ vods: [{ id: 6026 }] });

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/vods', require('../server/media-proxy/vods'));
    app.use('/api/streams', require('../server/streaming/routes'));
    app.use('/api/chat-ai', require('../server/ai/chat-ai-routes'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    let ip = 0;
    const call = (method, p, user, body) => new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const headers = { 'content-type': 'application/json', 'cf-connecting-ip': `10.1.0.${++ip}` };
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
    const clipAt = (start, end) => call('POST', '/api/vods/clips', 80, { stream_id: sid, stream_time: true, start_time: start, end_time: end, title: '' });

    await check('a studio clip in stream time goes to the part recording it, in that part\'s time', async () => {
        const r = await clipAt(1570, 1600);
        assert.strictEqual(r.status, 201, r.text);
        assert.deepStrictEqual([r.json.vod_id, r.json.part], [6026, 2]);
        const c = made[made.length - 1];
        assert.deepStrictEqual([c.vod_id, c.start_s, c.end_s], [6026, 861, 891]);
    });

    await check('across the reconnect: the part that recorded the end, from its start', async () => {
        advance(2600);   // past the per-user live clip cooldown (2.5 s), without waiting it out
        const r = await clipAt(690, 715);
        assert.strictEqual(r.status, 201, r.text);
        const c = made[made.length - 1];
        assert.deepStrictEqual([c.vod_id, c.start_s, c.end_s], [6026, 0, 6]);
    });

    await check('ending in the reconnect\'s gap (after part 1, before part 2): part 1 up to its end, as long as asked', async () => {
        advance(2600);
        const r = await clipAt(692, 707.5);
        assert.strictEqual(r.status, 201, r.text);
        const c = made[made.length - 1];
        assert.deepStrictEqual([c.vod_id, c.start_s, c.end_s], [6025, 662.5, 678]);
    });

    await check('a live external part can be clipped past a prior closed part without publishing replay history', async () => {
        advance(2600);
        const oldActive = recorder.getActiveRecording;
        recorder.getActiveRecording = (id) => Number(id) === sid
            ? { vodId: 6027, type: 'external', part: 3, mediaStartedAt: startMs + 1400 * 1000 }
            : oldActive(id);
        VODS[6027] = { id: 6027, user_id: 80, stream_id: sid, visibility: 'public', status: 'recording' };
        try {
            await history.partEnded(sid, 6026, startMs + 1300 * 1000);
            const r = await clipAt(1450, 1470);
            assert.strictEqual(r.status, 201, r.text);
            assert.deepStrictEqual([r.json.vod_id, r.json.part], [6027, 3]);
            const c = made[made.length - 1];
            assert.deepStrictEqual([c.vod_id, c.start_s, c.end_s], [6027, 50, 70]);
            assert.strictEqual(await history.partForVod(6027), null, 'the active file is not a lasting replay part');
        } finally {
            recorder.getActiveRecording = oldActive;
            // Restore the original native part's open state for the rest of the fixture.
            await db.run("UPDATE stream_history SET end_sec = NULL WHERE stream_id = ? AND kind = 'part' AND vod_id = 6026", [sid]);
        }
    });

    await check('before anything was recorded: refused, nothing cut', async () => {
        advance(2600);
        const n = made.length;
        const r = await clipAt(0, 10);
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.json.no_recording, true);
        assert.strictEqual(made.length, n);
    });

    await check('GET /api/streams/:id/history: parts with their sources, shapes, reconnects', async () => {
        const r = await call('GET', `/api/streams/${sid}/history`);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.is_live, true);
        assert.ok(r.json.now_sec >= 1600 && r.json.now_sec < 1700, `now ${r.json.now_sec}`);
        const [p1, p2] = r.json.parts;
        assert.deepStrictEqual([p1.vod_id, p1.at, p1.end, p1.recording, p1.hls], [6025, 28, 706, false, true]);
        assert.ok(/^https:\/\/.+\/o\/med_1\/master\.m3u8$/.test(p1.src), p1.src);
        assert.deepStrictEqual([p2.vod_id, p2.recording, p2.src], [6026, true, null], 'the recording part plays from the live DVR, not a source here');
        assert.strictEqual(r.json.shapes.length, 2);
        assert.strictEqual(r.json.reconnects.length, 1);
        VODS[6025].visibility = 'private'; VODS[6025].is_public = 0;
        const anon = await call('GET', `/api/streams/${sid}/history`);
        assert.deepStrictEqual([anon.json.parts[0].vod_id, anon.json.parts[0].src], [null, null], 'a private part is listed without its VOD');
        VODS[6025].visibility = 'public'; VODS[6025].is_public = 1;
        assert.strictEqual((await call('GET', '/api/streams/999999/history')).status, 404);
    });

    await check('a size change keeps why the browser chose it and the bitrate then; anything else is dropped (12-13)', async () => {
        advance(history.SHAPE_MIN_MS + 100);
        assert.strictEqual(history.shape(sid, 427, 240, { why: 'bandwidth', kbps: 412.6 }), true);
        advance(history.SHAPE_MIN_MS + 100);
        assert.strictEqual(history.shape(sid, 854, 480, { why: 'telepathy', kbps: -3 }), true);
        await wait(80);
        const shapes = (await history.forStream(sid)).shapes;
        const low = shapes.find((s) => s.width === 427);
        assert.deepStrictEqual([low.why, low.kbps], ['bandwidth', 413]);
        const back = shapes.find((s) => s.width === 854);
        assert.ok(back && !('why' in back) && !('kbps' in back), 'an unknown reason and a bad bitrate are dropped');
    });


    await check('transcripts: stream-time lines in a part\'s own time; the stream transcript lists the parts', async () => {
        await db.addTimelineEvents([
            { stream_id: sid, vod_id: 6025, kind: 'speech', start_sec: 40, end_sec: 42, text: 'what is up guys' },
            { stream_id: sid, vod_id: 6026, kind: 'speech', start_sec: 720, end_sec: 723.5, text: 'test successful' },
        ]);
        const r = await call('GET', '/api/chat-ai/vod-transcripts?ids=6025,6026');
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.json.transcripts['6025'].segments.map((s) => [s.start, s.end]), [[12, 14]]);
        assert.deepStrictEqual(r.json.transcripts['6026'].segments.map((s) => [s.start, s.end]), [[11, 14.5]]);
        const t = await call('GET', `/api/chat-ai/transcript/${sid}`);
        assert.deepStrictEqual(t.json.parts.map((p) => [p.vod_id, p.at]), [[6025, 28], [6026, 709]]);
    });

    await check('the stream transcript lists and links only parts everyone may see: not one shared with named people (12-24)', async () => {
        // The stream is live, so hidden-streams lets it through: this answer's own check is what keeps a part out.
        const listVods = media.listVods;
        media.listVods = async (q, o) => (q && q.stream_id ? { vods: [{ ...VODS[6025] }] } : listVods(q, o));
        try {
            const open = await call('GET', `/api/chat-ai/transcript/${sid}`);
            assert.deepStrictEqual([open.json.vodId, open.json.parts.map((p) => p.vod_id)], [6025, [6025, 6026]]);
            // share.v1: Media's visibility still says public, the audience is named people.
            VODS[6025].audience = 'people';
            const shared = await call('GET', `/api/chat-ai/transcript/${sid}`);
            assert.strictEqual(shared.status, 200, shared.text);
            assert.deepStrictEqual(shared.json.parts.map((p) => p.vod_id), [6026], 'the part shared with named people is not listed');
            assert.strictEqual(shared.json.vodId, null, 'nor linked');
            VODS[6025].audience = 'link';
            assert.deepStrictEqual((await call('GET', `/api/chat-ai/transcript/${sid}`)).json.parts.map((p) => p.vod_id), [6026], 'nor one shared by link');
            VODS[6025].audience = 'public';
            const getVod = media.getVod;
            media.getVod = async (id) => { if (Number(id) === 6026) throw new media.MediaApiError('Media timed out', 0); return getVod(id); };
            try {
                assert.deepStrictEqual((await call('GET', `/api/chat-ai/transcript/${sid}`)).json.parts.map((p) => p.vod_id), [6025], 'a part whose read failed is left out');
            } finally { media.getVod = getVod; }
            delete VODS[6025].audience;
            assert.deepStrictEqual((await call('GET', `/api/chat-ai/transcript/${sid}`)).json.parts.map((p) => p.vod_id), [6025, 6026], 'a row from before audiences is listed by its visibility');
        } finally { media.listVods = listVods; delete VODS[6025].audience; }
    });

    await check('audience-during-timeline: the transcript links its lead VOD only by the detail read after the timeline (12-31)', async () => {
        // The list row is read first; db.getTimeline is held while the audience changes, then released.
        const listVods = media.listVods, getTimeline = db.getTimeline;
        let lead = 6025;
        media.listVods = async (q, o) => (q && q.stream_id ? { vods: [{ ...VODS[lead] }] } : listVods(q, o));
        const held = async (change) => {
            let reached, release;
            const atTimeline = new Promise((r) => { reached = r; });
            const gate = new Promise((r) => { release = r; });
            db.getTimeline = async (...a) => { reached(); await gate; return getTimeline(...a); };
            const pending = call('GET', `/api/chat-ai/transcript/${sid}`);
            await atTimeline;
            change();
            release();
            const r = await pending;
            db.getTimeline = getTimeline;
            assert.strictEqual(r.status, 200, r.text);
            return [r.json.vodId, r.json.parts.map((p) => p.vod_id)];
        };
        try {
            assert.deepStrictEqual(await held(() => {}), [6025, [6025, 6026]], 'unchanged public: linked and both parts');
            assert.deepStrictEqual(await held(() => { VODS[6025].audience = 'people'; }), [null, [6026]], 'shared with named people mid-request: neither linked nor listed');
            delete VODS[6025].audience;
            // A lead that is not one of the stream's parts gets its own later read.
            VODS[6027] = { ...VODS[6025], id: 6027 };
            lead = 6027;
            assert.deepStrictEqual(await held(() => {}), [6027, [6025, 6026]], 'a public lead outside the parts stays linked');
            assert.deepStrictEqual(await held(() => { VODS[6027].audience = 'link'; }), [null, [6025, 6026]], 'its own later read withholds it');
            delete VODS[6027].audience;
            const getVod = media.getVod;
            media.getVod = async (id) => { if (Number(id) === 6027) throw new media.MediaApiError('Media timed out', 0); return getVod(id); };
            try {
                assert.deepStrictEqual(await held(() => {}), [null, [6025, 6026]], 'a failed later read leaves the link out');
            } finally { media.getVod = getVod; }
        } finally { media.listVods = listVods; db.getTimeline = getTimeline; delete VODS[6025].audience; delete VODS[6027]; }
    });

    await check('a VOD without its full transcript yet shows the live captions, in its own time', async () => {
        media.listClips = async () => ({ clips: [] });
        const r = await call('GET', '/api/vods/6026');
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.vod.transcript_source, 'live');
        assert.deepStrictEqual(JSON.parse(r.json.vod.ai_transcript_json), [{ start: 11, end: 14.5, text: 'test successful', lang: 'en' }],
            'a saved line with no tag was heard in English');
        assert.strictEqual(r.json.vod.ai_transcript, 'test successful');
        assert.strictEqual(r.json.vod.transcript_lang, 'en');
        await raw.prepare('INSERT INTO vod_ai_state (vod_id, ai_transcript_json, transcript_status) VALUES (?, ?, ?)')
            .run(6026, JSON.stringify([{ start: 11, end: 14.5, text: 'Test successful.' }]), 'done');
        const done = await call('GET', '/api/vods/6026');
        assert.strictEqual(done.json.vod.transcript_source, undefined, 'the full pass wins once it is in');
        assert.strictEqual(done.json.vod.ai_transcript, 'Test successful.');
        assert.strictEqual(done.json.vod.transcript_lang, undefined, 'a full pass with no registered language says none');
    });

    await check('replay captions keep the language each saved line was heard in, and the track names it (card 67)', async () => {
        const sp = Number((await db.createStream({ user_id: 80, channel_id: chan.id, title: 'Charla', protocol: 'webrtc' })).lastInsertRowid);
        VODS[6050] = { id: 6050, user_id: 80, stream_id: sp, title: 'Charla', visibility: 'public', is_public: 1, status: 'ready', hls_url: '/o/med_3/master.m3u8' };
        await db.addTimelineEvents([
            { stream_id: sp, vod_id: 6050, kind: 'speech', start_sec: 2, end_sec: 4, text: 'hola a todos', lang: 'es' },
            { stream_id: sp, vod_id: 6050, kind: 'speech', start_sec: 5, end_sec: 7, text: 'qué tal', lang: 'ES', text_en: 'how are you' },
            { stream_id: sp, vod_id: 6050, kind: 'speech', start_sec: 8, end_sec: 9, text: 'okay chat', lang: null },
            { stream_id: sp, vod_id: 6050, kind: 'speech', start_sec: 10, end_sec: 11, text: 'mystery', lang: 'not a language' },
            { stream_id: sp, vod_id: 6050, kind: 'sound', start_sec: 3, end_sec: 4, label: 'laughter', confidence: 0.9 },
        ]);
        const r = await call('GET', '/api/vods/6050');
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.vod.transcript_source, 'live');
        assert.deepStrictEqual(JSON.parse(r.json.vod.ai_transcript_json).map((x) => [x.text, x.lang]),
            [['hola a todos', 'es'], ['qué tal', 'es'], ['okay chat', 'en'], ['mystery', undefined]],
            'each line keeps its own language; a junk tag is unknown, never a guess');
        assert.strictEqual(r.json.vod.transcript_lang, 'es', 'the track is in the language most of its lines are');

        await raw.prepare('INSERT INTO vod_ai_state (vod_id, ai_transcript_json, transcript_status, caption_publish_lang) VALUES (?, ?, ?, ?)')
            .run(6050, JSON.stringify([{ start: 2, end: 4, text: 'Hola a todos.' }]), 'done', 'es');
        const done = await call('GET', '/api/vods/6050');
        assert.strictEqual(done.json.vod.transcript_source, undefined);
        assert.strictEqual(done.json.vod.transcript_lang, 'es', 'the full pass says the language it was registered in');
        await raw.prepare('UPDATE vod_ai_state SET caption_publish_lang = ? WHERE vod_id = ?').run('auto', 6050);
        assert.strictEqual((await call('GET', '/api/vods/6050')).json.vod.transcript_lang, undefined, '"auto" is no language');
    });

    await check('new words never carry the language of the pass they replaced (card 67)', async () => {
        VODS[6051] = { id: 6051, user_id: 80, title: 'Otra charla', visibility: 'public', is_public: 1, status: 'ready', hls_url: '/o/med_4/master.m3u8' };
        const lang = async () => (await call('GET', '/api/vods/6051')).json.vod.transcript_lang;
        await raw.prepare('INSERT INTO vod_ai_state (vod_id, ai_transcript_json, transcript_status, caption_publish_lang) VALUES (?, ?, ?, ?)')
            .run(6051, JSON.stringify([{ start: 1, end: 2, text: 'Hola a todos.' }]), 'done', 'es');
        assert.strictEqual(await lang(), 'es');
        // An AI pass lands its words first and registers their language after (the AI call can be slow in between).
        const token = 'tok-6051';
        assert.ok(await db.freezeVodGeneration(6051, 0, token, null));
        const stored = await db.setVodTranscriptWithProof(6051, 'Good evening.', [{ start: 1, end: 2, text: 'Good evening.' }], 0, token, null);
        assert.strictEqual(Number(stored.changes), 1);
        assert.strictEqual(await lang(), undefined, 'between the words and their registration, no old language');
        await db.clearVodCaptionPublish(6051, null);
        assert.strictEqual(await lang(), undefined, 'a pass that names no language leaves none');
        await db.clearVodCaptionPublish(6051, 'en');
        assert.strictEqual(await lang(), 'en', 'the new pass\'s own language once registered');
    });

    await check('speech capture offsets are stream time across a restart', async () => {
        const fs = require('fs');
        const path = require('path');
        const audio = require('../server/ai/stream-audio');
        const dir = audio.spoolDir(sid);
        fs.mkdirSync(dir, { recursive: true });
        for (const i of [0, 1, 2, 69, 70]) fs.writeFileSync(path.join(dir, `seg-${String(i).padStart(6, '0')}.wav`), '');
        audio._noteRun(sid, 0, 5);       // first capture 5 s into the stream
        audio._noteRun(sid, 69, 709.4);  // restarted after the reconnect, numbering on from 69
        const segs = audio.pendingSegments(sid, { includeLast: true });
        assert.deepStrictEqual(segs.map((s) => [s.index, s.offsetSec]), [[0, 5], [1, 15], [2, 25], [69, 709.4], [70, 719.4]]);
        audio.purgeSpool(sid);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'seg-000003.wav'), '');
        assert.deepStrictEqual(audio.pendingSegments(sid, { includeLast: true }).map((s) => s.offsetSec), [3 * audio.SEGMENT_SEC], 'no run on record: the index alone, as before');
        audio.purgeSpool(sid);
    });

    await check('the studio sends stream times and reports the shape it sends', async () => {
        const js = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'broadcast.js'), 'utf8');
        const body = js.slice(js.indexOf('async function createBroadcastClip'), js.indexOf('function _offerClipName'));
        assert.ok(/stream_time: true/.test(body) && !/vod_id:/.test(body), 'the clip panel sends stream time, no VOD id');
        assert.ok(/type: 'shape', width:/.test(js), 'the studio reports its picture size');
    });

    server.close();
    if (failures) { quiet(`stream history: ${failures} failed`); process.exit(1); }
    quiet('stream history: ok');
    process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
