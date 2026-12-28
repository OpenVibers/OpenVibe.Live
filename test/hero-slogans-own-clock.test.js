'use strict';
// The hero moments run asks for new hero slogans only when a batch is due by the slogans' own clock (12-24 audit).
// A moments run that finds nothing, or cannot reach Media, keeps its own run time and comes back every five minutes;
// each pass used to ask OpenVibe.AI for a new, paid live.hero.slogans batch. On the real test database, with Media
// and OpenVibe.AI answered here and the clock moved by hand:
//   - a fresh batch (younger than its 7 hours): moments runs that find nothing or cannot reach Media ask for none
//   - a batch past its 7 hours: the next moments run asks once, and the run after that (the batch now fresh) does not
//   - a batch that failed: the runs in the next hour ask for none; the first run after the hour asks again
//   - same-due-overlap-and-unreadable-clock (12-27 review): a moments run and the slogan job's own timer that find the
//     same batch due at once, while the AI's budget check is still answering, ask for one batch, not two; a batch
//     whose clock cannot be read (the database read fails) is not due, and asks for none
//   - thin-batch-saved: a batch saved with fewer than 8 words is still due by its word count, and waits the hour a
//     failed batch waits instead of being asked for again on every five-minute run
//   node --import ./test/helpers/pg-preload.mjs test/hero-slogans-own-clock.test.js
const assert = require('assert');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    await db.setSetting('ai_enabled', 'true');
    await db.setSetting('ai_max_cost_usd_per_day', '100');

    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;

    // Collaborators that leave the process: answered here.
    const insights = require('../server/chat/insight-client');
    insights.getGlobal = async () => null;
    insights.getUser = async () => null;
    require('../server/chat/chat-reads').topChatters = async () => [];
    require('../server/rundown/read').sloganTakeTitles = async () => [];
    const media = require('../server/media-client');
    let mediaDown = false;
    media.listVods = async () => { if (mediaDown) throw new Error('media down'); return { vods: [] }; };
    const aiService = require('../server/ai/ai-service');
    let answer = 'good';
    let sloganCalls = 0;
    aiService.structured = async (workflow) => {
        if (workflow !== 'live.hero.slogans') return null;
        sloganCalls++;
        if (answer === 'thin') return { audiences: ['night owls', 'gamers', 'coders', 'artists', 'cooks'], quips: Array.from({ length: 10 }, (_, i) => `a quip ${i}`) };
        if (answer !== 'good') return null;
        return { audiences: Array.from({ length: 10 }, (_, i) => `night owls ${i}`), quips: Array.from({ length: 10 }, (_, i) => `a quip ${i}`) };
    };
    const quietLog = console.log, quietWarn = console.warn;
    console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quietLog(...a); };
    console.warn = () => {};

    const moments = require('../server/ai/ai-moments-job');
    const batch = (ageMs) => db.setState('home_hero_slogans', JSON.stringify({
        v: 4, audiences: Array.from({ length: 10 }, (_, i) => `old owls ${i}`), quips: Array.from({ length: 10 }, (_, i) => `old quip ${i}`), updated_at: clock - ageMs,
    }));
    // The moments run is always due here: it never found anything, so no run time was saved.
    const run = async () => { await db.setState('home_hero_moments', JSON.stringify({ moments: [] })); await moments.tick(); };
    const FIVE_MIN = 5 * 60 * 1000;

    try {
        // ── A fresh batch: runs that find nothing, or cannot reach Media, ask for no new one ──
        await batch(60 * 1000);
        for (let i = 0; i < 6; i++) { mediaDown = i % 2 === 1; await run(); clock += FIVE_MIN; }
        mediaDown = false;
        assert.strictEqual(sloganCalls, 0, `a fresh batch: six moments runs that found nothing asked for ${sloganCalls} slogan batches`);

        // ── A batch past its 7 hours: one run asks once, the next one (fresh now) does not ──
        await batch(7 * 3600e3 + 1000);
        await run();
        assert.strictEqual(sloganCalls, 1, 'a batch past its 7 hours: the next moments run asks once');
        const pool = JSON.parse(await db.getState('home_hero_slogans'));
        assert.ok(pool.audiences.includes('night owls 0'), 'the new batch was saved');
        clock += FIVE_MIN;
        await run();
        assert.strictEqual(sloganCalls, 1, 'the batch is fresh again: the following run asks for none');

        // ── A failed batch waits its hour ──
        await batch(8 * 3600e3);
        answer = 'nothing';
        await run();
        assert.strictEqual(sloganCalls, 2, 'a due batch is asked for once');
        for (let i = 0; i < 11; i++) { clock += FIVE_MIN; mediaDown = i % 2 === 0; await run(); }
        mediaDown = false;
        assert.strictEqual(sloganCalls, 2, `the hour after a failed batch: eleven moments runs asked ${sloganCalls - 2} more times`);
        clock += FIVE_MIN + 1000;
        answer = 'good';
        await run();
        assert.strictEqual(sloganCalls, 3, 'after the hour, the next run asks again');

        // ── same-due-overlap-and-unreadable-clock ──
        // The job's own five-minute check, as start() schedules it (the timers are caught, not run).
        const slogans = require('../server/ai/slogan-job');
        const caught = [];
        const realInterval = global.setInterval, realTimeout = global.setTimeout;
        global.setInterval = (fn) => { caught.push(fn); return { unref() {} }; };
        global.setTimeout = (fn) => { caught.push(fn); return {}; };
        try { slogans.start(); } finally { global.setInterval = realInterval; global.setTimeout = realTimeout; }
        assert.ok(caught.length >= 1, 'start() schedules its check');
        const ownCheck = caught[0];

        // Both find the batch due; the budget check is held until both wait on it, or until one of them has finished.
        await batch(8 * 3600e3);
        clock += 2 * 3600e3;
        const aiAnalysis = require('../server/ai/ai-analysis');
        const realWithin = aiAnalysis.withinBudget;
        let waiting = 0, release, bothWaiting;
        const gate = new Promise((r) => { release = r; });
        const two = new Promise((r) => { bothWaiting = r; });
        aiAnalysis.withinBudget = async (...args) => {
            if (args.length) return realWithin.apply(aiAnalysis, args);   // the bulk check (moments) passes straight on
            if (++waiting === 2) bothWaiting();
            await gate;
            return realWithin.apply(aiAnalysis, args);
        };
        const before = sloganCalls;
        try {
            const timerCheck = ownCheck();
            const momentsRun = run();
            await Promise.race([two, Promise.race([timerCheck, momentsRun])]);
            release();
            await Promise.all([timerCheck, momentsRun]);
        } finally { aiAnalysis.withinBudget = realWithin; }
        assert.strictEqual(sloganCalls - before, 1, `two due checks at once asked for ${sloganCalls - before} slogan batches, not one`);

        // A clock that cannot be read is not due: neither the moments run nor the timer asks.
        await batch(8 * 3600e3);
        const realGet = db.getState;
        db.getState = async (key) => { if (key === 'home_hero_slogans') throw new Error('database unreachable'); return realGet.call(db, key); };
        const unread = sloganCalls;
        try {
            await run();
            await ownCheck();
        } finally { db.getState = realGet; }
        assert.strictEqual(sloganCalls, unread, `an unreadable clock asked for ${sloganCalls - unread} slogan batches`);
        // Readable again and due: the next run asks once.
        await run();
        assert.strictEqual(sloganCalls, unread + 1, 'a readable, due clock asks once');

        // ── thin-batch-saved (12-27): a batch with too few words (5 audiences, 10 quips) is saved but is still due by
        // its word count; each moments run every five minutes asked for another paid batch. It waits its hour.
        clock += 2 * 3600e3;
        await db.setState('home_hero_slogans', JSON.stringify({ v: 3, audiences: [], quips: [], updated_at: 0 }));
        answer = 'thin';
        const thin = sloganCalls;
        for (let i = 0; i < 12; i++) { await run(); clock += FIVE_MIN; }
        assert.strictEqual(JSON.parse(await db.getState('home_hero_slogans')).audiences.length, 5, 'the thin batch was saved');
        assert.strictEqual(sloganCalls - thin, 1, `a thin batch: an hour of moments runs asked for ${sloganCalls - thin} slogan batches, not one`);
        clock += 1000;
        answer = 'good';
        await run();
        assert.strictEqual(sloganCalls - thin, 2, 'after the hour, a thin batch is asked for again');
    } finally {
        Date.now = realNow;
        console.log = quietLog; console.warn = quietWarn;
    }
    console.log('hero-slogans-own-clock: moments runs ask for slogans only when a batch is due: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
