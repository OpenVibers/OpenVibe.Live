'use strict';
// A scene-change invitation is about the live frame that triggered it (review of 0a4243ad, point 2). The tail shows the
// newest stream memory of any source (context.seenBlock: getLatestStreamMemory, by offset), the scene producer reads
// only verified live frames (getLatestLiveStreamMemory). A live cat followed by a cached empty-desk thumbnail before
// the next tick used to invite a reaction to the empty desk, and the cat never got a cue of its own.
// The director's context (Live#1568, context.viewerPlanTail) carries no picture text at all, so the invitation is the
// typed scene_change moment, woken only by the producer's live cue.
// The real engine _tick, the real context.viewerPlanTail, the real scene producer and a real
// Scheduler run; the stream rows, chat reads, budget, director and log are stubs, the scheduler's timer never fires:
// nothing is posted to chat and no AI provider is called.
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const chatReads = require('../server/chat/chat-reads');
const insightClient = require('../server/chat/insight-client');
const budget = require('../server/ai/viewers/budget');
const director = require('../server/ai/viewers/director');
const poster = require('../server/ai/viewers/poster');
const localOnly = require('../server/ai/viewers/local-only');
const settingsMod = require('../server/ai/viewers/settings');
const engine = require('../server/ai/viewers/engine');
const { Scheduler } = require('../server/ai/viewers/scheduler');
const { createNovelty } = require('../server/ai/viewers/novelty');

const bots = [{ id: 1, username: 'ana' }, { id: 2, username: 'bo' }, { id: 3, username: 'cy' }];
const started = new Date(Date.now() - 10 * 60000).toISOString();
const live = { id: 7, user_id: 70, is_live: 1, ended_at: null, started_at: started, title: 'test', viewer_count: 3 };
const rows = [];        // every stream memory written, in write order (offset grows with it)
const asked = [];       // { text, carries } of every director run

db.getStreamById = async () => live;
db.getSetting = async () => undefined;
db.closeAiViewerThread = async () => 0;
db.closeStaleAiViewerThreads = async () => 0;
db.getOpenAiViewerThreads = async () => [];
db.getTimeline = async () => [];
db.getCurrentSceneStream = async (id) => (Number(id) === live.id ? { ...live, broadcast_id: live.id, ai_derivation_enabled: 1, ai_derivation_generation: 1 } : null);
// The tail's reader: the newest memory of any source. The producer's: the newest verified live frame.
db.getLatestStreamMemory = async () => rows.at(-1) || null;
db.getLatestLiveStreamMemory = async () => rows.filter(r => r.source === 'live').at(-1) || null;
chatReads.channelMessagesPeek = async () => [];
insightClient.peekGlobal = () => null;
localOnly.allowsNow = async () => true;
budget.status = async () => ({ mode: 'normal', active: true });
settingsMod.isQuietNow = () => false;
director.plan = async ({ stableText, contextData, moment, carries }) => {
    asked.push({ text: `${stableText}\n${JSON.stringify(contextData)}\n${JSON.stringify(moment)}`, moment, carries });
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

function worker() {
    let t = 1_000_000;
    const now = () => t;
    const w = {
        streamId: live.id, userId: live.user_id, stream: live, cfg: { use_shared_key: 1 }, bots, intents: [],
        settings: { min_gap_sec: 4, lines_per_min: 60, bot_to_bot_ratio: 0.3, lines_per_tick: 3, max_words: 18, react_to_scene_changes: true,
            react_to_sounds: false, hear_enabled: false, vision_policy: 'auto', director_interval_sec: 20, idle_interval_sec: 60,
            thread_idle_close_sec: 600, max_thread_turns: 8, max_open_threads: 3 },
        stats: { ticks: 0, lines: 0, skips: 0, cost: 0 }, lastChatId: 0, lastVolatileHash: null, lastTickAt: 0, lastSkipLogAt: 0,
        lastSeenMemoryId: null, lastRealInputAt: Date.now(), recentLines: [], botLines: new Map(), nextTickAt: null, mode: 'normal', noveltyBackoff: false,
    };
    w.scheduler = new Scheduler(w, {
        post: () => { throw new Error('nothing may be posted'); }, now,
        setTimeout: () => 1, clearTimeout: () => {}, rand: () => 0.5, novelty: createNovelty({ now }),
    });
    return w;
}
let nextId = 100;
function write(source, description, tags) {
    const id = ++nextId;
    rows.push({ id, stream_id: live.id, source, captured_at: source === 'live' ? new Date().toISOString() : null, description,
        tags: JSON.stringify(tags), scene_tags: source === 'live' ? JSON.stringify(tags) : null,
        scene_broadcast_id: source === 'live' ? live.id : null, offset_seconds: id });
}
// Every picture description ever written: none of them may reach the director (Live#1568: its private context has no
// frame text; a scene change is the typed moment { source: 'vision', kind: 'scene_change' } and carries 'see').
const PICTURES = /desk|laptop|lamp|cat|keyboard|fireworks|city|beach|sunset|dog|chair/i;
async function pass(w) {
    asked.length = 0;
    await engine._tick(w);
    assert.equal(asked.length, 1, 'the pass reached the director');
    const { text, moment, carries } = asked[0];
    assert.doesNotMatch(text, PICTURES, `no picture text is sent to the director: ${text}`);
    return { invited: !!moment && moment.source === 'vision' && moment.kind === 'scene_change', carries };
}

(async () => {
    const w = worker();

    write('live', 'A desk with a laptop and a lamp', ['desk', 'lamp', 'laptop']);
    let r = await pass(w);
    assert.equal(r.invited, false, 'the first live picture is a baseline');

    // A live cat, then a cached empty-desk thumbnail, both before the next tick.
    write('live', 'A cat walks across the keyboard', ['cat', 'desk', 'keyboard']);
    write('cached', 'An empty desk', ['desk']);
    r = await pass(w);
    assert.equal(r.invited, true, 'the live change invites a reaction');
    assert.ok(r.carries.includes('see'), 'the frame is vision: the local-only fence sees it');

    // The live cat again (a new row of the same picture): no second invitation, and the tail shows it as usual.
    write('live', 'A cat walks across the keyboard', ['keyboard', 'cat', 'desk']);
    r = await pass(w);
    assert.equal(r.invited, false, 'the cat was invited once already');

    // A cached or recording row that differs from the live picture is no scene change on its own.
    write('cached', 'Fireworks over a city', ['city', 'fireworks']);
    r = await pass(w);
    assert.equal(r.invited, false, 'a cached thumbnail invites nothing');
    write('recording', 'A beach at sunset', ['beach']);
    r = await pass(w);
    assert.equal(r.invited, false, 'a recording frame invites nothing');

    // The next live change, again followed by a cached frame: the invitation follows the live frame.
    write('live', 'A dog sits on the chair', ['chair', 'dog']);
    write('recording', 'A beach at sunset', ['beach']);
    r = await pass(w);
    assert.equal(r.invited, true, 'the next live change invites a reaction');

    console.log('ai-viewers-scene-bound: a scene invitation follows the live frame that changed, never an interleaved cached frame, and sends no picture text');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
