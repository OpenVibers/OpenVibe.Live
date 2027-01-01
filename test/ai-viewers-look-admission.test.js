'use strict';
// 12-21 (review of #1612 on 33f70190): a look the AI viewers pay for, through the real engine fences, the real memory
// pipeline (stream-memory-job, ai-analysis) and the real ai-service, on the real test database. Only the edges leave
// the process: the frame grab and OpenVibe.AI's POST /api/v1/runs are fakes the test holds open or answers.
//   1. a legacy Off (vision_enabled 0) stays Off; only a row that never chose (NULL, migration 0085) takes the
//      periodic default; a legacy opt-in and a saved policy keep their meaning
//   2. the streamer's daily cap holds the look's frame AND overview runs (OpenVibe.AI's per-streamer cap covers only
//      live.viewers.*): a look reserves room for both before its grab (review of #1612 on 93a58326), so no grab and no
//      run once the cap has no room for a look, and no overview after a frame run that cost more than its estimate;
//      each run goes out with what the look has left as its max_cost_usd (review of #1612 on 819923ce), so at the
//      smallest remainder a look is admitted at, a frame that would cost more than that settles at the cap, not past it
//   3. a look pending when the streamer pauses, the worker stops, Kill turns on, or the channel turns its viewers or
//      seeing off never grabs a frame (before the grab) or sends a billable run (during the grab)
const assert = require('assert');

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
    // A paid look follows that rule too: made private while the frame is grabbed, the frame is not sent (section 3).
    let recording = 'public';
    require('../server/media-client').listVods = async () => ({ vods: [{ id: 1, visibility: recording }] });
    const raw = db.getDb();
    const users = { fresh: 971, legacyOff: 972, legacyOn: 973, settingsOnly: 976, cap: 974, pause: 975 };
    for (const [name, id] of Object.entries(users)) {
        await raw.prepare('INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)')
            .run(id, `look${name.toLowerCase()}`, name, `look${name}`.padEnd(32, 'k'));
        await db.ensureChannel(id);
    }

    // ── 1. The legacy column ────────────────────────────────────
    const settingsMod = require('../server/ai/viewers/settings');
    await db.upsertChannelAiConfig(users.fresh, { enabled: 1 });                        // never chose
    await db.upsertChannelAiConfig(users.legacyOff, { enabled: 1, vision_enabled: 0 }); // the old switch, off (PUT /config)
    await db.upsertChannelAiConfig(users.legacyOn, { enabled: 1, vision_enabled: 1 });  // the old switch, on
    await settingsMod.updateSettings(users.settingsOnly, { tone: 'cozy' });              // a row made by a settings save
    assert.strictEqual((await settingsMod.getSettings(users.legacyOff)).vision_policy, 'off', 'a legacy Off stays Off (never a paid look)');
    assert.strictEqual((await settingsMod.getSettings(users.fresh)).vision_policy, 'periodic', 'a row that never chose takes the default');
    assert.strictEqual((await settingsMod.getSettings(users.settingsOnly)).vision_policy, 'periodic', 'a settings-only row never chose either');
    assert.strictEqual((await settingsMod.getSettings(users.legacyOn)).vision_policy, 'when_addressed', 'a legacy opt-in keeps its meaning');
    await settingsMod.updateSettings(users.legacyOff, { vision_policy: 'periodic' });
    assert.strictEqual((await settingsMod.getSettings(users.legacyOff)).vision_policy, 'periodic', 'a saved policy wins over the legacy column');

    // ── The edges: OpenVibe.AI and the frame grab ───────────────
    await db.setSetting('ai_enabled', 'true');
    require('../server/ai/transcribe').available = () => false;
    require('../server/net/network-principal').serviceHeaders = async () => ({ Authorization: 'Bearer test' });
    require('../server/ai/byo-credentials').subjectOf = async () => null;
    const runs = [];
    let frameCost = 0.001;
    const realFetch = global.fetch;
    global.fetch = async (url, init = {}) => {
        if (!/\/api\/v1\/runs\?/.test(String(url))) return realFetch(url, init);
        const body = JSON.parse(init.body);
        runs.push(body);
        const frame = body.workflow === 'live.stream.describe_frame';
        // A run costs at most the max_cost_usd it was sent with: OpenVibe.AI clamps a run whose cost it holds to it.
        const ceiling = body.max_cost_usd != null ? Number(body.max_cost_usd) : Infinity;
        const run = {
            id: `run_${runs.length}`, status: 'succeeded', workflow: { key: body.workflow }, provenance: { model: 'test' },
            usage: { cost_usd: Math.min(frame ? frameCost : 0.001, ceiling), tokens_in: 10, tokens_out: 10 },
            output: frame ? { description: 'a cutting board with garlic', tags: ['cooking'], worthy: false } : { overview: 'cooking pork bowls', category: 'irl', tags: [] },
        };
        return new Response(JSON.stringify({ run }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const workflows = () => runs.map((r) => r.workflow);
    let grabs = 0;
    let frame = async () => 'data:image/jpeg;base64,AAAA';
    require('../server/ai/stream-vision').captureFrame = (...a) => { grabs++; return frame(...a); };
    const ai = require('../server/ai/ai-analysis');
    ai.streamMemoryEnabled = async () => true;
    ai.transcriptionEnabled = async () => false;
    require('../server/ai/viewers/poster').log = async () => {};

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

    const engine = require('../server/ai/viewers/engine');
    // A look may take 12 s before it is aborted. Here every read it makes goes to a database in this process (PGlite),
    // and on a busy machine one look took 17 s (12-31): aborted half way, it ran its frame and not its overview. The test
    // waits for each look to be over (capturesDone), so the limit is set where only a look that hangs reaches it.
    engine.visionDeadlineMs = 60000;
    const hourAgo = new Date(Date.now() - 3600000).toISOString().replace('T', ' ').slice(0, 19);
    const liveStream = async (uid) => {
        const id = (await db.run('INSERT INTO streams (user_id, is_live, title, started_at) VALUES (?, 1, ?, ?) RETURNING id', [uid, 'cooking', hourAgo])).lastInsertRowid;
        // Its media arrived: the stream's current publication, which every look's capture rechecks (stream-memory-job).
        await db.noteStreamMedia(id);
        await db.addStreamMemory({ stream_id: id, user_id: uid, offset_seconds: 0, description: 'an empty kitchen', tags: [] });
        return id;
    };
    const resetLooks = async (streamId) => { await db.run('DELETE FROM stream_memories WHERE stream_id = ? AND offset_seconds > 0', [streamId]); runs.length = 0; grabs = 0; };
    const worker = async (uid, streamId) => {
        const w = {
            streamId, userId: uid, stream: await db.getStreamById(streamId), cfg: await db.getChannelAiConfig(uid), settings: await settingsMod.getSettings(uid),
            bots: [], intents: [], paused: false, stopped: false, lastPeriodicVisionAt: 0, lastRealInputAt: Date.now(), mode: 'normal',
            scheduler: { clear() {}, stop() {} },
        };
        engine.workers.set(streamId, w);
        return w;
    };

    // ── 2. The streamer's daily cap holds the frame and the overview ─────
    await db.upsertChannelAiConfig(users.cap, { enabled: 1, use_shared_key: 1, daily_budget_cents: 3 });   // $0.03 a day
    await settingsMod.updateSettings(users.cap, { hear_enabled: true });                                    // may roll up overviews
    // $0.01 already spent: $0.02 left, the smallest remainder a look (2 x the $0.01 run estimate) is admitted at.
    await db.recordAiUsage({ kind: 'ai_viewers', cost_usd: 0.01, owner_user_id: users.cap, source: 'ai_viewers', provider: 'openvibe-ai' });
    const capStream = await liveStream(users.cap);
    frameCost = 0.025;                                   // what the frame would cost unbounded: past the $0.03 cap
    await resetLooks(capStream);
    await engine._maybeVision(await worker(users.cap, capStream), true, { mode: 'normal' });
    await capturesDone();
    assert.deepStrictEqual(workflows(), ['live.stream.describe_frame'], 'the frame ran; the overview after it spent the cap did not');
    assert.strictEqual(runs[0].max_cost_usd, '0.020000000', 'the frame was sent with the $0.02 the look had left as its ceiling');
    assert.ok(/^live\.look\./.test(runs[0].idempotency_key || ''), 'and with an idempotency key');
    const capSpent = await db.getAiCostTodayForUser(users.cap, 'ai_viewers');
    assert.ok(capSpent <= 0.03 + 1e-9, `the streamer's daily cap held: $${capSpent} of $0.03 (an unbounded frame settled $0.035)`);
    assert.ok(Math.abs(capSpent - 0.03) < 1e-9, 'only the frame was billed to the streamer, at its ceiling');
    await resetLooks(capStream);
    await engine._maybeVision(await worker(users.cap, capStream), true, { mode: 'normal' });
    await capturesDone();
    assert.deepStrictEqual([grabs, workflows()], [0, []], 'over the daily cap: no frame grab and no run, even for an addressed look');
    engine.workers.delete(capStream);
    frameCost = 0.001;

    // ── 3. A pending look rechecks Pause, Stop, Kill and consent ─────────
    await db.upsertChannelAiConfig(users.pause, { enabled: 1, use_shared_key: 1, daily_budget_cents: 500 });
    await settingsMod.updateSettings(users.pause, { hear_enabled: true });
    const S = await liveStream(users.pause);
    const periodicLook = async (w) => { await engine._maybeVision(w, false, { mode: 'normal' }); };

    // Control: nothing changes, so the look runs and bills the streamer.
    await resetLooks(S);
    await periodicLook(await worker(users.pause, S));
    await capturesDone();
    assert.deepStrictEqual([grabs, workflows()], [1, ['live.stream.describe_frame', 'live.stream.summarize']], 'control: an undisturbed look runs (its frame, then the first overview)');
    assert.deepStrictEqual(runs[0].attribution, { service: 'live', type: 'user', id: String(users.pause) }, 'billed to the streamer');

    // Paused right after the look was started: no frame grab at all.
    await resetLooks(S);
    let w = await worker(users.pause, S);
    await periodicLook(w);
    w.paused = true; engine.channelControl.set(users.pause, { paused: true, seq: 1, pending: 0 });
    await capturesDone();
    assert.deepStrictEqual([grabs, workflows()], [0, []], 'paused before the grab: no grab, no run');
    engine.channelControl.delete(users.pause);

    // Changes that land while the frame is being grabbed: no billable run.
    const during = [
        ['Pause', (x) => { x.paused = true; engine.channelControl.set(users.pause, { paused: true, seq: 2, pending: 0 }); }, () => { engine.channelControl.delete(users.pause); }],
        ['Stop', (x) => { x.stopped = true; engine.workers.delete(S); }, () => {}],
        ['Kill', async () => { await db.setSetting('ai_viewers_enabled', 'false'); }, async () => { await db.setSetting('ai_viewers_enabled', 'true'); }],
        ['viewers off', async () => { await db.upsertChannelAiConfig(users.pause, { enabled: 0 }); }, async () => { await db.upsertChannelAiConfig(users.pause, { enabled: 1 }); }],
        ['seeing off', async () => { await settingsMod.updateSettings(users.pause, { vision_policy: 'off' }); }, async () => { await settingsMod.updateSettings(users.pause, { vision_policy: 'periodic' }); }],
        ['own key gone', async () => { await db.upsertChannelAiConfig(users.pause, { use_shared_key: 0 }); }, async () => { await db.upsertChannelAiConfig(users.pause, { use_shared_key: 1 }); }],
        ['the recording made private', () => { recording = 'private'; }, () => { recording = 'public'; }],
        ['the recording unreadable', () => { recording = null; }, () => { recording = 'public'; }],
    ];
    for (const [what, change, undo] of during) {
        await resetLooks(S);
        w = await worker(users.pause, S);
        let release, grabbing = false;
        frame = () => { grabbing = true; return new Promise((r) => { release = r; }); };
        await periodicLook(w);
        await until(() => grabbing, `${what}: the frame grab started`);
        await change(w);
        release('data:image/jpeg;base64,AAAA');
        await capturesDone();
        assert.deepStrictEqual(workflows(), [], `${what} during the grab: no billable run`);
        await undo(w);
        frame = async () => 'data:image/jpeg;base64,AAAA';
    }

    // Undone, the same look runs again (the fences read the current state, not a sticky one).
    await resetLooks(S);
    await periodicLook(await worker(users.pause, S));
    await capturesDone();
    assert.deepStrictEqual(workflows(), ['live.stream.describe_frame'], 'after every change is undone, a look runs again');

    // ── 4. A cap lowered after the look was admitted bounds its runs (12-23) ─────
    // The look reserved 2 run estimates under the old cap; the streamer (or the admin, for the global viewers cap)
    // lowers it while the frame is being grabbed. The frame run must go out with no more than the room the cap has NOW
    // (or not at all), never with the ceiling the old cap allowed.
    const budget = require('../server/ai/viewers/budget');
    const lowered = [
        ['the streamer\'s daily cap', 977, async (cents) => { await db.upsertChannelAiConfig(977, { daily_budget_cents: cents }); }, async (uid) => await db.getAiCostTodayForUser(uid, 'ai_viewers')],
        ['the global viewers cap', 978, async (cents) => { await db.setSetting('ai_viewers_global_cap_usd_per_day', String(cents / 100)); }, async () => await budget.globalViewerSpendToday()],
    ];
    for (const [what, uid, lower, spentNow] of lowered) {
        await raw.prepare('INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)')
            .run(uid, `lookcap${uid}`, `cap${uid}`, `lookcap${uid}`.padEnd(32, 'k'));
        await db.ensureChannel(uid);
        await db.upsertChannelAiConfig(uid, { enabled: 1, use_shared_key: 1, daily_budget_cents: 500 });
        await settingsMod.updateSettings(uid, { hear_enabled: false });
        const L = await liveStream(uid);
        const est = await budget.lookRunEstimate();
        const before = await spentNow(uid);
        // The new cap leaves room for exactly 1.5 run estimates: a run is still admitted, with that room as its ceiling.
        const newCapCents = Math.ceil((before + 1.5 * est) * 100);
        const room = newCapCents / 100 - before;
        frameCost = 2 * est;                              // what the frame would cost under the ceiling the old cap allowed
        await resetLooks(L);
        let release, grabbing = false;
        frame = () => { grabbing = true; return new Promise((r) => { release = r; }); };
        await engine._maybeVision(await worker(uid, L), false, { mode: 'normal' });   // a periodic look: it runs in the background
        await until(() => grabbing, `${what}: the frame grab started`);
        await lower(newCapCents);
        release('data:image/jpeg;base64,AAAA');
        await capturesDone();
        frame = async () => 'data:image/jpeg;base64,AAAA';
        assert.deepStrictEqual(workflows(), ['live.stream.describe_frame'], `${what} lowered: the frame still runs within the room left`);
        assert.ok(Number(runs[0].max_cost_usd) <= room + 1e-9, `${what} lowered during the grab: the frame was sent with at most the $${room.toFixed(4)} the cap has now, not $${runs[0].max_cost_usd}`);
        const after = await spentNow(uid);
        assert.ok(after <= newCapCents / 100 + 1e-9, `${what} lowered during the grab: $${after} settled against a $${newCapCents / 100} cap`);
        engine.workers.delete(L);
        if (what === 'the global viewers cap') await db.setSetting('ai_viewers_global_cap_usd_per_day', '0');
        frameCost = 0.001;
    }

    global.fetch = realFetch;
    console.log('ai-viewers-look-admission: legacy Off stays Off; the daily cap holds frame and overview runs; a pending look rechecks Pause, Stop, Kill, consent and payer before the grab and before billing');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
