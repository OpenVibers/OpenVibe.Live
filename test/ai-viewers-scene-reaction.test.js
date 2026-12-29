'use strict';
// The director is invited to react to a scene change only when the picture changed, not when a new memory row describes
// the same picture (review of d0f417b4, point 5: engine.js asked for a reaction on every new memory id, and the vision
// pass writes one per capture). The real engine _tick, the real scene producer (scene-moments.js, its default database
// reader) and a real Scheduler run; the stream rows, budget, context, director and log are stubs and the scheduler's
// timer never fires: nothing is posted to chat and no AI provider is called.
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const budget = require('../server/ai/viewers/budget');
const context = require('../server/ai/context');
const director = require('../server/ai/viewers/director');
const poster = require('../server/ai/viewers/poster');
const settingsMod = require('../server/ai/viewers/settings');
const engine = require('../server/ai/viewers/engine');
const { Scheduler } = require('../server/ai/viewers/scheduler');
const { createNovelty } = require('../server/ai/viewers/novelty');

// The director's private context (Live#1568) has no picture text: a scene change reaches it as the typed moment.
const isScene = (m) => !!m && m.source === 'vision' && m.kind === 'scene_change';
const bots = [{ id: 1, username: 'ana' }, { id: 2, username: 'bo' }, { id: 3, username: 'cy' }];
const started = new Date(Date.now() - 10 * 60000).toISOString();
const live = { id: 7, user_id: 70, is_live: 1, ended_at: null, started_at: started, title: 'test' };
let memory = null;      // the newest live stream memory, as getLatestLiveStreamMemory returns it
let seenId = null;      // the memory id the tail carries (context.seenBlock's)
let liveReads = 0;
let hash = 0;
const asked = [];       // the moment of every director run

db.getStreamById = async () => live;
db.getSetting = async () => undefined;
db.closeAiViewerThread = async () => 0;
db.closeStaleAiViewerThreads = async () => 0;
db.getCurrentSceneStream = async (id) => (Number(id) === live.id ? { ...live, broadcast_id: live.id, ai_derivation_enabled: 1, ai_derivation_generation: 1 } : null);
db.getLatestLiveStreamMemory = async () => { liveReads++; return memory; };
budget.status = async () => ({ mode: 'normal', active: true });
settingsMod.isQuietNow = () => false;
context.viewerPlanPrefix = async () => ({ text: 'stable', carries: [] });
context.viewerPlanTail = async () => ({ data: { transcript_last_minute: [] }, text: '{}', hash: `h${++hash}`, threads: [],
    delta: { newChat: 1, memoryId: seenId }, chatMaxId: 0, carries: seenId ? ['see'] : [], senses: { hear: false, see: seenId != null } });
director.plan = async ({ moment }) => {
    asked.push(moment);
    return { plan: { skip: true, lines: [] }, usage: { input: 10, cached: 0, output: 1 }, cost: 0, model: 'stub' };
};
poster.log = async () => {};
// The PR's pass gates (#1659): the channel's AI viewers are on, its AI consent is the default (no row), the stream is the
// current publication, and the director's last check before its POST finds it current with no real-chat style.
db.getChannelAiConfig = async () => ({ enabled: 1, use_shared_key: 1, settings_json: '{}' });
db.getChannelByUserId = async () => null;
db.getCurrentPublishedBroadcast = async (id) => (Number(id) === live.id ? { ...live } : null);
db.getCurrentViewerDirectorStream = async (id) => ({ id, started_at: null, broadcast_id: null, style_allowed: false });
engine._isCurrent = () => true;
engine._stillOwned = async () => true;
engine._killActive = async () => false;
engine._aiGuard = () => async () => true;
engine._maybeVision = async () => {};
engine._scheduleTick = () => {};
engine._providerFor = async () => null;
engine.activeBots = (w) => w.bots;

function worker(settings = {}) {
    let t = 1_000_000;
    const now = () => t;
    const w = {
        streamId: live.id, userId: live.user_id, stream: live, cfg: { use_shared_key: 1 }, bots, intents: [],
        settings: { min_gap_sec: 4, lines_per_min: 60, bot_to_bot_ratio: 0.3, lines_per_tick: 3, max_words: 18, react_to_scene_changes: true,
            react_to_sounds: false, director_interval_sec: 20, idle_interval_sec: 60, thread_idle_close_sec: 600, max_thread_turns: 8, ...settings },
        stats: { ticks: 0, lines: 0, skips: 0, cost: 0 }, lastChatId: 0, lastVolatileHash: null, lastTickAt: 0, lastSkipLogAt: 0,
        lastSeenMemoryId: null, lastRealInputAt: Date.now(), recentLines: [], botLines: new Map(), nextTickAt: null, mode: 'normal', noveltyBackoff: false,
    };
    w.scheduler = new Scheduler(w, {
        post: () => { throw new Error('nothing may be posted'); }, now,
        setTimeout: () => 1, clearTimeout: () => {}, rand: () => 0.5, novelty: createNovelty({ now }),
    });
    return w;
}
// One capture of the vision pass: a new memory row (a new id) describing `description` with `tags`.
let nextId = 100;
function capture(description, tags) {
    const id = ++nextId;
    memory = { id, stream_id: live.id, source: 'live', captured_at: new Date().toISOString(), description,
        scene_tags: JSON.stringify(tags), scene_broadcast_id: live.id, offset_seconds: id };
    seenId = id;
}
async function pass(w) {
    asked.length = 0;
    await engine._tick(w);
    assert.equal(asked.length, 1, 'the pass reached the director');
    return isScene(asked[0]);
}

(async () => {
    const w = worker();

    capture('A desk with a laptop and a lamp', ['desk', 'lamp', 'laptop']);
    assert.equal(await pass(w), false, 'the first picture is a baseline: no reaction is invited');

    capture('A desk with a laptop and a lamp', ['lamp', 'laptop', 'desk']);
    assert.equal(await pass(w), false, 'a new memory of the same picture invites no reaction');
    capture('A desk with a laptop and a lamp — heard: "hello chat"', ['desk', 'lamp', 'laptop']);
    assert.equal(await pass(w), false, 'nor one whose only news is speech');

    capture('A cat walks across the keyboard', ['cat', 'desk', 'keyboard']);
    assert.equal(await pass(w), true, 'a changed picture invites one reaction');
    capture('A cat walks across the keyboard', ['cat', 'desk', 'keyboard']);
    assert.equal(await pass(w), false, 'and only once');

    // No new memory id: the producer is not asked at all.
    const reads = liveReads;
    assert.equal(await pass(w), false);
    assert.equal(liveReads, reads, 'the same memory id reads nothing');

    // 'see' off or resting: the tail carries no memory, so nothing is read or invited.
    seenId = null;
    memory = { ...memory, id: ++nextId, description: 'An empty chair' };
    assert.equal(await pass(w), false);
    assert.equal(liveReads, reads, 'no memory in the tail, no scene read');

    // The streamer turned scene reactions off: a changed picture invites nothing and is not read.
    const off = worker({ react_to_scene_changes: false });
    capture('A desk with a laptop and a lamp', ['desk']);
    await pass(off);
    capture('Fireworks over a city', ['city', 'fireworks']);
    assert.equal(await pass(off), false, 'react_to_scene_changes off: no invitation');
    assert.equal(liveReads, reads, 'and no scene read');

    // A memory that is not a live observation (a cached thumbnail, a recording) is never a scene change.
    const w2 = worker();
    capture('A garden at noon', ['garden']);
    assert.equal(await pass(w2), false, 'baseline');
    capture('A kitchen at night', ['kitchen']);
    memory.source = 'cached';
    assert.equal(await pass(w2), false, 'a cached frame invites nothing');
    capture('A kitchen at night', ['kitchen']);
    assert.equal(await pass(w2), true, 'the live frame of the new scene does');

    console.log('ai-viewers-scene-reaction: a reaction is invited when the picture changes, not for every new memory of the same picture');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
