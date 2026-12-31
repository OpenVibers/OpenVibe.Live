'use strict';
// Plan card 68 (AI-MEDIA-02), provider refusal: when OpenVibe.AI refuses an AI viewer run (quota 429, resting 503,
// a failed run), the worker sends it nothing for a while (30 s, doubling, up to 10 min, at least the Retry-After AI
// sent with THAT run) instead of a new billable request at every chat message or nudge. Every admission is fenced
// (director, fast reply, vision, fold); a run that was never sent changes nothing; a run AI took clears the wait
// unless a run admitted after it was refused; queued hard intents are kept. Everything is stubbed: fetch answers
// from a script, no provider call and no chat post leave this test, and no test sleeps (deferred promises only).
//   node test/ai-viewers-refusal-backoff.test.js
const assert = require('assert');
const { createRefusalBackoff, REFUSAL_BASE_MS, REFUSAL_MAX_MS } = require('../server/ai/viewers/refusal');

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const flush = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
// The test ends with process.exit(0). If a step awaits a promise nothing resolves (a stub the engine no longer calls),
// node drains its event loop and would exit 0 half way: that is a failure, not a pass.
process.on('beforeExit', () => { console.error('ai-viewers-refusal-backoff: stalled before the end (a stub was never called)'); process.exit(1); });

(async () => {
    // ── The wait itself, on a fake clock ────────────────────────────────────────────────────────────────
    let t = 1_000_000;
    const b = createRefusalBackoff({ now: () => t });
    assert.strictEqual(b.remainingMs(), 0, 'no refusal yet: may run');
    assert.strictEqual(b.refused(b.begin(), null), REFUSAL_BASE_MS, 'first refusal waits the base');
    t += REFUSAL_BASE_MS - 1;
    assert.strictEqual(b.remainingMs(), 1, 'still waiting one ms before the end');
    t += 1;
    assert.strictEqual(b.remainingMs(), 0, 'may run once the wait is over');
    assert.strictEqual(b.refused(b.begin()), REFUSAL_BASE_MS * 2, 'a second refusal in a row doubles');
    assert.strictEqual(b.refused(b.begin(), { retryAfterMs: 300_000 }), 300_000, "AI's retry-after wins when longer");
    assert.strictEqual(b.refused(b.begin(), { retryAfterMs: 1000 }), 300_000, 'a later, shorter refusal never shortens the wait');
    for (let i = 0; i < 30; i++) b.refused(b.begin());
    assert.strictEqual(b.remainingMs(), REFUSAL_MAX_MS, 'never longer than the cap');
    assert.strictEqual(b.refused(b.begin(), { retryAfterMs: 86_400_000 }), REFUSAL_MAX_MS, 'a huge retry-after is capped too');
    assert.strictEqual(b.succeeded(b.begin()), true);
    assert.strictEqual(b.remainingMs(), 0, 'a run that came back clears the wait');
    assert.strictEqual(b.refused(b.begin(), { retryAfterMs: 'x' }), REFUSAL_BASE_MS, 'after success the next refusal starts from the base; junk retry-after ignored');
    // Overlapping runs: an older success that comes back late must not clear a newer refusal's wait.
    const ob = createRefusalBackoff({ now: () => t });
    const older = ob.begin(), newer = ob.begin();
    ob.refused(newer, null);
    assert.strictEqual(ob.succeeded(older), false, 'an older success does not clear a newer refusal');
    assert.strictEqual(ob.remainingMs(), REFUSAL_BASE_MS, 'the wait stands');
    // The other order: a newer success came back first, then an older refusal: the refusal still counts (cautious side).
    const ob2 = createRefusalBackoff({ now: () => t });
    const first = ob2.begin(), second = ob2.begin();
    ob2.succeeded(second);
    assert.strictEqual(ob2.refused(first, { retryAfterMs: 120_000 }), 120_000, 'a refusal that comes back late still starts the wait');
    assert.strictEqual(ob2.succeeded(ob2.begin()), true, 'a run admitted after it clears it');
    const huge = createRefusalBackoff({ now: () => t });
    assert.strictEqual(huge.refused(huge.begin(), { retryAfterMs: Infinity }), REFUSAL_MAX_MS, 'a retry-after too large for a number is the cap, not the base');
    // One reading of the clock per refusal: a clock that moves on every reading still answers the whole wait it set.
    let tick = 5_000_000;
    const moving = createRefusalBackoff({ now: () => tick++ });
    assert.strictEqual(moving.refused(moving.begin(), null), REFUSAL_BASE_MS, 'a refusal answers its wait as of the same instant');
    const broken = createRefusalBackoff({ now: () => { throw new Error('clock'); }, baseMs: NaN, maxMs: -5 });
    assert.strictEqual(broken.refused(), REFUSAL_BASE_MS, 'bad options, no ticket and a throwing clock fall back safely');

    // ── The engine ──────────────────────────────────────────────────────────────────────────────────────
    const engine = require('../server/ai/viewers/engine');
    const db = require('../server/db/database');
    const settingsMod = require('../server/ai/viewers/settings');
    const director = require('../server/ai/viewers/director');
    const fold = require('../server/ai/viewers/fold');
    const context = require('../server/ai/context');
    const viewerPlan = require('../server/ai/context/viewer-plan');
    const budget = require('../server/ai/viewers/budget');
    const poster = require('../server/ai/viewers/poster');
    const aiService = require('../server/ai/ai-service');
    const llm = require('../server/ai/llm');
    const principal = require('../server/net/network-principal');
    const realPlan = director.plan;
    const realFoldAll = fold.foldAll;
    const pastStreams = require('../server/ai/viewers/past-streams');

    const logs = [];
    let tailCalls = 0, lastTailIntents = [], tailGate = null, visionCalls = 0, frameCalls = 0, posts = 0, enqueued = [];
    settingsMod.getSettings = async () => ({ runtime: { paused: false, muted: [] }, slots: {}, roster_size: 1 });
    settingsMod.isQuietNow = () => false;
    budget.status = async () => ({ mode: 'normal', active: true, reason: null });
    // The fast reply still builds on stablePrefix; the director pass builds on the scoped viewerPlanPrefix / viewerPlanTail.
    context.stablePrefix = async () => ({ text: 'stable', at: Date.now() });
    context.viewerPlanPrefix = () => ({ text: 'stable', hash: 's', at: Date.now(), carries: [] });
    context.viewerPlanTail = async ({ intents }) => {
        tailCalls++;
        lastTailIntents = intents.map(i => i.kind);
        if (tailGate) await tailGate();
        const data = viewerPlan.payload({ chat: { human_style: null, bot_prior_lines: [] }, transcript: [], rundown: [], recentSound: null, intents, mode: 'normal', linesAllowed: 1, botShare: 0 });
        return { data, text: JSON.stringify(data), hash: `h${tailCalls}`, delta: { memoryId: null, newChat: 1, newChatAll: 1, speechLines: 0, latestSound: null },
            threads: [], chatMaxId: 1, sources: {}, senses: { hear: false, see: false }, carries: [] };
    };
    context.heardBlock = async () => ({ text: '', ageMs: null, count: 0 });
    context.seenBlock = async () => ({ text: '', ageMs: null });
    context.wantFreshFrame = async () => { frameCalls++; return false; };
    poster.log = async (_w, entry) => { logs.push(entry); };
    poster.post = async () => { posts++; return 1; };
    db.closeStaleAiViewerThreads = async () => {};
    db.getChannelAiBot = async () => null;
    // "Nothing leaves this computer" (local-only.js) reads the channel's config right before every run and refuses on a
    // failed read: this channel's row, switch off (the default), so the runs below are judged on the refusal wait alone.
    // The channel's AI viewers are on (the engine rechecks its config and slot before every pass and run).
    db.getChannelAiConfig = async () => ({ enabled: 1, use_shared_key: 1, settings_json: '{}' });
    // Each pass also needs the channel's AI consent (no row: the default, on) and the stream's current publication proof.
    db.getChannelByUserId = async () => null;
    db.getCurrentPublishedBroadcast = async (id) => { const cur = engine.workers.get(Number(id)); return cur ? { ...cur.stream, id: Number(id) } : null; };
    // The director pass confirms the broadcast is still current right before its POST (engine _prepareDirectorText)
    // and sends nothing when it cannot: the test stream is current, with no real-chat style (that is its own test).
    db.getCurrentViewerDirectorStream = async (id) => ({ id, started_at: null, broadcast_id: null, style_allowed: false });
    const realMaybeVision = engine._maybeVision.bind(engine);
    engine._maybeVision = async () => { visionCalls++; };
    let provider = null;
    engine._providerFor = async () => provider;
    let killHook = null;
    engine._killActive = async () => { if (killHook) { const h = killHook; killHook = null; await h(); } return false; };
    engine._killSwitch = async () => false;
    engine._scheduleTick = () => {};

    let now = Date.now();
    const bot = { id: 1, username: 'bot1' };
    const mkWorker = () => {
        const w = {
            streamId: 9681, userId: 968, stream: { id: 9681, user_id: 968, is_live: 1, protocol: 'rtmp' }, cfg: { use_shared_key: 1 }, bots: [bot],
            settings: { runtime: { paused: false, muted: [] }, lines_per_tick: 1, react_to_scene_changes: false, react_to_sounds: false,
                director_interval_sec: 20, idle_interval_sec: 60, max_words: 18, mention_fast_path_sec: 0, vision_policy: 'off',
                thread_idle_close_sec: 240, max_thread_turns: 6 },
            intents: [{ kind: 'streamer', text: 'hello chat', soft: false, at: Date.now() }],
            botLines: new Map(), recentLines: [], lastChatId: 0, lastTickAt: 0, nextTickAt: 0, lastRealInputAt: Date.now(), lastSkipLogAt: 0,
            lastPeriodicVisionAt: 0, stats: { ticks: 0, lines: 0, skips: 0, cost: 0 }, paused: false, stopped: false, mode: 'normal',
            scheduler: { botShare: () => 0, pending: () => 0, linesLastMinute: () => 0, enqueue: (lines) => { enqueued.push(...lines); } },
        };
        w.refusal = createRefusalBackoff({ now: () => now });
        engine.workers.set(w.streamId, w);
        db.getStreamById = async () => w.stream;
        return w;
    };
    const fastPath = (w) => engine._fastPath(w, { line: 'hey bot1', bots: ['bot1'], replyTo: 'streamer', msgId: 7 });
    const okPlan = { plan: { skip: true, notes: 'quiet', lines: [], threads_close: [] }, usage: { input: 1, output: 1, cached: 0 }, cost: 0, model: 'm' };

    // ── (1) Real director → ai-run → ai-service, answered by a scripted fetch: each run carries its own hint ──
    process.env.AI_SERVICE = 'on';
    principal.serviceHeaders = async () => ({ Authorization: 'Bearer test' });
    llm.isEnabled = async () => true;
    llm.withinBudget = async () => true;
    aiService.meter = async () => {};
    const fetched = [];
    let fetchScript = [];
    const res = (status, body, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: (k) => headers[String(k).toLowerCase()] ?? null }, json: async () => body });
    global.fetch = async (url, init) => {
        const body = init && init.body ? JSON.parse(init.body) : null;
        fetched.push({ url: String(url), workflow: body && body.workflow });
        const next = fetchScript.shift();
        if (!next) throw new Error(`unscripted fetch ${url}`);
        return typeof next === 'function' ? next(body) : next;
    };
    const runBody = (over = {}) => ({ run: { id: 'run_1', status: 'succeeded', synthetic: false, workflow: { key: 'live.viewers.plan' }, output: { skip: true, notes: 'quiet', lines: [] }, usage: { tokens_in: 1, tokens_out: 1, cost_usd: 0 }, provenance: { model: 'm' }, ...over } });
    director.plan = realPlan;

    let w = mkWorker();
    fetchScript = [res(429, { code: 'quota.exceeded', detail: 'over quota' }, { 'retry-after': '120' })];
    await engine._tick(w);
    assert.deepStrictEqual(fetched.map(f => f.workflow), ['live.viewers.plan'], 'one director run was sent');
    assert.strictEqual(w.refusal.remainingMs(), 120_000, "a 429 with Retry-After 120 waits 120 s, not the 30 s base");
    assert.ok(logs.some(l => l.event === 'error' && /refused the director run \(quota\.exceeded\), next try in 120s/.test(l.reason)), 'the refusal and its wait are logged');
    assert.deepStrictEqual(w.intents.map(i => i.kind), ['streamer'], 'the streamer intent is kept for later');
    now += 30_000;
    await engine._tick(w);
    await fastPath(w);
    assert.strictEqual(fetched.length, 1, 'nothing is sent 30 s later: the wait is 120 s');

    // A 503 resting with Retry-After 300, and an unrelated run (another feature) that succeeds right after it, before
    // the engine books the answer: the 300 s hint belongs to the director's run and survives.
    w = mkWorker();
    fetched.length = 0;
    fetchScript = [
        () => { killHook = async () => { assert.ok(await aiService.run('live.translate', { text: 'hi' })); }; return res(503, { code: 'ai.resting', detail: 'resting' }, { 'retry-after': '300' }); },
        res(200, runBody({ workflow: { key: 'live.translate' }, output: { text: 'hi' } })),
    ];
    await engine._tick(w);
    assert.deepStrictEqual(fetched.map(f => f.workflow), ['live.viewers.plan', 'live.translate'], 'the unrelated run went through in between');
    assert.strictEqual(w.refusal.remainingMs(), 300_000, "an unrelated success does not erase the director run's 300 s hint");

    // A run that was never sent (no own key moved to AI: provider quiet) is no refusal: no wait, the intent stays.
    w = mkWorker();
    fetched.length = 0;
    provider = { none: true };
    await engine._tick(w);
    provider = null;
    assert.strictEqual(fetched.length, 0, 'no request without a key');
    assert.strictEqual(w.refusal.remainingMs(), 0, 'a run that was never sent starts no wait');
    assert.strictEqual(w.refusal.streak(), 0);
    assert.deepStrictEqual(w.intents.map(i => i.kind), ['streamer'], 'and the streamer intent is kept');

    // A failed run is a refusal; then a quiet success (AI took the run, the stub provider answered) clears the wait.
    fetchScript = [res(200, runBody({ status: 'failed', output: null, error: { code: 'provider.error', detail: 'x' } }))];
    await engine._tick(w);
    assert.strictEqual(w.refusal.remainingMs(), REFUSAL_BASE_MS, 'a failed run waits the base');
    now += REFUSAL_BASE_MS;
    fetchScript = [res(200, runBody({ synthetic: true }))];
    await engine._tick(w);
    assert.strictEqual(fetched.length, 2, 'the run after the wait was sent');
    assert.strictEqual(w.refusal.remainingMs(), 0, 'a quiet success (taken, nothing usable) is no refusal');
    assert.strictEqual(w.refusal.streak(), 0, 'and resets the streak');
    // A huge Retry-After (306 digits: a finite number of seconds, but Infinity in ms) is the 10-minute cap, not the base.
    w = mkWorker();
    fetchScript = [res(429, { code: 'quota.exceeded' }, { 'retry-after': '9'.repeat(306) })];
    await engine._tick(w);
    assert.strictEqual(w.refusal.remainingMs(), REFUSAL_MAX_MS, 'a huge Retry-After waits the cap');
    w = mkWorker();   // 400 digits: too large even in seconds (Infinity), still the cap
    fetchScript = [res(503, { code: 'ai.resting' }, { 'retry-after': '9'.repeat(400) })];
    await engine._tick(w);
    assert.strictEqual(w.refusal.remainingMs(), REFUSAL_MAX_MS, 'a Retry-After too large even in seconds waits the cap');
    assert.strictEqual(fetchScript.length, 0);
    // "Nothing leaves this computer" on while the site's AI would run: the run is never sent, so it is no refusal and
    // starts no wait (the switch, not AI, said no); with the switch off again the next pass goes out at once.
    {
        const sentBefore = fetched.length;
        db.getChannelAiConfig = async () => ({ enabled: 1, use_shared_key: 1, settings_json: JSON.stringify({ local_only: true }) });
        const attempt = await require('../server/ai/viewers/ai-run').viewerAttempt('live.viewers.plan', {}, { ownerUserId: 968, kind: 'ai_viewers_director', role: 'director', carries: [] });
        assert.deepStrictEqual(attempt, { kind: 'skipped', reason: 'local_only' }, 'the switch refuses the site AI run as skipped, not refused');
        w = mkWorker();
        await engine._tick(w);
        assert.strictEqual(fetched.length, sentBefore, 'nothing was sent while the switch is on');
        assert.strictEqual(w.refusal.remainingMs(), 0, 'and no refusal wait started');
        db.getChannelAiConfig = async () => ({ enabled: 1, use_shared_key: 1, settings_json: '{}' });
        fetchScript = [res(200, runBody())];
        await engine._tick(w);
        assert.strictEqual(fetched.length, sentBefore + 1, 'switch off: the next pass is sent at once, no wait in the way');
    }
    global.fetch = async () => { throw new Error('no fetch past this point'); };

    // ── (2) Stubbed director runs: fences, completion orders, cancellation, hard intents ──
    // The stubs behave as ai-run's viewerRun: final admission through the guard, then the typed answer to onOutcome.
    let planCalls = 0, replyCalls = 0;
    let planImpl = async () => ({ kind: 'refused', status: 429, code: 'quota.exceeded', retryAfterMs: null });
    let replyImpl = async () => ({ kind: 'ok', result: { output: { text: 'hi streamer' }, usage: { input: 1, output: 1, cached: 0 }, model: 'm', cost: 0 } });
    director.plan = async ({ guard, onOutcome }) => {
        if (guard && !await guard()) { if (onOutcome) onOutcome({ kind: 'skipped', reason: 'stopped' }); return null; }
        planCalls++;
        const a = await planImpl();
        if (onOutcome) onOutcome(a);
        return a.kind === 'ok' ? okPlan : null;
    };
    director.quickReply = async ({ guard, onOutcome }) => {
        if (guard && !await guard()) { if (onOutcome) onOutcome({ kind: 'skipped', reason: 'stopped' }); return null; }
        replyCalls++;
        const a = await replyImpl();
        if (onOutcome) onOutcome(a);
        return a.kind === 'ok' ? { text: a.result.output.text, usage: a.result.usage, model: 'm', cost: 0 } : null;
    };

    // The base behaviour: a refused pass holds the next passes, the fast path and vision; status shows the wait.
    w = mkWorker();
    await engine._tick(w);
    assert.strictEqual(planCalls, 1);
    assert.strictEqual(w.refusal.remainingMs(), REFUSAL_BASE_MS);
    now += 5000;
    visionCalls = 0;
    await engine._tick(w);
    await fastPath(w);
    assert.strictEqual(planCalls, 1, 'no director run while waiting');
    assert.strictEqual(replyCalls, 0, 'no fast reply run while waiting');
    assert.strictEqual(visionCalls, 0, 'no vision look while waiting');
    assert.ok(logs.some(l => l.event === 'skip' && /AI refused the last run, next try in 25s/.test(l.reason)), 'the skip says why');
    assert.strictEqual((await engine.status(968)).ai_refused_wait_ms, 25000, 'the control panel shows the wait');

    // Order A: a fast reply admitted first comes back fine AFTER a director pass admitted later was refused: the
    // older success does not clear the newer wait (its line, already written, is still sent).
    w = mkWorker();
    planCalls = 0; replyCalls = 0; enqueued = [];
    const replyGate = deferred(), replyEntered = deferred();
    replyImpl = async () => { replyEntered.resolve(); await replyGate.promise; return { kind: 'ok', result: { output: { text: 'hi streamer' }, usage: { input: 1, output: 1, cached: 0 }, model: 'm', cost: 0 } }; };
    const fpA = fastPath(w);
    await replyEntered.promise;
    await engine._tick(w);
    assert.strictEqual(planCalls, 1, 'the director pass was admitted while the reply was in flight');
    assert.strictEqual(w.refusal.remainingMs(), REFUSAL_BASE_MS, 'and refused');
    replyGate.resolve();
    await fpA;
    assert.strictEqual(w.refusal.remainingMs(), REFUSAL_BASE_MS, 'the older fast reply coming back does not clear the newer wait');
    assert.strictEqual(enqueued.length, 1, 'the reply AI already wrote is still queued for chat');

    // Order B: a director pass admitted first is refused AFTER a fast reply admitted later came back fine: the
    // refusal still holds the worker.
    w = mkWorker();
    planCalls = 0; replyCalls = 0;
    const planGate = deferred(), planEntered = deferred();
    planImpl = async () => { planEntered.resolve(); await planGate.promise; return { kind: 'refused', status: 503, code: 'ai.resting', retryAfterMs: 90_000 }; };
    replyImpl = async () => ({ kind: 'ok', result: { output: { text: 'hello again' }, usage: { input: 1, output: 1, cached: 0 }, model: 'm', cost: 0 } });
    const tickB = engine._tick(w);
    await planEntered.promise;
    await fastPath(w);
    assert.strictEqual(replyCalls, 1, 'the fast reply was admitted while the pass was in flight');
    assert.strictEqual(w.refusal.remainingMs(), 0, 'and came back fine');
    planGate.resolve();
    await tickB;
    assert.strictEqual(w.refusal.remainingMs(), 90_000, 'the refusal that came back later still starts its wait, with its own hint');

    // Cancellation: paused while a refused run is in flight; after the resume the wait still holds.
    w = mkWorker();
    planCalls = 0;
    const pauseGate = deferred(), pauseEntered = deferred();
    planImpl = async () => { pauseEntered.resolve(); await pauseGate.promise; return { kind: 'refused', status: 429, code: 'quota.exceeded', retryAfterMs: 60_000 }; };
    const tickC = engine._tick(w);
    await pauseEntered.promise;
    w.paused = true;
    pauseGate.resolve();
    await tickC;
    w.paused = false;
    assert.strictEqual(w.refusal.remainingMs(), 60_000, 'a refusal that came back during a pause still counts');
    await engine._tick(w);
    assert.strictEqual(planCalls, 1, 'so the resumed worker sends nothing yet');
    // A run stopped at final admission (nothing sent) starts no wait.
    w = mkWorker();
    planCalls = 0;
    planImpl = async () => { throw new Error('must not be sent'); };
    const realGuard = engine._aiGuard;
    // Allowed at the tick's checks (the engine rechecks stop/Pause/Kill through a fresh guard many times while it builds
    // the pass), stopped at final admission: the guard the director call checks right before the request leaves.
    const stubPlan = director.plan;
    let atAdmission = false;
    director.plan = async (a) => { atAdmission = true; try { return await stubPlan(a); } finally { atAdmission = false; } };
    engine._aiGuard = (gw) => { const g = realGuard.call(engine, gw); return async () => !atAdmission && await g(); };
    await engine._tick(w);
    engine._aiGuard = realGuard;
    director.plan = stubPlan;
    assert.strictEqual(planCalls, 0, 'nothing was sent');
    assert.strictEqual(w.refusal.remainingMs(), 0, 'a run cancelled before it left starts no wait');

    // Hard intents + the fence mid-flight: a fast reply is refused while a director pass is building its context.
    // The pass must not be sent; the streamer intent stays and is the next pass's after the wait.
    w = mkWorker();
    planCalls = 0; replyCalls = 0;
    planImpl = async () => ({ kind: 'ok', result: {} });
    replyImpl = async () => ({ kind: 'refused', status: 429, code: 'quota.exceeded', retryAfterMs: null });
    const tailRelease = deferred(), tailEntered = deferred();
    tailGate = async () => { tailGate = null; tailEntered.resolve(); await tailRelease.promise; };
    const tickD = engine._tick(w);
    await tailEntered.promise;
    await fastPath(w);
    assert.strictEqual(replyCalls, 1, 'the fast reply was sent and refused');
    assert.strictEqual(w.refusal.remainingMs(), REFUSAL_BASE_MS);
    tailRelease.resolve();
    await tickD;
    assert.strictEqual(planCalls, 0, 'the director pass is not sent once a run of this worker was refused');
    assert.deepStrictEqual(w.intents.filter(i => !i.soft).map(i => i.kind), ['streamer'], 'the streamer intent is kept');
    now += REFUSAL_BASE_MS;
    await engine._tick(w);
    assert.strictEqual(planCalls, 1, 'after the wait the director is asked');
    assert.deepStrictEqual(lastTailIntents, ['streamer'], 'with the streamer intent');
    assert.strictEqual(w.refusal.remainingMs(), 0, 'and its answer clears the wait');

    // Vision: no frame while waiting, also when the refusal lands while the memory is being read.
    engine._maybeVision = realMaybeVision;
    w = mkWorker();
    w.settings.vision_policy = 'when_addressed';
    frameCalls = 0;
    w.refusal.refused(w.refusal.begin(), null);
    await engine._maybeVision(w, true);
    assert.strictEqual(frameCalls, 0, 'no vision look while waiting');
    now += REFUSAL_BASE_MS;
    const realSeen = context.seenBlock;
    context.seenBlock = async () => { w.refusal.refused(w.refusal.begin(), null); return { text: '', ageMs: null }; };
    await engine._maybeVision(w, true);
    context.seenBlock = realSeen;
    assert.strictEqual(frameCalls, 0, 'nor when the refusal lands during the read');
    now += 10 * REFUSAL_MAX_MS;
    await engine._maybeVision(w, true);
    assert.strictEqual(frameCalls, 1, 'after the wait the frame is asked for again');
    // A look runs in the background and asks its own guard before each run it bills: a run of this worker refused
    // while the look is in flight stops the look's next billed run too (the guard goes through the wait).
    {
        now += 10 * REFUSAL_MAX_MS;
        const realCfg = db.getChannelAiConfig, realGet = settingsMod.getSettings, realFrame = context.wantFreshFrame;
        db.getChannelAiConfig = async () => ({ enabled: 1, use_shared_key: 1, settings_json: '{}' });
        settingsMod.getSettings = async () => ({ runtime: { paused: false, muted: [] }, slots: {}, roster_size: 1, vision_policy: 'when_addressed' });
        const answers = [];
        context.wantFreshFrame = async (_stream, { meter }) => {
            answers.push(await meter.guard());
            w.refusal.refused(w.refusal.begin(), null);
            answers.push(await meter.guard());
            return false;
        };
        await engine._maybeVision(w, true);
        db.getChannelAiConfig = realCfg; settingsMod.getSettings = realGet; context.wantFreshFrame = realFrame;
        assert.deepStrictEqual(answers, [true, false], 'the look is admitted, then held once a run is refused mid-look');
    }

    // Fold: held while waiting; a refused fold run starts the wait; an older fold success never clears a newer one.
    w = mkWorker();
    let foldCalls = 0, foldImpl = null;
    fold.foldAll = async (_w, { guard, admit, onOutcome }) => {
        if ((admit && !await admit()) || (guard && !await guard())) return null;
        foldCalls++;
        const a = await foldImpl();
        if (onOutcome) onOutcome(a);
        return a.kind === 'ok' ? { updated: 1, cost: 0, usage: {}, model: 'm' } : null;
    };
    w.refusal.refused(w.refusal.begin(), null);
    foldImpl = async () => ({ kind: 'ok', result: {} });
    await engine._fold(w);
    assert.strictEqual(foldCalls, 0, 'no fold run while waiting');
    now += REFUSAL_BASE_MS;
    w.refusal.succeeded(w.refusal.begin());
    foldImpl = async () => ({ kind: 'refused', status: 429, code: 'quota.exceeded', retryAfterMs: 45_000 });
    await engine._fold(w);
    assert.strictEqual(foldCalls, 1);
    assert.strictEqual(w.refusal.remainingMs(), 45_000, 'a refused fold run holds the worker with its hint');
    now += 45_000;
    planCalls = 0;
    const foldGate = deferred(), foldEntered = deferred();
    foldImpl = async () => { foldEntered.resolve(); await foldGate.promise; return { kind: 'ok', result: {} }; };
    planImpl = async () => ({ kind: 'refused', status: 429, code: 'quota.exceeded', retryAfterMs: null });
    const foldRun = engine._fold(w);
    await foldEntered.promise;
    await engine._tick(w);
    const waitAfterPlan = w.refusal.remainingMs();
    assert.ok(waitAfterPlan > 0, 'the director pass admitted during the fold was refused');
    foldGate.resolve();
    await foldRun;
    assert.strictEqual(w.refusal.remainingMs(), waitAfterPlan, 'the older fold coming back does not clear the newer wait');

    // ── (3) The wait never outlives a pause's cleanup, and the closing fold is deferred, not dropped ──
    // Paused and resumed inside a wait: the paused tick still drops the queued intents (as it does with no wait), so
    // after the resume no bot answers a line the streamer said before pausing.
    w = mkWorker();
    planCalls = 0;
    planImpl = async () => ({ kind: 'refused', status: 429, code: 'quota.exceeded', retryAfterMs: null });
    await engine._tick(w);
    assert.strictEqual(w.refusal.remainingMs(), REFUSAL_BASE_MS, 'refused: the wait starts');
    assert.deepStrictEqual(w.intents.map(i => i.kind), ['streamer'], 'and the streamer intent is kept for later');
    w.paused = true;
    await engine._tick(w);
    assert.deepStrictEqual(w.intents, [], 'a paused tick drops the queued intents, also while waiting');
    assert.ok(logs.some(l => l.event === 'skip' && l.reason === 'paused') || w.stats.skips > 0, 'the paused tick is a skip');
    w.paused = false;
    now += REFUSAL_BASE_MS;
    planImpl = async () => ({ kind: 'ok', result: {} });
    await engine._tick(w);
    assert.strictEqual(planCalls, 2, 'after the wait the director is asked');
    assert.deepStrictEqual(lastTailIntents, [], 'without the line from before the pause');
    assert.strictEqual(w.refusal.remainingMs(), 0);
    // AI refuses a director request (429) while the budget mode changes under it: the pass's budget rebuild does not
    // resend it in the same pass. The refusal's wait holds the worker, and the streamer intent stays for after it.
    {
        w = mkWorker();
        const stub = director.plan, realStatus = budget.status;
        let sent = 0;
        director.plan = async ({ guard, onOutcome, onDispatch, onRefused }) => {
            if (guard && !await guard()) { if (onOutcome) onOutcome({ kind: 'skipped', reason: 'stopped' }); return null; }
            sent++;
            if (onDispatch) onDispatch();
            budget.status = async () => ({ mode: 'economy', active: true, reason: null });
            if (onRefused) onRefused(429);
            if (onOutcome) onOutcome({ kind: 'refused', status: 429, code: 'quota.exceeded', retryAfterMs: null });
            return null;
        };
        try { await engine._tick(w); } finally { director.plan = stub; budget.status = realStatus; }
        assert.strictEqual(sent, 1, 'one request: a refused run is not rebuilt and sent again in the same pass');
        assert.strictEqual(w.refusal.remainingMs(), REFUSAL_BASE_MS, 'the refusal starts the wait');
        assert.deepStrictEqual(w.intents.filter(i => !i.soft).map(i => i.kind), ['streamer'], 'the streamer intent is kept');
        now += REFUSAL_BASE_MS;
    }
    // A live highlight moment (highlights-live.js) is a moment, not an answer owed: during a wait it gets no intent and
    // no early pass, and one already queued is dropped by the waiting pass rather than reacted to minutes later. The
    // streamer's intent stays.
    {
        w = mkWorker();
        const before = planCalls;
        const moment = (at) => ({ source: 'highlight', kind: 'salient', salience: 0.8, streamId: w.streamId, at });
        assert.strictEqual(await engine.onHighlightMoment(w.streamId, moment(1000)), true, 'no wait: the highlight is queued');
        assert.deepStrictEqual(w.intents.map(i => i.kind), ['streamer', 'highlight']);
        w.refusal.refused(w.refusal.begin(), null);
        assert.strictEqual(await engine.onHighlightMoment(w.streamId, moment(2000)), false, 'waiting: a new highlight is refused');
        assert.deepStrictEqual(w.intents.map(i => i.kind), ['streamer', 'highlight'], 'and adds no intent');
        await engine._tick(w);
        assert.strictEqual(planCalls, before, 'no director run while waiting');
        assert.deepStrictEqual(w.intents.map(i => i.kind), ['streamer'], 'the waiting pass drops the queued highlight, keeps the streamer');
        now += REFUSAL_BASE_MS;
    }
    // The stream ends during a wait: the closing fold is the worker's last one (the worker is gone after the stop), so
    // it is held until the wait is over and then sent once; never during the wait, never after a Kill.
    const later = [];
    engine._later = (fn, ms) => { later.push({ fn, ms }); };
    engine._queueAiCount = async () => {};
    db.closeAllAiViewerThreads = async () => {};
    foldImpl = async () => ({ kind: 'ok', result: {} });
    for (const killed of [false, true]) {
        w = mkWorker();
        w.scheduler.stop = () => {};
        w.botLines.set(1, ['one', 'two', 'three']);
        foldCalls = 0; later.length = 0;
        w.refusal.refused(w.refusal.begin(), null);
        await engine.stopForStream(w.streamId);
        await flush();
        assert.strictEqual(foldCalls, 0, 'no fold run is sent during the wait, not even the closing one');
        assert.strictEqual(later.length, 1, 'the closing fold is held, not dropped');
        assert.strictEqual(later[0].ms, REFUSAL_BASE_MS, 'until the wait is over');
        now += REFUSAL_BASE_MS;
        const realKill = engine._killActive;
        if (killed) engine._killActive = async () => true;
        later[0].fn();
        await flush();
        engine._killActive = realKill;
        assert.strictEqual(foldCalls, killed ? 0 : 1, killed ? 'a Kill meanwhile still stops it' : 'then it runs once');
        assert.strictEqual(later.length, 1, 'and is held only once');
    }

    // ── (4) The closing fold through the real fold, ai-run and ai-service (scripted fetch) ──
    // A refusal that lands while the closing fold is being prepared (a director run still in flight at the stop comes
    // back refused during the fold's slow past-stream read), a wait pushed out while the fold is held, and a bot the
    // owner cleared or deleted during the hold.
    fold.foldAll = realFoldAll;
    const foldSent = [];
    global.fetch = async (url, init) => {
        const body = init && init.body ? JSON.parse(init.body) : null;
        foldSent.push(body);
        return res(200, runBody({ workflow: { key: 'live.viewers.fold' }, output: { memories: (body.input.personas || []).map(p => ({ bot: p.username, memory: `new ${p.username}` })) } }));
    };
    const rows = new Map();
    const written = [];
    db.getChannelAiBot = async (id) => rows.get(id) || null;
    db.updateChannelAiBot = async (id, fields) => { written.push({ id, ...fields }); };
    db.getChannelAiConfig = async () => ({ settings_json: '{}' });
    db.mergeChannelAiConfigSettings = async () => {};
    let pastGate = null;
    pastStreams.loadPastStreams = async () => { if (pastGate) { const g = pastGate; pastGate = null; await g(); } return []; };
    const mkFoldWorker = () => {
        const fw = mkWorker();
        fw.scheduler.stop = () => {};
        fw.bots = [{ id: 1, username: 'bot1', brain_json: JSON.stringify({ memory: 'old memory of bot1' }) }, { id: 2, username: 'bot2', brain_json: JSON.stringify({ memory: 'old memory of bot2' }) }];
        for (const b of fw.bots) rows.set(b.id, { ...b });
        fw.botLines.set(1, ['one', 'two', 'three']);
        fw.botLines.set(2, ['four', 'five', 'six']);
        return fw;
    };

    // (a) The refusal lands during the closing fold's reads: nothing is sent, and the fold is held, not dropped.
    w = mkFoldWorker();
    foldSent.length = 0; later.length = 0; written.length = 0;
    const inFlight = w.refusal.begin();           // a director run admitted before the stop, still out
    pastGate = async () => { engine._settleRun(w, inFlight, { kind: 'refused', status: 429, code: 'quota.exceeded', retryAfterMs: null }); };
    await engine.stopForStream(w.streamId);
    await flush();
    assert.strictEqual(foldSent.length, 0, 'no fold run is sent once a run of this worker was refused');
    assert.strictEqual(later.length, 1, 'the closing fold is held when the refusal lands while it is prepared');
    assert.strictEqual(later[0].ms, REFUSAL_BASE_MS, 'until the wait is over');
    now += REFUSAL_BASE_MS;
    later[0].fn();
    await flush();
    assert.strictEqual(foldSent.length, 1, 'then the closing fold is sent once');
    assert.deepStrictEqual(written.map(x => x.id).sort(), [1, 2], 'and both memories are written');

    // (b) Held, and the wait is pushed out meanwhile (a run still in flight at the stop is refused): held again.
    w = mkFoldWorker();
    foldSent.length = 0; later.length = 0; written.length = 0;
    const stillOut = w.refusal.begin();
    w.refusal.refused(w.refusal.begin(), null);   // the wait: 30 s
    await engine.stopForStream(w.streamId);
    await flush();
    assert.strictEqual(later.length, 1, 'held at the stop');
    now += 10_000;
    engine._settleRun(w, stillOut, { kind: 'refused', status: 429, code: 'quota.exceeded', retryAfterMs: null });   // 60 s from now
    now += 20_000;
    later[0].fn();
    await flush();
    assert.strictEqual(foldSent.length, 0, 'nothing is sent while the longer wait runs');
    assert.strictEqual(later.length, 2, 'the held fold is held again, not dropped');
    assert.strictEqual(later[1].ms, 40_000, 'until the longer wait is over');
    now += 40_000;
    later[1].fn();
    await flush();
    assert.strictEqual(foldSent.length, 1, 'then it is sent once');

    // (c) Held past the stream; meanwhile the owner clears bot1's memory and deletes bot2. The fold reads the bots as
    // they are now: the cleared memory is not sent nor written back, the deleted bot's lines are not sent.
    w = mkFoldWorker();
    foldSent.length = 0; later.length = 0; written.length = 0;
    w.refusal.refused(w.refusal.begin(), null);
    await engine.stopForStream(w.streamId);
    await flush();
    rows.set(1, { ...rows.get(1), brain_json: JSON.stringify({ memory: '' }) });
    rows.delete(2);
    now += REFUSAL_BASE_MS;
    later[0].fn();
    await flush();
    assert.strictEqual(foldSent.length, 1, 'the held fold is sent');
    const sentText = JSON.stringify(foldSent[0]);
    assert.ok(!sentText.includes('old memory of bot1'), 'the memory the owner cleared is not sent to AI');
    assert.ok(!sentText.includes('bot2') && !sentText.includes('four'), "the deleted bot's lines are not sent");
    assert.deepStrictEqual(written.map(x => x.id), [1], 'only the bot that still exists is written');
    assert.ok(!JSON.stringify(written).includes('old memory of bot1'), 'and the cleared memory does not come back');
    // A failed read folds nothing (never the stale copy).
    w = mkFoldWorker();
    foldSent.length = 0; later.length = 0;
    w.refusal.refused(w.refusal.begin(), null);
    await engine.stopForStream(w.streamId);
    await flush();
    db.getChannelAiBot = async () => { throw new Error('db down'); };
    now += REFUSAL_BASE_MS;
    later[0].fn();
    await flush();
    assert.strictEqual(foldSent.length, 0, 'a bot read that failed sends no fold');

    // A worker shaped by the release running now (no refusal field, no closingFoldHeld) gets its wait on first use.
    w = mkWorker();
    delete w.refusal;
    db.getChannelAiBot = async (id) => rows.get(id) || null;
    assert.strictEqual(engine._cadenceMs(w), 20_000, 'an older worker paces as before');
    assert.strictEqual((await engine.status(968)).ai_refused_wait_ms, 0, 'and its status reads no wait');
    engine._settleRun(w, engine._refusal(w).begin(), { kind: 'refused', status: 429, code: 'quota.exceeded', retryAfterMs: null });
    assert.ok(engine._refusal(w).remainingMs() > 0, 'then a refusal holds it like any other');

    assert.strictEqual(posts, 0, 'nothing was posted to chat');
    engine.workers.delete(9681);
    console.log('ai-viewers-refusal-backoff: per-run hints, every admission fenced, older successes never clear newer waits, intents kept');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
