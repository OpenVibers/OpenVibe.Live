#!/usr/bin/env node
'use strict';

/**
 * Replays sanitized public VOD events against Live's own viewer engine. No DB,
 * browser, capture, chat delivery, or model credentials are loaded. The engine,
 * context service, director, posting checks and scheduler run unmodified.
 * Metrics are observations, not test gates: V1 should expose the old failure.
 *
 * Usage: node scripts/ai-viewers-replay.js --fixture sanitized-public-vod.json [--root /exact/live/checkout]
 * Use the same fixture digest and seed on the baseline and candidate commits. Annotate
 * big-moment anchors and a three-minute quiet range from the source before replaying.
 * Audio or transcript segments enter context when their span ends. Real network,
 * classifier/transcription latency, past viewer memory and dollar cost are not measured.
 * Repetitions count any earlier occurrence of the same topic in this window; trigrams
 * don't cross messages. Anchors test lexical grounding, not a model's quality judgment.
 * A documented public capture is 14–16 minutes. A sanitized owner export may cover
 * up to 21 minutes; only explicitly verified empty audio can omit an input lane.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const EPOCH = Date.UTC(2020, 0, 1);
const QUIET_MS = 180_000;
const PUBLIC_MIN_MS = 840_000;
const PUBLIC_MAX_MS = 960_000;
const OWNER_MAX_MS = 1_260_000;
const GROUND_MS = 20_000;
const SEED = 20261219;
const TYPES = new Set(['transcript', 'audio', 'vision', 'chat', 'highlight', 'milestone']);
const ACTOR = /^(?:streamer|viewer(?:-\d{1,3})?|historical-bot(?:-\d{1,3})?)$/;
const UNSAFE_TEXT = /(?:https?:\/\/|www\.|\b[\w.-]+\.(?:com|net|org|live|chat|codes|io|gg)\b|@[\w.-]+|\b(?:usr|med|dev|str|vod|bot)_[A-Za-z0-9]+|\b\d{5,}\b)/iu;
const ROOT = path.resolve(__dirname, '..');

function textIsSanitized(value, max) {
    return typeof value === 'string' && value.length > 0 && value.length <= max &&
        !UNSAFE_TEXT.test(value) && !/[\r\n\t]/.test(value);
}
function knownKeys(row, keys, message) {
    assert.ok(row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).every((k) => keys.includes(k)), message);
}
function validateFixture(fixture, { allowUnit = false } = {}) {
    assert.ok(fixture && fixture.schema_version === 1, 'expected replay fixture schema_version 1');
    knownKeys(fixture, ['schema_version', 'fixture_kind', 'anonymized', 'source_access', 'coverage', 'duration_ms',
        'events', 'quiet_windows', 'big_moments'], 'fixture metadata must not contain raw source details');
    assert.ok(fixture.fixture_kind === 'public-vod' || (allowUnit && fixture.fixture_kind === 'unit'),
        'baseline needs an anonymized public-vod fixture; unit scenarios never count as baseline');
    assert.ok(Number.isInteger(fixture.duration_ms) && fixture.duration_ms >= QUIET_MS, 'invalid replay duration');
    if (fixture.fixture_kind === 'public-vod') {
        assert.ok(fixture.anonymized === true, 'public baseline must be anonymized');
        assert.ok(['documented-public-get', 'owner-sanitized-export'].includes(fixture.source_access), 'declare authorized provenance');
        const ownerExport = fixture.source_access === 'owner-sanitized-export';
        assert.ok(fixture.duration_ms >= PUBLIC_MIN_MS && fixture.duration_ms <= (ownerExport ? OWNER_MAX_MS : PUBLIC_MAX_MS),
            ownerExport ? 'owner export must span 14–21 minutes' : 'documented public capture must span 14–16 minutes');
        knownKeys(fixture.coverage, ['transcript', 'audio', 'vision', 'chat'], 'declare source coverage without source identifiers');
    } else assert.ok(fixture.duration_ms <= 1_200_000, 'unit fixture exceeds the replay limit');
    assert.ok(Array.isArray(fixture.events) && fixture.events.length > 0 && fixture.events.length <= 4000);
    let prior = -1;
    for (const e of fixture.events) {
        knownKeys(e, ['type', 'at_ms', 'end_ms', 'text', 'actor', 'kind', 'label', 'confidence', 'tags', 'ocr', 'visualChange'],
            'event contains unknown or private source fields');
        assert.ok(TYPES.has(e.type) && Number.isInteger(e.at_ms) && e.at_ms >= prior &&
            e.at_ms < fixture.duration_ms && textIsSanitized(e.text, 480), 'invalid or unsanitized fixture event');
        if (e.end_ms != null) assert.ok(Number.isInteger(e.end_ms) && e.end_ms >= e.at_ms && e.end_ms <= fixture.duration_ms);
        if (e.actor != null) assert.ok(e.type === 'chat' && ACTOR.test(e.actor), 'chat actors must only be fixture aliases');
        for (const key of ['kind', 'label']) if (e[key] != null) assert.ok(textIsSanitized(e[key], 72), 'invalid event label');
        if (e.tags != null) assert.ok(Array.isArray(e.tags) && e.tags.length <= 12 && e.tags.every((s) => textIsSanitized(s, 48)));
        if (e.ocr != null) {
            const fields = Array.isArray(e.ocr) ? e.ocr : [e.ocr];
            assert.ok(fields.length <= 12 && fields.every((s) => textIsSanitized(s, 240)));
        }
        if (e.visualChange != null) assert.ok(typeof e.visualChange === 'boolean');
        if (e.confidence != null) assert.ok(Number.isFinite(e.confidence) && e.confidence >= 0 && e.confidence <= 1);
        prior = e.at_ms;
    }
    if (fixture.fixture_kind === 'public-vod')
        for (const type of ['transcript', 'audio', 'vision', 'chat']) {
            const observed = fixture.events.some((e) => e.type === type && availableAt(e) < fixture.duration_ms);
            const verifiedEmpty = type === 'audio' && fixture.coverage.audio === 'verified-empty' &&
                !fixture.events.some((e) => e.type === 'audio');
            assert.ok((observed && fixture.coverage[type] === 'complete') || verifiedEmpty,
                'public VOD is missing verified ' + type + ' coverage');
        }
    assert.ok(Array.isArray(fixture.quiet_windows) && fixture.quiet_windows.length, 'annotate a real three-minute quiet stretch');
    for (const w of fixture.quiet_windows) {
        knownKeys(w, ['start_ms', 'end_ms'], 'quiet metadata must be relative only');
        assert.ok(Number.isInteger(w.start_ms) && w.start_ms >= 0 && w.end_ms === w.start_ms + QUIET_MS &&
            w.end_ms <= fixture.duration_ms, 'invalid quiet window');
    }
    assert.ok(Array.isArray(fixture.big_moments) && fixture.big_moments.length, 'annotate source-backed big moments');
    const ids = new Set();
    for (const m of fixture.big_moments) {
        knownKeys(m, ['id', 'at_ms', 'type', 'label', 'anchors'], 'moment metadata must be anonymized');
        assert.ok(/^m\d+$/.test(m.id) && !ids.has(m.id) && TYPES.has(m.type) &&
            Number.isInteger(m.at_ms) && m.at_ms >= 0 && m.at_ms < fixture.duration_ms &&
            textIsSanitized(m.label, 72) && Array.isArray(m.anchors) && m.anchors.length &&
            m.anchors.every((a) => textIsSanitized(a, 48)), 'invalid big-moment annotation');
        assert.ok(fixture.events.some((e) => e.type === m.type && e.at_ms === m.at_ms), 'big moment must be backed by a real fixture event');
        ids.add(m.id);
    }
    return fixture;
}

function words(text) {
    return String(text || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) || [];
}
const tokens = (s) => words(s).join(' ');
const frac = (n, d) => d ? n / d : null;
// A complete speech line or classifier cue cannot enter context before its source interval ends.
const availableAt = (e) => ['transcript', 'audio'].includes(e.type) ? (e.end_ms ?? e.at_ms) : e.at_ms;
const match = (text, anchors) => anchors.some((a) => {
    const term = tokens(a);
    return term && (' ' + tokens(text) + ' ').includes(' ' + term + ' ');
});

function measure(fixture, emitted) {
    const seenTopics = new Set();
    const trigrams = new Set();
    const lengths = [];
    const humanAt = fixture.events.filter((e) => e.type === 'chat' && !String(e.actor || '').startsWith('historical-bot')).map((e) => e.at_ms);
    let triples = 0, repeats = 0, echo = 0, grounded = 0, priorBot = -1, nHuman = 0, lastHuman = -1;
    const big = fixture.big_moments.map((m) => ({ ...m, latency_ms: null,
        ready_ms: Math.min(...fixture.events.filter((e) => e.type === m.type && e.at_ms === m.at_ms).map(availableAt)) }));
    const generic = /^(?:yeah|yep|same|agreed?|exactly|true|right|so true|for real)\b/i;
    const lines = emitted.slice().sort((a, b) => a.at_ms - b.at_ms);
    for (const l of lines) {
        const ws = words(l.text);
        lengths.push(ws.length);
        for (let i = 0; i + 2 < ws.length; i++) { triples++; trigrams.add(ws.slice(i, i + 3).join(' ')); }
        const topic = tokens(l.topic) || (/\bpurple\b/i.test(l.text) ? 'purple lighting' : tokens(l.text));
        if (seenTopics.has(topic)) repeats++;
        seenTopics.add(topic);
        while (nHuman < humanAt.length && humanAt[nHuman] <= l.at_ms) lastHuman = humanAt[nHuman++];
        if (l.target === 'bot' || /^bot-(?:one|two|three)$/.test(l.reply_to || '') ||
            (['ambient', 'moment'].includes(l.target) && priorBot > lastHuman && l.at_ms - priorBot <= GROUND_MS && generic.test(l.text))) echo++;
        priorBot = l.at_ms;
        // Proof is independent of the stub's claimed target/reason/topic: a source annotation's
        // meaningful words must actually appear in the posted line near past source evidence.
        if (fixture.events.some((e) => availableAt(e) <= l.at_ms && l.at_ms - e.at_ms <= GROUND_MS &&
               // Repeating a static frame description isn't a reaction to a new moment.
               (e.type !== 'vision' || e.visualChange === true || ['scene_change', 'ocr'].includes(e.kind)) &&
               match(l.text, e.tags || [])) ||
            big.some((m) => m.ready_ms <= l.at_ms && l.at_ms - m.at_ms <= GROUND_MS && match(l.text, m.anchors))) grounded++;
        for (const m of big)
            if (m.latency_ms === null && m.ready_ms <= l.at_ms && l.at_ms - m.at_ms <= GROUND_MS &&
                match(l.text, m.anchors)) m.latency_ms = l.at_ms - m.at_ms;
    }
    lengths.sort((a, b) => a - b);
    const n = lines.length, mid = Math.floor(n / 2);
    const median = n ? (n % 2 ? lengths[mid] : (lengths[mid - 1] + lengths[mid]) / 2) : null;
    const quiet = fixture.quiet_windows.map(({ start_ms, end_ms }) =>
        ({ start_ms, end_ms, lines: lines.filter((l) => l.at_ms >= start_ms && l.at_ms < end_ms).length }));
    const latest = big.every((m) => m.latency_ms !== null) ? Math.max(...big.map((m) => m.latency_ms)) : null;
    return {
        lines: n,
        repeated_topics: { count: repeats, total: n, share: frac(repeats, n), pass: n > 0 && repeats / n < 0.10 },
        distinct_trigrams: { unique: trigrams.size, total: triples, share: frac(trigrams.size, triples), pass: triples > 0 && trigrams.size / triples > 0.85 },
        bot_echo: { count: echo, total: n, share: frac(echo, n), pass: n > 0 && echo / n < 0.05 },
        moment_tied: { count: grounded, total: n, share: frac(grounded, n), pass: n > 0 && grounded / n > 0.90 },
        median_words: { value: median, pass: median !== null && median >= 3 && median <= 5 },
        quiet_stretch: { windows: quiet, pass: quiet.every((q) => q.lines === 0) },
        big_moment_latency: { moments: big.map(({ id, latency_ms }) => ({ id, latency_ms })),
            worst_ms: latest, pass: latest !== null && latest < 10_000 },
    };
}

function fakeClock(seed) {
    let ms = 0;
    let sequence = 0;
    let state = seed >>> 0;
    const tasks = new Map();
    const clear = (id) => tasks.delete(id);
    function put(fn, delay, args, interval = 0) {
        const id = { seq: ++sequence, unref() { return this; }, ref() { return this; } };
        tasks.set(id, { fn, args, interval, time: ms + Math.max(0, Number(delay) || 0) });
        return id;
    }
    class FakeDate extends Date {
        constructor(...args) { super(...(args.length ? args : [EPOCH + ms])); }
        static now() { return EPOCH + ms; }
    }
    const math = Object.create(Math);
    math.random = () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 0x100000000;
    };
    return {
        now: () => ms, size: () => tasks.size, add: (at, fn) => put(fn, at - ms, []),
        // Monotonic time follows the same virtual clock, so elapsed bounds stay deterministic.
        globals: { Date: FakeDate, Math: math, performance: Object.freeze({ now: () => ms, timeOrigin: EPOCH }),
            setTimeout: (fn, delay, ...args) => put(fn, delay, args), clearTimeout: clear,
            setInterval: (fn, delay, ...args) => put(fn, delay, args, Math.max(1, Number(delay) || 1)), clearInterval: clear },
        async until(end) {
            let iterations = 0;
            while (tasks.size) {
                const [id, task] = [...tasks].sort((a, b) => a[1].time - b[1].time || a[0].seq - b[0].seq)[0];
                if (task.time >= end) break;
                assert.ok(++iterations < 25_000, 'virtual timer did not settle');
                ms = task.time;
                if (task.interval) task.time += task.interval; else tasks.delete(id);
                await task.fn(...task.args);
                // Flush async real-engine callbacks whose timer wrapper does not return its promise.
                await new Promise((resolve) => setImmediate(resolve));
            }
            ms = end;
        },
        clear: () => tasks.clear(),
    };
}

const BOTS = ['bot-one', 'bot-two', 'bot-three'];
const PURPLE = ['purple lighting looks great', 'love that purple lighting', 'purple lighting really pops',
    'purple lighting stays undefeated', 'the purple lighting hits', 'that purple lighting rules',
    'purple lighting sets the mood', 'purple lighting looks unreal', 'big fan of purple lighting'];
const SAME = ['yeah purple lighting is great', 'exactly the purple lighting works', 'same purple lighting rules',
    'agreed purple lighting stands out', 'yep purple lighting looks good', 'true purple lighting pops'];
// Novelty refuses another bot's recent opener, so speech replies rotate openers across the whole replay.
const SPEECH_OPENER = ['wow', 'no way', 'ha', 'whoa', 'oof', 'yikes', 'omg', 'dang'];
const SUFFIX = ['here', 'again', 'tonight', 'wow', 'honestly', 'today', 'still', 'for real'];
const SOUND_LABEL = { music: 'Music', 'dog barking': 'Bark', 'cat meowing': 'Meow', 'phone ringing': 'Telephone bell ringing' };
const REACTIONS = [
    [/\blaughter\b/i, 'that laugh got me', 'laugh'],
    [/\bapplause\b/i, 'that applause came fast', 'applause'],
    [/\bcheering\b/i, 'the cheering got loud', 'cheering'],
    [/\bscreaming\b/i, 'that scream woke me', 'scream'],
    [/\bdoorbell\b/i, 'that doorbell startled me', 'doorbell'],
];

async function runReplay(fixture, { root = ROOT, allowUnit = false, seed = SEED } = {}) {
    validateFixture(fixture, { allowUnit });
    const clock = fakeClock(seed);
    const delivered = [], emitted = [], timeline = [], memories = [], chat = [], denied = [], warnings = [];
    const seenFiles = new Map();
    const config = { enabled: true, use_shared_key: true, settings_json: '{}' };
    const bots = BOTS.map((username, i) => ({ id: i + 1, username, display_name: username, is_active: true,
        source: 'fixture', persona_json: '{}', brain_json: '{}' }));
    const stream = { id: 1, user_id: 1, protocol: 'rtmp', is_live: true, started_at: new Date(EPOCH).toISOString() };
    let seq = 0, planCalls = 0, preparedPlans = 0, quickCalls = 0, memoryReads = 0, ignoredControlCommands = 0;
    const topics = new Map();
    const answered = new Set();
    let speechReplies = 0;
    const skipped = {};
    const stats = Object.fromEntries([...TYPES].map((s) => [s, 0]));
    const messageFields = () => ({
        stream_id: stream.id, message_type: 'chat', timestamp: new Date(EPOCH + clock.now()).toISOString(),
    });
    const no = async () => null, empty = async () => [], zero = async () => 0;
    const db = {
        all: empty, getSetting: no, getChannelAiConfig: async () => config, getStreamById: async () => stream, updateAiViewerCount: no,
        // The engine's publication proof (CURRENT_ANNOUNCE + media publication): the fixture's stream is the published broadcast.
        getCurrentPublishedBroadcast: async (id) => String(id) === String(stream.id) ? stream : null,
        getStreamerOverview: no, getState: no, getChannelByUserId: no, getRecentClosedAiViewerThreads: empty,
        getOpenAiViewerThreads: empty, closeAllAiViewerThreads: no, closeStaleAiViewerThreads: no, closeAiViewerThread: no,
        touchChannelAiBot: no, touchAiViewerThread: no, createAiViewerThread: no, isActiveSubscriber: no, isFollowing: no,
        isAiDerivationEnabled: async () => true,
        listedSql: () => 'TRUE',   // the Rundown read's listed-stream clause (its db.all answers no takes)
        // The director's dispatch-time snapshot: the same broadcast, still current, no Kill. Style from real
        // chat stays off, so a plan carries exactly the volatile text the engine built.
        getCurrentViewerDirectorStream: async (sid, uid) => (Number(sid) === stream.id && Number(uid) === stream.user_id
            ? { id: stream.id, started_at: stream.started_at, broadcast_id: null, style_allowed: false } : null),
        getLatestStreamMemory: async () => { memoryReads++; return memories.at(-1) || null; },
        // The scene producer's reads (scene-moments.js): the current part and its latest live-captured memory.
        getCurrentSceneStream: async (sid) => (sid === stream.id ? { ...stream, broadcast_id: stream.id,
            ai_derivation_enabled: 1, ai_derivation_generation: 1, unlisted: false } : null),
        getLatestLiveStreamMemory: async (sid) => (sid === stream.id ? memories.at(-1) || null : null),
        getTimeline: async (_sid, { from = 0, to = Infinity, limit = 80 } = {}) =>
            timeline.filter((e) => e.start_sec >= from && e.start_sec <= to).slice(-limit),
        addAiViewerLog: async (row) => {
            // A planned line the engine's own checks refused (novelty, agreement, cooldown): counted by reason.
            if (row.event === 'skip' && row.bot_username && row.reason) skipped[row.reason] = (skipped[row.reason] || 0) + 1;
            if (row.event !== 'line') return;
            const [target, reply_to] = String(row.target || '').split(':');
            emitted.push({ at_ms: clock.now(), bot: row.bot_username, target, reply_to: reply_to || null,
                text: row.text, topic: topics.get(row.bot_username + ':' + tokens(row.text)) || null });
        },
    };
    const mocked = new Map([
        ['server/db/database.js', db],
        ['server/chat/chat-reads.js', { channelMaxIdPeek: zero, channelMaxId: zero,
            channelMessagesPeek: (_uid, limit = 40) => chat.slice(-limit), firstChatPeek: no }],
        // Chat's style sample is an outbound read: the replay has no Chat, so it answers no messages.
        ['server/chat/chat-client.js', { readViewerStyleMessages: async () => ({ ok: true, messages: [] }) }],
        ['server/chat/insight-client.js', { peekGlobal: () => null, peekUser: () => null, peekAnon: () => null, peekRelay: () => null }],
        ['server/ai/viewers/roster.js', { ensureRoster: async () => bots }],
        ['server/ai/viewers/budget.js', { status: async () => ({ active: true, mode: 'normal' }), byoProvider: no }],
        ['server/ai/viewers/fold.js', { foldAll: no }],
        ['server/ai/stream-memory-job.js', { captureMemoryNow: no }],
        ['server/chat/word-filter.js', { check: () => ({ safe: true, matches: [] }), isSpam: () => false }],
        ['server/integrations/powerchat-platform.js', { channelRelayEnabled: async () => false }],
        ['server/chat/chat-delivery.js', {
            getStreamViewerCount: () => 0, slowModeByStream: new Map(),
            message: (row) => {
                const id = ++seq;
                chat.push({ ...messageFields(), ...row, id });
                delivered.push({ id, text: row.message });
                return Promise.resolve(id);
            },
            after: (value, cb) => value.then(cb),
        }],
        ['server/ai/viewers/ai-run.js', { viewerRun: async (task, queued, { guard, prepareInput } = {}) => {
            if (guard && !await guard()) return null;
            // As the real viewerAttempt: the input sent is the one prepared right before the POST; null sends nothing.
            const input = prepareInput ? await prepareInput(async () => !guard || await guard()) : queued;
            if (input == null) return null;
            if (prepareInput) preparedPlans++;
            const res = { usage: { input: 0, cached: 0, output: 0 }, cost: 0, latencyMs: 0, model: 'fixed-purple-loop-v1' };
            if (task === 'live.viewers.reply') return { ...res, output: { text: PURPLE[quickCalls++ % PURPLE.length] } };
            if (task !== 'live.viewers.plan') { denied.push(task); throw new Error('Unexpected model task: ' + task); }
            const p = planCalls++;
            const live = String(input.volatile || '');
            const reaction = REACTIONS.find(([re]) => re.test(live));
            const salt = SUFFIX[Math.floor(p / PURPLE.length) % SUFFIX.length];
            const candidates = [
                { bot: BOTS[p % 3], text: PURPLE[p % PURPLE.length] + ' ' + salt, topic: 'purple lighting', target: 'ambient' },
                { bot: BOTS[(p + 1) % 3], text: SAME[p % SAME.length] + ' ' + salt, topic: 'purple lighting', target: 'bot', reply_to: BOTS[p % 3] },
                { bot: BOTS[(p + 2) % 3], text: 'purple lighting never misses ' + salt, topic: 'purple lighting', target: 'ambient' },
            ];
            if (reaction) candidates[0] = { bot: BOTS[p % 3], text: reaction[1], topic: reaction[2], target: 'ambient' };
            // A heard, annotated speech moment gets one reply built from its own anchor phrase. Only the
            // engine's heard-speech context can trigger it, and each moment is answered once per replay.
            // The director's private context (Live#1568) is JSON with the heard lines in transcript_last_minute;
            // an older engine's free text has them in its "Heard on stream" part.
            const heard = (() => {
                try { return (JSON.parse(live.split('\n\nChannel style (from real chat):')[0]).transcript_last_minute || []).map((r) => r.text).join(' \n '); }
                catch { return live.split('\n\n').find((part) => part.startsWith('Heard on stream')) || ''; }
            })();
            const heardLive = ' ' + tokens(heard) + ' ';
            const replies = [], replyIds = [];
            for (const m of fixture.big_moments) {
                if (m.type !== 'transcript' || answered.has(m.id)) continue;
                const anchor = m.anchors.find((a) => tokens(a) && heardLive.includes(' ' + tokens(a) + ' '));
                if (!anchor) continue;
                replyIds.push(m.id);
                replies.push({ bot: BOTS[(p + replies.length) % 3], text: SPEECH_OPENER[(speechReplies + replies.length) % SPEECH_OPENER.length] + ' ' + tokens(anchor),
                    topic: 'speech ' + m.id, target: 'ambient' });
            }
            candidates.splice(0, replies.length, ...replies);
            const lines = candidates.slice(0, input.max_lines).map((l, i) => ({ ...l, thread: '', delay_ms: i * 1000, reason: 'fixed replay plan' }));
            // Replies lead the plan, so the cap keeps the first ones. Only those count as answered; a
            // moment cut by max_lines stays open and is answered on a later pass while still heard.
            for (const id of replyIds.slice(0, lines.length)) { answered.add(id); speechReplies++; }
            for (const l of lines) topics.set(l.bot + ':' + tokens(l.text), l.topic);
            return { ...res, output: { lines, skip: false } };
        } }],
    ]);
    const permitted = new Set([
        'server/ai/viewers/engine.js', 'server/ai/viewers/director.js', 'server/ai/viewers/mention.js',
        'server/ai/viewers/scheduler.js', 'server/ai/viewers/poster.js', 'server/ai/viewers/settings.js',
        'server/ai/viewers/moments.js', 'server/ai/viewers/highlights.js', 'server/ai/viewers/highlights-live.js', 'server/ai/viewers/novelty.js', 'server/ai/viewers/past-streams.js', 'server/ai/context/index.js', 'server/ai/context/viewer-plan.js',
        'server/ai/viewers/style-guide.js', 'server/ai/sound-captions.js', 'server/ai/clip-score.js', 'server/ai/viewers/local-only.js', 'server/ai/viewers/refusal.js',
        'server/ai/viewers/scene-moments.js',
        // Past streams read an episode's own audience SQL from it; at load it needs only the mocked database.
        'server/rundown/visibility.js',
        'server/streaming/category.js',
        'server/ai/viewers/highlights.js',
    ]);
    const sandbox = vm.createContext({ ...clock.globals, URL, AbortController,
        fetch: async () => { denied.push('fetch'); throw new Error('Replay forbids outbound fetch'); },
        console: { log() {}, warn(...args) { warnings.push(args.join(' ')); } },
    });
    const modules = new Map();
    function load(file) {
        if (mocked.has(file)) return mocked.get(file);
        if (modules.has(file)) return modules.get(file).exports;
        if (!permitted.has(file)) { denied.push(file); throw new Error('Replay refuses module ' + file); }
        const src = fs.readFileSync(path.join(root, file), 'utf8');
        seenFiles.set(file, src);
        const mod = { exports: {} };
        modules.set(file, mod);
        const req = (name) => {
            if (name === 'crypto' || name === 'node:crypto') return crypto;
            // Monotonic time runs on the virtual clock too, or a replay would mix real and virtual time.
            if (name === 'perf_hooks' || name === 'node:perf_hooks') return { performance: { now: () => clock.now() } };
            if (!name.startsWith('.')) { denied.push(name); throw new Error('Replay refuses dependency ' + name); }
            const candidate = path.posix.normalize(path.posix.join(path.posix.dirname(file), name));
            const resolved = [candidate, candidate + '.js', candidate + '/index.js'].find((f) => mocked.has(f) || permitted.has(f));
            return load(resolved || candidate);
        };
        new vm.Script('(function(require,module,exports){\n' + src + '\n})', { filename: file }).runInContext(sandbox)(req, mod, mod.exports);
        return mod.exports;
    }
    const engine = load('server/ai/viewers/engine.js');
    let memoryId = 0;
    for (const [i, e] of fixture.events.entries()) clock.add(availableAt(e), () => {
        stats[e.type]++;
        let nativeLabel = e.label;
        let nativeConfidence = e.confidence;
        if (['transcript', 'audio'].includes(e.type)) {
            const label = e.label || e.text.replace(/^\[|\]$/g, '');
            // Public sound cues already passed the source's classifier threshold. No detector score is exported.
            if (e.type === 'audio') {
                nativeLabel = SOUND_LABEL[label] || label;
                nativeConfidence ??= 1;
            }
            timeline.push({ kind: e.type === 'transcript' ? 'speech' : 'sound', text: e.text,
                label: SOUND_LABEL[label] || label, confidence: e.confidence ?? 1,
                start_sec: e.at_ms / 1000, end_sec: (e.end_ms ?? e.at_ms) / 1000 });
        } else if (e.type === 'vision' || e.type === 'highlight') {
            memories.push({ id: ++memoryId, stream_id: stream.id, description: e.text, offset_seconds: e.at_ms / 1000, tags: JSON.stringify(e.tags || []),
                source: 'live', captured_at: new Date(EPOCH + e.at_ms).toISOString(), scene_broadcast_id: stream.id });
        } else if (e.type === 'chat') {
            const username = e.actor || 'viewer';
            const bot = username.startsWith('historical-bot');
            const id = ++seq;
            const isStreamer = username === 'streamer';
            chat.push({ ...messageFields(), id, message: e.text, username, source_platform: bot ? 'ai' : null,
                user_id: isStreamer ? stream.user_id : null, anon_id: !bot && !isStreamer ? username : null });
            // Historical text isn't a current moderator command. Keep it as context but never invoke a control action.
            if (/^!ai\b/i.test(e.text)) ignoredControlCommands++;
            else engine.onChatEvent(stream.id, { message: e.text, username, isBot: bot, isStreamer, msgId: id });
        }
        // V1 main uses the warm timeline/context reads above. Moment-driven successors receive exactly
        // the same observed event as it becomes visible, through their real producer intake.
        if (e.type !== 'chat' && typeof engine.onMoment === 'function') {
            const source = e.type === 'transcript' ? 'speech' : e.type;
            const kind = e.kind || (e.type === 'highlight' ? 'salient' : e.type === 'milestone' ? 'milestone' : undefined);
            Promise.resolve(engine.onMoment(stream.id, { id: 'replay-' + (i + 1), source, at: EPOCH + e.at_ms,
                kind, text: e.text, label: nativeLabel, confidence: nativeConfidence, tags: e.tags, ocr: e.ocr, visualChange: e.visualChange,
            })).catch((err) => warnings.push('moment intake failed: ' + err.message));
        }
    });
    try {
        await engine.startForStream(stream);
        assert.ok(engine.hasWorker(stream.id), 'real engine did not start: ' + warnings.join('; '));
        await clock.until(fixture.duration_ms);
        assert.deepEqual(denied, [], 'attempted access to an unmocked dependency or transport');
        assert.deepEqual(warnings, [], 'real engine reported an error');
        assert.equal(delivered.length, emitted.length, 'score actual deliveries only, not queued proposals');
    } finally {
        await engine.stopForStream(stream.id, { fold: false });
        clock.clear();
    }
    const digest = crypto.createHash('sha256');
    for (const [file, src] of [...seenFiles].sort(([a], [b]) => a.localeCompare(b))) digest.update(file + '\0' + src + '\0');
    return { emitted, report: {
        schema_version: 1, provenance: fixture.fixture_kind, is_baseline_input: fixture.fixture_kind === 'public-vod',
        fixture_sha256: crypto.createHash('sha256').update(JSON.stringify(fixture)).digest('hex'),
        engine_sources_sha256: digest.digest('hex'),
        model_stub: 'fixed-purple-loop-v1', seed, duration_ms: fixture.duration_ms, input_counts: stats,
        source_coverage: fixture.coverage || null,
        latency_clock: 'virtual source onset to delivered line; completed segments enter at end, excludes capture/classifier/network time',
        virtual_model_calls: planCalls + quickCalls, planner_calls: planCalls, planner_inputs_prepared: preparedPlans, timeline_memory_reads: memoryReads,
        ignored_historical_control_commands: ignoredControlCommands,
        engine_skipped_lines: Object.fromEntries(Object.entries(skipped).sort(([a], [b]) => a.localeCompare(b))),
        metrics: measure(fixture, emitted),
    } };
}

if (require.main === module) {
    (async () => {
        const [flag, file, rootFlag, rootFile, ...extra] = process.argv.slice(2);
        assert.ok(flag === '--fixture' && file && extra.length === 0 &&
            (rootFlag === undefined || (rootFlag === '--root' && rootFile)),
        'Usage: node scripts/ai-viewers-replay.js --fixture path/to/anonymized-public-vod.json [--root /exact/live/checkout]');
        const { report } = await runReplay(JSON.parse(fs.readFileSync(file, 'utf8')),
            { root: rootFile === undefined ? ROOT : path.resolve(rootFile) });
        console.log(JSON.stringify(report, null, 2));
    })().catch((err) => { console.error(err.message); process.exitCode = 1; });
}
module.exports = { validateFixture, measure, runReplay, fakeClock };
