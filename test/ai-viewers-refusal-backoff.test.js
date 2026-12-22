'use strict';
// Plan card 68 (AI-MEDIA-02), provider refusal: when OpenVibe.AI refuses an AI viewer run (quota 429, resting 503,
// a failed run), the worker sends it nothing for a while (30 s, doubling, up to 10 min, at least AI's retry-after)
// instead of a new billable request at every chat message or nudge. Queued intents are kept; a run that comes back
// resets the wait. Everything is stubbed: no provider call and no chat post leave this test.
//   node test/ai-viewers-refusal-backoff.test.js
const assert = require('assert');
const { createRefusalBackoff, REFUSAL_BASE_MS, REFUSAL_MAX_MS } = require('../server/ai/viewers/refusal');

(async () => {
    // The wait itself, on a fake clock.
    let t = 1_000_000;
    const b = createRefusalBackoff({ now: () => t });
    assert.strictEqual(b.remainingMs(), 0, 'no refusal yet: may run');
    assert.strictEqual(b.refused(null), REFUSAL_BASE_MS, 'first refusal waits the base');
    assert.strictEqual(b.remainingMs(), REFUSAL_BASE_MS);
    t += REFUSAL_BASE_MS - 1;
    assert.strictEqual(b.remainingMs(), 1, 'still waiting one ms before the end');
    t += 1;
    assert.strictEqual(b.remainingMs(), 0, 'may run once the wait is over');
    assert.strictEqual(b.refused(), REFUSAL_BASE_MS * 2, 'a second refusal in a row doubles');
    assert.strictEqual(b.refused({ code: 'ai.resting', retry_after_seconds: 300 }), 300_000, "AI's retry-after wins when longer");
    for (let i = 0; i < 30; i++) b.refused();
    assert.strictEqual(b.remainingMs(), REFUSAL_MAX_MS, 'never longer than the cap');
    assert.strictEqual(b.refused({ retry_after_seconds: 86400 }), REFUSAL_MAX_MS, 'a huge retry-after is capped too');
    b.succeeded();
    assert.strictEqual(b.remainingMs(), 0, 'a run that came back clears the wait');
    assert.strictEqual(b.refused({ retry_after_seconds: 'x' }), REFUSAL_BASE_MS, 'after success the next refusal starts from the base; junk retry-after ignored');
    const broken = createRefusalBackoff({ now: () => { throw new Error('clock'); }, baseMs: NaN, maxMs: -5 });
    assert.strictEqual(broken.refused(), REFUSAL_BASE_MS, 'bad options and a throwing clock fall back safely');

    // The engine: a refused director pass holds the next passes and the streamer fast path, with no AI request.
    const engine = require('../server/ai/viewers/engine');
    const db = require('../server/db/database');
    const settingsMod = require('../server/ai/viewers/settings');
    const director = require('../server/ai/viewers/director');
    const context = require('../server/ai/context');
    const budget = require('../server/ai/viewers/budget');
    const poster = require('../server/ai/viewers/poster');
    const aiService = require('../server/ai/ai-service');
    const logs = [];
    let planResult = null, planCalls = 0, replyCalls = 0, visionCalls = 0, posts = 0, ticksArmed = [];
    settingsMod.getSettings = async () => ({ runtime: { paused: false, muted: [] }, slots: {}, roster_size: 1 });
    settingsMod.isQuietNow = () => false;
    budget.status = async () => ({ mode: 'normal', active: true, reason: null });
    context.stablePrefix = async () => ({ text: 'stable', at: Date.now() });
    context.volatileTail = async () => ({ text: 'volatile', hash: `h${planCalls}`, delta: { memoryId: null, newChat: true }, threads: [], chatMaxId: 1 });
    context.heardBlock = async () => ({ text: '', ageMs: null, count: 0 });
    context.seenBlock = async () => ({ text: '', ageMs: null });
    director.plan = async () => { planCalls++; return planResult; };
    director.quickReply = async () => { replyCalls++; return null; };
    poster.log = async (w, entry) => { logs.push(entry); };
    poster.post = async () => { posts++; return 1; };
    aiService.lastProblem = () => null;
    db.getStreamById = async () => w.stream;
    db.closeStaleAiViewerThreads = async () => {};
    engine._maybeVision = async () => { visionCalls++; };
    engine._providerFor = async () => null;
    engine._killActive = async () => false;
    engine._killSwitch = async () => false;
    engine._scheduleTick = (_w, ms) => { ticksArmed.push(ms); };

    const bot = { id: 1, username: 'bot1' };
    const w = {
        streamId: 9681, userId: 968, stream: { id: 9681, user_id: 968, is_live: 1, protocol: 'rtmp' }, cfg: { use_shared_key: 1 }, bots: [bot],
        settings: { runtime: { paused: false, muted: [] }, lines_per_tick: 1, react_to_scene_changes: false, react_to_sounds: false,
            director_interval_sec: 20, idle_interval_sec: 60, max_words: 18, mention_fast_path_sec: 0, vision_policy: 'off',
            thread_idle_close_sec: 240, max_thread_turns: 6 },
        intents: [{ kind: 'streamer', text: 'hello chat', soft: false, at: Date.now() }],
        botLines: new Map(), recentLines: [], lastChatId: 0, lastTickAt: 0, nextTickAt: 0, lastRealInputAt: Date.now(), lastSkipLogAt: 0,
        stats: { ticks: 0, lines: 0, skips: 0, cost: 0 }, paused: false, stopped: false, mode: 'normal',
        scheduler: { botShare: () => 0, pending: () => 0, linesLastMinute: () => 0, enqueue: () => {} },
    };
    let now = Date.now();
    w.refusal = createRefusalBackoff({ now: () => now });
    engine.workers.set(w.streamId, w);

    await engine._tick(w);
    assert.strictEqual(planCalls, 1, 'the first pass asks the director');
    assert.ok(logs.some(l => l.event === 'error' && /next try in 30s/.test(l.reason)), 'the refusal is logged with the wait');
    assert.deepStrictEqual(w.intents.map(i => i.kind), ['streamer'], 'the streamer intent is kept for later');
    assert.ok(ticksArmed[ticksArmed.length - 1] >= REFUSAL_BASE_MS, 'the next pass is armed after the wait, not at once');

    now += 5000;
    await engine._tick(w);
    await engine._fastPath(w, { line: 'hey bot1', bots: ['bot1'], replyTo: 'streamer', msgId: 7 });
    assert.strictEqual(planCalls, 1, 'no director run while waiting');
    assert.strictEqual(replyCalls, 0, 'no fast reply run while waiting');
    assert.strictEqual(visionCalls, 1, 'no vision look while waiting');
    assert.ok(logs.some(l => l.event === 'skip' && /AI refused the last run, next try in 25s/.test(l.reason)), 'the skip says why');
    assert.strictEqual((await engine.status(968)).ai_refused_wait_ms, 25000, 'the control panel shows the wait');

    now += 25000;
    await engine._tick(w);
    assert.strictEqual(planCalls, 2, 'after the wait the director is asked again');
    assert.strictEqual(w.refusal.remainingMs(), 2 * REFUSAL_BASE_MS, 'a second refusal in a row doubles the wait');

    now += 2 * REFUSAL_BASE_MS;
    planResult = { plan: { skip: true, notes: 'quiet', lines: [], threads_close: [] }, usage: {}, cost: 0, model: 'm' };
    await engine._tick(w);
    assert.strictEqual(planCalls, 3, 'the director runs after the longer wait');
    assert.strictEqual(w.refusal.remainingMs(), 0, 'a run that came back clears the wait');
    assert.strictEqual(w.refusal.streak(), 0, 'and resets the streak');
    assert.strictEqual(posts, 0, 'nothing was posted to chat');

    engine.workers.delete(w.streamId);
    console.log('ai-viewers-refusal-backoff: a refused AI run holds the worker, doubles, honours retry-after, resets on success');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
