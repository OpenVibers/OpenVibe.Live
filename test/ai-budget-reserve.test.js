'use strict';
// Task BL (12-17): bulk AI stops at 85 % of the daily cap so one-call jobs (hero slogans) still run below the cap.
// Also proves the slogan job says why it skipped a due batch (once an hour) instead of returning silently.
const assert = require('assert');
const db = require('../server/db/database');
const llm = require('../server/ai/llm');
const today = require('../server/rundown/today');
const aiService = require('../server/ai/ai-service');

(async () => {
    await db.initDb();
    await db.setSetting('ai_enabled', 'true');
    await db.setSetting('ai_max_cost_usd_per_day', '1');

    const setCost = async (usd) => {
        await db.run('DELETE FROM ai_usage');
        if (usd > 0) await db.recordAiUsage({ kind: 'budget_fixture', cost_usd: usd });
    };
    const date = (await db.get("SELECT substr(ov_now(), 1, 10) AS d")).d;
    const realNow = Date.now;
    let clock = Date.parse(`${date}T23:30:00Z`); // late enough in the UTC day that the 85 % reserve is the limit, not pacing
    Date.now = () => clock;

    // ── The reserve helper: bulk stops at 85 %, one-call jobs stay open until the cap itself ──
    await setCost(0.84);
    assert.strictEqual(await llm.withinBudget(), true, 'under the reserve: one-call jobs run');
    assert.strictEqual(await llm.bulkWithinBudget(), true, 'under the reserve: bulk runs');
    await setCost(0.86);
    assert.strictEqual(await llm.withinBudget(), true, 'above the reserve but below the cap: one-call jobs still run');
    assert.strictEqual(await llm.bulkWithinBudget(), false, 'bulk stops at 85 %');
    assert.strictEqual(await llm.withinBudget({ reserve: 0.15 }), false, 'withinBudget({ reserve }) applies the same 15 % reserve');
    await setCost(1);
    assert.strictEqual(await llm.withinBudget(), false, 'the cap itself is never exceeded');
    assert.strictEqual(await llm.bulkWithinBudget(), false, 'bulk never runs over the cap');
    await setCost(0.99);
    assert.strictEqual(await llm.withinBudget({ reserve: -5 }), true, 'a negative reserve cannot raise the cap');
    await setCost(1);
    assert.strictEqual(await llm.withinBudget({ reserve: -5 }), false, 'a negative reserve cannot raise the cap above 100 %');

    // ── The Rundown stops at the reserve; the slogan job still runs below the cap ──
    await db.createUser({ username: 'blgoose', email: 'blgoose@example.test', password_hash: 'x', display_name: 'blgoose', stream_key: 'blgoose'.padEnd(32, '0') });
    const user = await db.get('SELECT id FROM users WHERE username = ?', ['blgoose']);
    const streamId = Number((await db.createStream({ user_id: user.id, title: 'Budget stream', category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
    const takeId = Number((await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
        VALUES (?, ?, NULL, 60, 100, 'Budget take', 'blgoose talked about the AI budget.', 'Budgets are tight.', 4, '[]', NULL, ?, 'live') RETURNING id`,
        [streamId, user.id, `${date} 01:00:00`])).lastInsertRowid);

    const calls = [];
    const oldStructured = aiService.structured;
    aiService.structured = async (workflow, input) => {
        calls.push({ workflow, input });
        if (workflow === 'live.rundown.today') return { headline: 'Budgets and takes', summary: 'blgoose talked about budgets.', highlights: [{ take_id: takeId, line: 'Budgets are tight.' }] };
        if (workflow === 'live.hero.slogans') return {
            audiences: Array.from({ length: 8 }, (_, i) => `budget nerds ${i}`),
            quips: Array.from({ length: 8 }, (_, i) => `quip number ${i}`),
        };
        return null;
    };

    try {
        // Above 85 %: the Rundown's Today card refuses to start an AI call.
        await setCost(0.86);
        assert.strictEqual(await today.refresh(date, { now: Date.now(), force: true }), null, 'the Rundown writes no card from the reserved headroom');
        assert.strictEqual(calls.filter((c) => c.workflow === 'live.rundown.today').length, 0, 'the Rundown made no AI call at 86 %');

        // At 84 % the Rundown runs normally.
        await setCost(0.84);
        const card = await today.refresh(date, { now: Date.now(), force: true });
        assert.ok(card && card.written_by === 'ai', 'the Rundown runs below the reserve');
        assert.strictEqual(calls.filter((c) => c.workflow === 'live.rundown.today').length, 1, 'one Rundown call below the reserve');

        // Still inside the reserved 15 %: the slogan job is a one-call job and runs.
        await setCost(0.86);
        await db.setState('home_hero_slogans', JSON.stringify({ v: 4, audiences: Array.from({ length: 8 }, (_, i) => `old nerds ${i}`), quips: Array.from({ length: 8 }, (_, i) => `old quip ${i}`), updated_at: Date.now() - 8 * 3600e3 }));
        const insights = require('../server/chat/insight-client');
        insights.getGlobal = async () => null;
        insights.getUser = async () => null;
        require('../server/chat/chat-reads').topChatters = async () => [];
        require('../server/media-client').listVods = async () => ({ vods: [] });
        const sloganJob = require('../server/ai/slogan-job');
        await sloganJob.tick();
        assert.ok(calls.some((c) => c.workflow === 'live.hero.slogans'), 'the slogan job still runs below the cap');
        const pool = (await require('../server/home/hero-slogans').createSloganStore(db).read()).record;
        assert.ok(pool.audiences.includes('budget nerds 0'), 'the slogan batch was refreshed');

        // At the cap the slogan job skips and logs once an hour (budget or AI off), not silently.
        await setCost(1);
        calls.length = 0;
        const seen = [];
        const savedLog = console.log, savedWarn = console.warn;
        try {
            console.log = (...a) => { const s = a.join(' '); if (/^(?!\[DB\] )/.test(s)) { if (/\[Slogans\]/.test(s)) seen.push(s); } };
            console.warn = (...a) => { const s = a.join(' '); if (/\[Slogans\]/.test(s)) seen.push(s); };
            await sloganJob.tick();
            await sloganJob.tick();
            assert.strictEqual(calls.filter((c) => c.workflow === 'live.hero.slogans').length, 0, 'no slogan AI call at the cap');
            assert.strictEqual(seen.length, 1, `one skip log in the hour (got ${JSON.stringify(seen)})`);
            assert.match(seen[0], /daily AI budget/, 'the skip log names the budget');
            clock += 60 * 60 * 1000 + 5000;
            await sloganJob.tick();
            assert.strictEqual(seen.length, 2, 'a second skip log after an hour');
            await db.setSetting('ai_enabled', 'false');
            clock += 60 * 60 * 1000;
            await sloganJob.tick();
            assert.strictEqual(seen.length, 3, 'one skip log an hour for AI off too');
            assert.match(seen[2], /AI is off/, 'the skip log names AI off');
        } finally {
            console.log = savedLog;
            console.warn = savedWarn;
        }
    } finally {
        Date.now = realNow;
        aiService.structured = oldStructured;
    }
    console.log('ai-budget-reserve: bulk stops at 85 %, one-call slogan runs, skips log once an hour: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
