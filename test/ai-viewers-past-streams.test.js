'use strict';
/**
 * AI viewers V4 — real past streams in the memory fold (server/ai/viewers/past-streams.js + fold.js).
 * Only the channel's own public Rundown episodes / takes and ended streams' AI overviews reach each bot's
 * persisted memory: private share audiences, non-public VOD visibility, hidden/out rows and another
 * channel's streams never do; an opted-out streamer gets no past-stream memory; the bounded line and old
 * memory stay inside OpenVibe.AI's 700-char fold window, and the fold saves the updated memory.
 */
const assert = require('assert');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE
        VALUES (9801, 'pastmem', 'Past Memory', ?), (9802, 'optedout', 'Opted Out', ?), (9803, 'otherchannel', 'Other Channel', ?)`)
        .run('a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32));
    await db.ensureChannel(9801);
    await db.ensureChannel(9802);
    await db.ensureChannel(9803);
    const ch1 = await db.getChannelByUserId(9801);
    const ch2 = await db.getChannelByUserId(9802);
    const ch3 = await db.getChannelByUserId(9803);

    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, ai_overview, started_at, ended_at, created_at)
        OVERRIDING SYSTEM VALUE VALUES
        (20001, 9801, ?, 'Robot arm build', 'building', 'rtmp', 0, NULL, '2026-12-18 18:00:00', '2026-12-18 20:00:00', '2026-12-18 18:00:00'),
        (20002, 9801, ?, 'Private Rundown stream', 'irl', 'rtmp', 0, NULL, '2026-12-17 10:00:00', '2026-12-17 11:00:00', '2026-12-17 10:00:00'),
        (20003, 9801, ?, 'Mural painting', 'building', 'rtmp', 0, 'We painted a mural downtown. Then it rained.', '2026-12-16 10:00:00', '2026-12-16 12:00:00', '2026-12-16 10:00:00'),
        (20004, 9801, ?, 'Cooking night', 'irl', 'rtmp', 0, NULL, '2026-12-15 18:00:00', '2026-12-15 19:00:00', '2026-12-15 18:00:00'),
        (20005, 9801, ?, 'Hidden episode stream', 'irl', 'rtmp', 0, NULL, '2026-12-14 10:00:00', '2026-12-14 11:00:00', '2026-12-14 10:00:00'),
        (20006, 9801, ?, 'Out episode stream', 'irl', 'rtmp', 0, NULL, '2026-12-13 10:00:00', '2026-12-13 11:00:00', '2026-12-13 10:00:00'),
        (20007, 9801, ?, 'Private VOD stream', 'irl', 'rtmp', 0, NULL, '2026-12-12 10:00:00', '2026-12-12 11:00:00', '2026-12-12 10:00:00'),
        (20010, 9801, ?, 'Live now', 'irl', 'rtmp', 1, 'Current thing happening.', '2026-12-19 20:00:00', NULL, '2026-12-19 20:00:00'),
        (20020, 9803, ?, 'Other channel stream', 'irl', 'rtmp', 0, NULL, '2026-12-18 10:00:00', '2026-12-18 11:00:00', '2026-12-18 10:00:00'),
        (20030, 9802, ?, 'Opted out stream', 'irl', 'rtmp', 0, NULL, '2026-12-18 10:00:00', '2026-12-18 11:00:00', '2026-12-18 10:00:00')`)
        .run(ch1.id, ch1.id, ch1.id, ch1.id, ch1.id, ch1.id, ch1.id, ch1.id, ch3.id, ch2.id);

    await raw.prepare(`INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, aired_at, status) VALUES
        (20001, 9801, 'Robot arm build', 'We built a robot arm.', NULL, '2026-12-18 20:00:00', 'live'),
        (20002, 9801, 'Private episode', 'Secret plans.', NULL, '2026-12-17 11:00:00', 'live'),
        (20005, 9801, 'Hidden episode', 'Must never appear.', NULL, '2026-12-14 11:00:00', 'hidden'),
        (20006, 9801, 'Out episode', 'Opted out old take.', NULL, '2026-12-13 11:00:00', 'out'),
        (20007, 9801, 'Private VOD episode', 'VOD is only me.', NULL, '2026-12-12 11:00:00', 'live'),
        (20020, 9803, 'Other channel episode', 'Another streamer.', NULL, '2026-12-18 11:00:00', 'live'),
        (20030, 9802, 'Opted out episode', 'Hidden by opt-out.', NULL, '2026-12-18 11:00:00', 'live')`).run();

    await raw.prepare(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES
        ('live', 'rundown-episode', '20002', '{}'::jsonb, 'private')`).run();
    await raw.prepare(`INSERT INTO rundown_visibility (stream_id, vod_audience) VALUES (20007, 'private')`).run();
    await raw.prepare(`INSERT INTO arena_opt_outs (user_id) VALUES (9802)`).run();

    await raw.prepare(`INSERT INTO rundown_topics (id, slug, title, kind, first_seen_at, last_seen_at, status)
        OVERRIDING SYSTEM VALUE VALUES (30001, 'pasta', 'Pasta', 'life', '2026-12-15 18:00:00', '2026-12-15 18:00:00', 'live')`).run();
    await raw.prepare(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, said_at, status)
        VALUES (20004, 9801, 30001, 0, 60, 'Boiling noodles', 'Boiled noodles for dinner', 'al dente is law', '2026-12-15 18:30:00', 'live')`).run();

    const ps = require('../server/ai/viewers/past-streams');
    const items = await ps.loadPastStreams(9801, { excludeStreamId: 20010 });
    assert.deepStrictEqual(items.map((i) => i.id), [20001, 20003, 20004],
        'public episode first, ended stream overview next, public take fallback last; private/hidden/out/current/other excluded');
    assert.deepStrictEqual(items[0], { id: 20001, title: 'Robot arm build', at: '2026-12-18', summary: 'We built a robot arm.' });
    assert.deepStrictEqual(items[1], { id: 20003, title: 'Mural painting', at: '2026-12-16', summary: 'We painted a mural downtown.' });
    assert.match(items[2].summary, /Pasta: Boiled noodles for dinner take: al dente is law/);
    assert.strictEqual((await ps.loadPastStreams(9801, { excludeStreamId: 20001 })).length, 2,
        'the excluded stream is omitted');
    assert.deepStrictEqual(await ps.loadPastStreams(9802), [], 'an opted-out streamer gets no Rundown history');
    assert.deepStrictEqual(await ps.loadPastStreams(9803), [{ id: 20020, title: 'Other channel episode', at: '2026-12-18', summary: 'Another streamer.' }],
        'each channel only reads its own streams');
    assert.deepStrictEqual(await ps.loadPastStreams(0), []);
    assert.deepStrictEqual(await ps.loadPastStreams(9801, { limit: 1 }), [items[0]], 'a smaller limit is honored');

    const digest = ps.formatDigest(items);
    assert.ok(digest.startsWith('Real past streams on this channel: "Robot arm build" (2026-12-18): We built a robot arm.'), digest);
    assert.ok(digest.includes('"Mural painting" (2026-12-16)'), 'the next past stream is included while it fits');
    assert.ok(digest.length <= ps.MAX_DIGEST, 'digest is bounded');
    assert.ok(!digest.includes('Private') && !digest.includes('Hidden') && !digest.includes('secret') && digest.toLowerCase().indexOf('opted') === -1, 'private and hidden rows never enter the digest');
    assert.strictEqual(ps.formatDigest([]), '');
    assert.ok(ps.formatDigest([{ title: 'x'.repeat(80), summary: 'y'.repeat(200) }]).length <= ps.MAX_DIGEST, 'a long item is clipped');

    const combined = ps.memoryWithHistory('old memory '.repeat(120), digest);
    assert.ok(combined.startsWith(digest), 'past streams lead the memory so the AI fold keeps them in its 700-char window');
    assert.ok(combined.length <= ps.PERSONA_MEMORY_LIMIT, `combined length ${combined.length} fits 700`);
    assert.ok(combined.includes('old memory old memory'), 'old memory follows the past streams');
    assert.strictEqual(ps.memoryWithHistory('keep me', ''), 'keep me', 'no history leaves the old memory as it was');
    assert.ok(ps.memoryWithHistory('keep me', 'Real past streams on this channel: "X".').endsWith(' keep me'));

    // The fold includes the public past streams in each bot's memory input and persists the updated memory.
    const bot = await db.createChannelAiBot({
        channel_user_id: 9801, username: 'oldhead_bot', display_name: 'Oldhead', source: 'ambient',
        persona_json: { character: { label: 'oldhead', blurb: 'references past streams' }, style: { rules: 'lowercase' } },
        brain_json: { memory: 'Earlier we played chess.', timeline: [] },
    });
    const worker = {
        userId: 9801, streamId: 20010, bots: [bot],
        botLines: new Map([[bot.id, ['first line', 'second line', 'third line']]]), settings: {},
    };
    const aiRun = require('../server/ai/viewers/ai-run');
    const origRun = aiRun.viewerRun;
    const foldPath = require.resolve('../server/ai/viewers/fold');
    let seen = null;
    aiRun.viewerRun = async (workflow, input) => {
        seen = { workflow, input };
        return { output: { memories: [{ bot: 'oldhead_bot', memory: 'Remembered the robot arm stream.' }], channel_memory: 'robot arm bits' },
            cost: 0.01, usage: { input: 100, output: 20 }, model: 'stub' };
    };
    delete require.cache[foldPath];
    const fold = require(foldPath);
    try {
        const res = await fold.foldAll(worker, { provider: null });
        assert.strictEqual(res.updated, 1);
        assert.strictEqual(seen.workflow, 'live.viewers.fold');
        assert.strictEqual(seen.input.personas.length, 1);
        const memory = seen.input.personas[0].memory;
        assert.ok(memory.startsWith('Real past streams on this channel: "Robot arm build" (2026-12-18)'), 'past streams reach the fold input');
        assert.ok(memory.includes('Earlier we played chess.'), 'the old memory is still sent');
        assert.ok(memory.length <= 700, 'fold persona memory fits the AI template window');
        assert.ok(!memory.includes('Private episode') && !memory.includes('Hidden episode') && !memory.includes('Out episode'), 'never private or hidden');
        assert.strictEqual(JSON.parse((await db.getChannelAiBot(bot.id)).brain_json).memory, 'Remembered the robot arm stream.',
            'updated memory persists on the bot');
        assert.deepStrictEqual(worker.botLines.get(bot.id), [], 'folded bot lines clear');
    } finally {
        aiRun.viewerRun = origRun;
    }

    // An opted-out channel folds with its old memory untouched by any past-stream line.
    const bot2 = await db.createChannelAiBot({
        channel_user_id: 9802, username: 'quiet_bot', display_name: 'Quiet', source: 'ambient',
        persona_json: {}, brain_json: { memory: 'Nothing new.', timeline: [] },
    });
    const worker2 = { userId: 9802, streamId: 0, bots: [bot2], botLines: new Map([[bot2.id, ['a', 'b', 'c']]]), settings: {} };
    aiRun.viewerRun = async (workflow, input) => {
        seen = { workflow, input };
        return { output: { memories: [{ bot: 'quiet_bot', memory: 'Still quiet.' }], channel_memory: '' }, cost: 0, usage: {}, model: 'stub' };
    };
    delete require.cache[foldPath];
    const fold2 = require(foldPath);
    try {
        await fold2.foldAll(worker2, { provider: null });
        assert.strictEqual(seen.input.personas[0].memory, 'Nothing new.', 'opted-out channel sends no past-stream digest');
    } finally {
        aiRun.viewerRun = origRun;
        delete require.cache[foldPath];
    }

    console.log('ai-viewers-past-streams: public past episodes/overviews/takes feed the bounded fold memory; private/hidden/opted-out/other excluded; memory persists');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
