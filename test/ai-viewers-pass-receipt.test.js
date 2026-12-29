'use strict';
// Plan card 68 (AI-MEDIA-02): each director pass's receipt (the 'tick' row of ai_viewer_log, read by the streamer's
// activity feed and the admin log) carries that pass's novelty counts and interval factor, so an operator can watch
// the low novelty backoff before turning ai_viewers_novelty_backoff on. With the switch off it says what the wait
// would be. The real engine _tick and a real Scheduler run; the stream, budget, context, director and log are stubs,
// the scheduler's timer never fires: nothing is posted to chat and no AI provider is called.
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const budget = require('../server/ai/viewers/budget');
const context = require('../server/ai/context');
const viewerPlan = require('../server/ai/context/viewer-plan');
const director = require('../server/ai/viewers/director');
const poster = require('../server/ai/viewers/poster');
const settingsMod = require('../server/ai/viewers/settings');
const engine = require('../server/ai/viewers/engine');
const { Scheduler } = require('../server/ai/viewers/scheduler');
const { createNovelty } = require('../server/ai/viewers/novelty');

const bots = [{ id: 1, username: 'ana' }, { id: 2, username: 'bo' }, { id: 3, username: 'cy' }];
const live = { id: 7, user_id: 70, is_live: 1, title: 'test' };
const site = {};
const logs = [];
let planNext = null;
let hash = 0;

db.getStreamById = async () => live;
db.getSetting = async (k) => site[k];
db.closeAiViewerThread = async () => 0;
db.closeStaleAiViewerThreads = async () => 0;
// Every pass rechecks the stream's current publication, the channel's AI consent (no row: the default, on) and that the
// channel's AI viewers are on (Live#1659's gates): this live, public stream passes them all.
db.getCurrentPublishedBroadcast = async (id) => (Number(id) === live.id ? { ...live } : null);
db.getChannelByUserId = async () => null;
db.getChannelAiConfig = async () => ({ enabled: 1, use_shared_key: 1, settings_json: '{}' });
budget.status = async () => ({ mode: 'normal', active: true });
settingsMod.isQuietNow = () => false;
context.stablePrefix = async () => ({ text: 'stable', carries: [] });
context.volatileTail = async () => ({ text: 'tail', hash: `h${++hash}`, threads: [], delta: { newChat: 1 }, chatMaxId: 0, carries: [] });
// The director pass builds on the scoped viewerPlanPrefix / viewerPlanTail (Live#1568); the fast reply still uses stablePrefix.
context.viewerPlanPrefix = async () => ({ text: 'stable', hash: 's', at: Date.now(), carries: [] });
context.viewerPlanTail = async ({ intents }) => {
    const data = viewerPlan.payload({ chat: { human_style: null, bot_prior_lines: [] }, transcript: [], rundown: [], recentSound: null, intents, mode: 'normal', linesAllowed: 3, botShare: 0 });
    return { data, text: JSON.stringify(data), hash: `h${++hash}`, delta: { memoryId: null, newChat: 1, newChatAll: 1, speechLines: 0, latestSound: null },
        threads: [], chatMaxId: 0, sources: {}, senses: { hear: false, see: false }, carries: [] };
};
director.plan = async () => { const p = planNext; planNext = null; return p; };
poster.log = async (w, row) => { logs.push(row); };
engine._isCurrent = () => true;
engine._stillOwned = async () => true;
engine._killActive = async () => false;
engine._aiGuard = () => async () => true;
engine._maybeVision = async () => {};
engine._scheduleTick = () => {};
engine._providerFor = async () => null;
engine.activeBots = (w) => w.bots;

function worker() {
    let t = 1_000_000;
    const now = () => t;
    const w = {
        streamId: live.id, userId: live.user_id, stream: live, cfg: { use_shared_key: 1 }, bots, intents: [],
        settings: { min_gap_sec: 4, lines_per_min: 60, bot_to_bot_ratio: 0.3, lines_per_tick: 3, max_words: 18, react_to_scene_changes: false,
            react_to_sounds: false, director_interval_sec: 20, idle_interval_sec: 60, thread_idle_close_sec: 600, max_thread_turns: 8 },
        stats: { ticks: 0, lines: 0, skips: 0, cost: 0 }, lastChatId: 0, lastVolatileHash: null, lastTickAt: 0, lastSkipLogAt: 0,
        lastRealInputAt: Date.now(), recentLines: [], botLines: new Map(), nextTickAt: null, mode: 'normal', noveltyBackoff: false,
    };
    w.scheduler = new Scheduler(w, {
        post: () => { throw new Error('nothing may be posted'); }, now,
        setTimeout: () => 1, clearTimeout: () => {}, rand: () => 0.5, novelty: createNovelty({ now }),
    });
    return w;
}
const plan = (texts, extra = {}) => ({
    plan: { skip: false, lines: texts.map((text, i) => ({ bot: bots[i % 3].username, text, target: 'ambient' })), ...extra },
    usage: { input: 10, cached: 0, output: 5 }, cost: 0.0001, model: 'stub',
});
const stale = ['boss dungeon fight is huge', 'boss dungeon fight is huge', 'boss dungeon fight is huge'];
async function pass(w, res) {
    logs.length = 0; planNext = res;
    await engine._tick(w);
    return logs.filter((r) => r.event === 'tick');
}

(async () => {
    const w = worker();

    // Switch unset (off): the counts and the wait it would cause, the interval unchanged.
    let ticks = await pass(w, plan(stale));
    assert.equal(ticks.length, 1, 'one receipt per pass');
    assert.match(ticks[0].reason, /^planned 1 line\(s\) · novelty: 2 of 3 line\(s\) not new, backoff off, would wait 2x$/);
    assert.equal(engine._cadenceMs(w), 20000, 'switch off: the interval stays 20 s');
    ticks = await pass(w, plan(stale));
    assert.match(ticks[0].reason, /novelty: 3 of 3 line\(s\) not new, backoff off, would wait 4x$/, 'the second low pass in a row');

    // A director skip and a failed director call carry no counts: never the last pass's numbers again.
    ticks = await pass(w, plan([], { skip: true }));
    assert.equal(ticks[0].reason, 'director: skip', 'a skip has no novelty counts');
    ticks = await pass(w, null);
    assert.equal(ticks.length, 0, 'a failed call writes no pass receipt');
    assert.ok(logs.some((r) => r.event === 'error'));

    // Switch on: the same counts, now with the wait the director really uses.
    site.ai_viewers_novelty_backoff = true;
    ticks = await pass(w, plan(stale));
    assert.match(ticks[0].reason, /novelty: 3 of 3 line\(s\) not new, director waits 4x$/);
    assert.equal(engine._cadenceMs(w), 80000, 'the receipt names the factor the cadence uses');

    // A long director note is shortened so the counts survive the log's 300 characters.
    ticks = await pass(w, plan(['rainy weather outside tonight', 'pizza order arrives soon'], { notes: 'n'.repeat(500) }));
    assert.ok(ticks[0].reason.length <= 300, `kept within the column (${ticks[0].reason.length})`);
    assert.match(ticks[0].reason, /^n+ · novelty: 0 of 2 line\(s\) not new, director waits 1x$/, 'mostly new resets the wait');
    assert.equal(engine._cadenceMs(w), 20000);

    // Two passes at once: one director call, one receipt.
    planNext = plan(stale); logs.length = 0;
    await Promise.all([engine._tick(w), engine._tick(w)]);
    assert.equal(logs.filter((r) => r.event === 'tick').length, 1, 'the second pass waits its turn');

    // A scheduler that counted nothing (no lastPass) writes the plain receipt, never "undefined of undefined".
    const old = worker();
    old.scheduler = { botShare: () => 0, pending: () => 0, enqueue: (lines) => lines, intervalFactor: () => 1, backoffFactor: () => 1, lastPassLowNovelty: () => false, lastPass: null };
    ticks = await pass(old, plan(['rainy weather outside tonight']));
    assert.equal(ticks[0].reason, 'planned 1 line(s)');

    console.log('ai-viewers-pass-receipt: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
