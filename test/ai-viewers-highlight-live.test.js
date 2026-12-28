'use strict';
// Live highlight bridge + engine wake method + auto-clip wiring (follow-up to Live#1653):
// a kept auto-clip score reaches a running AI viewers worker only through the live-source,
// timestamp, privacy, budget, consent/permission, quiet/mode, current-broadcast and cross-poll
// dedupe gates, with no provider call and no raw content. Covers review findings 1–4:
//   1. ambient highlights obey quiet/replies-only/streamer-only, caps/kill/pause, tally failure
//      and never trigger addressed Vision (rechecked at enqueue and dispatch);
//   2. current-broadcast chat scoping and fail-closed consent/permission/broadcast revalidation
//      through every await up to director/post;
//   3. protected, already-used, stale and re-bucketed auto-clip signals never wake and do not
//      advance source dedupe state; deliver rejection rolls source state back;
//   4. only the presented intent snapshot is consumed; highlights arriving during context or
//      provider waits remain queued and reach the next prompt tick.
const assert = require('assert');
const H = require('../server/ai/viewers/highlights');
const LiveHighlights = require('../server/ai/viewers/highlights-live');
const clipScore = require('../server/ai/clip-score');

const NOW = 1_700_000_000_000;
const AT = NOW - 20_000;
const STREAM_ID = 77;
const USER_ID = 31;

function makeStream(extra = {}) {
    return {
        id: STREAM_ID,
        user_id: USER_ID,
        is_live: 1,
        ended_at: null,
        title: 'CANARY_TITLE',
        description: 'CANARY_DESC',
        username: 'CANARY_USERNAME',
        ...extra,
    };
}

function makeRated(extra = {}) {
    return {
        verdict: 'public',
        score: 0.8,
        reasons: ['heard: CANARY_SOUND'],
        evidence: { chat: 'CANARY_CHAT_LINE_123' },
        ...extra,
    };
}

function makeDeps(overrides = {}) {
    const calls = { deliver: [], config: [], derivation: [], killed: 0, budget: [], hasWorker: [] };
    const source = overrides.source || H.createHighlightMomentSource();
    const getConfig = typeof overrides.getConfig === 'function'
        ? overrides.getConfig
        : async (uid) => ({ user_id: uid, enabled: 1, settings_json: '{}' });
    const isDerivationEnabled = typeof overrides.isDerivationEnabled === 'function'
        ? overrides.isDerivationEnabled
        : async () => true;
    const isKilled = typeof overrides.isKilled === 'function' ? overrides.isKilled : async () => false;
    const budgetStatus = typeof overrides.budgetStatus === 'function'
        ? overrides.budgetStatus
        : async () => ({ active: true, mode: 'normal', reason: null });
    const hasWorker = typeof overrides.hasWorker === 'function' ? overrides.hasWorker : async () => true;
    const deliver = typeof overrides.deliver === 'function'
        ? overrides.deliver
        : async () => {};
    const extra = { ...overrides };
    for (const k of ['source', 'now', 'getConfig', 'isDerivationEnabled', 'isKilled', 'budgetStatus', 'hasWorker', 'deliver']) delete extra[k];
    const deps = {
        ...extra,
        source,
        now: typeof overrides.now === 'function' ? overrides.now : () => NOW,
        getConfig: async (uid) => { calls.config.push(uid); return await getConfig(uid); },
        isDerivationEnabled: async (uid) => { calls.derivation.push(uid); return await isDerivationEnabled(uid); },
        isKilled: async () => { calls.killed++; return await isKilled(); },
        budgetStatus: async (uid) => { calls.budget.push(uid); return await budgetStatus(uid); },
        hasWorker: async (sid) => { calls.hasWorker.push(sid); return await hasWorker(sid); },
        deliver: async (sid, moment) => { calls.deliver.push({ sid, moment }); return await deliver(sid, moment); },
    };
    return { deps, calls };
}

function freshWire(overrides = {}) {
    const made = makeDeps(overrides);
    return { wire: LiveHighlights.createLiveHighlightWire(made.deps), ...made };
}

function assertQuiet(result, calls, source, label) {
    assert.strictEqual(result, null, `${label}: no moment`);
    assert.strictEqual(calls.deliver.length, 0, `${label}: no delivery/wake`);
    if (source && typeof source.snapshot === 'function') {
        assert.strictEqual(source.snapshot(STREAM_ID), null, `${label}: source state not created`);
    }
}

function defer() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}
async function waitUntil(fn, label, tries = 400) {
    for (let i = 0; i < tries; i++) {
        if (await fn()) return;
        await new Promise((r) => setImmediate(r));
    }
    throw new Error(`timed out waiting for ${label}`);
}

/** Inert engine tick fixture: stubs every dependency, mutates state during awaits, restores everything. */
function createTickFixture(options = {}) {
    const engine = require('../server/ai/viewers/engine');
    const context = require('../server/ai/context');
    const director = require('../server/ai/viewers/director');
    const poster = require('../server/ai/viewers/poster');
    const settingsMod = require('../server/ai/viewers/settings');
    const budget = require('../server/ai/viewers/budget');
    const db = require('../server/db/database');
    const chatReads = require('../server/chat/chat-reads');
    const insightClient = require('../server/chat/insight-client');
    const restores = [];
    const patch = (obj, key, value) => {
        const had = Object.prototype.hasOwnProperty.call(obj, key);
        const prev = obj[key];
        obj[key] = value;
        restores.push(() => { if (had) obj[key] = prev; else delete obj[key]; });
    };
    const state = {
        consent: 'on', config: { enabled: true, settings_json: '{}' }, budget: { active: true, mode: 'normal', reason: null },
        useRealBudget: false, budgetCalls: 0, quiet: false, killed: false, paused: false, streamError: false,
        tailFactory: null, tailHook: null, stableHook: null, providerHook: null, planHook: null,
        visionCalls: [], maybeVision: [], planCalls: [], schedules: [], logs: [], posts: [], tailCalls: [], chatRows: [],
        consentCalls: 0, streamCalls: 0, chatMaxId: 1,
        ...options.state,
    };
    const stream = {
        id: options.streamId || 9001, user_id: options.userId || 901, is_live: 1, ended_at: null,
        visibility: 'public', is_public: true, started_at: '2026-12-20 10:00:00',
        broadcast_id: options.broadcastId != null ? options.broadcastId : (options.streamId || 9001),
        managed_stream_id: null,
    };
    if (options.stream) Object.assign(stream, options.stream);
    state.stream = stream;
    const settings = {
        runtime: { paused: false, muted: [] }, lines_per_tick: 3, vision_policy: 'off',
        react_to_scene_changes: false, react_to_sounds: false, director_interval_sec: 20, idle_interval_sec: 60,
        max_words: 18, mention_fast_path_sec: 6, thread_idle_close_sec: 240, max_thread_turns: 6,
        quiet_from: '', quiet_to: '', quiet_tz: 'UTC', quiet_allow_replies: true,
        hear_enabled: false, hear_window_sec: 90, max_open_threads: 0, bot_to_bot_ratio: 0.3,
        tts_enabled: false, powerchat_forward: false,
        ...(options.workerSettings || {}),
    };
    state.settings = settings;
    const savedWorkers = engine.workers;
    const savedControl = engine.channelControl;
    engine.workers = new Map();
    engine.channelControl = new Map();
    const origMaybeVision = engine._maybeVision;
    const origBudgetStatus = budget.status;
    patch(engine, '_killActive', async () => { if (state.killError) throw new Error('kill read failed'); return !!state.killed; });
    patch(engine, '_pausedFor', async (w) => { if (state.pauseError) return true; return !!(w && w.paused) || !!state.paused; });
    patch(engine, '_providerFor', async () => { if (state.providerHook) return await state.providerHook(); return null; });
    patch(engine, '_scheduleTick', (worker, delayMs) => { state.schedules.push({ streamId: worker.streamId, delayMs }); });
    patch(engine, '_syncAiViewerCount', async () => {});
    patch(engine, '_queueAiCount', async () => {});
    patch(engine, '_fold', async () => {});
    patch(engine, '_maybeVision', async (worker, addressed) => {
        state.maybeVision.push(addressed);
        return await origMaybeVision.call(engine, worker, addressed);
    });
    patch(db, 'getStreamById', async (id) => {
        state.streamCalls++;
        if (state.streamError) throw new Error('stream read failed');
        if (typeof state.getStream === 'function') return await state.getStream(id);
        return state.stream;
    });
    patch(db, 'getCurrentPublishedBroadcast', async (id) => state.publicationImpl ? await state.publicationImpl(id) : {});
    patch(db, 'getChannelByUserId', async (uid) => {
        state.consentCalls++;
        if (state.consent === 'throw') throw new Error('consent read failed');
        if (state.consent === false) return { user_id: uid, ai_derivation_enabled: 0 };
        if (state.consent === true) return { user_id: uid, ai_derivation_enabled: 1 };
        return null;
    });
    patch(db, 'getChannelAiConfig', async (uid) => {
        if (state.configError) throw new Error('config read failed');
        if (state.config == null) return null;
        return { user_id: uid, ...state.config };
    });
    patch(db, 'getAiCostTodayForUser', async () => {
        if (state.tallyError) throw new Error('tally read failed');
        return state.tally ?? 0;
    });
    patch(db, 'getSetting', async () => null);
    patch(db, 'closeAllAiViewerThreads', async () => {});
    state.threadClosures = [];
    patch(db, 'closeStaleAiViewerThreads', async (channelUserId, idleSec, maxTurns, scope) => {
        state.threadClosures.push({ kind: 'stale', channelUserId, idleSec, maxTurns, scope });
    });
    patch(db, 'closeAiViewerThread', async (id, channelUserId, scope) => {
        state.threadClosures.push({ kind: 'one', id, channelUserId, scope });
    });
    patch(db, 'getLatestStreamMemory', async () => null);
    patch(db, 'getOpenAiViewerThreads', async () => []);
    patch(budget, 'status', async (uid) => {
        state.budgetCalls++;
        if (state.useRealBudget) return await origBudgetStatus(uid);
        if (state.budgetError) throw new Error('budget read failed');
        if (typeof state.budgetImpl === 'function') return await state.budgetImpl(uid, state.budgetCalls);
        return state.budget;
    });
    patch(settingsMod, 'isQuietNow', (s) => {
        if (state.quietError) throw new Error('quiet read failed');
        if (typeof state.quietImpl === 'function') return state.quietImpl(s);
        return !!state.quiet;
    });
    patch(settingsMod, 'getSettings', async () => ({ ...settings, runtime: { paused: !!state.paused, muted: [] } }));
    patch(context, 'stablePrefix', async (args) => {
        if (state.stableHook) await state.stableHook(args);
        return { text: state.stableText || 'stable', at: Date.now() };
    });
    const fixtureTail = async (args) => {
        state.tailCalls.push(args);
        if (state.tailHook) await state.tailHook(args);
        if (typeof state.tailFactory === 'function') return await state.tailFactory(args);
        const intents = Array.isArray(args.intents) ? args.intents : [];
        const intentText = intents.map(i => `- ${i.text}`).join('\n');
        const text = `${state.tailText || 'volatile'}${intentText ? `\n\nMust handle now:\n${intentText}` : ''}`;
        const hash = state.tailHash !== undefined ? state.tailHash : `h:${intents.map(i => i.text).join('|')}`;
        return {
            text, hash, chatMaxId: state.chatMaxId,
            delta: { newChat: !!state.newChat, speechLines: 0, memoryId: null, latestSound: null },
            threads: [], sources: {},
        };
    };
    patch(context, 'volatileTail', fixtureTail);
    // The director plans from main's scoped context (Live#1568: viewerPlanPrefix / viewerPlanTail). The fixture's tail
    // records what the pass was built from (builtFrom: the presented intents, mode and allowance it was asked for) so
    // the tests can check which work a pass owned; a real tail sends only typed data. Both senses may leave unless a
    // test says otherwise: a highlight wakes a pass only then (main's rule).
    patch(context, 'viewerPlanPrefix', async (args) => {
        if (state.stableHook) await state.stableHook(args);
        return { text: state.stableText || 'stable', at: Date.now(), carries: [] };
    });
    patch(context, 'viewerPlanTail', async (args) => {
        const tail = await fixtureTail(args);
        if (!tail || typeof tail !== 'object') return tail;
        return {
            ...tail, data: tail.data || { fixture_text: tail.text },
            senses: tail.senses || state.senses || { hear: true, see: true },
        };
    });
    patch(context, 'seenBlock', async () => ({
        text: '', ageMs: state.seenAgeMs !== undefined ? state.seenAgeMs : null, memoryId: null, tags: [],
    }));
    patch(context, 'wantFreshFrame', async (s, opts) => {
        state.visionCalls.push({ stream: s, opts });
        if (typeof state.wantFreshFrameImpl === 'function') return await state.wantFreshFrameImpl(s, opts);
        return state.wantFreshFrameResult !== undefined ? state.wantFreshFrameResult : true;
    });
    patch(director, 'plan', async (args) => {
        args.builtFrom = String((args.contextData && args.contextData.fixture_text) || '');
        state.planCalls.push(args);
        if (state.planHook) return await state.planHook(args);
        return { plan: { skip: true, notes: 'stub', lines: [], threads_close: [] }, usage: { input: 1, cached: 0, output: 1 }, cost: 0, model: 'stub' };
    });
    patch(poster, 'log', async (worker, ev) => { state.logs.push(ev); });
    patch(poster, 'post', async (worker, bot, text, meta) => { state.posts.push({ worker, bot, text, meta }); return 1; });
    patch(chatReads, 'channelMessagesPeek', () => state.chatRows);
    patch(insightClient, 'peekGlobal', () => null);
    function addWorker(extra = {}) {
        const id = extra.streamId || stream.id;
        const worker = {
            streamId: id, userId: extra.userId || stream.user_id, stream: extra.stream || { ...stream },
            cfg: { enabled: true, use_shared_key: true, settings_json: '{}' },
            settings: { ...settings }, bots: [{ id: 1, username: 'bot1', persona_json: '{}', avatar_color: '#fff' }],
            stable: null, lastChatId: 0, lastTickAt: 0, nextTickAt: 0, tickTimer: null, foldTimer: null, foldDisabled: false, ticking: false,
            lastRealInputAt: 0, lastStreamerReplyAt: 0, lastSkipLogAt: 0, lastVolatileHash: null, intents: [], botLines: new Map(), recentLines: [],
            lastSeenMemoryId: null, lastPeriodicVisionAt: 0, paused: false, mode: 'normal',
            stats: { ticks: 0, lines: 0, skips: 0, cost: 0 }, startedAt: Date.now(), stopped: false, generation: 1, lastHighlightAt: null,
            scheduler: {
                queue: [], cleared: 0, stopped: false,
                clear() { this.cleared++; this.queue = []; },
                stop() { this.stopped = true; this.clear(); },
                pending() { return this.queue.length; },
                botShare() { return 0; },
                linesLastMinute() { return 0; },
                // Like the real scheduler (#1599): the lines it accepted come back.
                enqueue(lines) { this.queue.push(...lines); return lines; },
            },
            ...extra,
        };
        worker.stream = extra.stream || { ...stream };
        engine.workers.set(id, worker);
        return worker;
    }
    function restore() {
        for (const fn of restores.reverse()) fn();
        engine.workers = savedWorkers;
        engine.channelControl = savedControl;
    }
    const moment = (id, at, salience = 0.8) => ({ source: 'highlight', kind: 'salient', salience, streamId: id, at });
    return { engine, context, director, poster, settingsMod, budget, db, state, stream, settings, addWorker, restore, moment };
}

// The director is told a highlight only as main's typed moment (Live#1568), never as text.
const isHighlight = (args) => !!(args && args.moment && args.moment.source === 'highlight' && args.moment.kind === 'salient'
    && typeof args.moment.salience === 'number');
const CANARIES = ['CANARY_CHAT_LINE_123', 'CANARY_USERNAME', 'CANARY_TRANSCRIPT', 'CANARY_SCENE_OCR', 'CANARY_TITLE', 'CANARY_DESC', '@CANARY_HANDLE', 'CANARY_SOUND'];

(async () => {
    // ── 1. Bridge: eligible live public opted-in stream emits one fixed highlight event ──
    {
        const { wire, calls, deps } = freshWire();
        const stream = makeStream({ visibility: 'public', is_public: true, privacy: 'public', managed_stream_kind: 'normal' });
        const rated = makeRated();
        const moment = await wire.notify(stream, rated, AT);
        assert.deepStrictEqual(moment, { source: 'highlight', kind: 'salient', salience: 0.8, streamId: STREAM_ID, at: AT });
        assert.deepStrictEqual(Object.keys(moment).sort(), ['at', 'kind', 'salience', 'source', 'streamId']);
        assert.strictEqual(calls.deliver.length, 1, 'one delivery');
        assert.strictEqual(calls.deliver[0].sid, STREAM_ID);
        assert.deepStrictEqual(calls.deliver[0].moment, moment);
        assert.strictEqual(calls.budget[0], USER_ID, 'budget checked for the channel');
        assert.strictEqual(calls.hasWorker[0], STREAM_ID, 'worker checked for the stream');
        assert.strictEqual(moment.at, AT, 'moment at is the explicit detector timestamp, not now()');
        assert.notStrictEqual(moment.at, NOW);
        // numeric-string ids are accepted, as DB bigint columns can arrive as strings
        const str = freshWire({ now: () => NOW });
        const strMoment = await str.wire.notify(makeStream({ id: '77', user_id: '31' }), rated, AT);
        assert.strictEqual(strMoment.streamId, '77');
        assert.strictEqual(str.calls.deliver.length, 1);
    }
    console.log('✓ bridge emits one fixed highlight event for an eligible live public stream');

    // ── 2. Live-source eligibility gate: fail closed on private/unlisted/non-public, ended/offline,
    //       disabled AI viewers/derivation, kill switch, missing ids, absent worker, malformed stream ──
    {
        const nonPublic = [
            { is_private: true }, { is_private: 1 }, { is_private: '1' }, { is_private: 'private' },
            { is_public: false }, { is_public: 0 }, { is_public: '0' }, { is_public: 'false' },
            { visibility: 'private' }, { visibility: 'unlisted' }, { visibility: '' }, { visibility: 'streamer' },
            { privacy: 'private' }, { privacy: 'unlisted' }, { privacy: '' },
            { agent_visibility: 'private' }, { agent_stream_visibility: 'unlisted' },
            { managed_stream_kind: 'agent' }, { managed_stream_kind: 'agent', visibility: 'private' },
            { is_unlisted: true }, { hidden: 1 },
        ];
        for (const extra of nonPublic) {
            const { wire, calls, deps } = freshWire();
            assertQuiet(await wire.notify(makeStream(extra), makeRated(), AT), calls, deps.source, `non-public ${JSON.stringify(extra)}`);
        }
        // explicit public fields are accepted
        const okPublic = freshWire();
        assert.ok(await okPublic.wire.notify(makeStream({ is_private: false, is_public: 1, visibility: 'public', managed_stream_kind: 'agent', agent_visibility: 'public' }), makeRated(), AT), 'explicit public stream emits');

        const notLive = [
            { is_live: 0 }, { is_live: false }, { is_live: null }, { is_live: undefined }, { is_live: '0' },
            { ended_at: '2026-12-20 10:00:00' }, { ended: true }, { ended: 1 }, { is_ended: 1 }, { has_ended: true },
            { offline: true }, { state: 'ended' }, { state: 'offline' },
        ];
        for (const extra of notLive) {
            const { wire, calls, deps } = freshWire();
            assertQuiet(await wire.notify(makeStream(extra), makeRated(), AT), calls, deps.source, `ended/offline ${JSON.stringify(extra)}`);
        }
        for (const extra of [{ id: null }, { id: 0 }, { id: -1 }, { id: 'abc' }, { id: true }, { id: {} }, { id: 1.5 },
            { user_id: null }, { user_id: 0 }, { user_id: undefined }, { user_id: -3 }, { user_id: 'x' }, { user_id: false }]) {
            const { wire, calls, deps } = freshWire();
            assertQuiet(await wire.notify(makeStream(extra), makeRated(), AT), calls, deps.source, `missing/invalid id ${JSON.stringify(extra)}`);
        }
        const malformedStreams = [null, undefined, 'stream', 5, [], new Proxy({}, { get() { throw new Error('stream getter down'); } })];
        for (const bad of malformedStreams) {
            const { wire, calls, deps } = freshWire();
            let result;
            await assert.doesNotReject(async () => { result = await wire.notify(bad, makeRated(), AT); }, 'malformed stream never throws');
            assertQuiet(result, calls, deps.source, 'malformed stream');
        }

        const disabledConfigs = [
            async () => ({ enabled: 0 }),
            async () => ({ enabled: false }),
            async () => ({ enabled: '0' }),
            async () => null,
            async () => undefined,
            async () => { throw new Error('config db down'); },
            async () => ({ enabled: true, settings_json: JSON.stringify({ slots: { 500: false } }) }),
            async () => ({ enabled: true, settings_json: '{bad json' }),
        ];
        for (const getConfig of disabledConfigs) {
            const { wire, calls, deps } = freshWire({ getConfig });
            assertQuiet(await wire.notify(makeStream({ managed_stream_id: 500 }), makeRated(), AT), calls, deps.source, 'AI viewers config disabled/error/slot-off');
        }

        for (const value of [false, 0, '0', null, undefined]) {
            const { wire, calls, deps } = freshWire({ isDerivationEnabled: async () => value });
            assertQuiet(await wire.notify(makeStream(), makeRated(), AT), calls, deps.source, `derivation off ${String(value)}`);
        }
        {
            const { wire, calls, deps } = freshWire({ isDerivationEnabled: async () => { throw new Error('derivation read failed'); } });
            assertQuiet(await wire.notify(makeStream(), makeRated(), AT), calls, deps.source, 'derivation error');
        }

        for (const isKilled of [async () => true, async () => 1, async () => { throw new Error('setting read failed'); }]) {
            const { wire, calls, deps } = freshWire({ isKilled });
            assertQuiet(await wire.notify(makeStream(), makeRated(), AT), calls, deps.source, 'kill switch on/error');
        }

        for (const hasWorker of [async () => false, async () => 0, async () => null, async () => undefined, async () => { throw new Error('worker read failed'); }]) {
            const { wire, calls, deps } = freshWire({ hasWorker });
            assertQuiet(await wire.notify(makeStream(), makeRated(), AT), calls, deps.source, 'worker absent/stopped/error');
        }

        // Every failed gate above also means no intent/schedule in the engine for that stream.
        const engine = require('../server/ai/viewers/engine');
        const w = { streamId: 9001, userId: USER_ID, stopped: false, paused: false, settings: {}, intents: [] };
        const origWorkers = engine.workers;
        const origPaused = engine._pausedFor;
        const origKill = engine._killActive;
        const origSchedule = engine._scheduleTick;
        const scheduled = [];
        engine.workers = new Map([[9001, w]]);
        engine._pausedFor = async () => false;
        engine._killActive = async () => false;
        engine._scheduleTick = (worker) => scheduled.push(worker.streamId);
        try {
            const { wire } = freshWire({ hasWorker: async () => false });
            assert.strictEqual(await wire.notify(makeStream({ id: 9001 }), makeRated(), AT), null);
            assert.strictEqual(w.intents.length, 0, 'no intent on rejected gate');
            assert.strictEqual(scheduled.length, 0, 'no schedule on rejected gate');
        } finally {
            engine.workers = origWorkers;
            engine._pausedFor = origPaused;
            engine._killActive = origKill;
            engine._scheduleTick = origSchedule;
        }
    }
    console.log('✓ live-source eligibility gate fails closed across visibility, live state, config, derivation, kill switch, ids and worker');

    // ── 3. Budget gate: only active normal/economy allows; everything else fails closed before wake ──
    {
        for (const st of [{ active: true, mode: 'normal', reason: null }, { active: true, mode: 'economy', reason: null }]) {
            const { wire, calls, deps } = freshWire({ budgetStatus: async () => st });
            const moment = await wire.notify(makeStream(), makeRated(), AT);
            assert.ok(moment, `budget ${st.mode} allows`);
            assert.strictEqual(calls.deliver.length, 1);
            assert.ok(deps.source.size() > 0);
        }
        const rejected = [
            { active: false, mode: 'normal', reason: 'shared_ai_disabled' },
            { active: false, mode: 'silent', reason: 'no_byo_key' },
            { active: true, mode: 'silent', reason: 'over_daily_cap' },
            { active: false, mode: 'silent', reason: 'over_daily_cap' },
            { active: false, mode: 'silent', reason: 'global_viewers_cap' },
            { active: false, mode: 'silent', reason: 'kill_switch' },
            { active: true, mode: 'replies_only' },
            { active: true, mode: 'streamer_only' },
            { active: true, mode: 'weird' },
            { active: true },
            { active: true, mode: 'normal', reason: 'over_daily_cap' },
            { active: true, mode: 'economy', reason: 'global_viewers_cap' },
            { active: true, mode: 'normal', kill_switch: true },
            null, undefined, 'active', {},
        ];
        for (const st of rejected) {
            const { wire, calls, deps } = freshWire({ budgetStatus: async () => st });
            assertQuiet(await wire.notify(makeStream(), makeRated(), AT), calls, deps.source, `budget rejected ${JSON.stringify(st)}`);
            assert.strictEqual(calls.budget.length, 1, 'budget status read before wake');
            assert.strictEqual(calls.hasWorker.length, 0, 'worker not queried after budget rejection');
        }
        const { wire, calls, deps } = freshWire({ budgetStatus: async () => { throw new Error('budget read failed'); } });
        assertQuiet(await wire.notify(makeStream(), makeRated(), AT), calls, deps.source, 'budget read error');
    }
    console.log('✓ budget gate allows active normal/economy and rejects silent, inactive, caps, other modes and errors');

    // ── 4. Timestamp gate: strict explicit ms, bounds, duplicate/stale/newer dedup ──
    {
        const good = freshWire({ now: () => NOW });
        const moment = await good.wire.notify(makeStream(), makeRated(), AT);
        assert.strictEqual(moment.at, AT, 'explicit timestamp propagated');
        assert.notStrictEqual(moment.at, NOW);

        const badTimes = ['1700000000000', 'bad', true, false, null, undefined, [], [AT], {}, NaN, Infinity, -Infinity, 0, -1, ''];
        for (const at of badTimes) {
            const { wire, calls, deps } = freshWire({ now: () => NOW });
            const result = await wire.notify(makeStream(), makeRated(), at);
            assertQuiet(result, calls, deps.source, `invalid timestamp ${String(at)}`);
            assert.strictEqual(deps.source.size(), 0);
        }
        {
            const { wire, calls, deps } = freshWire({ now: () => NOW });
            await assert.doesNotReject(async () => { assert.strictEqual(await wire.notify(makeStream(), makeRated()), null); });
            assert.strictEqual(calls.deliver.length, 0);
            assert.strictEqual(deps.source.size(), 0);
        }

        // stale (older than maxAgeMs) and future (beyond maxFutureMs) are rejected before source state
        for (const at of [NOW - LiveHighlights.HIGHLIGHT_MAX_AGE_MS - 1, NOW + LiveHighlights.HIGHLIGHT_MAX_FUTURE_MS + 1]) {
            const { wire, calls, deps } = freshWire({ now: () => NOW });
            assertQuiet(await wire.notify(makeStream(), makeRated(), at), calls, deps.source, `stale/future ${at}`);
            assert.strictEqual(deps.source.size(), 0);
        }
        // bounds are configurable and inclusive; exactly at the bounds is accepted
        {
            const bounds = freshWire({ now: () => NOW, maxAgeMs: 5000, maxFutureMs: 1000, source: H.createHighlightMomentSource() });
            assert.strictEqual(await bounds.wire.notify(makeStream({ id: 1 }), makeRated(), NOW - 5001), null, 'past custom bound rejected');
            assert.ok(await bounds.wire.notify(makeStream({ id: 2 }), makeRated(), NOW - 5000), 'exact past bound accepted');
            assert.ok(await bounds.wire.notify(makeStream({ id: 3 }), makeRated(), NOW + 1000), 'exact future bound accepted');
            assert.strictEqual(await bounds.wire.notify(makeStream({ id: 4 }), makeRated(), NOW + 1001), null, 'beyond custom future bound rejected');
        }
        // bad clock fails closed rather than accepting unverifiable time
        for (const now of [() => NaN, () => Infinity, () => '1700000000000', () => { throw new Error('clock down'); }]) {
            const { wire, calls, deps } = freshWire({ now });
            assertQuiet(await wire.notify(makeStream(), makeRated(), AT), calls, deps.source, 'bad clock');
        }

        // Same timestamp duplicate/rescore and older out-of-order are quiet; newer timestamp emits.
        const dup = freshWire({ now: () => NOW, dedupeWindowMs: 0 });
        const first = await dup.wire.notify(makeStream(), makeRated({ score: 0.8 }), AT);
        assert.ok(first);
        assert.strictEqual(await dup.wire.notify(makeStream(), makeRated({ score: 0.9 }), AT), null, 'same-time rescore ignored');
        assert.strictEqual(await dup.wire.notify(makeStream(), makeRated({ score: 0.8 }), AT), null, 'same-time duplicate ignored');
        assert.strictEqual(await dup.wire.notify(makeStream(), makeRated({ score: 0.9 }), AT - 1000), null, 'older timestamp ignored');
        assert.strictEqual(dup.calls.deliver.length, 1, 'only first event delivered');
        assert.deepStrictEqual(dup.deps.source.snapshot(STREAM_ID), { at: AT, salience: 0.8 }, 'state unchanged by duplicates');
        const newer = await dup.wire.notify(makeStream(), makeRated({ score: 0.9 }), AT + 1000);
        assert.deepStrictEqual(newer, { source: 'highlight', kind: 'salient', salience: 0.9, streamId: STREAM_ID, at: AT + 1000 });
        assert.strictEqual(dup.calls.deliver.length, 2, 'newer timestamp emits');
        // another stream at the same time is independent
        const other = await dup.wire.notify(makeStream({ id: 78 }), makeRated({ score: 0.7 }), AT + 1000);
        assert.strictEqual(other.streamId, 78);
        assert.strictEqual(dup.calls.deliver.length, 3);

        // real clip-score verdict keeps the highlights source shape and floor behaviour
        const strong = clipScore.score({ spike: { peak: 20, avg: 2 }, chatters: 5, sounds: [{ label: 'laughter', confidence: 0.8 }], speechWords: 30, ai: { clip: true } });
        assert.strictEqual(strong.verdict, 'public');
        const real = freshWire({ now: () => NOW });
        const fromRated = await real.wire.notify(makeStream({ id: 90 }), strong, AT);
        assert.strictEqual(fromRated.salience, strong.score);
        assert.strictEqual(await real.wire.notify(makeStream({ id: 91 }), clipScore.score({ spike: { peak: 1, avg: 1 }, ai: { clip: false } }), AT), null, 'skipped score quiet');
    }
    console.log('✓ timestamp gate enforces strict numeric ms, stale/future bounds, dedup and newer-time emission');

    // ── 5. Privacy gate: no raw chat/transcript/scene/title/description/handle content crosses ──
    {
        const stream = makeStream({
            id: 501, user_id: 601,
            title: 'CANARY_TITLE', description: 'CANARY_DESC', username: 'CANARY_USERNAME', handle: '@CANARY_HANDLE',
            chat: 'CANARY_CHAT_LINE_123', transcript: 'CANARY_TRANSCRIPT', scene: 'CANARY_SCENE_OCR', ocr: 'CANARY_SCENE_OCR',
        });
        const rated = {
            verdict: 'public', score: 0.85,
            reasons: ['CANARY_CHAT_LINE_123', 'CANARY_SOUND'],
            title: 'CANARY_TITLE', desc: 'CANARY_DESC', speech: 'CANARY_TRANSCRIPT', scene: 'CANARY_SCENE_OCR',
            evidence: { chat: 'CANARY_CHAT_LINE_123', transcript: 'CANARY_TRANSCRIPT', handle: '@CANARY_HANDLE' },
        };
        const { wire, calls } = freshWire({ now: () => NOW });
        const moment = await wire.notify(stream, rated, AT);
        assert.ok(moment);
        assert.deepStrictEqual(Object.keys(moment).sort(), ['at', 'kind', 'salience', 'source', 'streamId']);
        const serializedMoment = JSON.stringify(moment);
        for (const canary of CANARIES) assert.ok(!serializedMoment.includes(canary), `moment must not leak ${canary}`);
        assert.strictEqual(calls.deliver.length, 1);
        assert.deepStrictEqual(Object.keys(calls.deliver[0].moment).sort(), ['at', 'kind', 'salience', 'source', 'streamId']);

        // Engine intent text is generic: only salience number, even when extra raw fields are attached.
        const engine = require('../server/ai/viewers/engine');
        const w = { streamId: 501, userId: 601, stopped: false, paused: false, settings: {}, intents: [] };
        const privacyDb = require('../server/db/database');
        const privacyBudget = require('../server/ai/viewers/budget');
        const privacySettings = require('../server/ai/viewers/settings');
        const origWorkers = engine.workers;
        const origPaused = engine._pausedFor;
        const origKill = engine._killActive;
        const origSchedule = engine._scheduleTick;
        const origPrivGetChannel = privacyDb.getChannelByUserId;
        const origPrivGetCfg = privacyDb.getChannelAiConfig;
        const origPrivGetStream = privacyDb.getStreamById;
        const origPrivProof = privacyDb.getCurrentPublishedBroadcast;
        const origPrivBudget = privacyBudget.status;
        const origPrivQuiet = privacySettings.isQuietNow;
        engine.workers = new Map([[501, w]]);
        engine._pausedFor = async () => false;
        engine._killActive = async () => false;
        engine._scheduleTick = () => {};
        privacyDb.getChannelByUserId = async () => null;
        privacyDb.getChannelAiConfig = async (uid) => ({ user_id: uid, enabled: true, settings_json: '{}' });
        privacyDb.getStreamById = async (id) => makeStream({ id, user_id: 601, is_live: 1, ended_at: null });
        privacyDb.getCurrentPublishedBroadcast = async (id) => privacyDb.getStreamById(id);
        privacyBudget.status = async () => ({ active: true, mode: 'normal', reason: null });
        privacySettings.isQuietNow = () => false;
        let intent;
        try {
            const leakedMoment = { ...moment, chat: 'CANARY_CHAT_LINE_123', transcript: 'CANARY_TRANSCRIPT', title: 'CANARY_TITLE', username: 'CANARY_USERNAME', handle: '@CANARY_HANDLE' };
            assert.strictEqual(await engine.onHighlightMoment(501, leakedMoment), true);
            assert.strictEqual(w.intents.length, 1);
            intent = w.intents[0];
            const serializedIntent = JSON.stringify(intent);
            for (const canary of CANARIES) assert.ok(!serializedIntent.includes(canary), `intent must not leak ${canary}`);
            assert.strictEqual(intent.kind, 'highlight');
            assert.ok(!intent.soft, 'highlight intent is hard');
            assert.deepStrictEqual(Object.keys(intent).sort(), ['at', 'bots', 'kind', 'salience', 'text']);
            assert.strictEqual(intent.salience, 0.85);
            assert.ok(/salience 0\.850/.test(intent.text));
            assert.ok(/highlight-worthy moment was detected/i.test(intent.text));

            const context = require('../server/ai/context');
            const contextDb = require('../server/db/database');
            const contextChat = require('../server/chat/chat-reads');
            const insightClient = require('../server/chat/insight-client');
            const origPeekChat = contextChat.channelMessagesPeek;
            const origMood = insightClient.peekGlobal;
            const origMem = contextDb.getLatestStreamMemory;
            const origThreads = contextDb.getOpenAiViewerThreads;
            contextChat.channelMessagesPeek = () => [];
            insightClient.peekGlobal = () => null;
            contextDb.getLatestStreamMemory = async () => null;
            contextDb.getOpenAiViewerThreads = async () => [];
            let tail;
            try {
                // The director's own context (main's #1568): viewerPlanTail, then the typed moment the intent supplies.
                tail = await context.viewerPlanTail({
                    userId: 601,
                    stream: { id: 501, user_id: 601, started_at: new Date().toISOString() },
                    settings: { hear_enabled: false, hear_window_sec: 90, max_open_threads: 3, bot_to_bot_ratio: 0.3 },
                    sinceChatId: 0, bots: [], intents: [intent], mode: 'normal', linesAllowed: 3,
                });
            } finally {
                contextChat.channelMessagesPeek = origPeekChat;
                insightClient.peekGlobal = origMood;
                contextDb.getLatestStreamMemory = origMem;
                contextDb.getOpenAiViewerThreads = origThreads;
            }
            const viewerPlan = require('../server/ai/context/viewer-plan');
            const wake = engine._wakeMoment({ settings: {}, streamId: null }, { consumed: [intent], tail: { ...tail, senses: { hear: true, see: true } } });
            assert.deepStrictEqual(wake.moment, { source: 'highlight', kind: 'salient', salience: 0.85 }, 'the intent is a typed highlight moment');
            const sent = JSON.stringify(viewerPlan.directorData(tail.data, viewerPlan.plannerEvidence(wake.moment, [])));
            assert.ok(!sent.includes(intent.text) && !tail.text.includes(intent.text), "the intent's text never reaches the director");
            assert.ok(sent.includes('"highlight_salience":0.85'), 'only its salience does');
            for (const canary of CANARIES) assert.ok(!sent.includes(canary), `context must not leak ${canary}`);
        } finally {
            engine.workers = origWorkers;
            engine._pausedFor = origPaused;
            engine._killActive = origKill;
            engine._scheduleTick = origSchedule;
            privacyDb.getChannelByUserId = origPrivGetChannel;
            privacyDb.getChannelAiConfig = origPrivGetCfg;
            privacyDb.getStreamById = origPrivGetStream;
            privacyDb.getCurrentPublishedBroadcast = origPrivProof;
            privacyBudget.status = origPrivBudget;
            privacySettings.isQuietNow = origPrivQuiet;
        }

        // Non-public and derivation-disabled streams emit nothing at all (already covered in gate loops).
        const priv = freshWire({ now: () => NOW });
        assertQuiet(await priv.wire.notify(makeStream({ id: 501, user_id: 601, visibility: 'private' }), rated, AT), priv.calls, priv.deps.source, 'private stream with raw canaries');
        const optedOut = freshWire({ now: () => NOW, isDerivationEnabled: async () => false });
        assertQuiet(await optedOut.wire.notify(stream, rated, AT), optedOut.calls, optedOut.deps.source, 'derivation-disabled stream with raw canaries');
    }
    console.log('✓ privacy gate carries only fixed event fields and generic salience text');

    // ── 6. Bridge/dependency/deliver/source errors are swallowed; no throw escapes ──
    {
        const throwers = [
            { getConfig: async () => { throw new Error('config'); } },
            { isDerivationEnabled: async () => { throw new Error('derivation'); } },
            { isKilled: async () => { throw new Error('kill'); } },
            { budgetStatus: async () => { throw new Error('budget'); } },
            { hasWorker: async () => { throw new Error('worker'); } },
            { deliver: async () => { throw new Error('deliver'); } },
            { now: () => { throw new Error('now'); } },
            { source: { fromRated: () => { throw new Error('source'); } } },
        ];
        for (const overrides of throwers) {
            const { wire, calls } = freshWire({ now: () => NOW, ...overrides });
            let result;
            await assert.doesNotReject(async () => { result = await wire.notify(makeStream(), makeRated(), AT); }, 'bridge never throws');
            assert.strictEqual(result, null, 'errored dependency produces no event');
            if (!overrides.deliver) assert.strictEqual(calls.deliver.length, 0);
        }
    }
    console.log('✓ bridge swallows dependency, clock, source and delivery errors');

    // ── 7. Engine onHighlightMoment: worker current, paused/kill, malformed inputs, generic intent, 1s wake ──
    {
        const engine = require('../server/ai/viewers/engine');
        const viewersIndex = require('../server/ai/viewers');
        assert.strictEqual(typeof engine.onHighlightMoment, 'function', 'engine exposes onHighlightMoment');
        assert.strictEqual(typeof viewersIndex.onHighlightMoment, 'function', 'index exports onHighlightMoment');
        assert.strictEqual(await viewersIndex.onHighlightMoment(999999, { source: 'highlight', kind: 'salient', salience: 0.8, streamId: 999999, at: AT }), false, 'missing worker rejected');

        const db = require('../server/db/database');
        const budget = require('../server/ai/viewers/budget');
        const settingsMod = require('../server/ai/viewers/settings');
        const origWorkers = engine.workers;
        const origKill = engine._killActive;
        const origPaused = engine._pausedFor;
        const origSchedule = engine._scheduleTick;
        const origControl = engine.channelControl;
        const origGetChannel = db.getChannelByUserId;
        const origGetCfg = db.getChannelAiConfig;
        const origGetStream = db.getStreamById;
        const origBudgetStatus = budget.status;
        const origQuiet = settingsMod.isQuietNow;
        const scheduled = [];
        let killed = false;
        let persistedPaused = false;
        engine.workers = new Map();
        engine.channelControl = new Map();
        engine._killActive = async () => killed;
        engine._pausedFor = async (worker) => persistedPaused || !!(worker && worker.paused);
        engine._scheduleTick = (worker, delayMs) => scheduled.push({ streamId: worker.streamId, delayMs });
        db.getChannelByUserId = async () => null;
        db.getChannelAiConfig = async (uid) => ({ user_id: uid, enabled: true, settings_json: '{}' });
        db.getStreamById = async (id) => makeStream({ id, user_id: USER_ID, is_live: 1, ended_at: null });
        const origProof = db.getCurrentPublishedBroadcast;
        db.getCurrentPublishedBroadcast = async (id) => db.getStreamById(id);
        budget.status = async () => ({ active: true, mode: 'normal', reason: null });
        settingsMod.isQuietNow = () => false;
        const makeWorker = (id, extra = {}) => ({ streamId: id, userId: USER_ID, stopped: false, paused: false, settings: {}, intents: [], ...extra });
        const moment = (id, at, salience = 0.8, extra = {}) => ({ source: 'highlight', kind: 'salient', salience, streamId: id, at, ...extra });
        try {
            assert.strictEqual(await engine.onHighlightMoment(1, moment(1, AT)), false, 'missing worker');
            assert.strictEqual(scheduled.length, 0);

            const stopped = makeWorker(2, { stopped: true });
            engine.workers.set(2, stopped);
            assert.strictEqual(await engine.onHighlightMoment(2, moment(2, AT)), false, 'stopped worker');
            assert.strictEqual(stopped.intents.length, 0);
            assert.strictEqual(scheduled.length, 0);

            const w3 = makeWorker(3);
            engine.workers.set(3, w3);
            assert.strictEqual(await engine.onHighlightMoment(3, moment(99, AT)), false, 'other stream moment rejected');
            assert.strictEqual(await engine.onHighlightMoment(3, { source: 'chat', kind: 'salient', salience: 0.8, streamId: 3, at: AT }), false, 'wrong source rejected');
            assert.strictEqual(await engine.onHighlightMoment(3, { source: 'highlight', kind: 'other', salience: 0.8, streamId: 3, at: AT }), false, 'wrong kind rejected');
            assert.strictEqual(await engine.onHighlightMoment(3, { source: 'highlight', kind: 'salient', salience: '0.8', streamId: 3, at: AT }), false, 'non-numeric salience rejected');
            assert.strictEqual(await engine.onHighlightMoment(3, { source: 'highlight', kind: 'salient', salience: 0.8, streamId: 3, at: NaN }), false, 'invalid at rejected');
            assert.strictEqual(await engine.onHighlightMoment(3, null), false, 'null moment rejected');
            assert.strictEqual(w3.intents.length, 0);
            assert.strictEqual(scheduled.length, 0);

            const w4 = makeWorker(4, { paused: true });
            engine.workers.set(4, w4);
            assert.strictEqual(await engine.onHighlightMoment(4, moment(4, AT)), false, 'worker paused');
            assert.strictEqual(w4.intents.length, 0);
            assert.strictEqual(scheduled.length, 0);

            persistedPaused = true;
            const w5 = makeWorker(5);
            engine.workers.set(5, w5);
            assert.strictEqual(await engine.onHighlightMoment(5, moment(5, AT)), false, 'persisted pause');
            assert.strictEqual(w5.intents.length, 0);
            assert.strictEqual(scheduled.length, 0);
            persistedPaused = false;

            killed = true;
            assert.strictEqual(await engine.onHighlightMoment(5, moment(5, AT)), false, 'kill switch');
            assert.strictEqual(w5.intents.length, 0);
            assert.strictEqual(scheduled.length, 0);
            killed = false;

            assert.strictEqual(await engine.onHighlightMoment(5, moment(5, AT, 0.812, { chat: 'CANARY_CHAT_LINE_123', title: 'CANARY_TITLE' })), true, 'eligible worker wakes');
            assert.strictEqual(w5.intents.length, 1);
            const intent = w5.intents[0];
            assert.strictEqual(intent.kind, 'highlight');
            assert.deepStrictEqual(intent.bots, []);
            assert.ok(!intent.soft);
            assert.ok(/salience 0\.812/.test(intent.text));
            for (const canary of CANARIES) assert.ok(!JSON.stringify(intent).includes(canary));
            assert.strictEqual(scheduled.length, 1);
            assert.strictEqual(scheduled[0].streamId, 5);
            assert.ok(scheduled[0].delayMs >= 250 && scheduled[0].delayMs <= 1500, 'early ~1s tick scheduled');

            assert.strictEqual(await engine.onHighlightMoment(5, moment(5, AT, 0.9)), false, 'same timestamp duplicate ignored in engine');
            assert.strictEqual(await engine.onHighlightMoment(5, moment(5, AT - 1000, 0.9)), false, 'older timestamp ignored in engine');
            assert.strictEqual(w5.intents.length, 1);
            assert.strictEqual(scheduled.length, 1);
            assert.strictEqual(await engine.onHighlightMoment(5, moment(5, AT + 1000, 0.7)), true, 'newer timestamp wakes again');
            assert.strictEqual(w5.intents.length, 2);
            assert.strictEqual(scheduled.length, 2);

            const w6 = makeWorker(6);
            engine.workers.set(6, w6);
            engine.channelControl.set(USER_ID, { paused: true, seq: 0, pending: 0 });
            assert.strictEqual(await engine.onHighlightMoment(6, moment(6, AT)), false, 'channel pause control respected');
            assert.strictEqual(w6.intents.length, 0);
            assert.strictEqual(scheduled.length, 2);
            engine.channelControl.delete(USER_ID);

            const throwingMoment = new Proxy({}, { get() { throw new Error('moment down'); } });
            assert.strictEqual(await engine.onHighlightMoment(5, throwingMoment), false, 'engine swallows malformed moment');
            engine._killActive = async () => { throw new Error('kill read failed'); };
            assert.strictEqual(await engine.onHighlightMoment(5, moment(5, AT + 2000)), false, 'engine fails closed when kill read throws');
        } finally {
            engine.workers = origWorkers;
            engine._killActive = origKill;
            engine._pausedFor = origPaused;
            engine._scheduleTick = origSchedule;
            engine.channelControl = origControl;
            db.getChannelByUserId = origGetChannel;
            db.getChannelAiConfig = origGetCfg;
            db.getStreamById = origGetStream;
            db.getCurrentPublishedBroadcast = origProof;
            budget.status = origBudgetStatus;
            settingsMod.isQuietNow = origQuiet;
        }
    }
    console.log('✓ engine onHighlightMoment wakes only a current unpaused unkilled worker with a generic hard intent and ~1s tick');

    // ── 8. Auto-clip live detector wiring: timestamp from peak.tsEpoch → bridge; existing clip cut intact;
    //       errors in the bridge/engine never break auto-clip; default bridge path works end to end ──
    {
        const db = require('../server/db/database');
        const chatReads = require('../server/chat/chat-reads');
        const ai = require('../server/ai/ai-analysis');
        const aiService = require('../server/ai/ai-service');
        const media = require('../server/media-client');
        const recorder = require('../server/streaming/recorder');
        const registry = require('../server/ai/moment-registry');
        const publication = require('../server/ai/clip-publication');
        const history = require('../server/streaming/stream-history');
        const engine = require('../server/ai/viewers/engine');
        const budget = require('../server/ai/viewers/budget');
        const autoClip = require('../server/ai/auto-clip-job');

        const restores = [];
        const patch = (obj, key, value) => {
            const had = Object.prototype.hasOwnProperty.call(obj, key);
            const prev = obj[key];
            obj[key] = value;
            restores.push(() => { if (had) obj[key] = prev; else delete obj[key]; });
        };

        let clipLog = '[]';
        patch(db, 'isAiDerivationEnabled', async () => true);
        patch(db, 'getChannelByUserId', async () => null);
        patch(db, 'isStreamClipRecordingEnabled', async () => true);
        patch(db, 'getState', async (key) => (key === 'auto_clip_log' ? clipLog : '{}'));
        patch(db, 'setState', async (key, value) => { if (key === 'auto_clip_log') clipLog = value; });
        patch(db, 'getStreamMemories', async () => []);
        patch(db, 'getStreamTranscriptSegments', async () => []);
        patch(db, 'getTimeline', async () => []);
        patch(db, 'getChannelAiConfig', async (uid) => ({ user_id: uid, enabled: 1, settings_json: '{}' }));
        patch(db, 'getSetting', async () => null);
        patch(ai, 'isEnabled', async () => true);
        patch(ai, 'bulkWithinBudget', async () => true);
        patch(aiService, 'structured', async () => ({ clip: true, title: '', desc: 'A person sits at a desk' }));
        patch(chatReads, 'recentChatText', async () => []);
        patch(chatReads, 'recentChatters', async () => 10);

        const createdClips = [];
        patch(media, 'createClip', async (body) => { createdClips.push(body); return { id: 900 + createdClips.length }; });
        patch(recorder, 'getActiveRecording', (streamId) => ({ vodId: 700 + Number(streamId), startedAt: Date.now() - 120_000, type: 'rtmp' }));
        patch(registry, 'usedReason', async () => null);
        patch(registry, 'record', async () => {});
        patch(publication, 'mayCut', () => true);
        patch(publication, 'vodVisibility', async () => 'public');
        if (typeof history.partForVod === 'function') patch(history, 'partForVod', async () => null);
        patch(budget, 'status', async () => ({ active: true, mode: 'normal', reason: null }));

        const origWorkers = engine.workers;
        const origKill = engine._killActive;
        const origPaused = engine._pausedFor;
        const origSchedule = engine._scheduleTick;
        const origControl = engine.channelControl;
        const scheduled = [];
        engine.workers = new Map();
        engine.channelControl = new Map();
        engine._killActive = async () => false;
        engine._pausedFor = async (worker) => !!(worker && worker.paused);
        engine._scheduleTick = (worker, delayMs) => scheduled.push({ streamId: worker.streamId, delayMs });

        const nowSec = Math.floor(Date.now() / 1000);
        const tsEpoch = nowSec - 20;
        let buckets = [];
        patch(chatReads, 'liveChatBuckets', async () => buckets);
        const liveStream = (id) => ({
            id, user_id: USER_ID, is_live: 1, ended_at: null,
            started_at: new Date(Date.now() - 3600_000).toISOString().replace('T', ' ').slice(0, 19),
            title: 'CANARY_TITLE', description: 'CANARY_DESC', username: 'CANARY_USERNAME',
        });
        patch(db, 'getStreamById', async (id) => liveStream(id));
        patch(db, 'getCurrentPublishedBroadcast', async (id) => liveStream(id));
        const setBuckets = (peakTsEpoch) => {
            const peak = { count: 40 };
            if (peakTsEpoch !== undefined) peak.tsEpoch = peakTsEpoch;
            buckets = [{ count: 1, tsEpoch: nowSec - 45 }, { count: 1, tsEpoch: nowSec - 30 }, peak, { count: 1, tsEpoch: nowSec - 1 }];
        };
        const wireOnWorker = (id) => {
            const worker = { streamId: id, userId: USER_ID, stopped: false, paused: false, settings: {}, intents: [] };
            engine.workers.set(id, worker);
            return worker;
        };

        const origNotify = LiveHighlights.notifyLiveHighlight;
        try {
            // 8a. Stubbed bridge sees the explicit detector timestamp (peak.tsEpoch seconds → ms), rated result and stream.
            const bridgeCalls = [];
            LiveHighlights.notifyLiveHighlight = async (stream, rated, atMs) => { bridgeCalls.push({ stream, rated, atMs }); };
            setBuckets(tsEpoch);
            const before = createdClips.length;
            await autoClip._internals.checkLiveStream(liveStream(801));
            assert.strictEqual(bridgeCalls.length, 1, 'bridge called once after a kept score');
            assert.strictEqual(bridgeCalls[0].stream.id, 801);
            assert.strictEqual(bridgeCalls[0].rated.verdict, 'unlisted');
            assert.ok(bridgeCalls[0].rated.score >= 0.4);
            assert.strictEqual(bridgeCalls[0].atMs, tsEpoch * 1000, 'moment time is peak.tsEpoch × 1000, not poll time');
            assert.notStrictEqual(bridgeCalls[0].atMs, Date.now());
            assert.strictEqual(createdClips.length, before + 1, 'existing clip cut still happens');
            assert.ok(JSON.parse(clipLog).some((e) => e.clip_id === 900 + createdClips.length), 'existing clip log still written');

            // 8b. Malformed/missing explicit timestamps pass null (never the poll clock) and stay quiet.
            for (const badTs of [String(tsEpoch), undefined, 0, NaN]) {
                clipLog = '[]';
                bridgeCalls.length = 0;
                setBuckets(badTs);
                await autoClip._internals.checkLiveStream(liveStream(802));
                assert.strictEqual(bridgeCalls.length, 1, `bridge still asked with ${String(badTs)}`);
                assert.strictEqual(bridgeCalls[0].atMs, null, `malformed/missing peak.tsEpoch ${String(badTs)} never falls back to now`);
            }
            assert.strictEqual(autoClip._internals.highlightMomentAt({ tsEpoch: tsEpoch }), tsEpoch * 1000);
            assert.strictEqual(autoClip._internals.highlightMomentAt({ tsEpoch: '123' }), null);
            assert.strictEqual(autoClip._internals.highlightMomentAt({ tsEpoch: true }), null);
            assert.strictEqual(autoClip._internals.highlightMomentAt({ tsEpoch: null }), null);
            assert.strictEqual(autoClip._internals.highlightMomentAt(null), null);

            // 8c. A throwing bridge never breaks auto-clip: the clip is still cut and logged.
            LiveHighlights.notifyLiveHighlight = async () => { throw new Error('bridge down'); };
            setBuckets(tsEpoch);
            const beforeThrow = createdClips.length;
            await autoClip._internals.checkLiveStream(liveStream(803));
            assert.strictEqual(createdClips.length, beforeThrow + 1, 'clip still cut when the highlight bridge throws');

            // 8d. Real default bridge + engine path end to end: explicit moment wakes the running worker with generic intent.
            LiveHighlights.notifyLiveHighlight = origNotify;
            clipLog = '[]';
            setBuckets(tsEpoch);
            const w801 = wireOnWorker(801);
            await autoClip._internals.checkLiveStream(liveStream(801));
            assert.strictEqual(w801.intents.length, 1, 'default bridge woke the worker once');
            assert.strictEqual(w801.intents[0].kind, 'highlight');
            assert.ok(/salience \d\.\d{3}/.test(w801.intents[0].text));
            for (const canary of CANARIES) assert.ok(!JSON.stringify(w801.intents[0]).includes(canary), `auto-clip intent must not leak ${canary}`);
            assert.ok(scheduled.some((s) => s.streamId === 801 && s.delayMs >= 250 && s.delayMs <= 1500), 'early director tick scheduled');

            // 8e. Default bridge budget rejection: no wake/schedule/intent, clip still cut (existing behavior).
            patch(budget, 'status', async () => ({ active: true, mode: 'replies_only', reason: null }));
            const w804 = wireOnWorker(804);
            setBuckets(tsEpoch);
            const beforeBudget = createdClips.length;
            await autoClip._internals.checkLiveStream(liveStream(804));
            assert.strictEqual(createdClips.length, beforeBudget + 1, 'clip still cut when highlight budget gate rejects');
            assert.strictEqual(w804.intents.length, 0, 'no intent when budget rejects');
            assert.strictEqual(scheduled.filter((s) => s.streamId === 804).length, 0, 'no schedule when budget rejects');

            // 8f. Default bridge privacy & timestamp gates: private stream and malformed timestamp wake nobody.
            patch(budget, 'status', async () => ({ active: true, mode: 'normal', reason: null }));
            const w805 = wireOnWorker(805);
            setBuckets(tsEpoch);
            await autoClip._internals.checkLiveStream({ ...liveStream(805), visibility: 'private' });
            assert.strictEqual(w805.intents.length, 0, 'private stream no intent');
            assert.strictEqual(scheduled.filter((s) => s.streamId === 805).length, 0, 'private stream no schedule');

            const w806 = wireOnWorker(806);
            setBuckets(String(tsEpoch));
            await autoClip._internals.checkLiveStream(liveStream(806));
            assert.strictEqual(w806.intents.length, 0, 'malformed timestamp no intent');
            assert.strictEqual(scheduled.filter((s) => s.streamId === 806).length, 0, 'malformed timestamp no schedule');

            // 8g. Default bridge kill switch (ai_viewers_enabled=false) fails closed.
            patch(db, 'getSetting', async (key) => (key === 'ai_viewers_enabled' ? false : null));
            const w807 = wireOnWorker(807);
            setBuckets(tsEpoch);
            await autoClip._internals.checkLiveStream(liveStream(807));
            assert.strictEqual(w807.intents.length, 0, 'kill switch no intent');
            assert.strictEqual(scheduled.filter((s) => s.streamId === 807).length, 0, 'kill switch no schedule');
        } finally {
            LiveHighlights.notifyLiveHighlight = origNotify;
            engine.workers = origWorkers;
            engine._killActive = origKill;
            engine._pausedFor = origPaused;
            engine._scheduleTick = origSchedule;
            engine.channelControl = origControl;
            for (const restore of restores.reverse()) restore();
        }
    }
    console.log('✓ auto-clip live detector calls the gated highlight bridge with peak.tsEpoch ms and keeps clipping intact');

    // ── 9. Cross-poll dedupe, deliver rejection rollback, strict default consent (findings 2/3) ──
    {
        const db = require('../server/db/database');
        const origGetChannel = db.getChannelByUserId;
        try {
            // Default derivation gate reads the channel row strictly: DB error and explicit 0 stay quiet.
            let consent = 'throw';
            db.getChannelByUserId = async () => {
                if (consent === 'throw') throw new Error('channel read failed');
                if (consent === 'off') return { ai_derivation_enabled: 0 };
                return { ai_derivation_enabled: 1 };
            };
            const made = makeDeps();
            delete made.deps.isDerivationEnabled;
            const strictWire = LiveHighlights.createLiveHighlightWire(made.deps);
            assert.strictEqual(await strictWire.notify(makeStream({ id: 7701 }), makeRated(), AT), null, 'strict default consent fails closed on a channel read error');
            consent = 'off';
            assert.strictEqual(await strictWire.notify(makeStream({ id: 7701 }), makeRated(), AT), null, 'strict default consent fails closed on opt-out');
            assert.strictEqual(made.calls.deliver.length, 0, 'no delivery on failed consent reads');
            assert.strictEqual(made.deps.source.snapshot(7701), null, 'failed consent leaves source untouched');
            consent = 'on';
            assert.ok(await strictWire.notify(makeStream({ id: 7701 }), makeRated(), AT), 'strict default consent emits once the row is on');
            assert.strictEqual(made.calls.deliver.length, 1);
        } finally { db.getChannelByUserId = origGetChannel; }

        // A deliver rejection rolls source state back and remembers no recent wake, so the same moment can retry.
        {
            let deliveries = 0;
            const { wire, calls, deps } = freshWire({
                deliver: async () => { deliveries++; return deliveries > 1; },
            });
            assert.strictEqual(await wire.notify(makeStream({ id: 7702 }), makeRated(), AT), null, 'deliver false suppresses emission');
            assert.strictEqual(calls.deliver.length, 1);
            assert.strictEqual(deps.source.snapshot(7702), null, 'deliver rejection advances no source timestamp');
            const retried = await wire.notify(makeStream({ id: 7702 }), makeRated(), AT);
            assert.ok(retried, 'same timestamp retries after a rejected delivery');
            assert.strictEqual(calls.deliver.length, 2);
            assert.deepStrictEqual(deps.source.snapshot(7702), { at: AT, salience: 0.8 });
        }

        // Re-bucketed/overlapping peaks inside the configurable window wake once; a newer distinct moment after the window emits.
        {
            const at0 = NOW - 120_000;
            const { wire, calls, deps } = freshWire({ now: () => NOW });
            const s = makeStream({ id: 7703 });
            assert.ok(await wire.notify(s, makeRated(), at0), 'first moment emits');
            assert.strictEqual(await wire.notify(s, makeRated(), at0 + 15_000), null, 're-bucketed peak +15s is quiet');
            assert.strictEqual(await wire.notify(s, makeRated(), at0 + 30_000), null, 'overlapping peak +30s is quiet');
            assert.strictEqual(await wire.notify(s, makeRated(), at0 - 15_000), null, 'older alternating bucket is quiet');
            assert.deepStrictEqual(deps.source.snapshot(7703), { at: at0, salience: 0.8 }, 'suppressed re-buckets advance no source state');
            assert.strictEqual(calls.deliver.length, 1, 'only the first wake delivered');
            const later = at0 + LiveHighlights.HIGHLIGHT_DEDUPE_WINDOW_MS;
            assert.ok(await wire.notify(s, makeRated(), later), 'distinct newer moment at the window edge emits');
            assert.strictEqual(calls.deliver.length, 2);
        }
        {
            const at0 = NOW - 40_000;
            const { wire, calls } = freshWire({ now: () => NOW, dedupeWindowMs: 5_000 });
            const s = makeStream({ id: 7704 });
            assert.ok(await wire.notify(s, makeRated(), at0));
            assert.strictEqual(await wire.notify(s, makeRated(), at0 + 4_000), null, 'custom dedupe window suppresses inside');
            assert.ok(await wire.notify(s, makeRated(), at0 + 5_000), 'custom dedupe window allows at its edge');
            assert.strictEqual(calls.deliver.length, 2);
        }
    }
    console.log('✓ cross-poll dedupe, deliver rejection rollback and strict default consent fail closed');

    // ── 10. Engine ambient rules: quiet/replies-only/streamer-only, caps/kill/pause, tally failure,
    //        and addressed-only Vision (finding 1) ──
    {
        const freshAt = () => NOW - 20_000;
        // Normal and economy allow the ambient highlight; it reaches the prompt and never triggers addressed Vision.
        for (const mode of ['normal', 'economy']) {
            const fx = createTickFixture({
                streamId: mode === 'normal' ? 9101 : 9102,
                workerSettings: { vision_policy: 'when_addressed', lines_per_tick: 3 },
            });
            try {
                const w = fx.addWorker();
                fx.state.budget = { active: true, mode, reason: null };
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), true, `${mode} enqueue allows highlight`);
                assert.strictEqual(w.intents.length, 1, `${mode} queues highlight`);
                assert.ok(fx.state.schedules.some((s) => s.streamId === w.streamId && s.delayMs >= 250 && s.delayMs <= 1500), `${mode} schedules early tick`);
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 1, `${mode} highlight reaches director`);
                assert.ok(isHighlight(fx.state.planCalls[0]), `${mode} prompt carries generic highlight`);
                assert.deepStrictEqual(fx.state.maybeVision, [false], `${mode} highlight is not addressed`);
                assert.strictEqual(fx.state.visionCalls.length, 0, `${mode} highlight triggers no fresh capture`);
                assert.strictEqual(w.intents.length, 0, `${mode} presented highlight consumed`);
                assert.strictEqual(fx.state.posts.length, 0);
            } finally { fx.restore(); }
        }

        // Quiet hours with quiet_allow_replies true: highlight rejected at enqueue and dropped at dispatch.
        {
            const fx = createTickFixture({
                streamId: 9103,
                workerSettings: { quiet_allow_replies: true, vision_policy: 'when_addressed' },
            });
            try {
                const w = fx.addWorker();
                fx.state.quiet = true;
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), false, 'quiet hours reject highlight enqueue even with quiet_allow_replies');
                assert.strictEqual(w.intents.length, 0);
                assert.strictEqual(fx.state.schedules.length, 0);
                fx.engine._pushIntent(w, { kind: 'highlight', salience: 0.8, text: 'A highlight-worthy moment was detected (salience 0.800). React to the moment.', bots: [], at: Date.now() });
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 0, 'quiet highlight does not call director');
                assert.strictEqual(fx.state.maybeVision.length, 0, 'quiet highlight does not reach vision');
                assert.strictEqual(fx.state.visionCalls.length, 0);
                assert.strictEqual(w.intents.length, 0, 'quiet drops the highlight intent');
                assert.ok(fx.state.logs.some((l) => l.reason === 'quiet hours'), 'quiet skip logged');
                // A genuine streamer reply may still run under quiet_allow_replies, but the highlight is dropped from that pass.
                fx.state.logs.length = 0;
                fx.state.planCalls.length = 0;
                fx.engine._pushIntent(w, { kind: 'streamer', text: 'streamer said hi', bots: [], at: Date.now(), msgId: 1 });
                fx.engine._pushIntent(w, { kind: 'highlight', salience: 0.8, text: 'A highlight-worthy moment was detected (salience 0.800). React to the moment.', bots: [], at: Date.now() + 1 });
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 1, 'genuine streamer reply still runs in quiet hours');
                assert.ok(fx.state.planCalls[0].builtFrom.includes('streamer said hi'));
                assert.ok(!isHighlight(fx.state.planCalls[0]), 'highlight never rides a quiet streamer reply');
                assert.strictEqual(w.intents.length, 0);
            } finally { fx.restore(); }
        }

        // replies_only / streamer_only: no highlight wake, prompt, or Vision.
        for (const mode of ['replies_only', 'streamer_only']) {
            const fx = createTickFixture({
                streamId: mode === 'replies_only' ? 9104 : 9105,
                workerSettings: { vision_policy: 'when_addressed' },
            });
            try {
                const w = fx.addWorker();
                fx.state.budget = { active: true, mode, reason: null };
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), false, `${mode} rejects highlight enqueue`);
                assert.strictEqual(w.intents.length, 0);
                assert.strictEqual(fx.state.schedules.length, 0);
                fx.engine._pushIntent(w, { kind: 'highlight', salience: 0.8, text: 'A highlight-worthy moment was detected (salience 0.800). React to the moment.', bots: [], at: Date.now() });
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 0, `${mode} highlight does not call director`);
                assert.strictEqual(fx.state.maybeVision.length, 0, `${mode} highlight does not reach vision`);
                assert.strictEqual(fx.state.visionCalls.length, 0);
                assert.strictEqual(w.intents.length, 0, `${mode} drops highlight intent`);
            } finally { fx.restore(); }
        }

        // Only a genuine streamer/mention/reply intent triggers addressed Vision; highlight alone never does.
        {
            const fx = createTickFixture({
                streamId: 9106,
                workerSettings: { vision_policy: 'when_addressed' },
            });
            try {
                const w = fx.addWorker();
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), true);
                await fx.engine._tick(w);
                assert.deepStrictEqual(fx.state.maybeVision, [false], 'highlight tick is not addressed');
                assert.strictEqual(fx.state.visionCalls.length, 0, 'highlight alone calls no capture');
                fx.engine._pushIntent(w, { kind: 'streamer', text: 'streamer addressed chat', bots: [], at: Date.now() + 5, msgId: 7 });
                // streamer_only with both the streamer and a highlight: the streamer proceeds addressed, highlight is dropped.
                fx.state.budget = { active: true, mode: 'streamer_only', reason: null };
                fx.engine._pushIntent(w, { kind: 'highlight', salience: 0.8, text: 'A highlight-worthy moment was detected (salience 0.800). React to the moment.', bots: [], at: Date.now() + 6 });
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 2, 'streamer_only lets the genuine streamer pass run');
                assert.ok(fx.state.planCalls[1].builtFrom.includes('streamer addressed chat'));
                assert.ok(!isHighlight(fx.state.planCalls[1]));
                assert.deepStrictEqual(fx.state.maybeVision, [false, true], 'only the real streamer is addressed');
                assert.strictEqual(fx.state.visionCalls.length, 1, 'addressed Vision capture runs for the streamer');
                assert.strictEqual(fx.state.visionCalls[0].opts.allowFfmpeg, true);
            } finally { fx.restore(); }
        }

        // Kill, pause, caps, inactive/silent and malformed budget modes block both enqueue and dispatch.
        {
            const cases = [
                { name: 'kill', state: { killed: true }, expectLog: null },
                { name: 'pause', state: { paused: true }, expectLog: null },
                { name: 'over daily cap', state: { budget: { active: true, mode: 'silent', reason: 'over_daily_cap' } }, expectLog: 'over_daily_cap' },
                { name: 'global viewers cap', state: { budget: { active: false, mode: 'silent', reason: 'global_viewers_cap' } }, expectLog: 'global_viewers_cap' },
                { name: 'inactive budget', state: { budget: { active: false, mode: 'normal', reason: 'shared_ai_disabled' } }, expectLog: 'shared_ai_disabled' },
                { name: 'active with over daily cap reason', state: { budget: { active: true, mode: 'normal', reason: 'over_daily_cap' } }, expectLog: 'over_daily_cap' },
                { name: 'unknown mode', state: { budget: { active: true, mode: 'weird', reason: null } }, expectLog: 'weird' },
            ];
            for (let i = 0; i < cases.length; i++) {
                const c = cases[i];
                const fx = createTickFixture({
                    streamId: 9110 + i,
                    state: c.state,
                    workerSettings: { vision_policy: 'when_addressed' },
                });
                try {
                    const w = fx.addWorker();
                    assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), false, `${c.name} blocks enqueue`);
                    assert.strictEqual(w.intents.length, 0, `${c.name} enqueue pushes no intent`);
                    assert.strictEqual(fx.state.schedules.length, 0, `${c.name} enqueue schedules nothing`);
                    fx.engine._pushIntent(w, { kind: 'highlight', salience: 0.8, text: 'A highlight-worthy moment was detected (salience 0.800). React to the moment.', bots: [], at: Date.now() });
                    await fx.engine._tick(w);
                    assert.strictEqual(fx.state.planCalls.length, 0, `${c.name} dispatch calls no director`);
                    assert.strictEqual(fx.state.visionCalls.length, 0, `${c.name} dispatch calls no fresh capture`);
                    assert.strictEqual(fx.state.posts.length, 0, `${c.name} posts nothing`);
                    if (!c.state.killed) assert.strictEqual(w.intents.length, 0, `${c.name} drops the highlight intent`);
                    if (c.state.killed) assert.strictEqual(w.stopped, true, 'kill stops the worker');
                    if (c.expectLog) assert.ok(fx.state.logs.some((l) => String(l.reason || '').includes(c.expectLog)), `${c.name} logs skip reason`);
                } finally { fx.restore(); }
            }
        }

        // Budget tally failure (real budget.status with getAiCostTodayForUser throwing) fails closed at enqueue and dispatch.
        {
            const fx = createTickFixture({ streamId: 9120 });
            try {
                const w = fx.addWorker();
                fx.state.config = { enabled: true, settings_json: '{}', use_shared_key: 0, daily_budget_cents: 100, byo_in_ai: 1 };
                fx.state.useRealBudget = true;
                fx.state.tallyError = true;
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), false, 'tally failure blocks enqueue');
                assert.strictEqual(w.intents.length, 0);
                assert.strictEqual(fx.state.schedules.length, 0);
                // Queue a highlight while budget reads fine, then make the tally throw before dispatch.
                fx.state.tallyError = false;
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), true, 'enqueue succeeds with working tally');
                fx.state.tallyError = true;
                let threw = false;
                try { await fx.engine._tick(w); } catch { threw = true; }
                assert.strictEqual(threw, false, 'tally failure during tick is caught, never an unhandled tick error');
                assert.strictEqual(fx.state.planCalls.length, 0, 'tally failure blocks director call');
                assert.strictEqual(fx.state.visionCalls.length, 0, 'tally failure blocks vision capture');
                assert.strictEqual(w.intents.length, 0, 'tally failure drops the highlight');
                assert.ok(fx.state.logs.some((l) => l.reason === 'budget check failed'));
            } finally { fx.restore(); }
        }

        // Budget status throwing at dispatch also fails closed.
        {
            const fx = createTickFixture({ streamId: 9121 });
            try {
                const w = fx.addWorker();
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), true);
                fx.state.budgetError = true;
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 0);
                assert.strictEqual(w.intents.length, 0);
                assert.strictEqual(fx.state.visionCalls.length, 0);
            } finally { fx.restore(); }
        }
    }
    console.log('✓ ambient highlights obey quiet/replies-only/streamer-only, caps/kill/pause, tally failure and never trigger addressed Vision');

    // ── 11. Consent/permission/broadcast revalidation at enqueue and through every await, plus
    //        current-broadcast chat scoping (finding 2) ──
    {
        const freshAt = () => NOW - 20_000;
        // Consent false/error, config disabled/error, and non-live/private/changed streams reject enqueue.
        {
            const cases = [
                { name: 'consent off', mutate: (fx) => { fx.state.consent = false; } },
                { name: 'consent read error', mutate: (fx) => { fx.state.consent = 'throw'; } },
                { name: 'config disabled', mutate: (fx) => { fx.state.config = { enabled: false, settings_json: '{}' }; } },
                { name: 'config read error', mutate: (fx) => { fx.state.configError = true; } },
                { name: 'slot disabled', mutate: (fx) => { fx.state.config = { enabled: true, settings_json: JSON.stringify({ slots: { 44: false } }) }; }, stream: { managed_stream_id: 44 } },
                { name: 'stream private', mutate: (fx) => { fx.state.stream = { ...fx.state.stream, visibility: 'private' }; } },
                { name: 'stream ended', mutate: (fx) => { fx.state.stream = { ...fx.state.stream, ended_at: '2026-12-20 11:00:00', is_live: 0 }; } },
                { name: 'stream read error', mutate: (fx) => { fx.state.streamError = true; } },
                { name: 'broadcast identity changed', mutate: (fx) => { fx.state.stream = { ...fx.state.stream, started_at: '2026-12-20 10:30:00' }; } },
            ];
            for (let i = 0; i < cases.length; i++) {
                const c = cases[i];
                const fx = createTickFixture({ streamId: 9200 + i, stream: c.stream });
                try {
                    const w = fx.addWorker();
                    c.mutate(fx);
                    assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), false, `${c.name} blocks enqueue`);
                    assert.strictEqual(w.intents.length, 0, `${c.name} enqueue adds no intent`);
                    assert.strictEqual(fx.state.schedules.length, 0, `${c.name} enqueue schedules nothing`);
                } finally { fx.restore(); }
            }
        }

        // Consent revoked while context is pending: abort before director, drop highlight/queue, never post.
        {
            const fx = createTickFixture({ streamId: 9210, workerSettings: { vision_policy: 'when_addressed' } });
            try {
                const w = fx.addWorker();
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), true);
                const gate = defer();
                const entered = defer();
                fx.state.stableHook = async () => { entered.resolve(); await gate.promise; };
                const ticking = fx.engine._tick(w);
                await entered.promise;
                fx.state.consent = false;
                gate.resolve();
                await ticking;
                assert.strictEqual(fx.state.planCalls.length, 0, 'revoked consent during context aborts before director');
                assert.strictEqual(fx.state.posts.length, 0, 'revoked consent posts nothing');
                assert.strictEqual(w.intents.length, 0, 'revoked consent drops the highlight');
                assert.ok(w.scheduler.cleared >= 1, 'revoked consent clears queued work');
                assert.ok(fx.state.logs.some((l) => /derivation disabled or unreadable/i.test(String(l.reason || ''))));
            } finally { fx.restore(); }
        }

        // Consent read error while provider is pending: abort before director, drop presented/new work.
        {
            const fx = createTickFixture({ streamId: 9211 });
            try {
                const w = fx.addWorker();
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), true);
                const gate = defer();
                const entered = defer();
                fx.state.providerHook = async () => { entered.resolve(); await gate.promise; return null; };
                const ticking = fx.engine._tick(w);
                await entered.promise;
                fx.state.consent = 'throw';
                gate.resolve();
                await ticking;
                assert.strictEqual(fx.state.planCalls.length, 0, 'consent read error while provider pending aborts before director');
                assert.strictEqual(fx.state.posts.length, 0);
                assert.strictEqual(w.intents.length, 0, 'failed consent drops pending highlight');
                assert.ok(w.scheduler.cleared >= 1);
            } finally { fx.restore(); }
        }

        // Config/slot permission revoked while provider is pending: same fail-closed abort.
        {
            const fx = createTickFixture({ streamId: 9212 });
            try {
                const w = fx.addWorker();
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), true);
                const gate = defer();
                const entered = defer();
                fx.state.providerHook = async () => { entered.resolve(); await gate.promise; return null; };
                const ticking = fx.engine._tick(w);
                await entered.promise;
                fx.state.config = { enabled: false, settings_json: '{}' };
                gate.resolve();
                await ticking;
                assert.strictEqual(fx.state.planCalls.length, 0, 'disabled config mid-tick aborts before director');
                assert.strictEqual(fx.state.posts.length, 0);
                assert.strictEqual(w.intents.length, 0);
                assert.ok(w.scheduler.cleared >= 1);
                assert.ok(fx.state.logs.some((l) => /permission disabled/i.test(String(l.reason || ''))));
            } finally { fx.restore(); }
        }

        // Broadcast identity changed while context is pending: abort, reset chat/context state, never mix old chat.
        {
            const fx = createTickFixture({ streamId: 9213 });
            try {
                const w = fx.addWorker();
                w.lastChatId = 77;
                w.lastVolatileHash = 'old-hash';
                w.stable = { text: 'old', hash: 'h', at: 1 };
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), true);
                const gate = defer();
                const entered = defer();
                fx.state.stableHook = async () => { entered.resolve(); await gate.promise; };
                const oldStream = { ...fx.state.stream };
                const newStarted = '2026-12-20 10:30:00';
                const ticking = fx.engine._tick(w);
                await entered.promise;
                fx.state.stream = { ...oldStream, started_at: newStarted };
                gate.resolve();
                await ticking;
                assert.strictEqual(fx.state.planCalls.length, 0, 'broadcast change mid-tick aborts before director');
                assert.strictEqual(fx.state.posts.length, 0, 'broadcast change posts nothing');
                assert.strictEqual(w.intents.length, 0, 'broadcast change drops pending highlight');
                assert.strictEqual(w.lastChatId, 0, 'broadcast change resets the chat cursor');
                assert.strictEqual(w.lastVolatileHash, null, 'broadcast change resets volatile cache');
                assert.strictEqual(w.stable, null, 'broadcast change resets stable cache');
                assert.ok(fx.state.logs.some((l) => l.reason === 'broadcast changed'));
                // Next tick uses the fresh broadcast identity and chat cursor 0 (no old cursor/context mixing).
                const beforeTails = fx.state.tailCalls.length;
                fx.state.stableHook = null;
                fx.state.tailHash = 'fresh-hash';
                await fx.engine._tick(w);
                assert.ok(fx.state.tailCalls.length > beforeTails, 'next tick assembles fresh context');
                const lastTail = fx.state.tailCalls[fx.state.tailCalls.length - 1];
                assert.strictEqual(lastTail.sinceChatId, 0, 'fresh broadcast starts from chat cursor 0');
                assert.strictEqual(lastTail.stream.started_at, newStarted, 'fresh broadcast stream passed to context');
            } finally { fx.restore(); }
        }

        // Channel/stream id switch while awaiting stops the old worker instead of mixing broadcasts.
        {
            const fx = createTickFixture({ streamId: 9214 });
            try {
                const w = fx.addWorker();
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), true);
                const gate = defer();
                const entered = defer();
                fx.state.stableHook = async () => { entered.resolve(); await gate.promise; };
                const blinking = fx.engine._tick(w);
                await entered.promise;
                fx.state.stream = { ...fx.state.stream, id: 9999 };
                gate.resolve();
                await blinking;
                assert.strictEqual(fx.state.planCalls.length, 0, 'stream id switch aborts before director');
                assert.strictEqual(fx.state.posts.length, 0);
                assert.strictEqual(w.stopped, true, 'stream id switch stops the old worker');
                assert.strictEqual(fx.engine.workers.has(w.streamId), false, 'old worker removed');
            } finally { fx.restore(); }
        }

        // Stream goes private while awaiting context: abort, drop pending work, no vision/director/post.
        {
            const fx = createTickFixture({ streamId: 9215, workerSettings: { vision_policy: 'when_addressed' } });
            try {
                const w = fx.addWorker();
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), true);
                const gate = defer();
                const entered = defer();
                fx.state.stableHook = async () => { entered.resolve(); await gate.promise; };
                const ticking = fx.engine._tick(w);
                await entered.promise;
                fx.state.stream = { ...fx.state.stream, visibility: 'private' };
                gate.resolve();
                await ticking;
                assert.strictEqual(fx.state.planCalls.length, 0, 'private stream aborts before director');
                assert.strictEqual(fx.state.posts.length, 0, 'private stream posts nothing');
                assert.strictEqual(w.intents.length, 0, 'private stream drops pending highlight');
                assert.ok(w.scheduler.cleared >= 1, 'private stream clears queued work');
                assert.strictEqual(w.stopped, false, 'private live stream keeps its worker idle');
                assert.ok(fx.state.logs.some((l) => l.reason === 'stream not public'));
            } finally { fx.restore(); }
        }

        // Stream ends while provider is pending: abort, stop worker, no director/post.
        {
            const fx = createTickFixture({ streamId: 9216 });
            try {
                const w = fx.addWorker();
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, freshAt())), true);
                const gate = defer();
                const entered = defer();
                fx.state.providerHook = async () => { entered.resolve(); await gate.promise; return null; };
                const ticking = fx.engine._tick(w);
                await entered.promise;
                fx.state.stream = { ...fx.state.stream, ended_at: '2026-12-20 11:00:00', is_live: 0 };
                gate.resolve();
                await ticking;
                assert.strictEqual(fx.state.planCalls.length, 0, 'ended stream aborts before director');
                assert.strictEqual(fx.state.posts.length, 0, 'ended stream posts nothing');
                assert.strictEqual(w.stopped, true, 'ended stream stops the worker');
                assert.strictEqual(fx.engine.workers.has(w.streamId), false);
            } finally { fx.restore(); }
        }

        // Current-broadcast chat selection: mixed channel-cached rows from another broadcast/channel/stream are excluded.
        {
            const context = require('../server/ai/context');
            const chatReads = require('../server/chat/chat-reads');
            const insightClient = require('../server/chat/insight-client');
            const db = require('../server/db/database');
            const origPeek = chatReads.channelMessagesPeek;
            const origMood = insightClient.peekGlobal;
            const origMem = db.getLatestStreamMemory;
            const origThreads = db.getOpenAiViewerThreads;
            const origSub = db.isActiveSubscriber;
            const origFollow = db.isFollowing;
            const rows = [
                { id: 11, stream_id: 90, channel_user_id: USER_ID, username: 'old', message: 'OLD_BROADCAST_CANARY', source_platform: 'chat', timestamp: '2026-12-20 10:00:05' },
                { id: 12, stream_id: 100, channel_user_id: USER_ID, username: 'part', message: 'SAME_BROADCAST_PART_OK', source_platform: 'chat', timestamp: '2026-12-20 10:00:02' },
                { id: 13, stream_id: 101, channel_user_id: USER_ID, username: 'cur', message: 'CURRENT_CHAT_OK', source_platform: 'chat', timestamp: '2026-12-20T10:00:03Z' },
                { id: 14, stream_id: 101, channel_user_id: 999, username: 'otherchan', message: 'OTHER_CHANNEL_CANARY', source_platform: 'chat', timestamp: '2026-12-20 10:00:04' },
                { id: 15, stream_id: 888, channel_user_id: USER_ID, username: 'other', message: 'OTHER_STREAM_CANARY', source_platform: 'chat', timestamp: '2026-12-20 10:00:04' },
                { id: 16, stream_id: 100, channel_user_id: 999, username: 'mixchan', message: 'MIXED_CHANNEL_CANARY', source_platform: 'chat', timestamp: '2026-12-20 10:00:04' },
                { id: 17, stream_id: null, channel_user_id: USER_ID, username: 'legacy', message: 'NULL_STREAM_CANARY', source_platform: 'chat', timestamp: '2026-12-20 10:00:05' },
                { id: 18, stream_id: 101, channel_user_id: USER_ID, username: 'early', message: 'PRE_START_CANARY', source_platform: 'chat', timestamp: '2026-12-20 09:59:59' },
                { id: 19, stream_id: 100, channel_user_id: USER_ID, username: 'oldpart', message: 'OLD_PART_CANARY', source_platform: 'chat', timestamp: '2026-12-20 09:59:59.999' },
            ];
            chatReads.channelMessagesPeek = () => rows;
            insightClient.peekGlobal = () => null;
            db.getLatestStreamMemory = async () => null;
            db.getOpenAiViewerThreads = async () => [];
            db.isActiveSubscriber = async () => false;
            db.isFollowing = async () => false;
            try {
                const stream = { id: 101, user_id: USER_ID, broadcast_id: 100, started_at: '2026-12-20 10:00:00' };
                const tail = await context.volatileTail({
                    userId: USER_ID, stream,
                    settings: { hear_enabled: false, hear_window_sec: 90, max_open_threads: 0, bot_to_bot_ratio: 0.3 },
                    sinceChatId: 0, botNames: new Set(), intents: [], mode: 'normal', linesAllowed: 3,
                });
                assert.ok(tail.text.includes('CURRENT_CHAT_OK'), 'current broadcast chat is present');
                assert.ok(tail.text.includes('SAME_BROADCAST_PART_OK'), 'same-broadcast part chat is present');
                for (const canary of ['OLD_BROADCAST_CANARY', 'OTHER_CHANNEL_CANARY', 'OTHER_STREAM_CANARY', 'MIXED_CHANNEL_CANARY', 'NULL_STREAM_CANARY', 'PRE_START_CANARY', 'OLD_PART_CANARY']) {
                    assert.ok(!tail.text.includes(canary), `foreign chat row excluded: ${canary}`);
                }
                assert.deepStrictEqual(tail.chatLines.map((l) => l.id), [12, 13], 'only current broadcast chat lines reach the prompt');
                assert.strictEqual(tail.chatMaxId, 13, 'chat cursor uses only filtered current-broadcast rows');
                const delta = await context.chatDelta(USER_ID, 12, { stream });
                assert.deepStrictEqual(delta.lines.map((l) => l.id), [13], 'chatDelta since cursor filters foreign cached rows');
                assert.strictEqual(delta.maxId, 13);
                const none = await context.chatDelta(USER_ID, 15, { stream });
                assert.deepStrictEqual(none.lines, [], 'stale cached rows after the cursor never appear');
                assert.strictEqual(none.maxId, 15, 'stale cached rows never advance the chat cursor');
            } finally {
                chatReads.channelMessagesPeek = origPeek;
                insightClient.peekGlobal = origMood;
                db.getLatestStreamMemory = origMem;
                db.getOpenAiViewerThreads = origThreads;
                db.isActiveSubscriber = origSub;
                db.isFollowing = origFollow;
            }
        }
    }
    console.log('✓ consent/permission/broadcast revalidated through awaits; current-broadcast chat scoped and foreign chat filtered');

    // ── 12. Auto-clip highlight gating: protected/used/stale/re-bucketed signals never wake; valid
    //        kept moments wake once; consent opt-out/errors fail closed; clip behavior stays intact
    //        (finding 3) ──
    {
        const db = require('../server/db/database');
        const chatReads = require('../server/chat/chat-reads');
        const ai = require('../server/ai/ai-analysis');
        const aiService = require('../server/ai/ai-service');
        const media = require('../server/media-client');
        const recorder = require('../server/streaming/recorder');
        const registry = require('../server/ai/moment-registry');
        const publication = require('../server/ai/clip-publication');
        const history = require('../server/streaming/stream-history');
        const engine = require('../server/ai/viewers/engine');
        const budget = require('../server/ai/viewers/budget');
        const autoClip = require('../server/ai/auto-clip-job');
        const restores = [];
        const patch = (obj, key, value) => {
            const had = Object.prototype.hasOwnProperty.call(obj, key);
            const prev = obj[key];
            obj[key] = value;
            restores.push(() => { if (had) obj[key] = prev; else delete obj[key]; });
        };
        let clipLog = '[]';
        let consentMode = 'on';
        let usedReasonImpl = async () => null;
        let mayCutImpl = () => true;
        patch(db, 'getChannelByUserId', async () => {
            if (consentMode === 'throw') throw new Error('channel read failed');
            if (consentMode === 'off') return { ai_derivation_enabled: 0 };
            return { ai_derivation_enabled: 1 };
        });
        patch(db, 'isAiDerivationEnabled', async () => true);
        patch(db, 'isStreamClipRecordingEnabled', async () => true);
        patch(db, 'getState', async (key) => (key === 'auto_clip_log' ? clipLog : '{}'));
        patch(db, 'setState', async (key, value) => { if (key === 'auto_clip_log') clipLog = value; });
        patch(db, 'getStreamMemories', async () => []);
        patch(db, 'getStreamTranscriptSegments', async () => []);
        patch(db, 'getTimeline', async () => []);
        patch(db, 'getChannelAiConfig', async (uid) => ({ user_id: uid, enabled: 1, settings_json: '{}' }));
        patch(db, 'getSetting', async () => null);
        patch(ai, 'isEnabled', async () => true);
        patch(ai, 'bulkWithinBudget', async () => true);
        patch(aiService, 'structured', async () => ({ clip: true, title: '', desc: 'A person sits at a desk' }));
        patch(chatReads, 'recentChatText', async () => []);
        patch(chatReads, 'recentChatters', async () => 10);
        const createdClips = [];
        patch(media, 'createClip', async (body) => { createdClips.push(body); return { id: 2000 + createdClips.length }; });
        patch(recorder, 'getActiveRecording', (streamId) => ({ vodId: 700 + Number(streamId), startedAt: Date.now() - 120_000, type: 'rtmp' }));
        patch(registry, 'usedReason', async (...args) => await usedReasonImpl(...args));
        patch(registry, 'record', async () => {});
        patch(publication, 'mayCut', (vodId) => mayCutImpl(vodId));
        patch(publication, 'vodVisibility', async () => 'public');
        if (typeof history.partForVod === 'function') patch(history, 'partForVod', async () => null);
        patch(budget, 'status', async () => ({ active: true, mode: 'normal', reason: null }));
        const origWorkers = engine.workers;
        const origKill = engine._killActive;
        const origPaused = engine._pausedFor;
        const origSchedule = engine._scheduleTick;
        const origControl = engine.channelControl;
        const scheduled = [];
        engine.workers = new Map();
        engine.channelControl = new Map();
        engine._killActive = async () => false;
        engine._pausedFor = async (worker) => !!(worker && worker.paused);
        engine._scheduleTick = (worker, delayMs) => scheduled.push({ streamId: worker.streamId, delayMs });
        const nowSec = Math.floor(Date.now() / 1000);
        let buckets = [];
        patch(chatReads, 'liveChatBuckets', async () => buckets);
        const liveStream = (id) => ({
            id, user_id: USER_ID, is_live: 1, ended_at: null,
            started_at: new Date(Date.now() - 3600_000).toISOString().replace('T', ' ').slice(0, 19),
            title: 'CANARY_TITLE', description: 'CANARY_DESC', username: 'CANARY_USERNAME',
        });
        patch(db, 'getStreamById', async (id) => liveStream(id));
        patch(db, 'getCurrentPublishedBroadcast', async (id) => liveStream(id));
        const setBuckets = (peakTsEpoch) => {
            const peak = { count: 40 };
            if (peakTsEpoch !== undefined) peak.tsEpoch = peakTsEpoch;
            buckets = [{ count: 1, tsEpoch: nowSec - 45 }, { count: 1, tsEpoch: nowSec - 30 }, peak, { count: 1, tsEpoch: nowSec - 1 }];
        };
        const wireOnWorker = (id) => {
            const worker = { streamId: id, userId: USER_ID, stopped: false, paused: false, settings: {}, intents: [] };
            engine.workers.set(id, worker);
            return worker;
        };
        const scheduledFor = (id) => scheduled.filter((s) => s.streamId === id).length;
        try {
            // Stale detector bucket helper boundaries.
            assert.strictEqual(autoClip._internals.highlightBucketFresh((nowSec - 150) * 1000, nowSec * 1000), true, 'bucket at detector window edge is fresh');
            assert.strictEqual(autoClip._internals.highlightBucketFresh((nowSec - 151) * 1000, nowSec * 1000), false, 'bucket older than detector window is stale');
            assert.strictEqual(autoClip._internals.highlightBucketFresh(null, nowSec * 1000), false, 'missing moment is never fresh');

            // Protected recording: no cut and no wake; the rejected signal does not advance source state,
            // so unprotecting the same timestamp still wakes once.
            clipLog = '[]';
            consentMode = 'on';
            mayCutImpl = () => false;
            usedReasonImpl = async () => null;
            const wProt = wireOnWorker(9301);
            setBuckets(nowSec - 20);
            const beforeProt = createdClips.length;
            await autoClip._internals.checkLiveStream(liveStream(9301));
            assert.strictEqual(createdClips.length, beforeProt, 'protected recording is not cut');
            assert.strictEqual(wProt.intents.length, 0, 'protected recording never wakes viewers');
            assert.strictEqual(scheduledFor(9301), 0, 'protected recording schedules no highlight tick');
            mayCutImpl = () => true;
            await autoClip._internals.checkLiveStream(liveStream(9301));
            assert.strictEqual(createdClips.length, beforeProt + 1, 'unprotected recording cuts normally');
            assert.strictEqual(wProt.intents.length, 1, 'same timestamp wakes once after the protected rejection');
            assert.ok(scheduledFor(9301) >= 1, 'valid moment schedules early tick');
            assert.ok(JSON.parse(clipLog).some((e) => e.clip_id === 2000 + createdClips.length), 'valid clip log unchanged');

            // Already-used registry moment: no cut and no wake; the rejection does not consume the source timestamp.
            clipLog = '[]';
            usedReasonImpl = async () => 'already used by a paste';
            const wUsed = wireOnWorker(9302);
            setBuckets(nowSec - 20);
            const beforeUsed = createdClips.length;
            await autoClip._internals.checkLiveStream(liveStream(9302));
            assert.strictEqual(createdClips.length, beforeUsed, 'used moment is not cut');
            assert.strictEqual(wUsed.intents.length, 0, 'used moment never wakes viewers');
            assert.strictEqual(scheduledFor(9302), 0, 'used moment schedules no highlight tick');
            usedReasonImpl = async () => null;
            await autoClip._internals.checkLiveStream(liveStream(9302));
            assert.strictEqual(createdClips.length, beforeUsed + 1, 'unused moment cuts normally');
            assert.strictEqual(wUsed.intents.length, 1, 'same timestamp wakes after the used rejection');

            // Stale bucket older than the detector window: clip behavior unchanged, but no viewer wake.
            clipLog = '[]';
            usedReasonImpl = async () => null;
            mayCutImpl = () => true;
            const wStale = wireOnWorker(9303);
            setBuckets(nowSec - 200);
            const beforeStale = createdClips.length;
            await autoClip._internals.checkLiveStream(liveStream(9303));
            assert.strictEqual(createdClips.length, beforeStale + 1, 'stale bucket still cuts the clip');
            assert.strictEqual(wStale.intents.length, 0, 'stale bucket never wakes viewers');
            assert.strictEqual(scheduledFor(9303), 0, 'stale bucket schedules no highlight tick');

            // Repeated polls, alternating buckets and re-bucketed peaks wake once; a genuinely newer moment after the window wakes.
            clipLog = '[]';
            const wDup = wireOnWorker(9304);
            const firstTs = nowSec - 120;
            setBuckets(firstTs);
            await autoClip._internals.checkLiveStream(liveStream(9304));
            assert.strictEqual(createdClips.length > 0, true, 'valid moment clip cut');
            assert.strictEqual(wDup.intents.length, 1, 'valid kept moment wakes once');
            const firstSchedules = scheduledFor(9304);
            assert.ok(firstSchedules >= 1, 'first wake schedules a tick');
            for (const ts of [firstTs, firstTs + 15, firstTs + 30, firstTs]) {
                clipLog = '[]';
                setBuckets(ts);
                await autoClip._internals.checkLiveStream(liveStream(9304));
                assert.strictEqual(wDup.intents.length, 1, `poll/re-bucket ${ts - firstTs}s does not wake again`);
                assert.strictEqual(scheduledFor(9304), firstSchedules, `poll/re-bucket ${ts - firstTs}s schedules nothing new`);
            }
            clipLog = '[]';
            const newerTs = firstTs + Math.ceil(LiveHighlights.HIGHLIGHT_DEDUPE_WINDOW_MS / 1000) + 10;
            setBuckets(newerTs);
            await autoClip._internals.checkLiveStream(liveStream(9304));
            assert.strictEqual(wDup.intents.length, 2, 'genuinely newer distinct moment after the window wakes again');
            assert.ok(scheduledFor(9304) > firstSchedules, 'newer wake schedules another tick');

            // AI-derived consent opt-out/read failure prevents both clip cutting and wakes.
            clipLog = '[]';
            const wOpt = wireOnWorker(9305);
            const beforeOpt = createdClips.length;
            consentMode = 'off';
            setBuckets(nowSec - 20);
            await autoClip._internals.checkLiveStream(liveStream(9305));
            assert.strictEqual(createdClips.length, beforeOpt, 'consent opt-out cuts no clip');
            assert.strictEqual(wOpt.intents.length, 0, 'consent opt-out wakes no viewer');
            consentMode = 'throw';
            await autoClip._internals.checkLiveStream(liveStream(9305));
            assert.strictEqual(createdClips.length, beforeOpt, 'consent read error fails closed for clips');
            assert.strictEqual(wOpt.intents.length, 0, 'consent read error fails closed for wakes');
            consentMode = 'on';

            // A refused highlight stays pending and retries on later polls past the 150s detector
            // bucket, while the live bridge still accepts its timestamp (within its 10-minute age).
            {
                clipLog = '[]';
                wireOnWorker(9306);
                const peakTs = nowSec - 20;
                setBuckets(peakTs);
                const notifyCalls = [];
                let allowNotify = false;
                const prevNotify = LiveHighlights.notifyLiveHighlight;
                const prevNow = Date.now;
                LiveHighlights.notifyLiveHighlight = async (stream, rated, atMs) => {
                    notifyCalls.push({ streamId: stream.id, atMs, rated });
                    return allowNotify
                        ? { source: 'highlight', kind: 'salient', salience: 0.644, streamId: stream.id, at: atMs }
                        : null;
                };
                try {
                    autoClip._internals.clearPendingHighlight(9306);
                    await autoClip._internals.checkLiveStream(liveStream(9306));
                    assert.ok(autoClip._internals.pendingHighlight(9306), 'refused highlight remembered as pending');
                    assert.strictEqual(notifyCalls.length, 1);
                    assert.strictEqual(notifyCalls[0].atMs, peakTs * 1000);
                    // 200s later: past the 150s detector bucket, still inside the bridge's 10-minute window.
                    Date.now = () => prevNow() + 200 * 1000;
                    allowNotify = true;
                    const clipsBefore = createdClips.length;
                    await autoClip._internals.checkLiveStream(liveStream(9306));
                    assert.strictEqual(notifyCalls.length, 2, 'pending highlight retried past the detector bucket window');
                    assert.strictEqual(notifyCalls[1].atMs, peakTs * 1000);
                    assert.strictEqual(autoClip._internals.pendingHighlight(9306), null, 'successful retry clears pending');
                    assert.strictEqual(createdClips.length, clipsBefore, 'retry does not cut another clip');
                } finally {
                    Date.now = prevNow;
                    LiveHighlights.notifyLiveHighlight = prevNotify;
                    autoClip._internals.clearPendingHighlight(9306);
                }
            }
        } finally {
            engine.workers = origWorkers;
            engine._killActive = origKill;
            engine._pausedFor = origPaused;
            engine._scheduleTick = origSchedule;
            engine.channelControl = origControl;
            for (const restore of restores.reverse()) restore();
        }
    }
    console.log('✓ auto-clip highlight wakes are gated by protected/used/stale/re-bucket checks and fail closed on consent');

    // ── 13. Presented intent snapshot: only the exact presented intents are consumed; a highlight
    //        arriving during context/provider/director waits stays queued and reaches the next tick
    //        (finding 4) ──
    {
        // A highlight arriving during context assembly is absent from the current prompt, remains queued,
        // schedules a prompt next tick, and is presented+consumed by the next tick.
        {
            const fx = createTickFixture({ streamId: 9401 });
            try {
                const w = fx.addWorker();
                w.lastVolatileHash = 'old';
                const gate = defer();
                const entered = defer();
                fx.state.tailHook = async () => { entered.resolve(); await gate.promise; };
                const ticking = fx.engine._tick(w);
                await entered.promise;
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, NOW - 10_000)), true, 'highlight arrives during context assembly');
                assert.strictEqual(w.intents.length, 1);
                gate.resolve();
                await ticking;
                assert.strictEqual(fx.state.planCalls.length, 1, 'current tick reaches the director');
                assert.ok(!isHighlight(fx.state.planCalls[0]), 'new highlight absent from the current prompt');
                assert.strictEqual(w.intents.length, 1, 'new highlight remains queued after current tick');
                assert.strictEqual(w.intents[0].kind, 'highlight');
                assert.ok(fx.state.schedules.some((s) => s.streamId === w.streamId && s.delayMs >= 250 && s.delayMs <= 1500), 'queued highlight schedules a prompt next tick');
                fx.state.tailHook = null;
                fx.state.planCalls.length = 0;
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 1, 'next tick runs the director for the queued highlight');
                assert.ok(isHighlight(fx.state.planCalls[0]), 'next prompt includes the highlight');
                assert.strictEqual(fx.state.planCalls[0].moment.salience, 0.8, 'the director gets the salience, as a number');
                assert.strictEqual(w.intents.length, 0, 'next tick consumes the presented highlight');
            } finally { fx.restore(); }
        }

        // A highlight arriving while the stable prefix is pending is also absent now and queued for next tick.
        {
            const fx = createTickFixture({ streamId: 9407 });
            try {
                const w = fx.addWorker();
                w.lastVolatileHash = 'old';
                const gate = defer();
                const entered = defer();
                fx.state.stableHook = async () => { entered.resolve(); await gate.promise; };
                const ticking = fx.engine._tick(w);
                await entered.promise;
                fx.engine._pushIntent(w, { kind: 'highlight', salience: 0.8, text: 'Late highlight during stable prefix', bots: [], at: Date.now() });
                gate.resolve();
                await ticking;
                assert.strictEqual(fx.state.planCalls.length, 1);
                assert.ok(!fx.state.planCalls[0].builtFrom.includes('Late highlight during stable prefix'), 'stable-wait highlight absent from current prompt');
                assert.strictEqual(w.intents.length, 1, 'stable-wait highlight remains queued');
                fx.state.stableHook = null;
                fx.state.planCalls.length = 0;
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 1);
                assert.ok(fx.state.planCalls[0].builtFrom.includes('Late highlight during stable prefix'));
                assert.strictEqual(w.intents.length, 0);
            } finally { fx.restore(); }
        }

        // A highlight arriving while the provider is pending stays queued and reaches the next tick.
        {
            const fx = createTickFixture({ streamId: 9402 });
            try {
                const w = fx.addWorker();
                w.lastVolatileHash = 'old';
                const gate = defer();
                const entered = defer();
                fx.state.providerHook = async () => { entered.resolve(); await gate.promise; return null; };
                const ticking = fx.engine._tick(w);
                await entered.promise;
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, NOW - 9_000)), true, 'highlight arrives during provider wait');
                gate.resolve();
                await ticking;
                assert.strictEqual(fx.state.planCalls.length, 1);
                assert.ok(!isHighlight(fx.state.planCalls[0]), 'provider-wait highlight absent from current prompt');
                assert.strictEqual(w.intents.length, 1, 'provider-wait highlight remains queued');
                fx.state.providerHook = null;
                fx.state.planCalls.length = 0;
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 1, 'next tick runs for provider-wait highlight');
                assert.ok(isHighlight(fx.state.planCalls[0]));
                assert.strictEqual(w.intents.length, 0);
            } finally { fx.restore(); }
        }

        // Multiple new intents arriving during assembly are all preserved in order and consumed together next tick.
        {
            const fx = createTickFixture({ streamId: 9403 });
            try {
                const w = fx.addWorker();
                w.lastVolatileHash = 'old';
                const gate = defer();
                const entered = defer();
                fx.state.tailHook = async () => { entered.resolve(); await gate.promise; };
                const ticking = fx.engine._tick(w);
                await entered.promise;
                fx.engine._pushIntent(w, { kind: 'highlight', salience: 0.8, text: 'HIGHLIGHT_A', bots: [], at: Date.now() });
                fx.engine._pushIntent(w, { kind: 'streamer', text: 'STREAMER_B', bots: [], at: Date.now() + 1, msgId: 2 });
                fx.engine._pushIntent(w, { kind: 'viewer', text: 'VIEWER_C', bots: [], at: Date.now() + 2, soft: true });
                const expected = w.intents.map((i) => i.text);
                assert.strictEqual(expected.length, 3, 'three new intents queued during assembly');
                gate.resolve();
                await ticking;
                assert.strictEqual(fx.state.planCalls.length, 1);
                for (const text of ['HIGHLIGHT_A', 'STREAMER_B', 'VIEWER_C']) {
                    assert.ok(!fx.state.planCalls[0].builtFrom.includes(text), `new intent absent from current prompt: ${text}`);
                }
                assert.deepStrictEqual(w.intents.map((i) => i.text), expected, 'all new intents preserved in order');
                fx.state.tailHook = null;
                fx.state.planCalls.length = 0;
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 1);
                for (const text of expected) assert.ok(fx.state.planCalls[0].builtFrom.includes(text), `next prompt includes ${text}`);
                assert.strictEqual(w.intents.length, 0, 'next tick consumes all presented new intents');
            } finally { fx.restore(); }
        }

        // Consume exactly the presented snapshot (first 5); a sixth intent that was not presented is preserved.
        {
            const fx = createTickFixture({ streamId: 9404 });
            try {
                const w = fx.addWorker();
                for (let i = 1; i <= 6; i++) {
                    fx.engine._pushIntent(w, { kind: 'streamer', text: `INTENT_${i}`, bots: [], at: Date.now() + i, msgId: i });
                }
                assert.strictEqual(w.intents.length, 6);
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 1);
                for (let i = 1; i <= 5; i++) assert.ok(fx.state.planCalls[0].builtFrom.includes(`INTENT_${i}`), `presented INTENT_${i} in prompt`);
                assert.ok(!fx.state.planCalls[0].builtFrom.includes('INTENT_6'), 'unpresented sixth intent absent from prompt');
                assert.deepStrictEqual(w.intents.map((i) => i.text), ['INTENT_6'], 'only presented intents consumed; sixth preserved');
                assert.ok(fx.state.schedules.some((s) => s.streamId === w.streamId && s.delayMs <= 1500), 'preserved sixth intent schedules promptly');
                fx.state.planCalls.length = 0;
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 1);
                assert.ok(fx.state.planCalls[0].builtFrom.includes('INTENT_6'));
                assert.strictEqual(w.intents.length, 0);
            } finally { fx.restore(); }
        }

        // "Nothing new" skip with only a new intent arriving during assembly keeps it and schedules the next tick.
        {
            const fx = createTickFixture({ streamId: 9405 });
            try {
                const w = fx.addWorker();
                w.lastVolatileHash = 'same';
                fx.state.tailFactory = async () => ({
                    text: 'volatile', hash: 'same', chatMaxId: 1,
                    delta: { newChat: false, speechLines: 0, memoryId: null, latestSound: null }, threads: [], sources: {},
                });
                const gate = defer();
                const entered = defer();
                fx.state.tailHook = async () => { entered.resolve(); await gate.promise; };
                const ticking = fx.engine._tick(w);
                await entered.promise;
                fx.engine._pushIntent(w, { kind: 'highlight', salience: 0.8, text: 'NEW_HIGHLIGHT_DURING_ASSEMBLY', bots: [], at: Date.now() });
                gate.resolve();
                await ticking;
                assert.strictEqual(fx.state.planCalls.length, 0, 'nothing-new skip does not call the director');
                assert.strictEqual(w.intents.length, 1, 'new intent is not lost on the nothing-new skip');
                assert.strictEqual(w.intents[0].text, 'NEW_HIGHLIGHT_DURING_ASSEMBLY');
                assert.ok(fx.state.logs.some((l) => l.reason === 'nothing new'));
                assert.ok(fx.state.schedules.some((s) => s.streamId === w.streamId && s.delayMs >= 250 && s.delayMs <= 1500), 'nothing-new skip schedules a prompt next tick for the new intent');
                fx.state.tailHook = null;
                fx.state.tailFactory = async (args) => {
                    const intents = Array.isArray(args.intents) ? args.intents : [];
                    const t = intents.map((i) => i.text).join('|');
                    return {
                        text: `volatile${t ? `\n\nMust handle now:\n- ${t}` : ''}`, hash: `h:${t}`, chatMaxId: 1,
                        delta: { newChat: false, speechLines: 0, memoryId: null, latestSound: null }, threads: [], sources: {},
                    };
                };
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 1, 'next tick runs for the preserved highlight');
                assert.ok(fx.state.planCalls[0].builtFrom.includes('NEW_HIGHLIGHT_DURING_ASSEMBLY'));
                assert.strictEqual(w.intents.length, 0);
            } finally { fx.restore(); }
        }

        // Proven unsent: presented non-soft intents stay reserved (soft do not), with newer highlight kept.
        {
            const fx = createTickFixture({ streamId: 9406 });
            try {
                const w = fx.addWorker();
                fx.engine._pushIntent(w, { kind: 'streamer', text: 'PRESENTED_STREAMER', bots: [], at: Date.now(), msgId: 9 });
                fx.engine._pushIntent(w, { kind: 'viewer', text: 'PRESENTED_SOFT', bots: [], at: Date.now() + 1, soft: true });
                const gate = defer();
                const entered = defer();
                fx.state.tailHook = async () => { entered.resolve(); await gate.promise; };
                fx.state.planHook = async ({ onUnsent }) => { onUnsent(); return null; };
                const ticking = fx.engine._tick(w);
                await entered.promise;
                fx.engine._pushIntent(w, { kind: 'highlight', salience: 0.8, text: 'NEW_HIGHLIGHT_AFTER_SNAPSHOT', bots: [], at: Date.now() + 2 });
                gate.resolve();
                await ticking;
                assert.strictEqual(fx.state.planCalls.length, 1);
                const texts = w.intents.map((i) => i.text);
                assert.ok(texts.includes('PRESENTED_STREAMER'), 'presented non-soft restored after director null');
                assert.ok(!texts.includes('PRESENTED_SOFT'), 'presented soft still not restored');
                assert.ok(texts.includes('NEW_HIGHLIGHT_AFTER_SNAPSHOT'), 'new highlight not lost on director null');
                assert.strictEqual(w.intents.length, 2);
                assert.ok(fx.state.schedules.some((s) => s.streamId === w.streamId && s.delayMs <= 1500), 'restored/new intents schedule promptly');
            } finally { fx.restore(); }
        }

        // Indeterminate throws consume presented work rather than risking a second paid reply.
        {
            const fx = createTickFixture({ streamId: 9408 });
            try {
                const w = fx.addWorker();
                fx.engine._pushIntent(w, { kind: 'streamer', text: 'PRESENTED_STREAMER_THROW', bots: [], at: Date.now(), msgId: 11 });
                const gate = defer();
                const entered = defer();
                fx.state.tailHook = async () => { entered.resolve(); await gate.promise; };
                fx.state.planHook = async () => { throw new Error('director provider down'); };
                const ticking = fx.engine._tick(w);
                await entered.promise;
                fx.engine._pushIntent(w, { kind: 'highlight', salience: 0.8, text: 'NEW_HIGHLIGHT_ON_THROW', bots: [], at: Date.now() + 1 });
                gate.resolve();
                await assert.doesNotReject(async () => { await ticking; }, 'director failure never escapes the tick unhandled');
                const texts = w.intents.map((i) => i.text);
                assert.ok(!texts.includes('PRESENTED_STREAMER_THROW'), 'indeterminate director failure does not requeue presented work');
                assert.ok(texts.includes('NEW_HIGHLIGHT_ON_THROW'), 'new highlight not lost on director failure');
                assert.strictEqual(w.ticking, false, 'ticking guard resets after director failure');
            } finally { fx.restore(); }
        }
    }
    console.log('✓ presented intent snapshot is consumed exactly; highlights arriving during assembly/provider waits stay queued for the next tick');

    // ── 14. Capture/analysis handoff rechecks consent/public broadcast/budget/pause/kill;
    //        periodic refresh handles non-Promise results without p.then crashing the tick (finding 1) ──
    {
        // Periodic branch handles both true and false non-Promise refresh results and logs appropriately.
        for (const result of [true, false]) {
            const fx = createTickFixture({
                streamId: result ? 9501 : 9502,
                workerSettings: { vision_policy: 'periodic', vision_periodic_sec: 120, vision_max_age_sec: 180, lines_per_tick: 3 },
            });
            try {
                const w = fx.addWorker({ lastPeriodicVisionAt: 0, lastRealInputAt: Date.now() });
                fx.state.seenAgeMs = null;
                fx.state.wantFreshFrameResult = result;
                w.lastVolatileHash = 'old';
                await assert.doesNotReject(async () => { await fx.engine._tick(w); }, `periodic non-promise ${result} refresh must not crash tick`);
                assert.strictEqual(fx.state.visionCalls.length, 1, `periodic ${result}: refresh called once`);
                assert.strictEqual(typeof fx.state.visionCalls[0].opts.guard, 'function', `periodic ${result}: guard passed to wantFreshFrame`);
                const logged = fx.state.logs.some((l) => l.event === 'vision' && l.reason === 'periodic frame analyzed');
                assert.strictEqual(logged, result, `periodic ${result}: vision log only when refresh succeeded`);
                assert.strictEqual(fx.state.planCalls.length, 1, `periodic ${result}: tick still reaches the director`);
            } finally { fx.restore(); }
        }

        // Addressed path still waits/logs for a genuine reply and passes a guard.
        {
            const fx = createTickFixture({
                streamId: 9503,
                workerSettings: { vision_policy: 'when_addressed', vision_max_age_sec: 180, lines_per_tick: 3 },
            });
            try {
                const w = fx.addWorker();
                fx.engine._pushIntent(w, { kind: 'streamer', text: 'streamer asked about the screen', bots: [], at: Date.now(), msgId: 3 });
                fx.state.seenAgeMs = null;
                await fx.engine._tick(w);
                assert.deepStrictEqual(fx.state.maybeVision, [true], 'addressed path still runs for a streamer reply');
                assert.strictEqual(fx.state.visionCalls.length, 1);
                assert.strictEqual(typeof fx.state.visionCalls[0].opts.guard, 'function');
                assert.ok(fx.state.logs.some((l) => l.event === 'vision' && l.reason === 'fresh frame analyzed (shared memory pipeline)'));
                assert.strictEqual(fx.state.planCalls.length, 1);
            } finally { fx.restore(); }
        }

        // The engine guard rechecks every gate at the capture handoff (consent/config/slot/pause/kill/stream/budget).
        {
            const fx = createTickFixture({
                streamId: 9504,
                stream: { managed_stream_id: 44 },
                workerSettings: { vision_policy: 'when_addressed', vision_max_age_sec: 180, lines_per_tick: 3 },
            });
            try {
                const w = fx.addWorker();
                fx.engine._pushIntent(w, { kind: 'streamer', text: 'look at this', bots: [], at: Date.now(), msgId: 4 });
                fx.state.seenAgeMs = null;
                await fx.engine._tick(w);
                const guard = fx.state.visionCalls[0] && fx.state.visionCalls[0].opts.guard;
                assert.strictEqual(typeof guard, 'function');
                const reset = () => {
                    fx.state.consent = 'on'; fx.state.config = { enabled: true, settings_json: '{}' };
                    fx.state.configError = false; fx.state.paused = false; fx.state.killed = false;
                    fx.state.budget = { active: true, mode: 'normal', reason: null };
                    fx.state.budgetError = false; fx.state.tallyError = false; fx.state.useRealBudget = false;
                    fx.state.stream = { ...fx.state.stream, visibility: 'public', is_public: true, is_live: 1, ended_at: null, started_at: '2026-12-20 10:00:00' };
                };
                reset();
                assert.strictEqual(await guard(), true, 'guard allows the current normal public consented state');
                const deny = async (label, mutate) => {
                    reset();
                    mutate();
                    assert.strictEqual(await guard(), false, `${label} blocks the capture guard`);
                    reset();
                    assert.strictEqual(await guard(), true, `${label} restore allows the capture guard`);
                };
                await deny('consent off', () => { fx.state.consent = false; });
                await deny('consent read error', () => { fx.state.consent = 'throw'; });
                await deny('config disabled', () => { fx.state.config = { enabled: false, settings_json: '{}' }; });
                await deny('config read error', () => { fx.state.configError = true; });
                await deny('slot disabled', () => { fx.state.config = { enabled: true, settings_json: JSON.stringify({ slots: { 44: false } }) }; });
                await deny('persisted pause', () => { fx.state.paused = true; });
                await deny('kill switch', () => { fx.state.killed = true; });
                await deny('private stream', () => { fx.state.stream = { ...fx.state.stream, visibility: 'private' }; });
                await deny('ended stream', () => { fx.state.stream = { ...fx.state.stream, is_live: 0, ended_at: '2026-12-20 11:00:00' }; });
                await deny('broadcast change', () => { fx.state.stream = { ...fx.state.stream, started_at: '2026-12-20 10:30:00' }; });
                await deny('budget silent', () => { fx.state.budget = { active: true, mode: 'silent', reason: 'over_daily_cap' }; });
                await deny('budget inactive', () => { fx.state.budget = { active: false, mode: 'normal', reason: 'shared_ai_disabled' }; });
                await deny('budget read error', () => { fx.state.budgetError = true; });
                await deny('budget tally error', () => {
                    fx.state.useRealBudget = true;
                    fx.state.config = { enabled: true, settings_json: '{}', use_shared_key: 0, daily_budget_cents: 100, byo_in_ai: 1 };
                    fx.state.tallyError = true;
                });
                reset();
                fx.state.budget = { active: true, mode: 'economy', reason: null };
                assert.strictEqual(await guard(), true, 'economy budget still allows the guard');
                // main #1612: an addressed look runs in any budget mode but silent; a periodic look only in normal/economy.
                for (const mode of ['replies_only', 'streamer_only']) {
                    reset();
                    fx.state.budget = { active: true, mode, reason: null };
                    assert.strictEqual(await guard(), true, `an addressed look's guard allows ${mode}`);
                    const periodicGuard = fx.engine._visionGuard(w, null, { allowFfmpeg: true, addressed: false });
                    assert.strictEqual(await periodicGuard(), false, `a periodic look's guard refuses ${mode}`);
                }
                reset();
                fx.state.budget = { active: true, mode: 'normal', reason: 'over_daily_cap' };
                assert.strictEqual(await guard(), false, 'a cap reason blocks the guard');
                reset();
                w.stopped = true;
                assert.strictEqual(await guard(), false, 'a stopped worker blocks the guard');
                w.stopped = false;
            } finally { fx.restore(); }
        }

        // The shared stream-memory capture/analysis handoff rechecks the guard at each stage.
        {
            const oldMomentsPath = process.env.AI_MOMENTS_PATH;
            process.env.AI_MOMENTS_PATH = `/tmp/opencode/ai-moments-f1-${process.pid}`;
            const job = require('../server/ai/stream-memory-job');
            const ai = require('../server/ai/ai-analysis');
            const vision = require('../server/ai/stream-vision');
            const dbm = require('../server/db/database');
            const context = require('../server/ai/context');
            const restores = [];
            const patch = (obj, key, value) => {
                const had = Object.prototype.hasOwnProperty.call(obj, key);
                const prev = obj[key];
                obj[key] = value;
                restores.push(() => { if (had) obj[key] = prev; else delete obj[key]; });
            };
            const IMAGE = 'data:image/jpeg;base64,/9j/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAACAAIDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAACA//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AACgP//Z';
            const counts = { capture: 0, analyze: 0, persist: 0, enabled: 0 };
            let captureImpl = null;
            let analyzeImpl = null;
            patch(ai, 'streamMemoryEnabled', async () => { counts.enabled++; return true; });
            patch(ai, 'transcriptionEnabled', async () => false);
            patch(ai, 'captureIntervalSec', async () => 120);
            patch(ai, 'analyzeStreamFrame', async (image) => {
                counts.analyze++;
                if (analyzeImpl) return await analyzeImpl(image);
                return { description: 'A desk', tags: [] };
            });
            patch(ai, 'summarizeStreamMemories', async () => null);
            patch(vision, 'captureFrame', async (stream) => {
                counts.capture++;
                if (captureImpl) return await captureImpl(stream);
                return IMAGE;
            });
            patch(dbm, 'getSetting', async () => null);
            patch(dbm, 'getLatestStreamMemory', async () => null);
            // An AI viewer's frame request also reads the channel's vision setting now (local-only.senseNow, main #1882):
            // this channel looks when addressed.
            patch(dbm, 'getChannelAiConfig', async (uid) => ({ user_id: uid, enabled: 1, use_shared_key: 1, settings_json: JSON.stringify({ vision_policy: 'when_addressed' }) }));
            patch(dbm, 'getCurrentPublishedBroadcast', async (id) => ({ id, user_id: USER_ID, started_at: '2026-12-20 10:00:00' }));
            // Main's #1655: the capture reads its current part before and after the look, and the frame is named in its
            // own transaction once the JPEG is in place (stream-memory-job _publishMomentFrame).
            const part = (id) => ({ id, user_id: USER_ID, is_live: 1, ended_at: null, started_at: '2026-12-20 10:00:00', managed_stream_id: null,
                broadcast_id: id, ai_derivation_enabled: 1, ai_derivation_generation: 1, unlisted: false });
            patch(dbm, 'getCurrentSceneStream', async (id) => part(id));
            patch(dbm, 'lockCurrentSceneStream', async (id) => part(id));
            patch(dbm, 'setStreamMemoryThumbnail', async () => ({ changes: 1 }));
            patch(dbm, 'tx', async (fn) => await fn());
            patch(dbm, 'get', async (sql) => (/pg_current_xact_id/.test(sql) ? { xid: '1' } : /pg_xact_status/.test(sql) ? { state: 'aborted' } : null));
            patch(dbm, 'addStreamMemory', async () => { counts.persist++; return { changes: 1, lastInsertRowid: 1 }; });
            patch(dbm, 'inferStreamContentLabels', async () => {});
            patch(dbm, 'getStreamMemories', async () => []);
            patch(dbm, 'updateStreamAiOverview', async () => {});
            patch(dbm, 'setStreamAiCategory', async () => {});
            patch(dbm, 'getDb', () => ({}));
            // Media says what the stream's recording is now (ai/frame-visibility.js, main #1894): public, so its frame may go.
            let recording = 'public';
            patch(require('../server/media-client'), 'listVods', async () => ({ vods: [{ id: 1, visibility: recording }] }));
            const resetCounts = () => { counts.capture = 0; counts.analyze = 0; counts.persist = 0; counts.enabled = 0; captureImpl = null; analyzeImpl = null; };
            const mkStream = (id) => ({ id, user_id: USER_ID, is_live: 1, is_nsfw: 0, started_at: '2026-12-20 10:00:00', title: 't', ai_overview: 'existing' });
            try {
                let allowed = false;
                resetCounts();
                assert.strictEqual(await job.captureMemoryNow(mkStream(7101), { guard: async () => allowed }), false, 'guard false denies before capture');
                assert.strictEqual(counts.capture, 0);
                assert.strictEqual(counts.analyze, 0);
                assert.strictEqual(counts.persist, 0);

                resetCounts();
                assert.strictEqual(await job.captureMemoryNow(mkStream(7102), { guard: async () => { throw new Error('guard down'); } }), false, 'throwing guard denies before capture');
                assert.strictEqual(counts.capture, 0);
                assert.strictEqual(counts.analyze, 0);

                resetCounts();
                allowed = true;
                captureImpl = async () => { allowed = false; return IMAGE; };
                assert.strictEqual(await job.captureMemoryNow(mkStream(7103), { guard: async () => allowed }), false, 'revoked guard after capture skips AI analysis');
                assert.strictEqual(counts.capture, 1);
                assert.strictEqual(counts.analyze, 0, 'guard rechecked after frame capture before AI analysis/cost');
                assert.strictEqual(counts.persist, 0);

                resetCounts();
                allowed = true;
                analyzeImpl = async () => { allowed = false; return { description: 'A desk', tags: [] }; };
                assert.strictEqual(await job.captureMemoryNow(mkStream(7104), { guard: async () => allowed }), false, 'revoked guard after analysis skips persistence');
                assert.strictEqual(counts.capture, 1);
                assert.strictEqual(counts.analyze, 1);
                assert.strictEqual(counts.persist, 0, 'guard rechecked before persisting the memory');

                resetCounts();
                allowed = true;
                assert.strictEqual(await job.captureMemoryNow(mkStream(7105), { guard: async () => allowed }), true, 'allowed capture runs normally');
                assert.deepStrictEqual([counts.capture, counts.analyze, counts.persist], [1, 1, 1]);

                // Main's #1894 inside this guarded pipeline: a recording that is not everybody's sends no frame.
                resetCounts();
                recording = 'private';
                assert.strictEqual(await job.captureMemoryNow(mkStream(7190), { guard: async () => allowed }), false, 'a private recording: no look');
                assert.deepStrictEqual([counts.capture, counts.analyze, counts.persist], [1, 0, 0], 'the frame never reaches the vision run');
                recording = 'public';

                resetCounts();
                assert.strictEqual(await job.captureMemoryNow(mkStream(7106)), true, 'no-guard caller keeps existing behavior');
                assert.deepStrictEqual([counts.capture, counts.analyze, counts.persist], [1, 1, 1]);

                // In-flight shared capture rechecks a joining denied guard and does not spawn a second capture.
                resetCounts();
                allowed = true;
                const entered = defer();
                const release = defer();
                captureImpl = async () => { entered.resolve(); await release.promise; return IMAGE; };
                const p1 = job.captureMemoryNow(mkStream(7107), { guard: async () => allowed });
                await entered.promise;
                const deniedJoin = await job.captureMemoryNow(mkStream(7107), { guard: () => false });
                assert.strictEqual(deniedJoin, false, 'in-flight shared capture rechecks a joining guard');
                assert.strictEqual(counts.capture, 1, 'denied join does not start another capture');
                release.resolve();
                assert.strictEqual(await p1, true, 'original allowed in-flight capture completes');
                assert.deepStrictEqual([counts.capture, counts.analyze, counts.persist], [1, 1, 1]);

                // A guard revoked while the shared capture awaits ffmpeg prevents analysis.
                resetCounts();
                allowed = true;
                const entered2 = defer();
                const release2 = defer();
                captureImpl = async () => { entered2.resolve(); await release2.promise; return IMAGE; };
                const p2 = job.captureMemoryNow(mkStream(7108), { guard: async () => allowed });
                await entered2.promise;
                allowed = false;
                release2.resolve();
                assert.strictEqual(await p2, false, 'shared capture rechecks its guard before analysis');
                assert.strictEqual(counts.capture, 1);
                assert.strictEqual(counts.analyze, 0);
                assert.strictEqual(counts.persist, 0);

                // context.wantFreshFrame forwards the guard into captureMemoryNow and propagates denial.
                resetCounts();
                allowed = false;
                assert.strictEqual(await context.wantFreshFrame(mkStream(7109), { maxAgeSec: 1, guard: async () => allowed }), false, 'wantFreshFrame denies before capture');
                assert.strictEqual(counts.capture, 0);
                assert.strictEqual(counts.enabled, 0, 'denied wantFreshFrame never enters the memory pipeline');
                allowed = true;
                assert.strictEqual(await context.wantFreshFrame(mkStream(7109), { maxAgeSec: 1, guard: async () => allowed }), true, 'allowed wantFreshFrame runs the guarded pipeline');
                assert.deepStrictEqual([counts.capture, counts.analyze, counts.persist], [1, 1, 1]);
            } finally {
                for (const fn of restores.reverse()) fn();
                if (oldMomentsPath === undefined) delete process.env.AI_MOMENTS_PATH;
                else process.env.AI_MOMENTS_PATH = oldMomentsPath;
            }
        }
    }
    console.log('✓ capture/analysis rechecks consent, public broadcast, pause/kill and budget at the handoff; periodic refresh handles non-Promise results');

    // ── 15. Broadcast/session scoping for chat and open threads, including UTC timestamps (finding 2) ──
    {
        const context = require('../server/ai/context');
        const chatReads = require('../server/chat/chat-reads');
        const insightClient = require('../server/chat/insight-client');
        const db = require('../server/db/database');
        const stream = { id: 101, user_id: USER_ID, broadcast_id: 100, started_at: '2026-12-20 10:00:00' };
        const startMs = Date.UTC(2026, 11, 20, 10, 0, 0);
        // Timestamp parsing/boundary: SQL/ISO (naive = UTC)/offset/numeric epoch ms & seconds.
        assert.strictEqual(context.parseTs('2026-12-20 10:00:00'), startMs);
        assert.strictEqual(context.parseTs('2026-12-20T10:00:00'), startMs);
        assert.strictEqual(context.parseTs('2026-12-20T10:00:00Z'), startMs);
        assert.strictEqual(context.parseTs('2026-12-20T05:00:00-05:00'), startMs);
        assert.strictEqual(context.parseTs(startMs), startMs);
        assert.strictEqual(context.parseTs(Math.floor(startMs / 1000)), startMs);
        assert.strictEqual(context.parseTs('not a date'), null);

        const baseRow = { channel_user_id: USER_ID, username: 'u', message: 'm', source_platform: 'chat' };
        assert.strictEqual(context.chatRowInStream({ ...baseRow, id: 1, stream_id: 101, timestamp: '2026-12-20 10:00:00' }, stream), true, 'current SQL boundary included');
        assert.strictEqual(context.chatRowInStream({ ...baseRow, id: 2, stream_id: 100, timestamp: '2026-12-20T10:00:00Z' }, stream), true, 'current broadcast lineage ISO boundary included');
        assert.strictEqual(context.chatRowInStream({ ...baseRow, id: 3, stream_id: 101, timestamp: startMs }, stream), true, 'numeric epoch boundary included');
        assert.strictEqual(context.chatRowInStream({ ...baseRow, id: 4, stream_id: 101, timestamp: startMs - 1 }, stream), false, 'one ms before start excluded');
        assert.strictEqual(context.chatRowInStream({ ...baseRow, id: 5, stream_id: 101, timestamp: '2026-12-20T10:00:00' }, stream), true, 'naive ISO timestamp treated as UTC');
        assert.strictEqual(context.chatRowInStream({ ...baseRow, id: 6, stream_id: 101, timestamp: '2026-12-20T09:59:59' }, stream), false, 'naive ISO pre-start excluded');
        assert.strictEqual(context.chatRowInStream({ ...baseRow, id: 7, stream_id: null, timestamp: '2026-12-20 10:00:01' }, stream), false, 'null stream_id excluded');
        assert.strictEqual(context.chatRowInStream({ ...baseRow, id: 8, stream_id: 90, timestamp: '2026-12-20 10:00:01' }, stream), false, 'old broadcast stream_id excluded');
        assert.strictEqual(context.chatRowInStream({ ...baseRow, id: 9, stream_id: 100, timestamp: '2026-12-20 09:59:59' }, stream), false, 'old broadcast part pre-start row excluded');
        assert.strictEqual(context.chatRowInStream({ ...baseRow, id: 10, channel_user_id: 999, stream_id: 101, timestamp: '2026-12-20 10:00:01' }, stream), false, 'unrelated channel excluded');
        assert.strictEqual(context.chatRowInStream({ ...baseRow, id: 11, stream_id: 101 }, stream), false, 'missing timestamp fails closed');

        // chatDelta filters current rows before sinceId/maxId; stale high-id rows never appear or move the cursor.
        const rows = [
            { ...baseRow, id: 200, stream_id: 101, message: 'CURRENT_AFTER_CURSOR', timestamp: '2026-12-20T10:00:05Z' },
            { ...baseRow, id: 300, stream_id: 90, message: 'STALE_OLD_BROADCAST', timestamp: '2026-12-20 10:00:06' },
            { ...baseRow, id: 301, stream_id: 101, message: 'STALE_PRE_START', timestamp: '2026-12-20 09:59:59' },
            { ...baseRow, id: 302, stream_id: null, message: 'STALE_NULL_STREAM', timestamp: '2026-12-20 10:00:06' },
        ];
        const origPeek = chatReads.channelMessagesPeek;
        const origMood = insightClient.peekGlobal;
        const origMem = db.getLatestStreamMemory;
        const origThreads = db.getOpenAiViewerThreads;
        try {
            chatReads.channelMessagesPeek = () => rows;
            insightClient.peekGlobal = () => null;
            db.getLatestStreamMemory = async () => null;
            const delta = await context.chatDelta(USER_ID, 199, { stream });
            assert.deepStrictEqual(delta.lines.map((l) => l.id), [200], 'only current post-start row reaches delta');
            assert.ok(delta.text.includes('CURRENT_AFTER_CURSOR'));
            for (const canary of ['STALE_OLD_BROADCAST', 'STALE_PRE_START', 'STALE_NULL_STREAM']) assert.ok(!delta.text.includes(canary));
            assert.strictEqual(delta.maxId, 200, 'maxId ignores stale higher-id cached rows');

            // Open threads: only current channel/broadcast/session rows at/after start reach the prompt.
            const threadRows = [
                { id: 1, channel_user_id: USER_ID, stream_id: 101, kind: 'bot_viewer', participants_json: '["bot1","viewer"]', topic: 'CURRENT_THREAD_TOPIC', turns: 2, created_at: '2026-12-20 10:00:01', updated_at: '2026-12-20 10:00:05' },
                { id: 2, channel_user_id: USER_ID, stream_id: 90, kind: 'bot_viewer', participants_json: '["bot1","old"]', topic: 'OLD_BROADCAST_THREAD', turns: 1, created_at: '2026-12-20 10:00:02', updated_at: '2026-12-20 10:00:06' },
                { id: 3, channel_user_id: USER_ID, stream_id: 100, kind: 'bot_viewer', participants_json: '["bot1","part"]', topic: 'OLD_PART_THREAD', turns: 1, created_at: '2026-12-20 09:59:00', updated_at: '2026-12-20 09:59:30' },
                { id: 4, channel_user_id: USER_ID, stream_id: 101, kind: 'bot_viewer', participants_json: '["bot1","early"]', topic: 'PRE_START_THREAD', turns: 1, created_at: '2026-12-20 09:58:00', updated_at: '2026-12-20 10:00:10' },
                { id: 5, channel_user_id: 999, stream_id: 101, kind: 'bot_viewer', participants_json: '["bot1","x"]', topic: 'UNRELATED_CHANNEL_THREAD', turns: 1, created_at: '2026-12-20 10:00:02', updated_at: '2026-12-20 10:00:06' },
                { id: 6, channel_user_id: USER_ID, stream_id: null, kind: 'bot_viewer', participants_json: '["bot1","x"]', topic: 'NULL_STREAM_THREAD', turns: 1, created_at: '2026-12-20 10:00:02', updated_at: '2026-12-20 10:00:06' },
                { id: 7, channel_user_id: USER_ID, stream_id: 101, kind: 'bot_viewer', participants_json: '["bot1","edge"]', topic: 'UTC_BOUNDARY_THREAD', turns: 1, created_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-20T10:00:00Z' },
                { id: 8, channel_user_id: USER_ID, stream_id: 101, kind: 'bot_viewer', participants_json: '["bot1","pre"]', topic: 'BEFORE_START_THREAD', turns: 1, created_at: Date.UTC(2026, 11, 20, 9, 59, 59), updated_at: Date.UTC(2026, 11, 20, 9, 59, 59) },
                { id: 9, channel_user_id: USER_ID, stream_id: 100, kind: 'bot_viewer', participants_json: '["bot1","lineage"]', topic: 'LINEAGE_BOUNDARY_THREAD', turns: 1, created_at: '2026-12-20 10:00:00', updated_at: '2026-12-20 10:00:01' },
            ];
            let threadScope = null;
            db.getOpenAiViewerThreads = async (channelUserId, limit, scope) => { threadScope = scope; return threadRows; };
            const tail = await context.volatileTail({
                userId: USER_ID, stream,
                settings: { hear_enabled: false, hear_window_sec: 90, max_open_threads: 5, bot_to_bot_ratio: 0.3 },
                sinceChatId: 0, botNames: new Set(), intents: [], mode: 'normal', linesAllowed: 3,
            });
            assert.ok(tail.text.includes('CURRENT_THREAD_TOPIC'), 'current open thread reaches prompt');
            assert.ok(tail.text.includes('UTC_BOUNDARY_THREAD'), 'UTC boundary open thread included');
            assert.ok(tail.text.includes('LINEAGE_BOUNDARY_THREAD'), 'current-broadcast lineage boundary thread included');
            for (const canary of ['OLD_BROADCAST_THREAD', 'OLD_PART_THREAD', 'PRE_START_THREAD', 'UNRELATED_CHANNEL_THREAD', 'NULL_STREAM_THREAD', 'BEFORE_START_THREAD']) {
                assert.ok(!tail.text.includes(canary), `stale/unrelated open thread excluded: ${canary}`);
            }
            assert.deepStrictEqual(tail.threads.map((t) => t.id), [1, 7, 9], 'only current-session threads returned');
            assert.strictEqual(threadScope && String(threadScope.streamId), '101', 'thread helper receives current stream scope');
            assert.strictEqual(threadScope && String(threadScope.broadcastId), '100', 'thread helper receives broadcast scope');
            assert.strictEqual(threadScope && threadScope.startedAt, '2026-12-20 10:00:00', 'thread helper receives start scope');
        } finally {
            chatReads.channelMessagesPeek = origPeek;
            insightClient.peekGlobal = origMood;
            db.getLatestStreamMemory = origMem;
            db.getOpenAiViewerThreads = origThreads;
        }
    }
    console.log('✓ chat and open threads are scoped to the current broadcast/session and post-start UTC boundary');

    // ── 16. Final budget reaches the prompt and director; normal→economy uses 2 lines (finding 3) ──
    {
        const budgetTailFactory = async (args) => ({
            text: `volatile Plan budget: mode ${args.mode}; up to ${args.linesAllowed} line(s) this pass`,
            hash: `h:${args.mode}:${args.linesAllowed}:${args.intents.map((i) => i.text).join('|')}`,
            chatMaxId: 1,
            delta: { newChat: true, speechLines: 0, memoryId: null, latestSound: null },
            threads: [], sources: {},
        });
        const tailCallsBefore = (fx) => fx.state.tailCalls.length;
        {
            const fx = createTickFixture({ streamId: 9510, workerSettings: { lines_per_tick: 3, vision_policy: 'off' } });
            try {
                const w = fx.addWorker();
                fx.state.budget = { active: true, mode: 'normal', reason: null };
                fx.state.tailFactory = budgetTailFactory;
                let flip = true;
                fx.state.stableHook = async () => {
                    if (!flip) return;
                    flip = false;
                    fx.state.budget = { active: true, mode: 'economy', reason: null };
                };
                w.lastVolatileHash = 'old';
                await fx.engine._tick(w);
                const lastTail = fx.state.tailCalls[fx.state.tailCalls.length - 1];
                assert.strictEqual(lastTail.mode, 'economy', 'normal→economy during context builds prompt in economy mode');
                assert.strictEqual(lastTail.linesAllowed, 2, 'economy line allowance in volatileTail');
                // viewerPlanTail (main's #1568) takes the final mode itself: it is the director's budget.mode.
                assert.strictEqual(fx.state.planCalls.length, 1);
                assert.ok(fx.state.planCalls[0].builtFrom.includes('mode economy'), 'prompt text carries economy mode');
                assert.ok(fx.state.planCalls[0].builtFrom.includes('up to 2 line(s)'), 'prompt text carries 2-line allowance');
                assert.strictEqual(fx.state.planCalls[0].maxLines, 2, 'director maxLines uses economy allowance (not 3)');
            } finally { fx.restore(); }
        }
        {
            const fx = createTickFixture({ streamId: 9511, workerSettings: { lines_per_tick: 3, vision_policy: 'off' } });
            try {
                const w = fx.addWorker();
                fx.state.budget = { active: true, mode: 'normal', reason: null };
                fx.state.tailFactory = budgetTailFactory;
                w.lastVolatileHash = 'old';
                await fx.engine._tick(w);
                const lastTail = fx.state.tailCalls[fx.state.tailCalls.length - 1];
                assert.strictEqual(lastTail.mode, 'normal');
                assert.strictEqual(lastTail.linesAllowed, 3);
                assert.ok(fx.state.planCalls[0].builtFrom.includes('mode normal'));
                assert.ok(fx.state.planCalls[0].builtFrom.includes('up to 3 line(s)'));
                assert.strictEqual(fx.state.planCalls[0].maxLines, 3, 'normal keeps lines_per_tick');
            } finally { fx.restore(); }
        }
        {
            // Mode flips during volatileTail itself: the prompt is rebuilt with final mode/allowance.
            const fx = createTickFixture({ streamId: 9512, workerSettings: { lines_per_tick: 3, vision_policy: 'off' } });
            try {
                const w = fx.addWorker();
                fx.state.budget = { active: true, mode: 'normal', reason: null };
                fx.state.tailFactory = budgetTailFactory;
                let flipped = false;
                fx.state.tailHook = async () => {
                    if (flipped) return;
                    flipped = true;
                    fx.state.budget = { active: true, mode: 'economy', reason: null };
                };
                w.lastVolatileHash = 'old';
                const before = tailCallsBefore(fx);
                await fx.engine._tick(w);
                const tails = fx.state.tailCalls.slice(before);
                assert.ok(tails.length >= 1);
                const lastTail = tails[tails.length - 1];
                assert.strictEqual(lastTail.mode, 'economy', 'mode change during volatileTail rebuilds prompt in economy');
                assert.strictEqual(lastTail.linesAllowed, 2);
                assert.strictEqual(fx.state.planCalls.length, 1);
                assert.ok(fx.state.planCalls[0].builtFrom.includes('mode economy'));
                assert.ok(fx.state.planCalls[0].builtFrom.includes('up to 2 line(s)'));
                assert.strictEqual(fx.state.planCalls[0].maxLines, 2);
            } finally { fx.restore(); }
        }
        {
            // Mode flips while the provider resolves: prompt/maxLines are reconciled before director.plan.
            const fx = createTickFixture({ streamId: 9513, workerSettings: { lines_per_tick: 3, vision_policy: 'off' } });
            try {
                const w = fx.addWorker();
                fx.state.budget = { active: true, mode: 'normal', reason: null };
                fx.state.tailFactory = budgetTailFactory;
                fx.state.providerHook = async () => { fx.state.budget = { active: true, mode: 'economy', reason: null }; return null; };
                w.lastVolatileHash = 'old';
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 1);
                assert.ok(fx.state.planCalls[0].builtFrom.includes('mode economy'));
                assert.ok(fx.state.planCalls[0].builtFrom.includes('up to 2 line(s)'));
                assert.strictEqual(fx.state.planCalls[0].maxLines, 2, 'provider-wait normal→economy uses 2 lines');
            } finally { fx.restore(); }
        }
        {
            // Budget blocked before prompt assembly or at dispatch aborts with no director call.
            for (const when of ['stable', 'provider']) {
                const fx = createTickFixture({
                    streamId: when === 'stable' ? 9514 : 9515,
                    workerSettings: { lines_per_tick: 3, vision_policy: 'off' },
                });
                try {
                    const w = fx.addWorker();
                    fx.state.budget = { active: true, mode: 'normal', reason: null };
                    fx.state.tailFactory = budgetTailFactory;
                    assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, NOW - 20_000)), true);
                    const block = async () => { fx.state.budget = { active: false, mode: 'silent', reason: 'over_daily_cap' }; };
                    if (when === 'stable') fx.state.stableHook = block;
                    else fx.state.providerHook = async () => { await block(); return null; };
                    await fx.engine._tick(w);
                    assert.strictEqual(fx.state.planCalls.length, 0, `${when}: budget block aborts before director`);
                    assert.strictEqual(fx.state.posts.length, 0);
                    assert.strictEqual(w.intents.length, 0, `${when}: ambient highlight dropped on budget abort`);
                } finally { fx.restore(); }
            }
        }
        // Real context prompt includes the final budget mode and line allowance.
        {
            const context = require('../server/ai/context');
            const chatReads = require('../server/chat/chat-reads');
            const insightClient = require('../server/chat/insight-client');
            const db = require('../server/db/database');
            const origPeek = chatReads.channelMessagesPeek;
            const origMood = insightClient.peekGlobal;
            const origMem = db.getLatestStreamMemory;
            const origThreads = db.getOpenAiViewerThreads;
            try {
                chatReads.channelMessagesPeek = () => [];
                insightClient.peekGlobal = () => null;
                db.getLatestStreamMemory = async () => null;
                db.getOpenAiViewerThreads = async () => [];
                const stream = { id: 101, user_id: USER_ID, broadcast_id: 100, started_at: '2026-12-20 10:00:00' };
                const tail = await context.volatileTail({
                    userId: USER_ID, stream,
                    settings: { hear_enabled: false, hear_window_sec: 90, max_open_threads: 0, bot_to_bot_ratio: 0.3 },
                    sinceChatId: 0, botNames: new Set(), intents: [], mode: 'economy', linesAllowed: 2,
                    budget: { mode: 'economy', active: true, reason: null },
                });
                assert.ok(tail.text.includes('Plan budget: mode economy; up to 2 line(s) this pass'), 'real prompt carries final budget mode and line allowance');
            } finally {
                chatReads.channelMessagesPeek = origPeek;
                insightClient.peekGlobal = origMood;
                db.getLatestStreamMemory = origMem;
                db.getOpenAiViewerThreads = origThreads;
            }
        }
    }
    console.log('✓ final budget mode/line allowance reaches the prompt and director; normal→economy uses 2 lines');

    // ── 17. Full intent queue preserves or refuses a highlight without falsely deduping it (finding 4) ──
    {
        // Full queue of soft intents: preserve the highlight by evicting the oldest soft intent.
        {
            const fx = createTickFixture({ streamId: 9520, workerSettings: { lines_per_tick: 3, vision_policy: 'off' } });
            try {
                const w = fx.addWorker();
                for (let i = 0; i < 6; i++) {
                    assert.strictEqual(fx.engine._pushIntent(w, { kind: 'viewer', text: `SOFT_${i}`, bots: [], at: NOW - 100_000 + i, soft: true }), true);
                }
                const at = NOW - 20_000;
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, at)), true, 'highlight admitted on full soft queue');
                assert.strictEqual(w.intents.length, 6, 'queue cap preserved');
                const texts = w.intents.map((i) => i.text);
                assert.ok(texts.some((t) => /highlight-worthy moment was detected/.test(t)), 'new highlight preserved');
                assert.strictEqual(texts.filter((t) => t.startsWith('SOFT_')).length, 5, 'one lower-priority soft intent displaced');
                assert.ok(!texts.includes('SOFT_0'), 'oldest soft intent evicted');
                assert.strictEqual(w.lastHighlightAt, at, 'admitted highlight records lastHighlightAt');
                assert.ok(fx.state.schedules.some((s) => s.streamId === w.streamId && s.delayMs >= 250 && s.delayMs <= 1500), 'admitted highlight schedules early tick');
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 1);
                assert.ok(isHighlight(fx.state.planCalls[0]), 'admitted highlight reaches next prompt');
            } finally { fx.restore(); }
        }

        // Full queue of critical hard intents: refuse without modifying queue or lastHighlightAt, then retry.
        {
            const fx = createTickFixture({ streamId: 9521, workerSettings: { lines_per_tick: 3, vision_policy: 'off' } });
            try {
                const w = fx.addWorker();
                for (let i = 0; i < 6; i++) {
                    const kind = i % 2 ? 'mention' : 'streamer';
                    assert.strictEqual(fx.engine._pushIntent(w, { kind, text: `CRITICAL_${i}`, bots: [], at: NOW - 100_000 + i, msgId: i }), true);
                }
                const before = w.intents.map((i) => i.text);
                const at = NOW - 20_000;
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, at)), false, 'highlight refused when every slot is critical');
                assert.deepStrictEqual(w.intents.map((i) => i.text), before, 'refused highlight leaves queue unmodified');
                assert.strictEqual(w.intents.length, 6);
                assert.strictEqual(w.lastHighlightAt, null, 'refused highlight does not mark timestamp deduped');
                assert.strictEqual(fx.state.schedules.length, 0, 'refused highlight schedules nothing');
                // Free space, then the same timestamp retries successfully.
                w.intents = w.intents.slice(0, 4);
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, at)), true, 'same timestamp admitted after space frees');
                assert.strictEqual(w.lastHighlightAt, at, 'retrieved highlight records lastHighlightAt');
                assert.ok(w.intents.some((i) => i.kind === 'highlight'));
                assert.strictEqual(fx.state.schedules.length, 1);
            } finally { fx.restore(); }
        }

        // A full mixed queue can admit one highlight while keeping a slot a fresh mention can claim.
        {
            const fx = createTickFixture({ streamId: 9522, workerSettings: { lines_per_tick: 3, vision_policy: 'off' } });
            try {
                const w = fx.addWorker();
                for (let i = 0; i < 4; i++) assert.ok(fx.engine._pushIntent(w, { kind: 'streamer', text: `KEEP_${i}`, at: NOW - 100_000 + i }));
                assert.ok(fx.engine._pushIntent(w, { kind:'viewer', text:'FIRST_SOFT', at:NOW - 99_000, soft:true }));
                assert.ok(fx.engine._pushIntent(w, { kind:'viewer', text:'SECOND_SOFT', at:NOW - 98_000, soft:true }));
                const at = NOW - 20_000;
                assert.equal(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, at)), true);
                assert.equal(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, NOW - 10_000)), false);
                assert.equal(w.lastHighlightAt, at, 'refusal cannot rewrite the admitted highlight');
                assert.ok(fx.engine._pushIntent(w, { kind: 'mention', text: 'FRESH_MENTION', at: NOW }));
                const texts = w.intents.map(i => i.text);
                assert.equal(texts.length, 6);
                for (let i = 0; i < 4; i++) assert.ok(texts.includes(`KEEP_${i}`));
                assert.ok(texts.includes('FRESH_MENTION'));
                assert.equal(texts.filter(t => /highlight-worthy/.test(t)).length, 1, 'admitted highlight survives');
                assert.equal(texts.filter(t => t.endsWith('_SOFT')).length, 0);
            } finally { fx.restore(); }
        }

        // Rejected bridge delivery rolls source state back; same timestamp succeeds once space frees.
        {
            const fx = createTickFixture({ streamId: 9524, workerSettings: { lines_per_tick: 3, vision_policy: 'off' } });
            try {
                const w = fx.addWorker();
                for (let i = 0; i < 6; i++) {
                    assert.strictEqual(fx.engine._pushIntent(w, { kind: 'streamer', text: `BLOCK_${i}`, bots: [], at: NOW - 100_000 + i, msgId: i }), true);
                }
                const stream = makeStream({ id: w.streamId, user_id: USER_ID, is_live: 1, ended_at: null, visibility: 'public', is_public: true });
                const nowMs = NOW;
                const wire = LiveHighlights.createLiveHighlightWire({
                    now: () => nowMs,
                    getConfig: async () => ({ enabled: true, settings_json: '{}' }),
                    isDerivationEnabled: async () => true,
                    isKilled: async () => false,
                    budgetStatus: async () => ({ active: true, mode: 'normal', reason: null }),
                    hasWorker: async () => true,
                    deliver: async (sid, moment) => await fx.engine.onHighlightMoment(sid, moment),
                });
                const at = nowMs - 20_000;
                assert.strictEqual(await wire.notify(stream, makeRated(), at), null, 'refused engine delivery returns null');
                assert.strictEqual(wire.source.snapshot(w.streamId), null, 'refused delivery does not advance source dedupe');
                assert.strictEqual(w.intents.length, 6);
                w.intents = w.intents.slice(0, 4);
                const admitted = await wire.notify(stream, makeRated(), at);
                assert.ok(admitted, 'same timestamp retries through bridge after space frees');
                assert.strictEqual(w.lastHighlightAt, at);
            } finally { fx.restore(); }
        }
    }
    console.log('✓ full intent queue preserves or refuses a highlight without falsely acknowledging/deduping it');

    // ── 18. Permission checks hold at capture/transcription/AI/paste dispatch and denied thumbnails
    //        stay private (finding 1) ──
    {
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const IMAGE = 'data:image/jpeg;base64,/9j/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAACAAIDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAACA//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AACgP//Z';
        const restoreAll = [];
        const patch = (obj, key, value) => {
            const had = Object.prototype.hasOwnProperty.call(obj, key);
            const prev = obj[key];
            obj[key] = value;
            restoreAll.push(() => { if (had) obj[key] = prev; else delete obj[key]; });
        };

        // 18a. Vision guard fails closed when broadcast/consent/Vision/budget change during its reads.
        {
            const fx = createTickFixture({
                streamId: 9530,
                stream: { managed_stream_id: 44 },
                workerSettings: { vision_policy: 'when_addressed', vision_max_age_sec: 180, lines_per_tick: 3 },
            });
            try {
                const w = fx.addWorker();
                fx.engine._pushIntent(w, { kind: 'streamer', text: 'look now', bots: [], at: Date.now(), msgId: 1 });
                fx.state.seenAgeMs = null;
                await fx.engine._tick(w);
                const guard = fx.state.visionCalls[0] && fx.state.visionCalls[0].opts.guard;
                assert.strictEqual(typeof guard, 'function');
                const origConsent = fx.db.getChannelByUserId;
                let consentCalls = 0;
                fx.db.getChannelByUserId = async (uid) => {
                    consentCalls++;
                    const row = await origConsent(uid);
                    if (consentCalls === 2) fx.settings.vision_policy = 'off';
                    return row;
                };
                assert.strictEqual(await guard(), false, 'Vision switched off after the budget read blocks the capture handoff');
                fx.db.getChannelByUserId = origConsent;
                fx.settings.vision_policy = 'when_addressed';
                fx.state.consent = 'on';
                fx.state.budgetCalls = 0;
                fx.state.budgetImpl = async (uid, call) => {
                    if (call === 2) fx.state.consent = false;
                    return { active: true, mode: 'normal', reason: null };
                };
                assert.strictEqual(await guard(), false, 'consent revoked during the final budget read blocks the capture handoff');
                fx.state.consent = 'on';
                fx.state.budgetImpl = null;
                fx.settings.vision_policy = 'when_addressed';
                fx.state.budget = { active: true, mode: 'economy', reason: null };
                assert.strictEqual(await guard(), true, 'restored economy state allows the capture guard');
            } finally { fx.restore(); }
        }

        // 18b. Transcription guard cancels before decoding (after its queue wait).
        {
            const transcribe = require('../server/ai/transcribe');
            const wav = path.join(os.tmpdir(), `ov-guard-transcribe-${process.pid}.wav`);
            fs.writeFileSync(wav, Buffer.alloc(120, 1));
            try {
                const r = await transcribe.transcribeWavDetailed(wav, { guard: async () => false });
                assert.strictEqual(r.cancelled, true, 'revoked transcription is cancelled');
                assert.strictEqual(r.text, '', 'no transcript is produced after revocation');
            } finally { try { fs.unlinkSync(wav); } catch { /* */ } }
        }

        // 18c. Capture gate, transcription guard, paste guard and private thumbnails in the memory job.
        {
            const db = require('../server/db/database');
            const ai = require('../server/ai/ai-analysis');
            const vision = require('../server/ai/stream-vision');
            const transcribe = require('../server/ai/transcribe');
            const streamAudio = require('../server/ai/stream-audio');
            const timelineJob = require('../server/ai/timeline-job');
            const pastesClient = require('../server/pastes-client');
            const registry = require('../server/ai/moment-registry');
            const titleSources = require('../server/streaming/auto-title-sources');
            const job = require('../server/ai/stream-memory-job');
            const momentsRoot = `/tmp/opencode/ai-moments-f1-${process.pid}`;
            const counts = { capture: 0, analyze: 0, persist: 0, transcribe: 0, paste: 0, record: 0 };
            let allowed = true;
            let transcriptionOn = false;
            let revokeInCapture = false;
            let captureGate = null;
            let audioGate = null;
            let txOpts = null;
            let audioFile = null;
            patch(ai, 'streamMemoryEnabled', async () => true);
            patch(ai, 'transcriptionEnabled', async () => transcriptionOn);
            patch(ai, 'captureIntervalSec', async () => 120);
            patch(ai, 'analyzeStreamFrame', async () => { counts.analyze++; return { description: 'A desk', title: 'A desk', worthy: true, tags: [] }; });
            patch(ai, 'summarizeStreamMemories', async () => null);
            // Media says the stream's recording is public now (ai/frame-visibility.js, main #1894): its frame may go.
            patch(require('../server/media-client'), 'listVods', async () => ({ vods: [{ id: 1, visibility: 'public' }] }));
            patch(vision, 'captureFrame', async (stream, gate) => {
                counts.capture++;
                captureGate = gate;
                if (revokeInCapture) {
                    allowed = false;
                    const ok = gate && typeof gate.beforeCapture === 'function' ? await gate.beforeCapture() : true;
                    return ok ? IMAGE : null;
                }
                return IMAGE;
            });
            patch(streamAudio, 'captureAudioChunk', async (stream, seconds, gate) => {
                audioGate = gate;
                audioFile = path.join(os.tmpdir(), `ov-guard-audio-${process.pid}-${Date.now()}.wav`);
                fs.writeFileSync(audioFile, 'audio');
                return audioFile;
            });
            patch(transcribe, 'speechLanguage', async () => 'en');
            patch(transcribe, 'transcribeWavDetailed', async (audio, opts) => {
                counts.transcribe++;
                txOpts = opts;
                assert.strictEqual(typeof opts.guard, 'function');
                assert.strictEqual(await opts.guard(), true);
                allowed = false;
                return { text: 'hello', segments: [] };
            });
            patch(timelineJob, 'timelineEnabled', async () => false);
            patch(titleSources, 'enabled', () => false);
            patch(db, 'getSetting', async () => null);
            patch(db, 'getCurrentPublishedBroadcast', async (id) => ({ id, user_id: USER_ID, started_at: '2026-12-20 10:00:00' }));
            // Main's #1655: the capture reads its current part before and after the look, and the frame is named in its
            // own transaction once the JPEG is in place (stream-memory-job _publishMomentFrame).
            const part = (id) => ({ id, user_id: USER_ID, is_live: 1, ended_at: null, started_at: '2026-12-20 10:00:00', managed_stream_id: null,
                broadcast_id: id, ai_derivation_enabled: 1, ai_derivation_generation: 1, unlisted: false });
            patch(db, 'getCurrentSceneStream', async (id) => part(id));
            patch(db, 'lockCurrentSceneStream', async (id) => part(id));
            patch(db, 'setStreamMemoryThumbnail', async () => ({ changes: 1 }));
            patch(db, 'tx', async (fn) => await fn());
            patch(db, 'get', async (sql) => (/pg_current_xact_id/.test(sql) ? { xid: '1' } : /pg_xact_status/.test(sql) ? { state: 'aborted' } : null));
            patch(db, 'addStreamMemory', async () => { counts.persist++; return { changes: 1, lastInsertRowid: 1 }; });
            patch(db, 'inferStreamContentLabels', async () => {});
            patch(db, 'getStreamMemories', async () => []);
            patch(db, 'updateStreamAiOverview', async () => {});
            patch(db, 'setStreamAiCategory', async () => {});
            patch(db, 'getDb', () => ({}));
            patch(db, 'isAiDerivationEnabled', async () => true);
            patch(db, 'getUserById', async () => ({ username: 'u' }));
            patch(pastesClient, 'createPaste', async () => { counts.paste++; return { slug: 'p' }; });
            patch(registry, 'lastOfKind', async () => null);
            patch(registry, 'usedReason', async () => null);
            patch(registry, 'record', async () => { counts.record++; });
            const mkStream = (id) => ({ id, user_id: USER_ID, is_live: 1, is_nsfw: 0, started_at: '2026-12-20 10:00:00', title: 't', username: 'u', ai_overview: 'existing', thumbnail_url: null });
            try {
                // Capture gate is passed and rechecked before sampling; a revocation during capture stops analysis.
                allowed = true; revokeInCapture = true; transcriptionOn = false;
                assert.strictEqual(await job.captureMemoryNow(mkStream(7201), { guard: async () => allowed }), false, 'capture revoked at gate fails');
                assert.strictEqual(typeof captureGate, 'object');
                assert.strictEqual(typeof captureGate.beforeCapture, 'function');
                assert.strictEqual(counts.analyze, 0, 'revoked capture never reaches AI analysis');
                revokeInCapture = false;

                // Transcription gets the gate + guard; a revocation during transcription discards it and
                // removes the temporary audio chunk without persisting a memory.
                allowed = true; transcriptionOn = true;
                counts.capture = 0; counts.analyze = 0; counts.transcribe = 0; counts.persist = 0;
                assert.strictEqual(await job.captureMemoryNow(mkStream(7202), { guard: async () => allowed }), false, 'revoked transcription fails the capture');
                assert.strictEqual(typeof txOpts.guard, 'function');
                assert.strictEqual(typeof audioGate, 'object');
                assert.strictEqual(typeof audioGate.beforeCapture, 'function');
                assert.strictEqual(counts.transcribe, 1);
                assert.strictEqual(counts.persist, 0, 'revoked transcription persists no memory');
                assert.strictEqual(fs.existsSync(audioFile), false, 'temporary audio removed after denial');
                transcriptionOn = false;

                // Successful memory run (and its public thumbnail) establishes the guard-call total.
                try { fs.rmSync(momentsRoot, { recursive: true, force: true }); } catch { /* */ }
                patch(transcribe, 'transcribeWavDetailed', async () => ({ text: '', segments: [] }));
                allowed = true;
                let guardCalls = 0, publishAt = 0;
                assert.strictEqual(await job.captureMemoryNow(mkStream(7300), { guard: async () => {
                    guardCalls++;
                    const dir = path.join(momentsRoot, '7300');
                    if (!publishAt && fs.existsSync(dir) && fs.readdirSync(dir).some((n) => n.endsWith('.jpg'))) publishAt = guardCalls;
                    return true;
                } }), true);
                assert.ok(guardCalls > 0);
                const successDir = path.join(momentsRoot, '7300');
                assert.strictEqual(fs.readdirSync(successDir).filter((n) => !n.startsWith('.')).length, 1, 'allowed capture writes its public thumbnail');
                assert.ok(publishAt > 0 && publishAt <= guardCalls);
                try { fs.rmSync(successDir, { recursive: true, force: true }); } catch { /* */ }

                // A denial before the first committed publication never leaves a public or staged image.
                for (let allow = 0; allow < publishAt - 1; allow++) {
                    let calls = 0;
                    const sid = 7310 + allow;
                    const ok = await job.captureMemoryNow(mkStream(sid), { guard: async () => (++calls <= allow) });
                    assert.strictEqual(ok, false, `denial at guard call ${allow + 1} fails closed`);
                    const dir = path.join(momentsRoot, String(sid));
                    const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
                    assert.deepStrictEqual(files, [], `denied capture at guard call ${allow + 1} leaves no public/temp file`);
                    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
                }

                // The worthy live observation cannot auto-publish regardless of what the old setting says.
                const stock = db.getSetting;
                for (const [i, setting] of ['missing', 'enabled', 'unreadable'].entries()) {
                    db.getSetting = async (...args) => {
                        if (args[0] !== 'ai_live_pastes_enabled') return await stock(...args);
                        if (setting === 'unreadable') throw new Error('ordinary settings outage');
                        return setting === 'enabled' ? '1' : null;
                    };
                    assert.strictEqual(await job.captureMemoryNow(mkStream(7400 + i)), true);
                    assert.strictEqual(counts.paste, 0);
                    assert.strictEqual(counts.record, 0);
                }
            } finally {
                for (const fn of restoreAll.reverse()) fn();
                try { fs.rmSync(momentsRoot, { recursive: true, force: true }); } catch { /* */ }
            }
        }

        // 18d. AI analysis forwards the guard to model dispatch (and rechecks budget/guard at handoff).
        {
            const analysis = require('../server/ai/ai-analysis');
            const aiService = require('../server/ai/ai-service');
            const llm = require('../server/ai/llm');
            let allowed = true;
            let budgetOk = true;
            let revokeInStructured = false;
            let revokeBudgetInImage = false;
            const structuredCalls = [];
            patch(llm, 'isEnabled', async () => true);
            patch(llm, 'withinBudget', async () => budgetOk);
            patch(aiService, 'imageInput', async () => {
                if (revokeBudgetInImage) budgetOk = false;
                return { image: 'converted' };
            });
            patch(aiService, 'structured', async (workflow, input, opts) => {
                structuredCalls.push({ workflow, opts });
                assert.strictEqual(typeof opts.guard, 'function');
                assert.strictEqual(await opts.guard(), true);
                if (revokeInStructured) allowed = false;
                if (workflow === 'live.stream.describe_frame') return { description: 'A desk', tags: ['desk'], worthy: false };
                return { overview: 'Overview', category: 'desktop', tags: ['desk'] };
            });
            const ruled = async () => allowed;
            try {
                const frame = await analysis.analyzeStreamFrame('frame', null, { guard: ruled });
                assert.ok(frame && frame.description === 'A desk');
                assert.strictEqual(structuredCalls.length, 1);
                assert.strictEqual(typeof structuredCalls[0].opts.guard, 'function');

                allowed = true; revokeInStructured = true; structuredCalls.length = 0;
                assert.strictEqual(await analysis.analyzeStreamFrame('frame', null, { guard: ruled }), null, 'post-analysis revocation discards the result');
                revokeInStructured = false;

                allowed = true; budgetOk = true; revokeBudgetInImage = true; structuredCalls.length = 0;
                assert.strictEqual(await analysis.analyzeStreamFrame('frame', null, { guard: ruled }), null, 'budget exhausted during image conversion blocks dispatch');
                assert.strictEqual(structuredCalls.length, 0);
                revokeBudgetInImage = false;

                allowed = true; budgetOk = true; structuredCalls.length = 0;
                const sum = await analysis.summarizeStreamMemories([{ description: 'A desk' }], null, null, { guard: ruled });
                assert.ok(sum && sum.overview === 'Overview');
                assert.strictEqual(structuredCalls.length, 1);
                assert.strictEqual(typeof structuredCalls[0].opts.guard, 'function');

                allowed = true; revokeInStructured = true; structuredCalls.length = 0;
                assert.strictEqual(await analysis.summarizeStreamMemories([{ description: 'A desk' }], null, null, { guard: ruled }), null, 'post-summary revocation discards the result');
                revokeInStructured = false;
            } finally {
                for (const fn of restoreAll.reverse()) fn();
                restoreAll.length = 0;
            }
        }
    }
    console.log('✓ capture/transcription/AI/paste handoffs recheck permission; denied thumbnails stay private');

    // ── 19. Budget drop after a successful director call never makes a second billable call;
    //        economy output is capped to its line allowance (finding 2) ──
    {
        const makeBots = () => [1, 2, 3].map((i) => ({ id: i, username: `bot${i}`, persona_json: '{}', avatar_color: '#fff' }));
        const planFor = (bots) => ({
            plan: {
                skip: false, notes: 'three lines',
                lines: bots.map((b, i) => ({ bot: b.username, text: `LINE_${i}`, target: 'ambient', reply_to: null, thread: null, delay_ms: 0, reason: 'r' })),
                threads_close: [],
            },
            usage: { input: 10, cached: 0, output: 10 }, cost: 0.01, model: 'stub',
        });
        {
            const fx = createTickFixture({ streamId: 9531, workerSettings: { lines_per_tick: 3, vision_policy: 'off' } });
            try {
                const bots = makeBots();
                const w = fx.addWorker({ bots });
                let planHookCalls = 0;
                fx.state.planHook = async () => {
                    planHookCalls++;
                    if (planHookCalls === 1) fx.state.budget = { active: true, mode: 'economy', reason: null };
                    return planFor(bots);
                };
                w.lastVolatileHash = 'old';
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 1, 'budget drop after success makes no second billable call');
                assert.strictEqual(fx.state.planCalls[0].maxLines, 3, 'the call started under normal allowance');
                assert.strictEqual(w.scheduler.queue.length, 2, 'post-success economy drop caps accepted lines to 2');
            } finally { fx.restore(); }
        }
        {
            const fx = createTickFixture({
                streamId: 9532,
                state: { budget: { active: true, mode: 'economy', reason: null } },
                workerSettings: { lines_per_tick: 3, vision_policy: 'off' },
            });
            try {
                const bots = makeBots();
                const w = fx.addWorker({ bots });
                fx.state.planHook = async () => planFor(bots);
                w.lastVolatileHash = 'old';
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 1);
                assert.strictEqual(fx.state.planCalls[0].maxLines, 2, 'economy director maxLines is 2');
                assert.strictEqual(w.scheduler.queue.length, 2, 'economy plan with 3 lines outputs at most 2');
            } finally { fx.restore(); }
        }
    }
    console.log('✓ budget drop after success makes no second call; economy output is capped to 2 lines');

    // ── 19b. Lost/unknown director reply never retries after a budget drop; custom economy still caps at 2;
    //         thread closure carries current channel/broadcast/start scope ──
    {
        {
            const fx = createTickFixture({ streamId: 9535, workerSettings: { lines_per_tick: 5, vision_policy: 'off' } });
            try {
                const w = fx.addWorker();
                fx.engine._pushIntent(w, { kind: 'mention', text: 'Keep the ordinary square blue', at: NOW, bots: [] });
                let calls = 0;
                fx.state.chatMaxId = 57;
                fx.state.planHook = async ({ onDispatch, guard }) => {
                    calls++;
                    onDispatch();
                    fx.state.budget = { active: false, mode: 'silent', reason: 'over_daily_cap' };
                    assert.equal(await guard(), false);
                    return null;
                };
                w.lastVolatileHash = 'old';
                await fx.engine._tick(w);
                assert.strictEqual(calls, 1, 'lost director reply after budget drop never triggers a second billable call');
                assert.strictEqual(w.intents.length, 0, 'a dispatched request is no longer queued');
                assert.strictEqual(w.lastChatId, 57, 'the exact dispatched chat window is retired before a subsequent tick');
                fx.state.budget = { active: true, mode: 'economy', reason: null };
                await fx.engine._tick(w);
                assert.ok(fx.state.planCalls.slice(1).every(args => !args.builtFrom.includes('Keep the ordinary square blue')),
                    'a later tick cannot rebill the lost dispatched intent');
            } finally { fx.restore(); }
        }
        {
            const fx = createTickFixture({
                streamId: 9536,
                state: { budget: { active: true, mode: 'economy', reason: null } },
                workerSettings: { lines_per_tick: 5, vision_policy: 'off' },
            });
            try {
                const bots = [1, 2, 3, 4, 5].map((i) => ({ id: i, username: `bot${i}`, persona_json: '{}', avatar_color: '#fff' }));
                const w = fx.addWorker({ bots });
                fx.state.planHook = async () => ({ plan: { skip: false, notes: 'many', lines: bots.map((b, i) => ({ bot: b.username, text: `CUSTOM_${i}`, target: 'ambient', reply_to: null, thread: null, delay_ms: 0, reason: 'r' })), threads_close: [] }, usage: { input: 1, cached: 0, output: 1 }, cost: 0, model: 'stub' });
                w.lastVolatileHash = 'old';
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls[0].maxLines, 2, 'economy caps maxLines at 2 even with custom lines_per_tick=5');
                assert.strictEqual(w.scheduler.queue.length, 2, 'economy accepts at most 2 lines with custom settings');
            } finally { fx.restore(); }
        }
        {
            const fx = createTickFixture({ streamId: 9537, workerSettings: { lines_per_tick: 3, vision_policy: 'off' } });
            try {
                const w = fx.addWorker();
                w.lastVolatileHash = 'old';
                fx.state.planHook = async () => ({ plan: { skip: false, notes: 'close', lines: [], threads_close: ['42'] }, usage: { input: 1, cached: 0, output: 1 }, cost: 0, model: 'stub' });
                await fx.engine._tick(w);
                const one = fx.state.threadClosures.find((c) => c.kind === 'one' && c.id === 42);
                assert.ok(one, 'threads_close calls scoped close');
                assert.strictEqual(one.channelUserId, w.userId);
                assert.strictEqual(one.scope.streamId, w.streamId);
                assert.strictEqual(one.scope.broadcastId, w.stream.broadcast_id);
                assert.strictEqual(one.scope.startedAt, w.stream.started_at);
                const stale = fx.state.threadClosures.find((c) => c.kind === 'stale');
                assert.ok(stale && stale.scope && stale.scope.streamId === w.streamId && stale.scope.startedAt === w.stream.started_at,
                    'stale thread closure carries the current stream/start scope');
            } finally { fx.restore(); }
        }
    }

    // ── 20. Reserved and waiting work share one six-item limit; no post-failure reinsert. ──
    {
        for (const [i, outcome] of ['unsent', 'refused', 'unknown'].entries()) {
            const fx = createTickFixture({ streamId: 9533 + i * 10, workerSettings: { lines_per_tick: 3, vision_policy: 'off' } });
            try {
                const w = fx.addWorker();
                for (let k = 0; k < 4; k++) assert.equal(fx.engine._pushIntent(w,
                    { kind: 'streamer', text: `OLD_${k}`, bots: [], at: NOW - 100_000 + k }), true);
                let checked = false;
                fx.state.planHook = async ({ onDispatch, onUnsent, onRefused }) => {
                    if (checked) return null;
                    checked = true;
                    assert.equal(fx.engine._pushIntent(w, { kind: 'highlight', salience: 0.8, text: 'WAITING_HIGHLIGHT', bots: [], at: NOW - 20_000 }), true);
                    assert.equal(fx.engine._pushIntent(w, { kind: 'highlight', salience: 0.8, text: 'EXTRA_BACKGROUND', bots: [], at: NOW - 19_000 }), false);
                    assert.equal(fx.engine._pushIntent(w, { kind: 'mention', text: 'FRESH_MENTION', bots: [], at: NOW - 18_000 }), true);
                    assert.equal(w.intents.length, 6);
                    if (outcome === 'unsent') onUnsent();
                    if (outcome === 'refused') { onDispatch(); onRefused(); }
                    return null;
                };
                w.lastVolatileHash = 'old';
                await fx.engine._tick(w);
                const texts = w.intents.map(i => i.text);
                assert.ok(texts.includes('WAITING_HIGHLIGHT'));
                assert.ok(texts.includes('FRESH_MENTION'));
                assert.equal(w.intents.length, outcome === 'unknown' ? 2 : 6);
                for (let k = 0; k < 4; k++) assert.equal(texts.includes(`OLD_${k}`), outcome !== 'unknown');
                await fx.engine._tick(w);
                assert.equal(fx.state.planCalls.length, 2);
                assert.equal(fx.state.planCalls[1].builtFrom.includes('OLD_0'), outcome !== 'unknown');
                assert.ok(fx.state.planCalls[1].builtFrom.includes('FRESH_MENTION'));
            } finally { fx.restore(); }
        }
        {
            const fx = createTickFixture({ streamId: 9534, workerSettings: { lines_per_tick: 3, vision_policy: 'off' } });
            try {
                const w = fx.addWorker();
                w.lastVolatileHash = 'old';
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, NOW - 20_000)), true);
                fx.state.providerHook = async () => {
                    fx.engine._pushIntent(w, { kind: 'highlight', salience: 0.8, text: 'ARRIVAL_BUDGET_HIGHLIGHT', bots: [], at: NOW - 10_000 });
                    fx.state.budget = { active: false, mode: 'silent', reason: 'over_daily_cap' };
                    return null;
                };
                await fx.engine._tick(w);
                const texts = w.intents.map((i) => i.text);
                assert.ok(texts.includes('ARRIVAL_BUDGET_HIGHLIGHT'), 'budget refusal preserves a highlight admitted while pending');
                assert.ok(!texts.some((t) => /highlight-worthy moment was detected/.test(t)), 'budget refusal drops the presented highlight');
            } finally { fx.restore(); }
        }
    }
    console.log('✓ refusals preserve admitted arrivals while dropping the refused presented ambient work');

    // Periodic Vision never blocks chat; a slow initial context read is inside the addressed deadline.
    {
        const fx = createTickFixture({ streamId: 9590, workerSettings: { vision_policy: 'periodic' } });
        const context = require('../server/ai/context');
        const originalSeen = context.seenBlock, originalTimeout = global.setTimeout;
        try {
            const w = fx.addWorker({ lastPeriodicVisionAt: 0, lastRealInputAt: Date.now() });
            const seeing = defer();
            let timedOut;
            global.setTimeout = (fn, delay, ...args) => {
                if (delay === 12000) { timedOut = fn; return originalTimeout(() => {}, 60000); }
                return originalTimeout(fn, delay, ...args);
            };
            context.seenBlock = () => seeing.promise;
            await fx.engine._maybeVision(w, false);
            assert.equal(typeof timedOut, 'function', 'periodic vision did not await a slow seenBlock');
            timedOut();
            seeing.resolve({ ageMs: null, text: '' });
            await new Promise(setImmediate);
            assert.equal(fx.state.visionCalls.length, 0, 'expired periodic work did not begin capture');

            const active = defer();
            context.seenBlock = async () => ({ ageMs: null, text: '' });
            fx.state.wantFreshFrameImpl = async (_stream, opts) => {
                assert.equal(opts.signal.aborted, false);
                active.resolve(opts);
                await new Promise(resolve => opts.signal.addEventListener('abort', resolve, { once: true }));
                return false;
            };
            const addressed = fx.engine._maybeVision(w, true);
            const opts = await active.promise;
            timedOut();
            await addressed;
            assert.equal(opts.signal.aborted, true, 'the full addressed pipeline receives its deadline signal');
            assert.equal(await opts.guard(), false, 'an expired completion cannot sample or commit');
        } finally {
            context.seenBlock = originalSeen;
            global.setTimeout = originalTimeout;
            fx.restore();
        }
    }

    // A streamer message is owned by one path until its admission outcome is known.
    {
        for (const outcome of ['ok', 'unknown', 'unsent', 'refused']) {
            const fx = createTickFixture();
            const oldFast = fx.director.quickReply;
            const oldHeard = fx.context.heardBlock;
            const w = fx.addWorker();
            try {
                fx.context.heardBlock = async () => ({text:''});
                fx.state.tailFactory = args => ({
                    text: args.intents.map(i => i.text).join(' '), hash:'prompt-' + args.intents.length,
                    observationHash:'fixture-observation', chatMaxId:21, delta:{newChat:0}, threads:[],
                });
                let entered;
                const inside = new Promise(resolve => { entered = resolve; });
                let finish;
                const release = new Promise(resolve => { finish = resolve; });
                fx.director.quickReply = async a => {
                    if (outcome !== 'unsent') a.onDispatch?.();
                    entered(a);
                    await release;
                    if (outcome === 'refused') a.onRefused?.();
                    if (outcome === 'unsent') a.onUnsent?.();
                    return outcome === 'ok' ? {text:'That was a clean jump', usage:{}, cost:0, model:'fixture'} : null;
                };
                const intent = {kind:'streamer', text:'ORIGINAL_QUESTION', at: 1, msgId: 21};
                fx.engine._pushIntent(w, intent);
                const first = fx.engine._fastPath(w, {intent, line:'ORIGINAL_QUESTION', bots:[], replyTo:'fixture', msgId:21});
                const api = await inside;
                const second = fx.engine._fastPath(w, {intent, line:'ORIGINAL_QUESTION', bots:[], replyTo:'fixture', msgId:21});
                try {
                    fx.engine._pushIntent(w, {kind:'mention', text:'OTHER_QUESTION', at:2});
                    await fx.engine._tick(w);
                    assert.match(fx.state.planCalls[0].builtFrom, /OTHER_QUESTION/);
                    assert.doesNotMatch(fx.state.planCalls[0].builtFrom, /ORIGINAL_QUESTION/, 'the director cannot repeat a fast-owned question');
                    assert.ok(fx.state.tailCalls[0].excludeChatIds?.has('21'));
                    assert.ok(api.idempotencyKey, 'fast work has a stable request identity');
                } finally {
                    finish();
                    await Promise.all([first, second]);
                }
                assert.equal(w.scheduler.queue.length, outcome === 'ok' ? 1 : 0);
                await fx.engine._tick(w);
                const retry = outcome === 'unsent' || outcome === 'refused';
                assert.equal(fx.state.planCalls.length, retry ? 2 : 1, outcome);
                if (retry) assert.match(fx.state.planCalls[1].builtFrom, /ORIGINAL_QUESTION/);
            } finally { fx.director.quickReply = oldFast; fx.context.heardBlock = oldHeard; fx.restore(); }
        }
        // Once the director owns a question, a subsequent fast request cannot bill it.
        const fx = createTickFixture();
        const oldFast = fx.director.quickReply;
        try {
            const w = fx.addWorker();
            const intent = {kind:'streamer', text:'DIRECTOR_QUESTION', msgId:22};
            fx.engine._pushIntent(w, intent);
            let attemptedFast = 0;
            fx.director.quickReply = async () => { attemptedFast++; return null; };
            let fresh = 1;
            fx.state.tailFactory = args => ({
                text: args.intents.map(i => i.text).join(' '), hash:'prompt-' + args.intents.length,
                observationHash:'observation-' + fresh, chatMaxId:fresh,
                delta:{newChat:fresh > 1}, threads:[{awaiting:'viewer'}],
            });
            fx.state.planHook = async ({onDispatch}) => {
                onDispatch();
                if (fx.state.planCalls.length === 1) await fx.engine._fastPath(w, {intent, line:'DIRECTOR_QUESTION', bots:[], replyTo:'fixture', msgId:22});
                return null; // lost reply, not known unsent
            };
            await fx.engine._tick(w);
            assert.equal(attemptedFast, 0);
            await fx.engine._tick(w);
            assert.equal(fx.state.planCalls.length, 1, 'unchanged awaiting thread must not repeat ambiguous work');
            fresh++;
            await fx.engine._tick(w);
            assert.equal(fx.state.planCalls.length, 2, 'genuinely new observation remains eligible');
        } finally { fx.director.quickReply = oldFast; fx.restore(); }

        const cap = createTickFixture();
        try {
            const w = cap.addWorker();
            const events = Array.from({length:4}, (_, i) => ({kind:'mention', text:'RESERVED ' + i, at:i}));
            events.forEach(i => cap.engine._pushIntent(w, i));
            const claims = w.intentReservation = new Set(events);
            const moment = cap.moment(w.streamId, Date.now());
            assert.equal(await cap.engine.onHighlightMoment(w.streamId, moment), true);
            assert.equal(cap.engine._pushIntent(w, {kind:'mention', text:'FIRST NEW'}), true);
            assert.equal(cap.engine._pushIntent(w, {kind:'streamer', text:'SECOND NEW'}), false);
            assert.equal(w.intents.length, 6);
            assert.ok(w.intents.some(i => i.kind === 'highlight'));
            assert.ok(events.every(i => w.intents.includes(i)));
            cap.engine._releaseIntents(w, claims);
            assert.equal(await cap.engine.onHighlightMoment(w.streamId, moment), false);
        } finally { cap.restore(); }
    }
    console.log('✓ fast/director one reservation, confirmed vs unknown admission, next observation, and admitted queue capacity');

    // ── Main's low novelty backoff (#1789) on this PR's tick: every pass that clears the stream and budget gates
    //    reads the site switch ai_viewers_novelty_backoff onto the worker; unset or unreadable stays off ──
    {
        const fx = createTickFixture({ streamId: 9790 });
        try {
            const w = fx.addWorker();
            let switchValue = 'true';
            fx.db.getSetting = async (key) => {
                if (key !== 'ai_viewers_novelty_backoff') return null;
                if (switchValue === 'throw') throw new Error('settings read failed');
                return switchValue;
            };
            await fx.engine._tick(w);
            assert.strictEqual(w.noveltyBackoff, true, 'the tick reads the switch on');
            switchValue = null;
            await fx.engine._tick(w);
            assert.strictEqual(w.noveltyBackoff, false, 'unset: off');
            switchValue = 'true';
            await fx.engine._tick(w);
            switchValue = 'throw';
            await fx.engine._tick(w);
            assert.strictEqual(w.noveltyBackoff, false, 'unreadable: off');
        } finally { fx.restore(); }
    }
    console.log('✓ the tick reads the low novelty backoff switch after its stream and budget gates');

    // ── Merge with main's #1568: one highlight moment, main's rules and this bridge's rules together ──
    {
        const highlightCalls = (fx) => fx.state.planCalls.filter(isHighlight);
        // The bridge's intent is main's typed moment, and only while both senses may leave (main's rule).
        for (const senses of [{ hear: false, see: true }, { hear: true, see: false }]) {
            const fx = createTickFixture({ streamId: 9701 });
            try {
                const w = fx.addWorker();
                fx.engine.highlights.forget(w.streamId);
                fx.state.senses = senses;
                fx.state.tailHash = 'unchanged'; w.lastVolatileHash = 'unchanged';   // nothing else is new
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, Date.now() - 5_000)), true);
                await fx.engine._tick(w);
                assert.strictEqual(highlightCalls(fx).length, 0, `no highlight reaches the director with ${JSON.stringify(senses)}`);
                assert.strictEqual(fx.state.planCalls.length, 0, 'an ambient highlight alone wakes no pass then');
                assert.strictEqual(w.intents.length, 0, 'and it is dropped, not kept to be reacted to later');
            } finally { fx.restore(); }
        }
        // An intent Live learned of more than two minutes ago no longer wakes a pass (main's HIGHLIGHT_FRESH_MS).
        {
            const fx = createTickFixture({ streamId: 9702 });
            try {
                const w = fx.addWorker();
                fx.engine.highlights.forget(w.streamId);
                fx.state.tailHash = 'unchanged'; w.lastVolatileHash = 'unchanged';   // nothing else is new
                fx.engine._pushIntent(w, { kind: 'highlight', salience: 0.8, text: 'stale', bots: [], at: Date.now() - 121_000 });
                await fx.engine._tick(w);
                assert.strictEqual(fx.state.planCalls.length, 0, 'a stale highlight wakes no pass');
                assert.strictEqual(w.intents.length, 0);
            } finally { fx.restore(); }
        }
        // Main's auto-clip note (noteHighlight) follows the bridge's quiet-hours and budget rules: no highlight in
        // quiet hours, replies-only or streamer-only spending; it still wakes a pass in normal spending.
        for (const [label, setup] of [
            ['quiet hours', (fx) => { fx.state.quiet = true; }],
            ['replies only', (fx) => { fx.state.budget = { active: true, mode: 'replies_only', reason: null }; }],
            ['economy over the daily cap', (fx) => { fx.state.budget = { active: true, mode: 'economy', reason: 'over_daily_cap' }; }],
        ]) {
            const fx = createTickFixture({ streamId: 9703 });
            try {
                const w = fx.addWorker();
                fx.engine.highlights.forget(w.streamId);
                setup(fx);
                fx.engine.noteHighlight({ id: w.streamId }, { verdict: 'public', score: 0.8 });
                w.lastVolatileHash = 'old';
                await fx.engine._tick(w);
                assert.strictEqual(highlightCalls(fx).length, 0, `${label}: the noted highlight does not reach the director`);
                fx.state.quiet = false;
                fx.state.budget = { active: true, mode: 'normal', reason: null };
                fx.state.planCalls.length = 0;
                await fx.engine._tick(w);
                assert.strictEqual(highlightCalls(fx).length, 1, `${label}: it waits, unused, for a pass that may take it`);
            } finally { fx.restore(); }
        }
        // The same kept moment through both paths wakes the director once: main's note first, then this bridge's
        // delivery after the cut (its detector time is older than the note).
        {
            const fx = createTickFixture({ streamId: 9704 });
            try {
                const w = fx.addWorker();
                fx.engine.highlights.forget(w.streamId);
                const peak = Date.now() - 30_000;
                fx.engine.noteHighlight({ id: w.streamId }, { verdict: 'public', score: 0.8 });
                await fx.engine._tick(w);
                assert.strictEqual(highlightCalls(fx).length, 1, 'the noted highlight wakes one pass');
                assert.strictEqual(await fx.engine.onHighlightMoment(w.streamId, fx.moment(w.streamId, peak)), false, 'the bridge does not wake it again');
                await fx.engine._tick(w);
                assert.strictEqual(highlightCalls(fx).length, 1, 'still one highlight pass');
            } finally { fx.restore(); }
        }
    }
    console.log('✓ merged with main: the bridge intent is main\'s typed highlight moment under both rule sets, once');
    console.log('ai-viewers-highlight-live: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
