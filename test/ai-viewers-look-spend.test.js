'use strict';
// 12-21 (review of #1612 on e5386dfa): an AI viewers' look, through the real engine, memory pipeline (stream-memory-job,
// ai-analysis, ai-service), budget, frame grab (stream-vision) and audio grab (stream-audio), on the real test database.
// Only the edges are fakes: ffmpeg (child_process.spawn), the SFU, and OpenVibe.AI's POST /api/v1/runs.
//   1. runs in flight at once hold their spend: two slots of one streamer looking at once never settle past the
//      streamer's daily cap, and looks of two streamers at once never past the global viewers cap; a hold is given
//      back when its run settles or fails
//   2. delayed work rechecks at the capture and billing boundaries: a Pause, Stop, Kill or viewers-off landing while a
//      look waits never starts the frame's RTMP decode or SFU consumer; a Pause landing during the frame run never
//      captures fresh audio; Stream Memory switched off during the frame grab never sends the paid frame run
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

// ── The edges that must be in place before the capture modules load ────────────────
const childProcess = require('child_process');
const realSpawn = childProcess.spawn;
const ffmpeg = [];                      // { kind: 'frame' | 'audio', args }
let onFrameDecode = null;               // called when a frame decode starts (then it writes its JPEG)
childProcess.spawn = (cmd, args, opts) => {
    if (cmd !== 'ffmpeg') return realSpawn(cmd, args, opts);
    const kind = args.includes('-frames:v') ? 'frame' : 'audio';
    ffmpeg.push({ kind, args });
    const ff = new EventEmitter();
    ff.kill = () => {};
    setImmediate(async () => {
        if (kind === 'frame') {
            if (onFrameDecode) { const f = onFrameDecode; onFrameDecode = null; await f(); }
            fs.writeFileSync(args[args.length - 1], Buffer.alloc(2048, 7));
            ff.emit('close', 0);
        } else ff.emit('close', 1);
    });
    return ff;
};
const consumers = [];                   // SFU plain consumers opened: 'video' | 'audio'
let onProducerWait = null;
const sfuPath = require.resolve('../server/streaming/webrtc-sfu');
require.cache[sfuPath] = { id: sfuPath, filename: sfuPath, loaded: true, exports: {
    async waitForProducer(roomId, kind) {
        if (onProducerWait) { const f = onProducerWait; onProducerWait = null; await f(kind); }
        return { id: `p-${kind}`, kind };
    },
    async createPlainConsumer(roomId, producerId) { consumers.push(producerId === 'p-video' ? 'video' : 'audio'); throw new Error('test: no consumer'); },
    closePlainConsumer() {},
} };

const turn = () => new Promise((r) => setImmediate(r));
async function until(cond, what) {
    for (let i = 0; i < 5000; i++) { if (cond()) return; await turn(); }
    throw new Error(`never happened: ${what}`);
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const users = { slots: 981, g1: 982, g2: 983, gate: 984 };
    for (const [name, id] of Object.entries(users)) {
        await raw.prepare('INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)')
            .run(id, `spend${name.toLowerCase()}`, name, `spend${name}`.padEnd(32, 'k'));
        await db.ensureChannel(id);
    }

    // ── OpenVibe.AI: each run answers at once, or is held open by the test ──────────
    await db.setSetting('ai_enabled', 'true');
    require('../server/ai/transcribe').available = () => false;
    require('../server/net/network-principal').serviceHeaders = async () => ({ Authorization: 'Bearer test' });
    require('../server/ai/byo-credentials').subjectOf = async () => null;
    const runs = [];
    let frameCost = 0.001;
    let holdFrames = false;
    const held = [];
    let failNextFrame = false;
    let onFrameRun = null;
    const realFetch = global.fetch;
    global.fetch = async (url, init = {}) => {
        if (!/\/api\/v1\/runs\?/.test(String(url))) return realFetch(url, init);
        const body = JSON.parse(init.body);
        runs.push(body);
        const isFrame = body.workflow === 'live.stream.describe_frame';
        if (isFrame && failNextFrame) { failNextFrame = false; return new Response(JSON.stringify({ code: 'boom' }), { status: 500, headers: { 'Content-Type': 'application/json' } }); }
        const run = {
            id: `run_${runs.length}`, status: 'succeeded', workflow: { key: body.workflow }, provenance: { model: 'test' },
            usage: { cost_usd: isFrame ? frameCost : 0.001, tokens_in: 10, tokens_out: 10 },
            output: isFrame ? { description: 'a cutting board with garlic', tags: ['cooking'], worthy: false } : { overview: 'cooking pork bowls', category: 'irl', tags: [] },
        };
        if (isFrame && onFrameRun) { const f = onFrameRun; onFrameRun = null; await f(); }
        if (isFrame && holdFrames) await new Promise((r) => held.push(r));
        return new Response(JSON.stringify({ run }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const frameRuns = () => runs.filter((r) => r.workflow === 'live.stream.describe_frame').length;

    const ai = require('../server/ai/ai-analysis');
    let memoryOn = true;
    ai.streamMemoryEnabled = async () => memoryOn;
    let transcribing = false;
    ai.transcriptionEnabled = async () => transcribing;
    require('../server/ai/timeline-job').timelineEnabled = async () => false;
    require('../server/ai/viewers/poster').log = async () => {};
    const vision = require('../server/ai/stream-vision');
    const realCaptureFrame = vision.captureFrame;
    const stubFrame = async () => 'data:image/jpeg;base64,AAAA';

    const memoryJob = require('../server/ai/stream-memory-job');
    const realCapture = memoryJob.captureMemoryNow;
    const captures = [];
    memoryJob.captureMemoryNow = (...a) => { const p = realCapture(...a); captures.push(p); return p; };
    const capturesDone = async () => { for (let i = 0; i < 20; i++) await turn(); while (captures.length) await captures.shift(); };

    const settingsMod = require('../server/ai/viewers/settings');
    const engine = require('../server/ai/viewers/engine');
    const hourAgo = new Date(Date.now() - 3600000).toISOString().replace('T', ' ').slice(0, 19);
    const liveStream = async (uid, protocol = 'webrtc') => {
        const id = (await db.run('INSERT INTO streams (user_id, is_live, title, started_at, protocol) VALUES (?, 1, ?, ?, ?) RETURNING id', [uid, 'cooking', hourAgo, protocol])).lastInsertRowid;
        await db.addStreamMemory({ stream_id: id, user_id: uid, offset_seconds: 0, description: 'an empty kitchen', tags: [] });
        return id;
    };
    const resetLooks = async (...ids) => {
        for (const id of ids) await db.run('DELETE FROM stream_memories WHERE stream_id = ? AND offset_seconds > 0', [id]);
        runs.length = 0; ffmpeg.length = 0; consumers.length = 0;
    };
    const worker = async (uid, streamId) => {
        const w = {
            streamId, userId: uid, stream: await db.getStreamById(streamId), cfg: await db.getChannelAiConfig(uid), settings: await settingsMod.getSettings(uid),
            bots: [], intents: [], paused: false, stopped: false, lastPeriodicVisionAt: 0, lastRealInputAt: Date.now(), mode: 'normal',
            scheduler: { clear() {}, stop() {} },
        };
        engine.workers.set(streamId, w);
        return w;
    };
    const look = async (w) => { await engine._maybeVision(w, false, { mode: 'normal' }); };
    // A second look while the first run is held open: wait until it has either finished or sent its own run.
    const secondLook = async (uid, streamId) => {
        const before = captures.length;
        await look(await worker(uid, streamId));
        await until(() => captures.length > before, 'the second look started its capture');
        let finished = false;
        captures[captures.length - 1].then(() => { finished = true; });
        await until(() => finished || held.length > 1, 'the second look finished or sent its run');
    };
    const spent = async (uid) => await db.getAiCostTodayForUser(uid, 'ai_viewers');

    // ── 1a. Two slots of one streamer look at once: one run holds the cap ────────────
    vision.captureFrame = stubFrame;
    await db.upsertChannelAiConfig(users.slots, { enabled: 1, use_shared_key: 1, daily_budget_cents: 1 });   // $0.01 a day
    const A = await liveStream(users.slots);
    const B = await liveStream(users.slots);

    // A run that fails gives its hold back: the next look runs.
    await resetLooks(A, B);
    failNextFrame = true;
    await look(await worker(users.slots, A));
    await capturesDone();
    assert.strictEqual(frameRuns(), 1, 'the failing frame run was sent');
    await resetLooks(A, B);
    frameCost = 0.003;
    await look(await worker(users.slots, A));
    await capturesDone();
    assert.strictEqual(frameRuns(), 1, 'a failed run gave its hold back: the next look runs');
    assert.ok(Math.abs(await spent(users.slots) - 0.004) < 1e-9, 'the frame and its first overview settled');

    // Both slots at once, each frame costing $0.006 against the $0.006 left.
    await resetLooks(A, B);
    frameCost = 0.006;
    holdFrames = true;
    await look(await worker(users.slots, A));
    await until(() => held.length === 1, 'slot A sent its frame run');
    await secondLook(users.slots, B);
    assert.strictEqual(frameRuns(), 1, 'slot B was held back while slot A\'s run was unsettled');
    holdFrames = false;
    while (held.length) held.shift()();
    await capturesDone();
    assert.strictEqual(frameRuns(), 1, 'only one frame run of the two slots');
    assert.ok(await spent(users.slots) <= 0.01 + 1e-9, `the streamer's cap held across both slots (settled ${await spent(users.slots)})`);
    engine.workers.delete(A); engine.workers.delete(B);

    // ── 1b. Two streamers look at once: the global viewers cap holds ─────────────────
    await db.upsertChannelAiConfig(users.g1, { enabled: 1, use_shared_key: 1, daily_budget_cents: 500 });
    await db.upsertChannelAiConfig(users.g2, { enabled: 1, use_shared_key: 1, daily_budget_cents: 500 });
    const G1 = await liveStream(users.g1);
    const G2 = await liveStream(users.g2);
    const budget = require('../server/ai/viewers/budget');
    const globalBefore = await budget.globalViewerSpendToday();
    await db.setSetting('ai_viewers_global_cap_usd_per_day', String(globalBefore + 0.01));
    await resetLooks(G1, G2);
    frameCost = 0.006;
    holdFrames = true;
    await look(await worker(users.g1, G1));
    await until(() => held.length === 1, 'the first streamer sent its frame run');
    await secondLook(users.g2, G2);
    assert.strictEqual(frameRuns(), 1, 'the second streamer was held back while the first run was unsettled');
    holdFrames = false;
    while (held.length) held.shift()();
    await capturesDone();
    assert.strictEqual(frameRuns(), 1, 'only one frame run across the two streamers');
    assert.ok(await budget.globalViewerSpendToday() - globalBefore <= 0.01 + 1e-9, 'the global viewers cap held');
    await db.setSetting('ai_viewers_global_cap_usd_per_day', '0');
    engine.workers.delete(G1); engine.workers.delete(G2);
    frameCost = 0.001;

    // ── 2. Delayed work rechecks at the capture and billing boundaries ─────────────
    vision.captureFrame = realCaptureFrame;
    await db.upsertChannelAiConfig(users.gate, { enabled: 1, use_shared_key: 1, daily_budget_cents: 500 });
    const R = await liveStream(users.gate, 'rtmp');
    const W = await liveStream(users.gate, 'webrtc');
    const realGetUser = db.getUserById;
    let onKeyLookup = null;
    db.getUserById = async (...a) => {
        if (onKeyLookup && /stream-(vision|audio)\.js/.test(new Error().stack)) { const f = onKeyLookup; onKeyLookup = null; await f(); }
        return realGetUser(...a);
    };

    // Control: nothing changes, so the RTMP look decodes its frame and bills it.
    await resetLooks(R);
    await look(await worker(users.gate, R));
    await capturesDone();
    assert.deepStrictEqual([ffmpeg.map((f) => f.kind), frameRuns()], [['frame'], 1], 'control: an undisturbed RTMP look decodes and bills its frame');

    const changes = [
        ['Pause', (x) => { x.paused = true; engine.channelControl.set(users.gate, { paused: true, seq: 1, pending: 0 }); }, () => { engine.channelControl.delete(users.gate); }],
        ['Stop', (x) => { x.stopped = true; engine.workers.delete(x.streamId); }, () => {}],
        ['Kill', async () => { await db.setSetting('ai_viewers_enabled', 'false'); }, async () => { await db.setSetting('ai_viewers_enabled', 'true'); }],
        ['viewers off', async () => { await db.upsertChannelAiConfig(users.gate, { enabled: 0 }); }, async () => { await db.upsertChannelAiConfig(users.gate, { enabled: 1 }); }],
    ];
    // RTMP: the change lands while the look resolves the stream key, right before the decode would start.
    for (const [what, change, undo] of changes) {
        await resetLooks(R);
        const w = await worker(users.gate, R);
        let landed = false;
        onKeyLookup = async () => { await change(w); landed = true; };
        await look(w);
        await capturesDone();
        assert.ok(landed, `${what}: the change landed during the key lookup`);
        assert.deepStrictEqual([ffmpeg.length, frameRuns()], [0, 0], `${what} while the look waited: no RTMP decode, no run`);
        onKeyLookup = null;
        await undo(w);
    }
    // WebRTC: the change lands while the look waits for the video producer: no SFU consumer, and no RTMP fallback decode.
    for (const [what, change, undo] of changes) {
        await resetLooks(W);
        const w = await worker(users.gate, W);
        let landed = false;
        onProducerWait = async () => { await change(w); landed = true; };
        await look(w);
        await capturesDone();
        assert.ok(landed, `${what}: the change landed during the producer wait`);
        assert.deepStrictEqual([consumers, ffmpeg.length, frameRuns()], [[], 0, 0], `${what} while the look waited: no SFU consumer, no decode, no run`);
        onProducerWait = null;
        await undo(w);
    }

    // Timeline off, transcription on: a Pause landing during the frame run never captures fresh audio.
    transcribing = true;
    await resetLooks(R);
    let w = await worker(users.gate, R);
    onFrameRun = async () => { w.paused = true; engine.channelControl.set(users.gate, { paused: true, seq: 3, pending: 0 }); };
    await look(w);
    await capturesDone();
    assert.deepStrictEqual(ffmpeg.map((f) => f.kind), ['frame'], 'paused during the frame run: no audio decode after it');
    assert.deepStrictEqual(runs.map((r) => r.workflow), ['live.stream.describe_frame'], 'and no overview run');
    engine.channelControl.delete(users.gate);
    // The audio grab itself asks its gate at the SFU boundary.
    consumers.length = 0;
    let open = true;
    onProducerWait = async () => { open = false; };
    const wav = await require('../server/ai/stream-audio').captureAudioChunk(await db.getStreamById(W), 12, { beforeCapture: async () => open });
    assert.deepStrictEqual([wav, consumers], [null, []], 'audio: a gate closed during the producer wait opens no SFU consumer');
    onProducerWait = null;
    // Control: with nothing changed, the look does take its audio chunk.
    await resetLooks(R);
    await look(await worker(users.gate, R));
    await capturesDone();
    assert.deepStrictEqual(ffmpeg.map((f) => f.kind), ['frame', 'audio'], 'control: an undisturbed look decodes its audio chunk');
    transcribing = false;

    // Stream Memory switched off during the frame decode: no paid frame run, for a look and for the site's own memory.
    await resetLooks(R);
    onFrameDecode = async () => { memoryOn = false; };
    await look(await worker(users.gate, R));
    await capturesDone();
    assert.deepStrictEqual([ffmpeg.map((f) => f.kind), runs.length], [['frame'], 0], 'Stream Memory off during a look\'s decode: no run');
    memoryOn = true;
    await resetLooks(R);
    onFrameDecode = async () => { memoryOn = false; };
    await memoryJob.captureMemoryNow(await db.getStreamById(R), { allowFfmpeg: true, reason: 'periodic' });
    await capturesDone();
    assert.deepStrictEqual([ffmpeg.map((f) => f.kind), runs.length], [['frame'], 0], 'Stream Memory off during the site\'s own decode: no run');
    memoryOn = true;

    db.getUserById = realGetUser;
    global.fetch = realFetch;
    console.log('ai-viewers-look-spend: looks in flight hold the streamer\'s and the global viewers cap; a delayed look rechecks Pause, Stop, Kill, consent and Stream Memory before its RTMP decode, SFU consumer, audio and billed runs');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
