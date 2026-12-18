'use strict';
// Task BL2 (12-17): pace bulk AI across the UTC day, refresh topics at most every 2 h with 2+ new takes,
// and send only the 20 most relevant known topics per segment call.
const assert = require('assert');
const db = require('../server/db/database');
const llm = require('../server/ai/llm');
const today = require('../server/rundown/today');
const desk = require('../server/rundown/desk');
const aiService = require('../server/ai/ai-service');

(async () => {
    await db.initDb();
    await db.setSetting('ai_enabled', 'true');
    await db.setSetting('ai_max_cost_usd_per_day', '1');
    const setCost = async (usd) => {
        await db.run('DELETE FROM ai_usage');
        if (usd > 0) await db.recordAiUsage({ kind: 'pacing_fixture', cost_usd: usd });
    };
    const realNow = Date.now;
    let clock = Date.parse('2026-12-17T01:00:00Z');
    Date.now = () => clock;
    try {
        // ── 1. Pace the day: cap x (hours since UTC midnight + 1) / 24 ──
        await setCost(0.08);
        assert.strictEqual(await llm.withinBudget(), true, 'one-call jobs are not paced');
        assert.strictEqual(await llm.bulkWithinBudget(), true, 'at 01:00 UTC 0.08 of 0.0833 is under pace');
        await setCost(0.09);
        assert.strictEqual(await llm.withinBudget(), true, 'one-call jobs still have the full cap at 01:00 UTC');
        assert.strictEqual(await llm.bulkWithinBudget(), false, 'at 01:00 UTC bulk stops at 0.09 > 1/12 of the cap');
        assert.strictEqual(await llm.withinBudget({ pace: true }), false, 'withinBudget({ pace: true }) applies the day pace');

        clock = Date.parse('2026-12-17T12:00:00Z');
        await setCost(0.54);
        assert.strictEqual(await llm.bulkWithinBudget(), true, 'at 12:00 UTC 0.54 of 13/24 is under pace');
        await setCost(0.55);
        assert.strictEqual(await llm.bulkWithinBudget(), false, 'at 12:00 UTC 0.55 > 13/24 of the cap stops');

        clock = Date.parse('2026-12-17T23:30:00Z');
        await setCost(0.84);
        assert.strictEqual(await llm.bulkWithinBudget(), true, 'late in the day bulk runs below the 85 % reserve');
        await setCost(0.86);
        assert.strictEqual(await llm.bulkWithinBudget(), false, 'late in the day the 85 % reserve still holds');
        await setCost(1);
        assert.strictEqual(await llm.withinBudget(), false, 'the cap itself is never exceeded');
        assert.strictEqual(await llm.bulkWithinBudget(), false, 'bulk never runs over the cap');

        // The Rundown Today card (today.js) and desk (desk.js) both use the paced helper.
        const date = (await db.get("SELECT substr(ov_now(), 1, 10) AS d")).d;
        await db.createUser({ username: 'pacegoose', email: 'pacegoose@example.test', password_hash: 'x', display_name: 'pacegoose', stream_key: 'pacegoose'.padEnd(32, '0') });
        const user = await db.get('SELECT id FROM users WHERE username = ?', ['pacegoose']);
        await db.ensureChannel(user.id);
        const streamId = Number((await db.createStream({ user_id: user.id, title: 'Pacing stream', category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
        const takeId = Number((await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
            VALUES (?, ?, NULL, 60, 100, 'Pacing take', 'pacegoose talked about pacing.', 'Pace the day.', 4, '[]', NULL, ?, 'live') RETURNING id`,
            [streamId, user.id, `${date} 00:10:00`])).lastInsertRowid);
        const calls = [];
        const oldStructured = aiService.structured;
        aiService.structured = async (workflow, input) => {
            calls.push({ workflow, input });
            if (workflow === 'live.rundown.today') return { headline: 'Pacing the day', summary: 'pacegoose talked about pacing.', highlights: [{ take_id: takeId, line: 'Pace the day.' }] };
            if (workflow === 'live.rundown.segment') return { segments: [] };
            return null;
        };
        try {
            clock = Date.parse(`${date}T01:00:00Z`);
            await setCost(0.09);
            assert.strictEqual(await today.refresh(date, { now: clock, force: true }), null, 'today refuses at 0.09 during 01:00 UTC');
            assert.strictEqual(calls.filter((c) => c.workflow === 'live.rundown.today').length, 0, 'today made no AI call over pace');
            assert.deepStrictEqual(await desk.tick(), { skipped: true }, 'desk skips its tick over pace');
            await setCost(0.08);
            const card = await today.refresh(date, { now: clock, force: true });
            assert.ok(card && card.written_by === 'ai', 'today runs under pace');
            assert.strictEqual(calls.filter((c) => c.workflow === 'live.rundown.today').length, 1, 'one today call under pace');
        } finally {
            aiService.structured = oldStructured;
        }

        // ── 2. Topic pages: at most every 2 h and only with 2+ new takes ──
        const topicNow = Date.parse('2026-12-17T12:00:00Z');
        const topic = async (slug, takes, summaryTakes, summaryAt) => Number((await db.run(`INSERT INTO rundown_topics
            (slug, title, takes, streamers, summary_takes, summary_at, first_seen_at, last_seen_at)
            VALUES (?, ?, ?, 1, ?, ?, '2026-12-10 00:00:00', '2026-12-17 11:00:00') RETURNING id`,
            [slug, slug.replace(/-/g, ' '), takes, summaryTakes, summaryAt])).lastInsertRowid);
        const dueTwoTakesOld = await topic('due-two-new-takes', 5, 3, '2026-12-17 09:30:00');
        const fewTakes = await topic('only-one-new-take', 5, 4, '2026-12-17 08:00:00');
        const tooSoon = await topic('two-new-takes-one-hour', 5, 3, '2026-12-17 11:00:00');
        const noNew = await topic('no-new-takes-old-page', 5, 5, '2026-12-17 01:00:00');
        const neverWritten = await topic('never-written-two-takes', 2, 0, null);
        const stale = await desk.staleTopics(10, topicNow);
        assert.deepStrictEqual(stale.map((r) => Number(r.id)).sort((a, b) => a - b), [dueTwoTakesOld, neverWritten].sort((a, b) => a - b), 'only 2+ new takes and 2 h since the last page');
        assert.ok(!stale.some((r) => Number(r.id) === tooSoon), 'one hour waits for the 2 h window');
        assert.ok(!stale.some((r) => Number(r.id) === fewTakes), 'one new take is not enough');

        // A topic with more takes than the 30-take bound sends its newest 30 and marks only those 30 sent (not all 35).
        const many = await topic('topic-with-35-takes', 35, 0, null);
        const manyBase = Date.parse('2026-12-17T10:00:00Z');
        for (let i = 1; i <= 35; i++) {
            const at = new Date(manyBase + i * 1000).toISOString().slice(0, 19).replace('T', ' ');
            await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 4, '[]', NULL, ?, 'live')`,
                [streamId, user.id, many, i, i + 1, `Take ${i}`, `Take ${i}`, at]);
        }
        const topicCalls = [];
        const oldTopicStructured = aiService.structured;
        aiService.structured = async (workflow, input) => { topicCalls.push({ workflow, input }); return { headline: 'Many takes', summary: 'The newest 30 takes say hello.' }; };
        try { await desk.refreshTopic(many); } finally { aiService.structured = oldTopicStructured; }
        assert.strictEqual(topicCalls.length, 1, 'one topic call');
        assert.deepStrictEqual(topicCalls[0].input.takes.map((t) => t.what), Array.from({ length: 30 }, (_, i) => `Take ${i + 6}`), 'sends the newest 30 takes, in time order');
        const afterMany = await db.get('SELECT summary_takes, summary, headline FROM rundown_topics WHERE id = ?', [many]);
        assert.strictEqual(Number(afterMany.summary_takes), 30, 'watermark counts only the 30 sent takes, not all 35');
        assert.strictEqual(afterMany.headline, 'Many takes');
        assert.strictEqual(afterMany.summary, 'The newest 30 takes say hello.');
        const coverage = await db.all('SELECT take_id, included FROM rundown_topic_summary_takes WHERE topic_id = ? ORDER BY take_id', [many]);
        assert.strictEqual(coverage.length, 35, 'all 35 takes are accounted for (covered or intentionally skipped)');
        assert.strictEqual(coverage.filter((r) => r.included).length, 30, '30 covered');
        assert.strictEqual(coverage.filter((r) => !r.included).length, 5, '5 older takes intentionally skipped');
        assert.deepStrictEqual(coverage.filter((r) => !r.included).map((r) => Number(r.take_id)).length, 5);
        // A second refresh with no new input sends the same newest 30 and must not advance the watermark.
        const secondCalls = [];
        aiService.structured = async (workflow, input) => { secondCalls.push({ workflow, input }); return { headline: 'Many takes', summary: 'The newest 30 takes say hello.' }; };
        try { await desk.refreshTopic(many); } finally { aiService.structured = oldTopicStructured; }
        assert.strictEqual(secondCalls[0].input.takes.length, 30);
        assert.deepStrictEqual(secondCalls[0].input.takes.map((t) => t.what), Array.from({ length: 30 }, (_, i) => `Take ${i + 6}`));
        const afterAgain = await db.get('SELECT summary_takes FROM rundown_topics WHERE id = ?', [many]);
        assert.strictEqual(Number(afterAgain.summary_takes), 30, 'no-new-input refresh keeps watermark at 30, never jumps to 35');
        await db.run("UPDATE rundown_topics SET summary_at = '2026-12-17 09:00:00' WHERE id = ?", [many]);
        const staleAgain = await desk.staleTopics(10, topicNow);
        assert.ok(!staleAgain.some((r) => Number(r.id) === many), 'skipped backlog is not new input: not due two hours later');

        // A take arriving while the AI call runs must stay uncovered (not marked skipped) and keep the topic due once 2 arrive.
        const midTopic = await topic('mid-call-takes', 3, 0, null);
        for (let i = 1; i <= 3; i++) {
            const at = new Date(Date.parse('2026-12-17T11:00:00Z') + i * 1000).toISOString().slice(0, 19).replace('T', ' ');
            await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 4, '[]', NULL, ?, 'live')`,
                [streamId, user.id, midTopic, i, i + 1, `Before ${i}`, `Before ${i}`, at]);
        }
        const midCalls = [];
        const oldMidStructured = aiService.structured;
        aiService.structured = async (workflow, input) => {
            midCalls.push({ workflow, input });
            await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
                VALUES (?, ?, ?, 10, 11, 'Mid call take', 'Mid call take', NULL, 4, '[]', NULL, '2026-12-17 12:00:00', 'live')`, [streamId, user.id, midTopic]);
            return { headline: 'Mid call', summary: 'Summary of the first three takes.' };
        };
        try { await desk.refreshTopic(midTopic); } finally { aiService.structured = oldMidStructured; }
        assert.deepStrictEqual(midCalls[0].input.takes.map((t) => t.what), ['Before 1', 'Before 2', 'Before 3'], 'only the snapshot takes were sent');
        const midCoverage = await db.all('SELECT take_id, included FROM rundown_topic_summary_takes WHERE topic_id = ? ORDER BY take_id', [midTopic]);
        assert.strictEqual(midCoverage.length, 3, 'only the 3 sent takes are covered; the mid-call take is not swallowed as skipped');
        const midTake = await db.get("SELECT id FROM rundown_segments WHERE topic_id = ? AND title = 'Mid call take'", [midTopic]);
        assert.ok(!midCoverage.some((r) => Number(r.take_id) === Number(midTake.id)), 'mid-call take has no coverage row');
        const afterMid = await db.get('SELECT summary_takes FROM rundown_topics WHERE id = ?', [midTopic]);
        assert.strictEqual(Number(afterMid.summary_takes), 3, 'watermark advances only through the takes actually sent');
        await db.run("UPDATE rundown_topics SET summary_at = '2026-12-17 09:00:00' WHERE id = ?", [midTopic]);
        const oneNew = await desk.staleTopics(20, topicNow);
        assert.ok(!oneNew.some((r) => Number(r.id) === midTopic), 'one mid-call take waits for a second new take');
        await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
            VALUES (?, ?, ?, 12, 13, 'After call take', 'After call take', NULL, 4, '[]', NULL, '2026-12-17 12:00:01', 'live')`, [streamId, user.id, midTopic]);
        const twoNew = await desk.staleTopics(20, topicNow);
        assert.ok(twoNew.some((r) => Number(r.id) === midTopic), 'two uncovered takes make the topic due');

        // ── 3. Known topics: 20 most relevant, this streamer's recent first then newest ──
        await db.run('DELETE FROM rundown_topics');
        const topicBase = Date.parse('2026-12-17T23:00:00Z');
        clock = topicBase;
        const sqlAt = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
        const mine1 = await topic('streamers-recent-topic', 0, 0, null);
        await db.run("UPDATE rundown_topics SET last_seen_at = ? WHERE id = ?", [sqlAt(topicBase - 5 * 86400e3), mine1]);
        const mine2 = await topic('streamers-second-topic', 0, 0, null);
        await db.run("UPDATE rundown_topics SET last_seen_at = ? WHERE id = ?", [sqlAt(topicBase - 6 * 86400e3), mine2]);
        const globalIds = [];
        for (let i = 1; i <= 25; i++) {
            const id = await topic(`global-topic-${i}`, 0, 0, null);
            await db.run("UPDATE rundown_topics SET last_seen_at = ? WHERE id = ?", [sqlAt(topicBase - i * 3600e3), id]);
            globalIds.push(id);
        }
        const addSeg = async (topicId, saidAt, title) => await db.run(`INSERT INTO rundown_segments
            (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
            VALUES (?, ?, ?, 0, 10, ?, ?, NULL, 4, '[]', NULL, ?, 'live')`, [streamId, user.id, topicId, title, `${title} what`, saidAt]);
        await addSeg(mine1, sqlAt(topicBase - 1 * 86400e3), 'Mine one');
        await addSeg(mine2, sqlAt(topicBase - 2 * 86400e3), 'Mine two');
        const mineList = await desk.knownTopics(user.id);
        assert.strictEqual(mineList.length, 20, '20 known topics per segment call');
        assert.deepStrictEqual(mineList.slice(0, 2), ['streamers recent topic', 'streamers second topic'], "this streamer's recent topics first");
        assert.strictEqual(mineList[2], 'global topic 1', 'then the newest topics');
        assert.strictEqual(desk.KNOWN_TOPICS, 20);
        const globalList = await desk.knownTopics(null);
        assert.strictEqual(globalList.length, 20);
        assert.strictEqual(globalList[0], 'global topic 1');

        // Fixture input token measurement: same stretch, 50 known topics before vs 20 after.
        const lines = Array.from({ length: 140 }, (_, i) => ({ t: i * 4, text: `the streamer keeps talking about the game and the people in chat line ${i}` }));
        const payload = (topics) => ({ streamer: 'pacegoose', title: 'A long stream about pacing the day', category: 'irl', topics, earlier: 'A short earlier take; another earlier take', lines });
        const oldTopics = Array.from({ length: 50 }, (_, i) => `known topic title number ${i + 1}`);
        const before = JSON.stringify(payload(oldTopics));
        const after = JSON.stringify(payload(mineList));
        const approxTokens = (s) => Math.ceil(s.length / 4);
        assert.ok(after.length < before.length, '20 topics make a smaller segment input than 50');
        console.log(`rundown-ai-pacing fixture input: 50 topics ${before.length} chars (~${approxTokens(before)} tokens); 20 topics ${after.length} chars (~${approxTokens(after)} tokens); saved ${before.length - after.length} chars (~${approxTokens(before) - approxTokens(after)} tokens)`);
        console.log('rundown-ai-pacing: day pace, 2 h topic window with 2+ new takes, 20 relevant known topics: passed');
    } finally {
        Date.now = realNow;
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
