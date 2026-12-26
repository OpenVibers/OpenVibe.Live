'use strict';
// AI viewers thread resolution: _acceptPlan creates a new viewer thread only for scheduler-accepted
// `thread: new` lines, and a line may not be posted while that DB lookup is still pending (a slow
// thread query used to let the scheduler's 250 ms timer post with thread_id null). A numeric
// thread id from the plan is kept only for an open thread of this channel's current broadcast/session:
// a line never posts into another channel's or an earlier session's thread.
const assert = require('assert');
const engine = require('../server/ai/viewers/engine');
const db = require('../server/db/database');
const settingsMod = require('../server/ai/viewers/settings');
const poster = require('../server/ai/viewers/poster');

(async () => {
    const saved = {
        getOpenAiViewerThreads: db.getOpenAiViewerThreads,
        getAiViewerThread: db.getAiViewerThread,
        createAiViewerThread: db.createAiViewerThread,
        touchAiViewerThread: db.touchAiViewerThread,
        getSettings: settingsMod.getSettings,
        clean: poster.clean,
        moderate: poster.moderate,
        log: poster.log,
        post: poster.post,
        checkTick: Object.prototype.hasOwnProperty.call(engine, '_checkTick') ? engine._checkTick : undefined,
    };
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const created = [];
    const posted = [];
    const bot = { id: 1, username: 'ana', source: 'test' };
    const makeWorker = (enqueue) => ({
        userId: 42, streamId: 7, stream: { id: 7, user_id: 42, started_at: '2026-12-25 10:00:00' }, paused: false, stopped: false,
        settings: { max_words: 50, max_open_threads: 3, runtime: {} },
        bots: [bot], stats: { lines: 0, skips: 0 }, recentLines: [], botLines: new Map(),
        lastStreamerReplyAt: 0, lastTickAt: 0, lastChatId: 0,
        scheduler: { enqueue },
    });
    try {
        db.getOpenAiViewerThreads = async () => { await gate; return []; };
        db.createAiViewerThread = async (args) => { created.push(args); return { id: 77 }; };
        db.touchAiViewerThread = async () => {};
        const threadRows = {
            12: { id: 12, channel_user_id: 42, stream_id: 7, state: 'open', created_at: '2026-12-25 10:05:00', updated_at: '2026-12-25 10:06:00' },
            13: { id: 13, channel_user_id: 99, stream_id: 7, state: 'open', created_at: '2026-12-25 10:05:00', updated_at: '2026-12-25 10:06:00' },
            14: { id: 14, channel_user_id: 42, stream_id: 6, state: 'open', created_at: '2026-12-24 10:05:00', updated_at: '2026-12-24 10:06:00' },
            15: { id: 15, channel_user_id: 42, stream_id: 7, state: 'closed', created_at: '2026-12-25 10:05:00', updated_at: '2026-12-25 10:06:00' },
        };
        db.getAiViewerThread = async (id) => threadRows[id] || null;
        settingsMod.getSettings = async () => ({ runtime: { paused: false } });
        poster.clean = (text) => String(text || '').trim();
        poster.moderate = () => ({ ok: true });
        poster.log = async () => {};
        poster.post = async (_w, _bot, text, opts) => { posted.push({ text, threadId: opts.threadId }); return 1; };
        // The broadcast here counts as live, public and consented: _post's publication recheck has its own tests.
        engine._checkTick = async (w) => ({ ok: true, fresh: w.stream });

        // Scheduler tries to post immediately while the thread DB lookup is still blocked on the gate.
        let postPromise = null;
        const w = makeWorker((lines) => {
            postPromise = new Promise((resolve) => setTimeout(() => resolve(engine._post(w, lines[0])), 0));
            return lines;
        });
        const running = engine._acceptPlan(w, {
            lines: [{ bot: 'ana', text: 'hello in a new thread', target: 'viewer', thread: 'new' }],
        }, [bot], []);
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.strictEqual(posted.length, 0, 'scheduler post waits for thread creation instead of posting thread_id null');
        releaseGate();
        assert.strictEqual(await running, 1);
        await postPromise;
        assert.strictEqual(created.length, 1, 'the accepted new-thread line created one thread');
        assert.strictEqual(created[0].channel_user_id, 42);
        assert.strictEqual(posted.length, 1);
        assert.strictEqual(posted[0].threadId, 77, 'posted line carries the created AI viewer thread id');

        // A numeric thread id is attached before enqueue, and a scheduler-dropped new-thread line opens no thread.
        created.length = 0;
        const bot2 = { id: 2, username: 'bo', source: 'test' };
        let queued = null;
        const w2 = makeWorker((lines) => { queued = lines; return [lines[1]]; });
        w2.bots = [bot, bot2];
        const dropped = await engine._acceptPlan(w2, {
            lines: [
                { bot: 'ana', text: 'dropped new thread line', target: 'viewer', thread: 'new' },
                { bot: 'bo', text: 'line in existing thread', target: 'viewer', thread: '12' },
            ],
        }, [bot, bot2], []);
        assert.strictEqual(dropped, 1);
        assert.strictEqual(created.length, 0, 'a scheduler-dropped new-thread line never opens a thread');
        assert.strictEqual(queued[1].threadId, 12, 'numeric thread id is set before enqueue');

        // A numeric thread id that is not an open thread of this channel's current session posts with no thread.
        posted.length = 0;
        const bots = ['ana', 'bo', 'cy', 'di', 'ed'].map((username, i) => ({ id: 10 + i, username, source: 'test' }));
        let queuedAll = null;
        const w3 = makeWorker((lines) => { queuedAll = lines; return lines; });
        w3.bots = bots;
        await engine._acceptPlan(w3, {
            lines: [
                { bot: 'ana', text: 'current session thread', target: 'viewer', thread: '12' },
                { bot: 'bo', text: 'another channel thread', target: 'viewer', thread: '13' },
                { bot: 'cy', text: 'an earlier broadcast thread', target: 'viewer', thread: '14' },
                { bot: 'di', text: 'a closed thread', target: 'viewer', thread: '15' },
                { bot: 'ed', text: 'a thread that does not exist', target: 'viewer', thread: '404' },
            ],
        }, bots, []);
        for (const line of queuedAll) await engine._post(w3, line);
        assert.deepStrictEqual(posted.map((p) => [p.text, p.threadId]), [
            ['current session thread', 12],
            ['another channel thread', null],
            ['an earlier broadcast thread', null],
            ['a closed thread', null],
            ['a thread that does not exist', null],
        ], 'only a current-session open thread of this channel is adopted');
        console.log('ai-viewers acceptPlan: thread creation precedes posting and stays limited to accepted lines');
    } finally {
        db.getOpenAiViewerThreads = saved.getOpenAiViewerThreads;
        db.getAiViewerThread = saved.getAiViewerThread;
        db.createAiViewerThread = saved.createAiViewerThread;
        db.touchAiViewerThread = saved.touchAiViewerThread;
        settingsMod.getSettings = saved.getSettings;
        poster.clean = saved.clean;
        poster.moderate = saved.moderate;
        poster.log = saved.log;
        poster.post = saved.post;
        if (saved.checkTick === undefined) delete engine._checkTick; else engine._checkTick = saved.checkTick;
    }
})().catch((err) => { console.error(err); process.exit(1); });
