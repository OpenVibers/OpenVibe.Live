'use strict';
// Live highlight bridge + engine wake method + auto-clip wiring (follow-up to Live#1653):
// a kept auto-clip score reaches a running AI viewers worker only through the live-source,
// timestamp, privacy and budget gates, with no provider call and no raw content.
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
        const dup = freshWire({ now: () => NOW });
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
        const origWorkers = engine.workers;
        const origPaused = engine._pausedFor;
        const origKill = engine._killActive;
        const origSchedule = engine._scheduleTick;
        engine.workers = new Map([[501, w]]);
        engine._pausedFor = async () => false;
        engine._killActive = async () => false;
        engine._scheduleTick = () => {};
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
            assert.deepStrictEqual(Object.keys(intent).sort(), ['at', 'bots', 'kind', 'text']);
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
                tail = await context.volatileTail({
                    userId: 601,
                    stream: { id: 501, started_at: new Date().toISOString() },
                    settings: { hear_enabled: false, hear_window_sec: 90, max_open_threads: 3, bot_to_bot_ratio: 0.3 },
                    sinceChatId: 0, botNames: new Set(), intents: [intent], mode: 'normal', linesAllowed: 3,
                });
            } finally {
                contextChat.channelMessagesPeek = origPeekChat;
                insightClient.peekGlobal = origMood;
                contextDb.getLatestStreamMemory = origMem;
                contextDb.getOpenAiViewerThreads = origThreads;
            }
            assert.ok(tail.text.includes(intent.text), 'generic intent reaches the volatile context');
            for (const canary of CANARIES) assert.ok(!tail.text.includes(canary), `context must not leak ${canary}`);
        } finally {
            engine.workers = origWorkers;
            engine._pausedFor = origPaused;
            engine._killActive = origKill;
            engine._scheduleTick = origSchedule;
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

        const origWorkers = engine.workers;
        const origKill = engine._killActive;
        const origPaused = engine._pausedFor;
        const origSchedule = engine._scheduleTick;
        const origControl = engine.channelControl;
        const scheduled = [];
        let killed = false;
        let persistedPaused = false;
        engine.workers = new Map();
        engine.channelControl = new Map();
        engine._killActive = async () => killed;
        engine._pausedFor = async (worker) => persistedPaused || !!(worker && worker.paused);
        engine._scheduleTick = (worker, delayMs) => scheduled.push({ streamId: worker.streamId, delayMs });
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

    console.log('ai-viewers-highlight-live: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
