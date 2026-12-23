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
        } finally { poster.log = realLog; db.getSetting = realGet; }
    }
    console.log('ai-viewers-novelty-backoff: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
