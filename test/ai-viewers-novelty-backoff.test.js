'use strict';
// Plan card 68 (AI-MEDIA-02), low novelty backoff: the scheduler counts the novelty drops of each
// director pass, and while most of a pass's lines are dropped as not new, the director's interval
// doubles per such pass in a row (at most 4x). A pass with mostly new lines resets it. The site
// switch ai_viewers_novelty_backoff is off by default, and off means the interval never changes.
// Fake clock and stubbed log/settings: nothing is posted to chat and no AI provider is called.
const assert = require('node:assert/strict');
const { Scheduler } = require('../server/ai/viewers/scheduler');
const { createNovelty } = require('../server/ai/viewers/novelty');

function rig(worker = {}) {
    let t = 1_000_000;
    const now = () => t;
    const posted = [];
    const w = { streamId: 7, settings: { min_gap_sec: 4, lines_per_min: 60, bot_to_bot_ratio: 0.3 }, ...worker };
    const scheduler = new Scheduler(w, {
        post: (line) => posted.push(line), now,
        setTimeout: () => 1, clearTimeout: () => {}, rand: () => 0.5,
        novelty: createNovelty({ now }),
    });
    w.scheduler = scheduler;
    return { w, scheduler, posted };
}

const L = (bot, text, extra = {}) => ({ bot, text, target: 'ambient', ...extra });
const stale = () => [L('ana', 'boss dungeon fight is huge'), L('bo', 'boss dungeon fight is huge'), L('cy', 'boss dungeon fight is huge')];

(async () => {
    // Counting per pass, with the switch on.
    {
        const { scheduler, posted } = rig({ noveltyBackoff: true });
        assert.equal(scheduler.intervalFactor(), 1, 'no pass yet: normal interval');
        scheduler.enqueue(stale(), { pass: true });
        assert.deepEqual(scheduler.lastPass, { checked: 3, dropped: 2 }, 'two of three lines repeat the first');
        assert.equal(scheduler.lastPassLowNovelty(), true);
        assert.equal(scheduler.intervalFactor(), 2, 'one mostly dropped pass doubles the interval');
        scheduler.enqueue(stale(), { pass: true });
        assert.deepEqual(scheduler.lastPass, { checked: 3, dropped: 3 });
        assert.equal(scheduler.intervalFactor(), 4, 'two in a row: four times');
        scheduler.enqueue(stale(), { pass: true });
        assert.equal(scheduler.intervalFactor(), 4, 'capped at four times');

        // A quick reply is not a director pass and changes nothing.
        scheduler.enqueue([L('ana', 'boss dungeon fight is huge')]);
        assert.equal(scheduler.intervalFactor(), 4, 'a non-pass enqueue does not count');
        // A pass of only verified streamer answers says nothing about novelty.
        scheduler.enqueue([L('bo', 'hello there streamer friend', { target: 'streamer', replyToId: 55 })], { pass: true });
        assert.deepEqual(scheduler.lastPass, { checked: 0, dropped: 0 });
        assert.equal(scheduler.intervalFactor(), 4, 'a streamer-only pass keeps the backoff');

        // Half dropped is not "most": the backoff resets.
        scheduler.enqueue([L('ana', 'boss dungeon fight is huge'), L('cy', 'rainy weather outside tonight')], { pass: true });
        assert.deepEqual(scheduler.lastPass, { checked: 2, dropped: 1 });
        assert.equal(scheduler.lastPassLowNovelty(), false);
        assert.equal(scheduler.intervalFactor(), 1, 'a pass with enough new lines resets the interval');
        assert.equal(posted.length, 0, 'nothing posted: the fake clock never fired');
    }

    // Switch off (the default): drops are still counted, the interval never changes.
    {
        const { scheduler } = rig();
        scheduler.enqueue(stale(), { pass: true });
        scheduler.enqueue(stale(), { pass: true });
        assert.deepEqual(scheduler.lastPass, { checked: 3, dropped: 3 });
        assert.equal(scheduler.intervalFactor(), 1, 'switch off: normal interval');
        const on = rig({ noveltyBackoff: 'true' }).scheduler;
        on.enqueue(stale(), { pass: true });
        assert.equal(on.intervalFactor(), 1, 'only a real true turns it on');
    }

    // Main's burst planner (#1606): a director pass queued as one moment's burst still counts its
    // novelty drops, and its accepted lines keep their burst id.
    {
        const { scheduler } = rig({ noveltyBackoff: true });
        const accepted = scheduler.enqueue(stale(), { pass: true, burst: true });
        assert.equal(accepted.length, 1, 'one new line in the burst');
        assert.ok(accepted[0].burstId > 0, 'the accepted line is a burst line');
        assert.deepEqual(scheduler.lastPass, { checked: 3, dropped: 2 });
        assert.equal(scheduler.intervalFactor(), 2, 'a mostly dropped burst pass doubles the interval');
    }

    // The engine: the site switch, the director cadence and the plan path.
    {
        const db = require('../server/db/database');
        const poster = require('../server/ai/viewers/poster');
        const engine = require('../server/ai/viewers/engine');
        const logs = [];
        const realLog = poster.log;
        const realGet = db.getSetting;
        poster.log = async (w, row) => { logs.push(row); };
        try {
            const settings = {};
            db.getSetting = async (k) => settings[k];
            assert.equal(await engine._noveltyBackoffOn(), false, 'unset: off');
            settings.ai_viewers_novelty_backoff = 'false';
            assert.equal(await engine._noveltyBackoffOn(), false);
            settings.ai_viewers_novelty_backoff = 'true';
            assert.equal(await engine._noveltyBackoffOn(), true);
            db.getSetting = async () => { throw new Error('db down'); };
            assert.equal(await engine._noveltyBackoffOn(), false, 'unreadable: off');

            const bots = [{ id: 1, username: 'ana' }, { id: 2, username: 'bo' }, { id: 3, username: 'cy' }];
            const plan = (lines) => ({ skip: false, lines: lines.map((l) => ({ bot: l.bot, text: l.text, target: 'ambient' })) });
            for (const on of [true, false]) {
                logs.length = 0;
                const { w } = rig({ noveltyBackoff: on, recentLines: [], bots, mode: 'normal', lastRealInputAt: Date.now() });
                w.settings = { ...w.settings, max_words: 18, director_interval_sec: 20, idle_interval_sec: 60 };
                assert.equal(engine._cadenceMs(w), 20000, 'active room, before any pass: 20 s');
                const n = await engine._acceptPlan(w, plan(stale()), bots, []);
                assert.equal(n, 1, 'one of three lines is new');
                assert.equal(engine._cadenceMs(w), on ? 40000 : 20000, on ? 'switch on: the director waits twice as long' : 'switch off: unchanged');
                const note = logs.find((r) => r.event === 'info');
                if (on) assert.match(note && note.reason, /2 of 3 planned line\(s\) were not new; the director now waits 2x longer/);
                else assert.equal(note, undefined, 'switch off: no backoff note');
                await engine._acceptPlan(w, plan([L('ana', 'rainy weather outside tonight'), L('bo', 'pizza order arrives soon')]), bots, []);
                assert.equal(engine._cadenceMs(w), 20000, 'new lines again: back to 20 s');
            }

            // Word-for-word repeats of recent lines are dropped by the engine before the scheduler
            // sees them; they are not new either, so they count for the backoff.
            {
                logs.length = 0;
                const { w } = rig({ noveltyBackoff: true, recentLines: [], bots, mode: 'normal', lastRealInputAt: Date.now() });
                w.settings = { ...w.settings, max_words: 18, director_interval_sec: 20, idle_interval_sec: 60 };
                const fresh = [L('ana', 'rainy weather outside tonight'), L('bo', 'pizza order arrives soon'), L('cy', 'that boss fight was wild')];
                assert.equal(await engine._acceptPlan(w, plan(fresh), bots, []), 3);
                assert.equal(engine._cadenceMs(w), 20000, 'all new: 20 s');
                assert.equal(await engine._acceptPlan(w, plan(fresh), bots, []), 0, 'every line repeats a recent one');
                assert.deepEqual(w.scheduler.lastPass, { checked: 3, dropped: 3 }, 'the repeats count as not new');
                assert.equal(engine._cadenceMs(w), 40000, 'a pass of only repeats doubles the interval');
                assert.match((logs.find((r) => r.event === 'info') || {}).reason || '', /3 of 3 planned line\(s\) were not new; the director now waits 2x longer/);
                await engine._acceptPlan(w, plan([fresh[0], fresh[1], L('cy', 'my cat knocked the lamp over')]), bots, []);
                assert.deepEqual(w.scheduler.lastPass, { checked: 3, dropped: 2 }, 'two repeats and one new line');
                assert.equal(engine._cadenceMs(w), 80000, 'two of three not new is still a low novelty pass');
            }

            // Main's refusal wait (refusal.js, #1715) still holds: the cadence is the longer of the
            // novelty backoff and the wait after AI refused a run; neither shortens the other.
            {
                const { createRefusalBackoff } = require('../server/ai/viewers/refusal');
                let t = 5_000_000;
                const { w } = rig({ noveltyBackoff: true, recentLines: [], bots, mode: 'normal', lastRealInputAt: Date.now() });
                w.settings = { ...w.settings, max_words: 18, director_interval_sec: 20, idle_interval_sec: 60 };
                w.refusal = createRefusalBackoff({ now: () => t });
                await engine._acceptPlan(w, plan(stale()), bots, []);
                await engine._acceptPlan(w, plan(stale()), bots, []);
                assert.equal(w.scheduler.intervalFactor(), 4);
                assert.equal(engine._cadenceMs(w), 80000, 'no refusal: the novelty backoff alone');
                w.refusal.refused(w.refusal.begin(), { retryAfterMs: 120000 });
                assert.equal(engine._cadenceMs(w), 120000, 'a longer refusal wait wins over the 4x backoff');
                t += 60000;
                assert.equal(engine._cadenceMs(w), 80000, 'a refusal wait shorter than the backoff does not shorten it');
                w.noveltyBackoff = false;
                assert.equal(engine._cadenceMs(w), 60000, 'switch off: the refusal wait alone');
            }

            // Main's thread rule (#1606): an accepted line that opens a thread gets its ready promise before
            // _acceptPlan awaits anything, so the scheduler can never post it with thread_id null. The
            // backoff note is awaited only after that: while the note's log write hangs, the line
            // already waits on its thread.
            // Under the director's scoped context (#1568) only a bot-to-bot line (target `bot`, `reply_to`
            // another bot) continues or opens a thread, so that is the line here.
            {
                const realOpen = db.getOpenAiViewerThreads;
                const realCreate = db.createAiViewerThread;
                let releaseLog;
                const logGate = new Promise((resolve) => { releaseLog = resolve; });
                poster.log = async (w, row) => { logs.push(row); if (row.event === 'info') await logGate; };
                db.getOpenAiViewerThreads = async () => [];
                const created = [];
                db.createAiViewerThread = async (t) => { created.push(t); return { id: 91 }; };
                try {
                    logs.length = 0;
                    let queued = null;
                    const { w } = rig({ noveltyBackoff: true, recentLines: [], bots, mode: 'normal', lastRealInputAt: Date.now() });
                    w.userId = 42;
                    w.settings = { ...w.settings, max_words: 18, director_interval_sec: 20, idle_interval_sec: 60, max_open_threads: 3 };
                    const realEnqueue = w.scheduler.enqueue.bind(w.scheduler);
                    w.scheduler.enqueue = (lines, opts) => { queued = realEnqueue(lines, opts); return queued; };
                    const p = { skip: false, lines: stale().map((l, i) => (i === 0 ? { bot: l.bot, text: l.text, target: 'bot', reply_to: 'bo', thread: 'new' } : { bot: l.bot, text: l.text, target: 'ambient' })) };
                    const running = engine._acceptPlan(w, p, bots, []);
                    await new Promise((resolve) => setImmediate(resolve));
                    assert.ok(logs.some((r) => r.event === 'info'), 'the backoff note is being written');
                    assert.equal(queued.length, 1);
                    assert.ok(queued[0].threadReady && typeof queued[0].threadReady.then === 'function', 'the bot-to-bot line waits on its thread before the note is awaited');
                    releaseLog();
                    assert.equal(await running, 1);
                    assert.equal(queued[0].threadId, 91, 'the thread exists before the line can post');
                    assert.deepEqual(created.map((t) => [t.kind, t.participants]), [['bot_bot', ['ana', 'bo']]], 'one bot-to-bot thread between the two bots');
                } finally {
                    releaseLog();
                    poster.log = async (w, row) => { logs.push(row); };
                    db.getOpenAiViewerThreads = realOpen;
                    db.createAiViewerThread = realCreate;
                }
            }

            // A worker whose scheduler has no backoff (main's engine test stubs): factor 1, nothing throws.
            {
                const w = { settings: { director_interval_sec: 20, idle_interval_sec: 60 }, mode: 'normal', lastRealInputAt: Date.now(), noveltyBackoff: true,
                    scheduler: { botShare: () => 0, pending: () => 0, linesLastMinute: () => 0, enqueue() {} } };
                assert.equal(engine._noveltyFactor(w), 1);
                assert.equal(engine._cadenceMs(w), 20000, 'no backoff in the scheduler: the normal interval');
            }
        } finally { poster.log = realLog; db.getSetting = realGet; }
    }
    console.log('ai-viewers-novelty-backoff: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
