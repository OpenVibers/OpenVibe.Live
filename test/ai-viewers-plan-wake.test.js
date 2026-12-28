'use strict';
// AI viewers director (Live #1568 review): what the engine hands the scoped planner, in live ticks and in the owner's
// Preview, and what it does with a bot-to-bot line afterwards. All data is invented; the database, Chat and the AI
// transport are stand-ins, nothing is posted and no model is called.
//   - a bot's reply to the bot it is talking with continues their open thread on this stream (matched locally,
//     since the director never sees or names thread ids), and posting it advances the turn to the other bot;
//   - the owner's Preview still dry-runs while posting is paused, and refuses only when every bot is muted;
//   - live ticks and Preview give the director the moment that woke the pass (a fresh highlight's salience
//     first) and the room's worn-out topics.
const assert = require('node:assert/strict');

const calls = [];
const threads = { created: [], touched: [], open: [] };
let stream;
function standIn(path, exports) { require.cache[require.resolve(path)] = { id: path, loaded: true, exports }; }
const dbFns = {
    getSetting: async () => null,
    getStreamById: async () => stream,
    getTimeline: async () => [],
    getLatestStreamMemory: async () => null,
    // A thread row always has its creation time (the table's default): only rows of the current session are continued.
    getOpenAiViewerThreads: async () => threads.open.map((t) => ({ created_at: new Date().toISOString(), ...t })),
    createAiViewerThread: async (row) => { const t = { id: 900 + threads.created.length, ...row, participants_json: JSON.stringify(row.participants) }; threads.created.push(row); return t; },
    touchAiViewerThread: async (id, patch) => { threads.touched.push({ id, ...patch }); },
    closeAiViewerThread: async () => {},
    closeStaleAiViewerThreads: async () => 0,
    addAiViewerLog: async () => {},
    updateAiViewerCount: async () => {},
    all: async () => [],
    get: async () => null,
    run: async () => ({ changes: 0 }),
};
standIn('../server/db/database', new Proxy(dbFns, { get: (o, k) => (k in o ? o[k] : async () => null) }));
standIn('../server/chat/chat-reads', { channelMessagesPeek: () => [], channelMaxIdPeek: () => 0, channelMaxId: async () => 0 });
let runFails = false;   // the run's answer: AI unreachable / refused (null), else a quiet plan
// Set: the run dispatches as the real one does (prepareInput with this fence; null = withdrawn, nothing sent), after
// beforeDispatch (what changes between selection and the send).
let dispatchFence = null;
let beforeDispatch = null;
standIn('../server/ai/viewers/ai-run', { viewerRun: async (workflow, input, opts = {}) => {
    calls.push({ workflow, input, volatile: JSON.parse(input.volatile), carries: opts.carries, prepareInput: opts.prepareInput });
    if (dispatchFence && opts.prepareInput) {
        if (beforeDispatch) await beforeDispatch();
        const sent = await opts.prepareInput(dispatchFence);
        calls[calls.length - 1].sent = sent;
        if (sent == null) return null;
    }
    if (runFails) return null;
    return { output: { skip: true, lines: [] }, usage: { input: 0, output: 0, cached: 0 }, cost: 0, model: 'fixture' };
} });

const engine = require('../server/ai/viewers/engine');
const settingsMod = require('../server/ai/viewers/settings');
const budget = require('../server/ai/viewers/budget');
const poster = require('../server/ai/viewers/poster');
const { createNovelty } = require('../server/ai/viewers/novelty');

const settings = Object.fromEntries(Object.entries(settingsMod.SCHEMA).map(([k, v]) => [k, v.def]));
Object.assign(settings, { vision_policy: 'off', hear_enabled: false, bot_to_bot_ratio: 0.8, runtime: {} });
settingsMod.getSettings = async () => settings;
budget.status = async () => ({ mode: 'normal', active: true });
poster.log = async () => {};
poster.post = async () => 5000;
engine._aiGuard = () => async () => true;
// The broadcast here counts as live, public and consented: the publication recheck of the tick and of _post (the
// highlight PR, Live#1659) has its own tests (ai-viewers-highlight-live). Its first step, the admission guard, stays.
engine._checkTick = async (w) => (await engine._aiGuard(w)() ? { ok: true, fresh: w.stream } : { ok: false, kind: 'guard' });

const bots = [
    { id: 100, username: 'byte', persona_json: '{"character":{"blurb":"little compiler"}}' },
    { id: 200, username: 'glow', persona_json: '{"character":{"blurb":"likes colours"}}' },
    { id: 300, username: 'zed', persona_json: '{"character":{"blurb":"quiet"}}' },
];
stream = { id: 11, user_id: 7, is_live: 1, started_at: new Date(Date.now() - 600000).toISOString() };
const novelty = createNovelty();
const w = {
    streamId: 11, userId: 7, stream, settings, cfg: { use_shared_key: true }, bots, intents: [], recentLines: [],
    stats: { ticks: 0, cost: 0, skips: 0, lines: 0 }, botLines: new Map(), lastChatId: 0, lastTickAt: 0, lastSkipLogAt: 0, lastRealInputAt: 0,
    scheduler: { enqueue: (lines) => lines, botShare: () => 0, pending: () => 0, clear: () => {}, linesLastMinute: () => 0, novelty },
};
engine.workers.set(11, w);
const line = (bot, replyTo, text, extra = {}) => ({ bot, target: 'bot', reply_to: replyTo, text, delay_ms: 0, reason: 'r', ...extra });
const lastVolatile = () => calls[calls.length - 1].volatile;

(async () => {
    try {
        // ── A reply continues the open thread between the same two bots on this stream ──
        threads.open = [
            { id: 71, stream_id: 12, kind: 'bot_bot', participants_json: '["glow","byte"]', awaiting: 'byte' },   // another stream
            { id: 72, stream_id: 11, kind: 'bot_bot', participants_json: '["glow","zed"]', awaiting: 'zed' },     // other pair
            { id: 70, stream_id: 11, kind: 'bot_bot', participants_json: '["glow","byte"]', awaiting: 'byte' },
        ];
        let accepted = await engine._acceptPlan(w, { skip: false, lines: [line('byte', 'glow', 'tabs over spaces forever')] }, bots, []);
        assert.equal(accepted, 1);
        const queued = [];
        w.scheduler.enqueue = (lines) => { queued.push(...lines); return lines; };
        await engine._acceptPlan(w, { skip: false, lines: [line('byte', 'glow', 'semicolons are a lifestyle choice')] }, bots, []);
        assert.equal(queued[0].threadId, 70, "byte's reply to glow continues their open thread #70 on this stream");
        assert.equal(threads.created.length, 0, 'no second thread is opened for the same pair');
        await engine._post(w, queued[0]);
        assert.deepEqual(threads.touched.map((t) => [t.id, t.by, t.awaiting]), [[70, 'byte', 'glow']], 'posting advances the turn to glow');

        queued.length = 0;
        await engine._acceptPlan(w, { skip: false, lines: [line('byte', 'glow', 'okay but hear me out on tabs', { thread: 'new', topic: 'tabs' })] }, bots, []);
        assert.equal(queued[0].threadId, 70, 'even a "new" request continues the open thread of the same pair');
        assert.equal(threads.created.length, 0);

        queued.length = 0;
        threads.open = [{ id: 71, stream_id: 12, kind: 'bot_bot', participants_json: '["zed","byte"]', awaiting: 'byte' }];
        await engine._acceptPlan(w, { skip: false, lines: [line('byte', 'zed', 'zed what is your editor')] }, bots, []);
        assert.equal(queued[0].threadId, null, "a thread on another stream is not this stream's conversation");
        queued.length = 0;
        await engine._acceptPlan(w, { skip: false, lines: [line('byte', 'zed', 'zed settle this for us', { thread: 'new', topic: 'editors' })] }, bots, []);
        assert.equal(queued[0].threadId, 900, 'with nothing to continue, a "new" request opens one');
        assert.deepEqual(threads.created[0].participants, ['byte', 'zed']);
        w.scheduler.enqueue = (lines) => lines;

        // ── Banned topics: the bots' own worn-out words ──
        novelty.note('that compiler error again', 'byte');
        novelty.note('the compiler wins today', 'glow');
        assert.deepEqual([...novelty.bannedTopics()], ['compiler']);

        // ── Preview while paused: a dry run still plans with the unmuted bots ──
        w.paused = true;
        settings.runtime = { paused: true, muted: ['zed'] };
        let prev = await engine.preview(7);
        assert.equal(prev.error, undefined, 'Preview runs while posting is paused');
        assert.equal(calls.length, 1);
        assert.match(calls[0].input.stable, /"bot":"byte"/);
        assert.doesNotMatch(calls[0].input.stable, /"bot":"zed"/, 'a muted bot is not planned with');
        assert.deepEqual(lastVolatile().moment, { source: 'manual', kind: 'nudge', salience: null }, "the owner's Preview is a deliberate nudge");
        assert.deepEqual(lastVolatile().banned_topics, ['compiler']);
        settings.runtime = { paused: true, muted: ['byte', 'glow', 'zed'] };
        prev = await engine.preview(7);
        assert.equal(prev.error, 'No AI viewers are available to preview.', 'only an all-muted roster has nothing to preview');
        assert.equal(calls.length, 1);
        settings.runtime = {};
        w.paused = false;

        // ── A kept auto-clip moment wakes the next pass with its salience ──
        assert.equal(engine.noteHighlight({ id: 11 }, { verdict: 'skip', score: 0.9 }), null, 'a skipped moment is not a highlight');
        assert.ok(engine.noteHighlight({ id: 11 }, { verdict: 'public', score: 0.82 }));
        // A highlight is rated on the site's speech and frames (main's "Nothing leaves this computer", #1882): with
        // hearing and vision off it does not wake the pass, and the plan says it carries neither sense.
        await engine.preview(7);
        assert.deepEqual(lastVolatile().moment, { source: 'manual', kind: 'nudge', salience: null }, 'a highlight waits while hearing and vision are off');
        assert.equal(lastVolatile().highlight_salience, null);
        assert.deepEqual(calls[calls.length - 1].carries, [], 'a plan with no sense in it carries none');
        Object.assign(settings, { hear_enabled: true, vision_policy: 'when_addressed' });
        engine._maybeVision = async () => {};   // no frame capture in this test
        // With the switch on, the senses rest, and so does the highlight made from them.
        dbFns.getChannelAiConfig = async () => ({ use_shared_key: 1, settings_json: JSON.stringify({ local_only: true }) });
        await engine.preview(7);
        assert.deepEqual(lastVolatile().moment, { source: 'manual', kind: 'nudge', salience: null }, 'with "Nothing leaves this computer" on, a highlight does not wake the pass');
        delete dbFns.getChannelAiConfig;
        await engine.preview(7);
        assert.deepEqual(lastVolatile().moment, { source: 'highlight', kind: 'salient', salience: 0.82 });
        assert.equal(lastVolatile().highlight_salience, 0.82, 'Preview supplies highlight salience');
        assert.deepEqual(calls[calls.length - 1].carries, ['hear', 'see'], 'a highlight plan carries both senses it was rated on');

        const before = calls.length;
        await engine._tick(w);
        assert.equal(calls.length, before + 1, 'the live tick planned');
        assert.equal(lastVolatile().highlight_salience, 0.82, 'the live tick supplies highlight salience');
        assert.deepEqual(lastVolatile().moment, { source: 'highlight', kind: 'salient', salience: 0.82 });
        assert.deepEqual(lastVolatile().banned_topics, ['compiler'], 'the live tick supplies banned topics');

        w.intents = [{ kind: 'mention', text: 'someone addressed byte', bots: ['byte'], at: Date.now(), replyTo: 'someone' }];
        await engine._tick(w);
        assert.equal(calls.length, before + 2);
        assert.deepEqual(lastVolatile().moment, { source: 'chat', kind: 'mention', salience: null }, 'a used highlight does not wake the next pass again');
        assert.equal(lastVolatile().highlight_salience, null);
        assert.doesNotMatch(JSON.stringify(lastVolatile()), /someone/, 'the moment carries no names or text');

        w.intents = [];
        engine.nudge(7);
        clearTimeout(w.tickTimer); w.tickTimer = null;
        w.lastVolatileHash = null;
        await engine._tick(w);
        assert.deepEqual(lastVolatile().moment, { source: 'manual', kind: 'nudge', salience: null }, "the owner's nudge wakes a live pass");
        assert.equal(w.nudgedAt, null, 'and is answered once');

        // ── Live #1568 review 3: a highlight alone wakes a pass with nothing else new, and only a run AI answered
        // uses it up ──
        const tick = async () => { const n = calls.length; await engine._tick(w); clearTimeout(w.tickTimer); w.tickTimer = null; return calls.length - n; };
        assert.equal(await tick(), 0, 'nothing new: no pass');
        const usedAt = w.lastHighlightAt;
        assert.ok(engine.noteHighlight({ id: 11 }, { verdict: 'public', score: 0.91 }, { at: usedAt + 1 }));
        engine._aiGuard = () => async () => false;   // the admission holds this pass (a Pause landed, a Kill)
        assert.equal(await tick(), 0, 'held by the admission: nothing sent');
        assert.equal(w.lastHighlightAt, usedAt, 'and the highlight is not used up');
        engine._aiGuard = () => async () => true;
        runFails = true;
        assert.equal(await tick(), 1, 'the highlight wakes an unchanged pass on its own');
        assert.deepEqual(lastVolatile().moment, { source: 'highlight', kind: 'salient', salience: 0.91 });
        assert.equal(w.lastHighlightAt, usedAt, 'a run AI did not answer does not use it up');
        runFails = false;
        assert.equal(await tick(), 1, 'so the next pass carries it again');
        assert.deepEqual(lastVolatile().moment, { source: 'highlight', kind: 'salient', salience: 0.91 });
        assert.equal(w.lastHighlightAt, usedAt + 1, 'an answered run uses it up');
        assert.equal(await tick(), 0, 'and it wakes nothing more');

        // ── Review 4: "Nudged the director" always gets its pass, even with nothing new ──
        assert.equal(await engine.onModCommand(7, 11, ['nudge']), 'Nudged the director.');
        clearTimeout(w.tickTimer); w.tickTimer = null;
        assert.equal(await tick(), 1, 'the chat nudge plans with nothing else new');
        assert.deepEqual(lastVolatile().moment, { source: 'manual', kind: 'nudge', salience: null });
        assert.equal(w.nudgedAt, null);
        await engine.onModCommand(7, 11, ['nudge']);
        clearTimeout(w.tickTimer); w.tickTimer = null;
        runFails = true;
        assert.equal(await tick(), 1);
        assert.ok(w.nudgedAt, 'a nudge whose run failed still waits');
        runFails = false;
        assert.equal(await tick(), 1, 'and gets the next pass');
        assert.equal(w.nudgedAt, null);
        assert.equal(await tick(), 0);
        w.paused = true;
        assert.equal(await engine.onModCommand(7, 11, ['nudge']), 'AI viewers are paused: resume them to nudge the director.', 'a paused owner is told, not promised a plan');
        assert.equal(w.nudgedAt, null);
        assert.equal(w.tickTimer, null, 'and no pass is scheduled');
        w.paused = false;

        // ── Review 2: live ticks and Preview read the Rundown takes again at every dispatch (the 401 retry too) ──
        let shared = true;
        const take = { id: 1, topic: 'Compiler success', take: 'The small change worked', score: 4, linked_vod: 500 };
        dbFns.all = async (sql) => (/FROM rundown_segments rs/.test(sql) && shared ? [take] : []);
        dbFns.getCurrentViewerDirectorStream = async () => ({ id: 11, started_at: stream.started_at, broadcast_id: 1, style_allowed: false });
        require('../server/media-client').getVod = async () => ({ id: 500, visibility: 'public' });
        for (const [where, run] of [['live tick', tick], ['Preview', () => engine.preview(7)]]) {
            shared = true;
            await run();
            const dispatch = calls[calls.length - 1].prepareInput;
            assert.deepEqual(lastVolatile().rundown.map((r) => r.take), ['The small change worked'], `${where}: the take was selected`);
            assert.match((await dispatch(async () => true)).volatile, /The small change worked/, `${where}: sent while public`);
            shared = false;   // the owner revoked the episode's public share after selection
            const again = await dispatch(async () => true);
            assert.ok(again, `${where}: the plan still goes`);
            assert.doesNotMatch(again.volatile, /The small change worked/, `${where}: without the revoked take`);
        }

        // ── Review 3: the owner's Preview reports only what a dispatch sent ──
        dispatchFence = async () => true;
        shared = true;
        let shown = await engine.preview(7);
        assert.equal(shown.context.sources.rundown, 1, 'a take that went is counted');
        assert.match(shown.volatile_preview, /The small change worked/);
        assert.equal(shown.volatile_preview, calls[calls.length - 1].sent.volatile, 'what the bots were shown is what was sent');
        shared = true;
        beforeDispatch = async () => { shared = false; };   // revoked between selection and the send
        shown = await engine.preview(7);
        assert.equal(calls[calls.length - 1].volatile.rundown.length, 1, 'the take was selected');
        assert.equal(shown.context.sources.rundown, 0, 'a take removed before dispatch is not counted');
        assert.doesNotMatch(shown.volatile_preview, /The small change worked/, 'nor shown');
        assert.ok(shown.volatile_preview.length > 0 && shown.context.volatile_chars === shown.volatile_preview.length);
        beforeDispatch = null;
        shared = true;
        dispatchFence = async () => false;   // the fence withdrew the dispatch: nothing was sent
        shown = await engine.preview(7);
        assert.equal(calls[calls.length - 1].sent, null);
        assert.equal(shown.plan, null);
        assert.equal(shown.volatile_preview, '', 'a rejected text is not shown as given to the bots');
        assert.equal(shown.stable_preview, '');
        assert.equal(shown.context.volatile_chars, 0);
        assert.equal(shown.context.sources.rundown, 0, 'and its takes are not counted');
        assert.equal(shown.context.sources.chatStyle, false);
        dispatchFence = null;
        console.log('ai viewers director: thread continuations, paused Preview, wake moments and banned topics in ticks and Preview');
    } finally {
        w.stopped = true;
        if (w.tickTimer) clearTimeout(w.tickTimer);
        engine.workers.delete(11);
    }
})().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });
