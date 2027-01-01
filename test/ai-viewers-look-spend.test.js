'use strict';
// 12-21 (review of #1612 on e5386dfa): an AI viewers' look, through the real engine, memory pipeline (stream-memory-job,
// ai-analysis, ai-service), budget, frame grab (stream-vision) and audio grab (stream-audio), on the real test database.
// Only the edges are fakes: ffmpeg (child_process.spawn), the SFU, and OpenVibe.AI's POST /api/v1/runs.
//   1. one reservation per look (12-21, review of #1612 on 93a58326): the look's frame AND overview together never
//      settle past the streamer's daily cap or the global viewers cap, alone or beside other looks; a paid failure's
//      known cost is recorded and counted; a run sent whose cost never became known stays held for the day; a run
//      refused before it ran gives its room back
//   2. delayed work rechecks at the capture and billing boundaries: a Pause, Stop, Kill or viewers-off landing while a
//      look waits never starts the frame's RTMP decode or SFU consumer; a Pause landing during the frame run never
//      captures fresh audio; a Pause landing while the dispatch reads the Stream Memory switch sends no run; Stream
//      Memory switched off during the frame grab never sends the paid frame run
//   3. Hearing Off keeps a look seeing-only (review of #1612 on 93a58326): no audio chunk, no speech read into its
//      memory, no overview (its run reads the stream's speech), also when Hearing is switched off mid-look
//   4. (review of #1612 on 819923ce) every look run is sent with its ceiling (max_cost_usd) and an idempotency key, and
//      that ceiling is in ai_usage before the POST: a lost run's ceiling still counts after a restart (a fresh budget
//      module); a global spend that cannot be read admits no look; a run settled above its ceiling stops looks on the
//      site's AI for the day; a look its payer refuses never joins a capture already running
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
// Asked until it holds, for up to a minute: a count of turns was a clock, and on a busy machine it ran out first.
async function until(cond, what) {
    for (const end = Date.now() + 60000; Date.now() < end;) { if (cond()) return; await turn(); }
    if (!cond()) throw new Error(`never happened: ${what}`);
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    // Media says the stream's recording is public now: its live frames may go (main's #1894, server/ai/frame-visibility.js).
    require('../server/media-client').listVods = async () => ({ vods: [{ id: 1, visibility: 'public' }] });
    const raw = db.getDb();
    const users = { slots: 981, g1: 982, g2: 983, gate: 984, fail: 985, edge: 986, unk: 987, g3: 988, brk: 989 };
    for (const [name, id] of Object.entries(users)) {
        await raw.prepare('INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)')
            .run(id, `spend${name.toLowerCase()}`, name, `spend${name}`.padEnd(32, 'k'));
        await db.ensureChannel(id);
    }

    // ── OpenVibe.AI: each run answers at once, or is held open by the test ──────────
    await db.setSetting('ai_enabled', 'true');
    require('../server/ai/transcribe').available = () => false;
    require('../server/ai/byo-credentials').subjectOf = async () => null;
    const runs = [];
    let frameCost = 0.001;
    let overviewCost = 0.001;
    let holdFrames = false;
    const held = [];
    // The next frame run: { refuse: 429 } (refused before it ran), { failedCost } (ran, failed, cost money), 'lost'
    // (sent; no answer ever came back), { overCeiling } (billed that much, whatever max_cost_usd said). Otherwise a run
    // costs at most the max_cost_usd it was sent with, as OpenVibe.AI clamps a run whose cost it holds.
    let nextFrame = null;
    let onFrameRun = null;
    const realFetch = global.fetch;
    global.fetch = async (url, init = {}) => {
        if (!/\/api\/v1\/runs\?/.test(String(url))) return realFetch(url, init);
        const body = JSON.parse(init.body);
        runs.push(body);
        const isFrame = body.workflow === 'live.stream.describe_frame';
        const mode = isFrame ? nextFrame : null;
        if (isFrame) nextFrame = null;
        if (mode === 'lost') throw new Error('test: the connection dropped after the run was sent');
        if (mode && mode.refuse) return new Response(JSON.stringify({ code: 'quota' }), { status: mode.refuse, headers: { 'Content-Type': 'application/json' } });
        const ceiling = body.max_cost_usd != null ? Number(body.max_cost_usd) : Infinity;
        const billed = (usd) => (mode && mode.overCeiling ? mode.overCeiling : Math.min(usd, ceiling));
        if (mode && mode.failedCost) {
            const run = { id: `run_${runs.length}`, status: 'failed', workflow: { key: body.workflow }, provenance: { model: 'test' }, error: { code: 'provider.bad_output' },
                usage: { cost_usd: billed(mode.failedCost), tokens_in: 10, tokens_out: 10 } };
            return new Response(JSON.stringify({ run }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        const run = {
            id: `run_${runs.length}`, status: 'succeeded', workflow: { key: body.workflow }, provenance: { model: 'test' },
            usage: { cost_usd: billed(isFrame ? frameCost : overviewCost), tokens_in: 10, tokens_out: 10 },
            output: isFrame ? { description: 'a cutting board with garlic', tags: ['cooking'], worthy: false } : { overview: 'cooking pork bowls', category: 'irl', tags: [] },
        };
        if (isFrame && onFrameRun) { const f = onFrameRun; onFrameRun = null; await f(); }
        if (isFrame && holdFrames) await new Promise((r) => held.push(r));
        return new Response(JSON.stringify({ run }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const frameRuns = () => runs.filter((r) => r.workflow === 'live.stream.describe_frame').length;
    const workflows = () => runs.map((r) => r.workflow);

    // A hook run once by the Stream Memory switch read that follows the next service-token read (the dispatch's guard).
    let onDispatchMemoryRead = null, dispatching = false;
    const principal = require('../server/net/network-principal');
    principal.serviceHeaders = async () => { if (onDispatchMemoryRead) dispatching = true; return { Authorization: 'Bearer test' }; };
    const ai = require('../server/ai/ai-analysis');
    let memoryOn = true;
    ai.streamMemoryEnabled = async () => {
        if (dispatching && onDispatchMemoryRead) { const f = onDispatchMemoryRead; onDispatchMemoryRead = null; dispatching = false; await f(); }
        return memoryOn;
    };
    let timelineOn = false;
    let transcribing = false;
    ai.transcriptionEnabled = async () => transcribing;
    require('../server/ai/timeline-job').timelineEnabled = async () => timelineOn;
    require('../server/ai/viewers/poster').log = async () => {};
    const vision = require('../server/ai/stream-vision');
    const realCaptureFrame = vision.captureFrame;
    const stubFrame = async () => 'data:image/jpeg;base64,AAAA';

    const memoryJob = require('../server/ai/stream-memory-job');
    const realCapture = memoryJob.captureMemoryNow;
    const captures = [];
    memoryJob.captureMemoryNow = (...a) => { const p = realCapture(...a); captures.push(p); return p; };
    // A look is over when the engine says so: a periodic look runs in the background, and the engine keeps it in
    // pendingLooks until it has settled. It used to be 20 turns, and on a busy machine the look's first database reads
    // took longer, so a look still to come was taken for none (seen 12-31).
    const capturesDone = async () => {
        while (engine.pendingLooks.size || captures.length) {
            await Promise.all([...engine.pendingLooks]);
            while (captures.length) await captures.shift();
        }
    };

    const settingsMod = require('../server/ai/viewers/settings');
    const engine = require('../server/ai/viewers/engine');
    // A look may take 12 s before it is aborted. Here every read it makes goes to a database in this process (PGlite),
    // and on a busy machine one look took 17 s (12-31): aborted half way, it ran its frame and not its overview. The test
    // waits for each look to be over (capturesDone), so the limit is set where only a look that hangs reaches it.
    engine.visionDeadlineMs = 60000;
    const hourAgo = new Date(Date.now() - 3600000).toISOString().replace('T', ' ').slice(0, 19);
    const liveStream = async (uid, protocol = 'webrtc') => {
        const id = (await db.run('INSERT INTO streams (user_id, is_live, title, started_at, protocol) VALUES (?, 1, ?, ?, ?) RETURNING id', [uid, 'cooking', hourAgo, protocol])).lastInsertRowid;
        // Its media arrived: the stream's current publication, which every look's capture rechecks (stream-memory-job).
        await db.noteStreamMedia(id);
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

    const budget = require('../server/ai/viewers/budget');
    const preSpend = async (uid, usd) => { await db.recordAiUsage({ kind: 'test', cost_usd: usd, owner_user_id: uid, source: 'ai_viewers', provider: 'openvibe-ai' }); };
    const near = (a, b) => Math.abs(a - b) < 1e-9;
    vision.captureFrame = stubFrame;
    assert.strictEqual(budget.LOOK_RUNS * budget.LOOK_RUN_FLOOR_USD, 0.02, 'a look reserves two runs at $0.01 each before any run settled higher');

    // Section 1's channels hear (Hearing On), so a look may roll up its overview; their audio is off (no transcription).
    const hearingChannel = async (uid, cents) => {
        await db.upsertChannelAiConfig(uid, { enabled: 1, use_shared_key: 1, daily_budget_cents: cents });
        await settingsMod.updateSettings(uid, { hear_enabled: true });
    };
    // ── 1a. A run refused before it ran gives its room back; a paid failure's known cost is recorded ──
    await hearingChannel(users.fail, 3);   // $0.03 a day
    const F = await liveStream(users.fail);
    await resetLooks(F);
    nextFrame = { refuse: 429 };
    await look(await worker(users.fail, F));
    await capturesDone();
    assert.deepStrictEqual([frameRuns(), await spent(users.fail)], [1, 0], 'the refused frame run was sent and cost nothing');
    await resetLooks(F);
    nextFrame = { failedCost: 0.004 };
    await look(await worker(users.fail, F));
    await capturesDone();
    assert.deepStrictEqual(workflows(), ['live.stream.describe_frame'], 'a refused run gave its room back: the next look ran (and failed)');
    assert.ok(near(await spent(users.fail), 0.004), `a failed run that cost money is recorded against the streamer (recorded ${await spent(users.fail)})`);
    engine.workers.delete(F);

    // ── 1b. Two slots of one streamer at once: the second look does not fit beside the first ──
    await hearingChannel(users.slots, 3);   // $0.03 a day
    const A = await liveStream(users.slots);
    const B = await liveStream(users.slots);
    await resetLooks(A, B);
    frameCost = 0.006;
    holdFrames = true;
    await look(await worker(users.slots, A));
    await until(() => held.length === 1, 'slot A sent its frame run');
    await secondLook(users.slots, B);
    assert.strictEqual(frameRuns(), 1, 'slot B was held back: slot A\'s look holds $0.02 of the $0.03');
    holdFrames = false;
    while (held.length) held.shift()();
    await capturesDone();
    assert.deepStrictEqual(workflows(), ['live.stream.describe_frame', 'live.stream.summarize'], 'slot A ran its frame and overview');
    assert.ok(near(await spent(users.slots), 0.007), `the streamer's cap held across both slots (settled ${await spent(users.slots)})`);
    engine.workers.delete(A); engine.workers.delete(B);

    // ── 1c. One look alone: its frame and overview together never settle past the streamer's cap ──
    await hearingChannel(users.edge, 4);    // $0.04 a day
    await preSpend(users.edge, 0.025);
    const E = await liveStream(users.edge);
    await resetLooks(E);
    frameCost = 0.008; overviewCost = 0.008;
    await look(await worker(users.edge, E));
    await capturesDone();
    assert.deepStrictEqual([ffmpeg.length, workflows()], [0, []], '$0.025 of $0.04 spent: a look needing $0.02 is not admitted');
    assert.ok(await spent(users.edge) <= 0.04 + 1e-9, `the streamer's cap held (settled ${await spent(users.edge)})`);
    engine.workers.delete(E);

    // ── 1d. The global viewers cap: two streamers at once, and one look alone ──
    await hearingChannel(users.g1, 500);
    await hearingChannel(users.g2, 500);
    await hearingChannel(users.g3, 500);
    const G1 = await liveStream(users.g1);
    const G2 = await liveStream(users.g2);
    const G3 = await liveStream(users.g3);
    let globalBefore = await budget.globalViewerSpendToday();
    await db.setSetting('ai_viewers_global_cap_usd_per_day', String(globalBefore + 0.03));
    await resetLooks(G1, G2);
    frameCost = 0.006; overviewCost = 0.001;
    holdFrames = true;
    await look(await worker(users.g1, G1));
    await until(() => held.length === 1, 'the first streamer sent its frame run');
    await secondLook(users.g2, G2);
    assert.strictEqual(frameRuns(), 1, 'the second streamer was held back while the first look held its room');
    holdFrames = false;
    while (held.length) held.shift()();
    await capturesDone();
    assert.strictEqual(frameRuns(), 1, 'only one frame run across the two streamers');
    assert.ok(await budget.globalViewerSpendToday() - globalBefore <= 0.03 + 1e-9, 'the global viewers cap held');
    // Alone, with $0.015 left under the global cap: the frame and overview ($0.009 each) would settle $0.018.
    globalBefore = await budget.globalViewerSpendToday();
    await db.setSetting('ai_viewers_global_cap_usd_per_day', String(globalBefore + 0.015));
    await resetLooks(G3);
    frameCost = 0.009; overviewCost = 0.009;
    await look(await worker(users.g3, G3));
    await capturesDone();
    assert.ok(await budget.globalViewerSpendToday() - globalBefore <= 0.015 + 1e-9, `a lone look stays under the global viewers cap (settled ${await budget.globalViewerSpendToday() - globalBefore})`);
    assert.deepStrictEqual(workflows(), [], 'it does not fit, so it never runs');
    await db.setSetting('ai_viewers_global_cap_usd_per_day', '0');
    engine.workers.delete(G1); engine.workers.delete(G2); engine.workers.delete(G3);

    // ── 1e. A frame that costs more than its estimate leaves no room for the overview ──
    await db.run('DELETE FROM ai_usage WHERE owner_user_id = ?', [users.edge]);
    await preSpend(users.edge, 0.015);                                   // $0.015 of $0.04: a $0.02 look fits
    await resetLooks(E);
    frameCost = 0.012; overviewCost = 0.015;
    await look(await worker(users.edge, E));
    await capturesDone();
    assert.deepStrictEqual(workflows(), ['live.stream.describe_frame'], 'the frame ran; the overview did not fit in what the look had left');
    assert.ok(near(await spent(users.edge), 0.027), `frame and overview stayed under the streamer's cap (settled ${await spent(users.edge)})`);
    engine.workers.delete(E);
    // The run estimate is now $0.012: a look reserves $0.024.

    // ── 1f. A run sent whose cost never became known stays held for the day ──
    await hearingChannel(users.unk, 3);     // $0.03 a day
    const U = await liveStream(users.unk);
    await resetLooks(U);
    frameCost = 0.001; overviewCost = 0.001;
    nextFrame = 'lost';
    await look(await worker(users.unk, U));
    await capturesDone();
    const lost = runs[0];
    assert.strictEqual(frameRuns(), 1, 'the frame run was sent and no answer came back');
    assert.strictEqual(lost.max_cost_usd, '0.024000000', 'it was sent with the whole look ($0.024) as its ceiling');
    assert.ok(/^live\.look\.[0-9a-f-]{36}$/.test(lost.idempotency_key), `and with an idempotency key (${lost.idempotency_key})`);
    const lostRow = await db.get('SELECT cost_usd, cost_ceiling_usd, settled_at FROM ai_usage WHERE run_key = ?', [lost.idempotency_key]);
    assert.ok(lostRow && near(lostRow.cost_usd, 0.024) && near(lostRow.cost_ceiling_usd, 0.024) && lostRow.settled_at === null,
        `its ceiling is in ai_usage under that key, unsettled (${JSON.stringify(lostRow)})`);
    assert.ok(near(await spent(users.unk), 0.024), 'and the streamer\'s spend counts it');
    await resetLooks(U);
    await look(await worker(users.unk, U));
    await capturesDone();
    assert.deepStrictEqual([ffmpeg.length, workflows()], [0, []], 'its $0.024 stays held: $0.024 + $0.024 does not fit under $0.03');
    engine.workers.delete(U);
    // ── 4a. A restart forgets nothing: a fresh budget module (a new process's memory) still counts the lost run ──
    const budgetPath = require.resolve('../server/ai/viewers/budget');
    delete require.cache[budgetPath];
    const restarted = require('../server/ai/viewers/budget');
    assert.notStrictEqual(restarted, budget, 'a fresh budget module');
    const afterRestart = await restarted.reserveLook(users.unk);
    assert.strictEqual(afterRestart, null, 'after a restart the lost run\'s ceiling still holds the streamer\'s cap: no look admitted');
    assert.ok(near(await restarted.lookRunEstimate(), 0.012), 'and the run estimate is read back from the settled runs, not reset to the floor');
    require.cache[budgetPath] = { id: budgetPath, filename: budgetPath, loaded: true, exports: budget };
    frameCost = 0.001; overviewCost = 0.001;

    // ── 4b. A global viewers spend that cannot be read admits no look ──
    await db.setSetting('ai_viewers_global_cap_usd_per_day', '1000');
    const realGet = db.get;
    db.get = async (sql, params) => { if (/SUM\(cost_usd\).*<> 'byo'/s.test(sql)) throw new Error('test: the read failed'); return realGet(sql, params); };
    await resetLooks(G3);
    await look(await worker(users.g3, G3));
    await capturesDone();
    db.get = realGet;
    assert.deepStrictEqual([ffmpeg.length, workflows()], [0, []], 'the global spend could not be read: no look (it used to count as $0)');
    await resetLooks(G3);
    await look(await worker(users.g3, G3));
    await capturesDone();
    assert.strictEqual(frameRuns(), 1, 'control: with the read back, the look runs');
    await db.setSetting('ai_viewers_global_cap_usd_per_day', '0');

    // ── 4c. A run billed above its ceiling stops looks on the site's AI for the rest of the day ──
    await hearingChannel(users.brk, 500);
    const K = await liveStream(users.brk);
    await resetLooks(K);
    nextFrame = { overCeiling: 0.05 };
    await look(await worker(users.brk, K));
    await capturesDone();
    assert.deepStrictEqual(workflows(), ['live.stream.describe_frame'], 'the frame went out with a $0.024 ceiling and was billed $0.05');
    const broke = await db.get('SELECT id, cost_usd, cost_ceiling_usd FROM ai_usage WHERE run_key = ?', [runs[0].idempotency_key]);
    assert.ok(broke && near(broke.cost_usd, 0.05) && near(broke.cost_ceiling_usd, 0.024), `its known cost replaced the ceiling (${JSON.stringify(broke)})`);
    for (const [uid, sid] of [[users.brk, K], [users.g3, G3]]) {
        await resetLooks(sid);
        await look(await worker(uid, sid));
        await capturesDone();
        assert.deepStrictEqual([ffmpeg.length, workflows()], [0, []], `a ceiling was not kept today: no look for streamer ${uid}`);
    }
    await db.run('DELETE FROM ai_usage WHERE id = ?', [broke.id]);
    await resetLooks(G3);
    await look(await worker(users.g3, G3));
    await capturesDone();
    assert.strictEqual(frameRuns(), 1, 'control: without that row, looks run again');
    engine.workers.delete(K); engine.workers.delete(G3);

    // ── 4d. A look its payer refuses never joins a capture already running ──
    await resetLooks(G3);
    holdFrames = true;
    await look(await worker(users.g3, G3));
    await until(() => held.length === 1, 'a look\'s frame run is out');
    const refusedJoin = realCapture(await db.getStreamById(G3), { meter: { ownerUserId: users.g3, source: 'ai_viewers', guard: async () => false, hears: async () => false, reserve: async () => null } });
    holdFrames = false;
    while (held.length) held.shift()();
    assert.strictEqual(await refusedJoin, false, 'a look whose payer refuses gets nothing from the capture already running');
    await capturesDone();
    engine.workers.delete(G3);

    // ── 2. Delayed work rechecks at the capture and billing boundaries ─────────────
    vision.captureFrame = realCaptureFrame;
    await db.upsertChannelAiConfig(users.gate, { enabled: 1, use_shared_key: 1, daily_budget_cents: 500 });
    await settingsMod.updateSettings(users.gate, { hear_enabled: true });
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

    // A Pause landing while the run's dispatch reads the Stream Memory switch (after its service token): no run. The
    // look's own fence (Pause, Stop, Kill, read with no await after them) is the last thing asked before the POST.
    await resetLooks(R);
    w = await worker(users.gate, R);
    let pausedAtDispatch = false;
    onDispatchMemoryRead = async () => { w.paused = true; engine.channelControl.set(users.gate, { paused: true, seq: 4, pending: 0 }); pausedAtDispatch = true; };
    await look(w);
    await capturesDone();
    assert.ok(pausedAtDispatch, 'the Pause landed during the dispatch\'s Stream Memory read');
    assert.deepStrictEqual(runs.length, 0, 'paused while the dispatch read the Stream Memory switch: no run sent');
    onDispatchMemoryRead = null; dispatching = false;
    engine.channelControl.delete(users.gate);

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

    // ── 3. Hearing Off keeps a look seeing-only ─────────────────────
    const heardRows = async (streamId) => (await db.all('SELECT description FROM stream_memories WHERE stream_id = ? AND offset_seconds > 0', [streamId])).map((m) => m.description);
    const speakAt = async (streamId) => {
        const off = Math.round((Date.now() - new Date(hourAgo.replace(' ', 'T') + 'Z').getTime()) / 1000);
        await db.run('DELETE FROM stream_timeline_events WHERE stream_id = ?', [streamId]);
        await db.run("INSERT INTO stream_timeline_events (stream_id, user_id, kind, start_sec, end_sec, text) VALUES (?, ?, 'speech', ?, ?, ?)", [streamId, users.gate, off - 20, off - 15, 'the garlic goes in now']);
    };
    // Fresh audio: Hearing Off (saved) captures no chunk and rolls up no overview; Hearing On does both.
    transcribing = true;
    await settingsMod.updateSettings(users.gate, { hear_enabled: false });
    await resetLooks(R);
    await look(await worker(users.gate, R));
    await capturesDone();
    assert.deepStrictEqual([ffmpeg.map((f) => f.kind), workflows()], [['frame'], ['live.stream.describe_frame']], 'Hearing Off: the frame only (no audio chunk, no overview reading speech)');
    // Hearing switched off while the frame run is out: the look reads the current setting, so no audio after it.
    await settingsMod.updateSettings(users.gate, { hear_enabled: true });
    await resetLooks(R);
    w = await worker(users.gate, R);
    onFrameRun = async () => { await settingsMod.updateSettings(users.gate, { hear_enabled: false }); };
    await look(w);
    await capturesDone();
    assert.deepStrictEqual(ffmpeg.map((f) => f.kind), ['frame'], 'Hearing switched off mid-look: no audio chunk after it');
    await settingsMod.updateSettings(users.gate, { hear_enabled: true });
    await resetLooks(R);
    await look(await worker(users.gate, R));
    await capturesDone();
    assert.deepStrictEqual(ffmpeg.map((f) => f.kind), ['frame', 'audio'], 'control: Hearing On takes its audio chunk');
    transcribing = false;
    // Speech reads: with the timeline on, Hearing Off stores no heard speech in the look's memory; Hearing On does.
    timelineOn = true;
    await speakAt(R);
    await settingsMod.updateSettings(users.gate, { hear_enabled: false });
    await resetLooks(R);
    await look(await worker(users.gate, R));
    await capturesDone();
    let mems = await heardRows(R);
    assert.ok(mems.length === 1 && !/heard:/.test(mems[0]), `Hearing Off: the look's memory holds no speech (${JSON.stringify(mems)})`);
    assert.ok(!workflows().includes('live.stream.summarize'), 'and no overview run (it sends the stream\'s speech)');
    await settingsMod.updateSettings(users.gate, { hear_enabled: true });
    await resetLooks(R);
    await look(await worker(users.gate, R));
    await capturesDone();
    mems = await heardRows(R);
    assert.ok(mems.length === 1 && /heard: "the garlic goes in now"/.test(mems[0]), `control: Hearing On reads the speech (${JSON.stringify(mems)})`);
    timelineOn = false;

    db.getUserById = realGetUser;
    global.fetch = realFetch;
    console.log('ai-viewers-look-spend: one reservation per look keeps frame + overview under the streamer\'s and the global viewers cap; paid failures are counted, unknown costs stay held; a delayed look rechecks Pause, Stop, Kill, consent and Stream Memory before its decode, consumer, audio and dispatch; Hearing Off is seeing-only');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
