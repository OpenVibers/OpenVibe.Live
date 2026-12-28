'use strict';
// AI viewers thread resolution: _acceptPlan creates a new bot-to-bot thread only for scheduler-accepted
// `thread: new` lines, and a line may not be posted while that DB lookup is still pending (a slow
// thread query used to let the scheduler's 250 ms timer post with thread_id null). The director never
// sees or names a thread (Live#1568), so a thread id in its plan is never trusted.
const assert = require('assert');
const engine = require('../server/ai/viewers/engine');
const db = require('../server/db/database');
const settingsMod = require('../server/ai/viewers/settings');
const poster = require('../server/ai/viewers/poster');

(async () => {
    const saved = {
        getOpenAiViewerThreads: db.getOpenAiViewerThreads,
        createAiViewerThread: db.createAiViewerThread,
        touchAiViewerThread: db.touchAiViewerThread,
        getSettings: settingsMod.getSettings,
        clean: poster.clean,
        moderate: poster.moderate,
        log: poster.log,
        post: poster.post,
    };
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const created = [];
    const posted = [];
    const bot = { id: 1, username: 'ana', source: 'test' };
    const bot2 = { id: 2, username: 'bo', source: 'test' };
    const makeWorker = (enqueue) => ({
        userId: 42, streamId: 7, stream: { id: 7 }, paused: false, stopped: false,
        settings: { max_words: 50, max_open_threads: 3, bot_to_bot_ratio: 1, runtime: {} },
        bots: [bot, bot2], stats: { lines: 0, skips: 0 }, recentLines: [], botLines: new Map(),
        lastStreamerReplyAt: 0, lastTickAt: 0, lastChatId: 0,
        scheduler: { enqueue },
    });
    try {
        db.getOpenAiViewerThreads = async () => { await gate; return []; };
        db.createAiViewerThread = async (args) => { created.push(args); return { id: 77 }; };
        db.touchAiViewerThread = async () => {};
        settingsMod.getSettings = async () => ({ runtime: { paused: false } });
        poster.clean = (text) => String(text || '').trim();
        poster.moderate = () => ({ ok: true });
        poster.log = async () => {};
        poster.post = async (_w, _bot, text, opts) => { posted.push({ text, threadId: opts.threadId }); return 1; };

        // Scheduler tries to post immediately while the thread DB lookup is still blocked on the gate.
        let postPromise = null;
        const w = makeWorker((lines) => {
            postPromise = new Promise((resolve) => setTimeout(() => resolve(engine._post(w, lines[0])), 0));
            return lines;
        });
        const running = engine._acceptPlan(w, {
            lines: [{ bot: 'ana', text: 'hello in a new thread', target: 'bot', reply_to: 'bo', thread: 'new' }],
        }, [bot, bot2], []);
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.strictEqual(posted.length, 0, 'scheduler post waits for thread creation instead of posting thread_id null');
        releaseGate();
        assert.strictEqual(await running, 1);
        await postPromise;
        assert.strictEqual(created.length, 1, 'the accepted new-thread line created one thread');
        assert.strictEqual(created[0].channel_user_id, 42);
        assert.deepStrictEqual(created[0].participants, ['ana', 'bo']);
        assert.strictEqual(posted.length, 1);
        assert.strictEqual(posted[0].threadId, 77, 'posted line carries the created AI viewer thread id');

        // A scheduler-dropped new-thread line opens no thread, and a thread id named by the plan is not trusted.
        created.length = 0;
        let queued = null;
        const w2 = makeWorker((lines) => { queued = lines; return [lines[1]]; });
        const dropped = await engine._acceptPlan(w2, {
            lines: [
                { bot: 'ana', text: 'dropped new thread line', target: 'bot', reply_to: 'bo', thread: 'new' },
                { bot: 'bo', text: 'line in a named thread', target: 'bot', reply_to: 'ana', thread: '12' },
            ],
        }, [bot, bot2], []);
        assert.strictEqual(dropped, 1);
        assert.strictEqual(created.length, 0, 'a scheduler-dropped new-thread line never opens a thread');
        assert.strictEqual(queued[1].threadId, null, 'a thread id named by the director is never attached');
        console.log('ai-viewers acceptPlan: thread creation precedes posting and stays limited to accepted lines');
    } finally {
        db.getOpenAiViewerThreads = saved.getOpenAiViewerThreads;
        db.createAiViewerThread = saved.createAiViewerThread;
        db.touchAiViewerThread = saved.touchAiViewerThread;
        settingsMod.getSettings = saved.getSettings;
        poster.clean = saved.clean;
        poster.moderate = saved.moderate;
        poster.log = saved.log;
        poster.post = saved.post;
    }
})().catch((err) => { console.error(err); process.exit(1); });
