'use strict';
/**
 * AI viewers V4 — real past streams in the memory fold (server/ai/viewers/past-streams.js + fold.js).
 * Only the channel's own public Rundown episodes / takes and ended streams' AI overviews reach each bot's
 * persisted memory: private share audiences, non-public or unverified recording audiences (including the
 * normal private-at-creation path), an unregistered episode under an "Only me" default, deleted write-ups,
 * non-live parent episodes, hidden/out rows and another channel's streams never do; an opted-out streamer gets no
 * past-stream memory; stored history stops contributing once its source becomes ineligible; the bounded line and
 * old memory stay inside OpenVibe.AI's 700-char fold window (and the digest never exceeds its cap), and the fold
 * saves the updated memory.
 */
const assert = require('assert');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE
        VALUES (9801, 'pastmem', 'Past Memory', ?), (9802, 'optedout', 'Opted Out', ?), (9803, 'otherchannel', 'Other Channel', ?),
               (9804, 'privatechan', 'Private Channel', ?), (9805, 'deletedchan', 'Deleted Channel', ?)`)
        .run('a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32), 'd'.repeat(32), 'e'.repeat(32));
    await db.ensureChannel(9801);
    await db.ensureChannel(9802);
    await db.ensureChannel(9803);
    await db.ensureChannel(9804);
    await db.ensureChannel(9805);
    await db.run("UPDATE channels SET default_vod_visibility = 'private' WHERE user_id = 9804");
    const ch1 = await db.getChannelByUserId(9801);
    const ch2 = await db.getChannelByUserId(9802);
    const ch3 = await db.getChannelByUserId(9803);
    const ch4 = await db.getChannelByUserId(9804);
    const ch5 = await db.getChannelByUserId(9805);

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

    // Channel 9804: normal private-at-creation (channel default private) and a stale public mirror.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, ai_overview, started_at, ended_at, created_at)
        OVERRIDING SYSTEM VALUE VALUES
        (20040, 9804, ?, 'Private at creation overview', 'irl', 'rtmp', 0, 'Secret private overview.', '2026-12-19 10:00:00', '2026-12-19 11:00:00', '2026-12-19 10:00:00'),
        (20041, 9804, ?, 'Private default episode', 'irl', 'rtmp', 0, NULL, '2026-12-18 10:00:00', '2026-12-18 11:00:00', '2026-12-18 10:00:00'),
        (20043, 9804, ?, 'Stale mirror stream', 'irl', 'rtmp', 0, 'Media made this private later.', '2026-12-17 10:00:00', '2026-12-17 11:00:00', '2026-12-17 10:00:00'),
        (20044, 9804, ?, 'Recorder private stream', 'irl', 'rtmp', 0, NULL, '2026-12-16 10:00:00', '2026-12-16 11:00:00', '2026-12-16 10:00:00')`)
        .run(ch4.id, ch4.id, ch4.id, ch4.id);
    await raw.prepare(`INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, aired_at, status) VALUES
        (20041, 9804, 'Private default episode', 'No recording linkage, still private channel default.', NULL, '2026-12-18 11:00:00', 'live')`).run();
    await raw.prepare(`INSERT INTO rundown_visibility (stream_id, vod_audience) VALUES (20043, 'public')`).run();

    // Channel 9805: deletion markers and non-live parent episodes suppress every fallback source.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, ai_overview, started_at, ended_at, created_at)
        OVERRIDING SYSTEM VALUE VALUES
        (20050, 9805, ?, 'Deleted episode stream', 'irl', 'rtmp', 0, 'Deleted overview must never appear.', '2026-12-18 10:00:00', '2026-12-18 11:00:00', '2026-12-18 10:00:00'),
        (20052, 9805, ?, 'Deleted take stream', 'irl', 'rtmp', 0, NULL, '2026-12-17 10:00:00', '2026-12-17 11:00:00', '2026-12-17 10:00:00'),
        (20053, 9805, ?, 'Hidden parent overview stream', 'irl', 'rtmp', 0, 'Hidden parent overview text.', '2026-12-16 10:00:00', '2026-12-16 11:00:00', '2026-12-16 10:00:00'),
        (20054, 9805, ?, 'Out parent take stream', 'irl', 'rtmp', 0, NULL, '2026-12-15 10:00:00', '2026-12-15 11:00:00', '2026-12-15 10:00:00')`)
        .run(ch5.id, ch5.id, ch5.id, ch5.id);
    await raw.prepare(`INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, aired_at, status) VALUES
        (20050, 9805, 'Deleted episode', 'Deleted logline.', NULL, '2026-12-18 11:00:00', 'live'),
        (20053, 9805, 'Hidden parent', 'Hidden parent logline.', NULL, '2026-12-16 11:00:00', 'hidden'),
        (20054, 9805, 'Out parent', 'Out parent logline.', NULL, '2026-12-15 11:00:00', 'out')`).run();
    await raw.prepare(`INSERT INTO rundown_visibility (stream_id, vod_audience) VALUES (20050, 'public'), (20053, 'public')`).run();
    await raw.prepare(`INSERT INTO rundown_deleted (stream_id, user_id) VALUES (20052, 9805)`).run();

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
        VALUES (20004, 9801, 30001, 0, 60, 'Boiling noodles', 'Boiled noodles for dinner', 'al dente is law', '2026-12-15 18:30:00', 'live'),
               (20052, 9805, 30001, 0, 60, 'Deleted take', 'A deleted take text', 'never shown', '2026-12-17 18:30:00', 'live'),
               (20054, 9805, 30001, 0, 60, 'Out parent take', 'An out-parent take text', 'never shown', '2026-12-15 18:30:00', 'live')`).run();

    // Fresh Media authority stand-in: these streams currently have a public, finished recording.
    const lookups = require('../server/media-proxy/lookups');
    const origPublicParts = lookups.publicPartsForStreams;
    let verifiedPublic = new Set([20003, 20050, 20053]);
    lookups.publicPartsForStreams = async (ids) => {
        const map = new Map();
        for (const id of ids) {
            const n = Number(id);
            map.set(n, verifiedPublic.has(n) ? [{ id: n * 10 + 1, stream_id: n, visibility: 'public' }] : []);
        }
        return map;
    };

    try {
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

        // Private-at-creation and stale mirrors: neither absent nor stale public mirror rows count as proof.
        assert.deepStrictEqual(await ps.loadPastStreams(9804), [],
            'private-default channel, absent mirror, and stale public mirror all stay out');

        // The normal recording creation paths seed the mirror (recorder and Media vod.ready).
        const outcomes = require('../server/media-proxy/outcomes');
        await outcomes.apply('vod.ready', { id: 9401, stream_id: 20040, visibility: 'private', duration: 60 });
        assert.strictEqual((await db.get('SELECT vod_audience FROM rundown_visibility WHERE stream_id = 20040')).vod_audience, 'private',
            'Media vod.ready seeds the private recording audience');
        const media = require('../server/media-client');
        const origCreateVod = media.createVod;
        media.createVod = async () => ({ id: 9402 });
        try {
            const recorder = require('../server/streaming/recorder');
            const stream44 = await db.getStreamById(20044);
            await recorder._createVod(20044, stream44, { mode: 'vod', clipsOnly: false, type: 'rtp', protocol: 'webrtc', part: 1 }, {});
        } finally { media.createVod = origCreateVod; }
        assert.strictEqual((await db.get('SELECT vod_audience FROM rundown_visibility WHERE stream_id = 20044')).vod_audience, 'private',
            'the recorder seeds the visibility the channel/slot setting gave the recording');
        assert.deepStrictEqual(await ps.loadPastStreams(9804), [], 'seeded private recordings remain excluded');

        // A later part is created with the channel default (private here) but must not overwrite the audience the
        // owner already gave the stream's recording: creation and vod.ready only seed a missing mirror row.
        const visibility = require('../server/rundown/visibility');
        await visibility.noteVodChange(9402, 20044, 'public');
        media.createVod = async () => ({ id: 9403 });
        try {
            const recorder = require('../server/streaming/recorder');
            await recorder._createVod(20044, await db.getStreamById(20044), { mode: 'vod', clipsOnly: false, type: 'rtp', protocol: 'webrtc', part: 2 }, {});
        } finally { media.createVod = origCreateVod; }
        assert.strictEqual((await db.get('SELECT vod_audience FROM rundown_visibility WHERE stream_id = 20044')).vod_audience, 'public',
            'a new private-by-default part leaves the public audience of part 1 alone');
        await outcomes.apply('vod.ready', { id: 9403, stream_id: 20044, visibility: 'private', duration: 30 });
        assert.strictEqual((await db.get('SELECT vod_audience FROM rundown_visibility WHERE stream_id = 20044')).vod_audience, 'public',
            "a later part's ready event does not overwrite the stream's audience either");
        await outcomes.apply('object.visibility_changed', { kind: 'vod', object_id: 9402, stream_id: 20044, visibility: 'private' });
        assert.strictEqual((await db.get('SELECT vod_audience FROM rundown_visibility WHERE stream_id = 20044')).vod_audience, 'private',
            'a real visibility change still overwrites');

        // vod.ready with only the old is_public flag: 0/false/'0' is private (mediaAudience maps it), 1 is public,
        // and a null or missing flag says nothing (Number(null) is 0: it must not be read as private).
        const flagStreams = [[20045, 0, 'private'], [20046, false, 'private'], [20047, '0', 'private'], [20048, 1, 'public'], [20049, null, null], [20039, undefined, null]];
        for (const [sid] of flagStreams) {
            await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, started_at, ended_at, created_at)
                OVERRIDING SYSTEM VALUE VALUES (?, 9804, ?, 'Flag stream', 'irl', 'rtmp', 0, '2026-12-01 10:00:00', '2026-12-01 11:00:00', '2026-12-01 10:00:00')`).run(sid, ch4.id);
        }
        for (const [sid, flag, want] of flagStreams) {
            const data = { id: 9500 + (sid % 100), stream_id: sid, duration: 10 };
            if (flag !== undefined) data.is_public = flag;
            await outcomes.apply('vod.ready', data);
            const row = await db.get('SELECT vod_audience FROM rundown_visibility WHERE stream_id = ?', [sid]);
            assert.strictEqual(row ? row.vod_audience : null, want, `is_public ${JSON.stringify(flag)} seeds ${want}`);
        }
        assert.strictEqual(visibility.mediaAudience('private'), 'private', "mediaAudience maps the flag's 'private'");
        assert.strictEqual(visibility.mediaAudience('public'), 'public', "mediaAudience maps the flag's 'public'");

        // Deleted write-ups and non-live parent episodes suppress stream and take fallbacks across sources.
        const del = require('../server/rundown/delete');
        assert.ok((await ps.loadPastStreams(9805)).some((i) => i.id === 20050), 'before deletion the public overview is eligible');
        await del.deleteEpisode(20050, { id: 9805 });
        assert.deepStrictEqual(await ps.loadPastStreams(9805), [],
            'deleted episode marker and hidden/out parent episodes suppress overview and take fallbacks');

        // An episode with no share row (its registration failed, or it is older than sharing) is read with its
        // streamer's default audience, as the Rundown pages read it: with "Only me" its episode and takes stay out of
        // the fold even though Media calls the recording public. A stream with no Rundown write-up is not affected.
        await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE
            VALUES (9806, 'onlymedefault', 'Only Me Default', ?)`).run('f'.repeat(32));
        await db.ensureChannel(9806);
        const ch6 = await db.getChannelByUserId(9806);
        await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, ai_overview, started_at, ended_at, created_at)
            OVERRIDING SYSTEM VALUE VALUES
            (20060, 9806, ?, 'Unregistered episode stream', 'irl', 'rtmp', 0, 'Unregistered overview.', '2026-12-18 10:00:00', '2026-12-18 11:00:00', '2026-12-18 10:00:00'),
            (20061, 9806, ?, 'Plain stream', 'irl', 'rtmp', 0, 'A plain stream overview.', '2026-12-17 10:00:00', '2026-12-17 11:00:00', '2026-12-17 10:00:00')`)
            .run(ch6.id, ch6.id);
        await raw.prepare(`INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, aired_at, status) VALUES
            (20060, 9806, 'Unregistered episode', 'Only the streamer may read this.', NULL, '2026-12-18 11:00:00', 'live')`).run();
        await raw.prepare(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, said_at, status)
            VALUES (20060, 9806, 30001, 0, 60, 'Unregistered take', 'An unregistered take', 'only me', '2026-12-18 10:30:00', 'live')`).run();
        await raw.prepare("INSERT INTO rundown_prefs (user_id, default_audience) VALUES (9806, 'private')").run();
        verifiedPublic.add(20060);
        verifiedPublic.add(20061);
        assert.deepStrictEqual((await ps.loadPastStreams(9806)).map((i) => i.id), [20061],
            'no share row and an Only me default: the episode, its take and its overview stay out; the plain stream stays in');
        const unregistered = await ps.sourceStatus(9806, [20060, 20061]);
        assert.ok(unregistered.withdrawn.has(20060) && unregistered.eligible.has(20061),
            'a stored memory built on the unregistered episode is withdrawn');
        await raw.prepare(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES
            ('live', 'rundown-episode', '20060', '{}'::jsonb, 'public')`).run();
        assert.deepStrictEqual((await ps.loadPastStreams(9806)).map((i) => i.id), [20060, 20061],
            'once registered, the episode\'s own setting (Everyone here) decides, not the default');
        await db.run("DELETE FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = '20060'");
        await db.run("UPDATE rundown_prefs SET default_audience = 'public' WHERE user_id = 9806");
        assert.deepStrictEqual((await ps.loadPastStreams(9806)).map((i) => i.id), [20060, 20061],
            'an Everyone default reads the unregistered episode as Everyone, as before');

        const digest = ps.formatDigest(items);
        assert.ok(digest.startsWith('Real past streams on this channel: "Robot arm build" (2026-12-18): We built a robot arm.'), digest);
        assert.ok(digest.includes('"Mural painting" (2026-12-16)'), 'the next past stream is included while it fits');
        assert.ok(digest.length <= ps.MAX_DIGEST, 'digest is bounded');
        assert.ok(!digest.includes('Private') && !digest.includes('Hidden') && !digest.includes('secret') && digest.toLowerCase().indexOf('opted') === -1, 'private and hidden rows never enter the digest');
        assert.strictEqual(ps.formatDigest([]), '');
        assert.ok(ps.formatDigest([{ title: 'x'.repeat(80), summary: 'y'.repeat(200) }]).length <= ps.MAX_DIGEST, 'a long item is clipped');
        for (let cap = 40; cap <= 300; cap++) {
            const capped = ps.formatDigest([
                { title: 'T'.repeat(40), at: '2026-12-18', summary: 'S'.repeat(72) },
                { title: 'U'.repeat(40), at: '2026-12-17', summary: 'V'.repeat(72) },
                { title: 'W'.repeat(40), at: '2026-12-16', summary: 'X'.repeat(72) },
            ], cap);
            assert.ok(capped.length <= cap, `digest cap ${cap} exceeded by ${capped.length - cap}: ${capped}`);
        }

        const combined = ps.memoryWithHistory('old memory '.repeat(120), digest);
        assert.ok(combined.startsWith(digest), 'past streams lead the memory so the AI fold keeps them in their 700-char window');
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
        let foldOutput = { memories: [{ bot: 'oldhead_bot', memory: 'Remembered the robot arm stream.' }], channel_memory: 'robot arm bits' };
        aiRun.viewerRun = async (workflow, input) => {
            seen = { workflow, input };
            return { output: foldOutput, cost: 0.01, usage: { input: 100, output: 20 }, model: 'stub' };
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
            const firstBrain = JSON.parse((await db.getChannelAiBot(bot.id)).brain_json);
            assert.strictEqual(firstBrain.memory, 'Remembered the robot arm stream.', 'updated memory persists on the bot');
            assert.ok(firstBrain.past_stream_ids.includes(20001), 'persisted memory records the past-stream sources it may contain');
            assert.deepStrictEqual(worker.botLines.get(bot.id), [], 'folded bot lines clear');

            // Once a source in the stored memory becomes ineligible, that old memory stops reaching the provider.
            await del.markDeleted(20001, 9801);
            const context = require('../server/ai/context');
            const livePrefix = await context.stablePrefix({
                userId: 9801, stream: await db.getStreamById(20010), bots: [await db.getChannelAiBot(bot.id)],
                settings: { channel_memory: 'robot arm bits', runtime: {} },
            });
            assert.ok(!livePrefix.text.includes('Remembered the robot arm stream.'), 'withdrawn source memory is withheld from live prompts');
            assert.ok(!livePrefix.text.includes('robot arm bits'), 'withdrawn channel memory is withheld from live prompts');
            worker.bots = [await db.getChannelAiBot(bot.id)];
            worker.botLines.set(bot.id, ['fourth line', 'fifth line', 'sixth line']);
            foldOutput = { memories: [{ bot: 'oldhead_bot', memory: 'Fresh after cleanup.' }], channel_memory: '' };
            const res2 = await fold.foldAll(worker, { provider: null });
            assert.strictEqual(res2.updated, 1);
            const memory2 = seen.input.personas[0].memory;
            assert.ok(!memory2.includes('Earlier we played chess.') && !memory2.includes('Remembered the robot arm stream.'),
                'withdrawn source memory no longer contributes to the next prompt');
            assert.ok(!memory2.includes('Robot arm build'), 'the deleted source is absent from the fresh digest');
            assert.strictEqual(seen.input.channel_memory, '', 'withdrawn channel memory is cleared before the prompt');
            const secondBrain = JSON.parse((await db.getChannelAiBot(bot.id)).brain_json);
            assert.strictEqual(secondBrain.memory, 'Fresh after cleanup.');
            assert.ok(!secondBrain.past_stream_ids.includes(20001), 'withdrawn source id is dropped from provenance');

            // If the fold produces no memory update, the invalidated stored memory is cleared anyway.
            await del.markDeleted(20003, 9801);
            worker.bots = [await db.getChannelAiBot(bot.id)];
            worker.botLines.set(bot.id, ['seventh line', 'eighth line', 'ninth line']);
            foldOutput = { memories: [], channel_memory: '' };
            await fold.foldAll(worker, { provider: null });
            assert.ok(!seen.input.personas[0].memory.includes('Fresh after cleanup.'), 'invalidated memory is withheld even without a replacement');
            assert.strictEqual(JSON.parse((await db.getChannelAiBot(bot.id)).brain_json).memory, '', 'the stored derivative is cleared');

            // Media down or slow: an unknown source is not a withdrawn one. The memories built on it stay stored
            // (bot and channel), stay out of this prompt, and the fold output does not overwrite them.
            await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, ai_overview, started_at, ended_at, created_at)
                OVERRIDING SYSTEM VALUE VALUES (20008, 9801, ?, 'Kite day', 'irl', 'rtmp', 0, 'We flew kites at the beach.', '2026-12-01 10:00:00', '2026-12-01 11:00:00', '2026-12-01 10:00:00')`)
                .run(ch1.id);
            verifiedPublic = new Set([20008]);
            const kiteBot = await db.createChannelAiBot({
                channel_user_id: 9801, username: 'kite_bot', display_name: 'Kite', source: 'ambient', persona_json: {},
                brain_json: { memory: 'Remembers the kite day.', past_stream_ids: [20008], timeline: [] },
            });
            await db.mergeChannelAiConfigSettings(9801, (current) => ({ ...current, channel_memory: 'kite bits', past_stream_ids: [20008] }));

            const status = await ps.sourceStatus(9801, [20008, 20001, 20004], { verifyPublic: async () => new Map() });
            assert.deepStrictEqual([...status.unknown], [20008], 'an empty Media answer leaves the recorded source unknown');
            assert.deepStrictEqual([...status.withdrawn], [20001], 'the deleted marker is withdrawn');
            assert.deepStrictEqual([...status.eligible], [20004], 'a source with no recording and a public default is eligible');
            const partial = new Map([[20008, []]]); partial.incomplete = new Set([20008]);
            assert.deepStrictEqual([...(await ps.sourceStatus(9801, [20008], { verifyPublic: async () => partial })).unknown], [20008],
                'an empty first page that may not hold every part is not an answer');
            assert.deepStrictEqual([...(await ps.sourceStatus(9801, [20008], { verifyPublic: async () => { throw new Error('down'); } })).unknown], [20008],
                'a failed Media call is unknown');
            assert.deepStrictEqual([...(await ps.sourceStatus(9801, [20008], { verifyPublic: async () => new Map([[20008, []]]) })).withdrawn], [20008],
                'Media answering with no public recording is withdrawn');

            const stubbed = lookups.publicPartsForStreams;
            lookups.publicPartsForStreams = async () => new Map();   // Media down: nothing known this time
            const kiteWorker = {
                userId: 9801, streamId: 20010, bots: [await db.getChannelAiBot(bot.id), kiteBot],
                botLines: new Map([[bot.id, ['l1', 'l2', 'l3']], [kiteBot.id, ['k1', 'k2', 'k3']]]), settings: {},
            };
            foldOutput = { memories: [{ bot: 'oldhead_bot', memory: 'Oldhead after outage.' }, { bot: 'kite_bot', memory: 'Overwritten during outage.' }],
                channel_memory: 'outage bits' };
            try { await fold.foldAll(kiteWorker, { provider: null }); } finally { lookups.publicPartsForStreams = stubbed; }
            assert.deepStrictEqual(seen.input.personas.map((p) => p.username), ['oldhead_bot'], 'the unsettled memory is not sent');
            assert.strictEqual(seen.input.channel_memory, '', 'the unsettled channel memory is not sent');
            const keptBrain = JSON.parse((await db.getChannelAiBot(kiteBot.id)).brain_json);
            assert.strictEqual(keptBrain.memory, 'Remembers the kite day.', 'Media down keeps the bot memory stored');
            assert.deepStrictEqual(keptBrain.past_stream_ids, [20008], 'and its provenance');
            const keptSettings = JSON.parse((await db.getChannelAiConfig(9801)).settings_json);
            assert.strictEqual(keptSettings.channel_memory, 'kite bits', 'Media down keeps the channel memory stored');
            assert.deepStrictEqual(keptSettings.past_stream_ids, [20008]);
            assert.strictEqual(kiteWorker.botLines.get(kiteBot.id).length, 3, "the unsettled bot's lines wait for the next fold");
            assert.strictEqual(JSON.parse((await db.getChannelAiBot(bot.id)).brain_json).memory, 'Oldhead after outage.', 'other bots still fold');

            // Media back and answering: the memory returns to the prompt.
            kiteWorker.bots = [await db.getChannelAiBot(bot.id), await db.getChannelAiBot(kiteBot.id)];
            kiteWorker.botLines.set(bot.id, ['l4', 'l5', 'l6']);
            foldOutput = { memories: [], channel_memory: '' };
            await fold.foldAll(kiteWorker, { provider: null });
            const kiteSent = seen.input.personas.find((p) => p.username === 'kite_bot');
            assert.ok(kiteSent && kiteSent.memory.includes('Remembers the kite day.'), 'a verified source lets the memory back in');
            assert.strictEqual(seen.input.channel_memory, 'kite bits');

            // Media positively answering "no public recording" withdraws it: now the memories are cleared.
            verifiedPublic = new Set();
            kiteWorker.botLines.set(kiteBot.id, ['k4', 'k5', 'k6']);
            await fold.foldAll(kiteWorker, { provider: null });
            assert.strictEqual(JSON.parse((await db.getChannelAiBot(kiteBot.id)).brain_json).memory, '', 'withdrawn by Media: cleared');
            assert.strictEqual(JSON.parse((await db.getChannelAiConfig(9801)).settings_json).channel_memory, '', 'channel memory cleared');

            // The live prompt's memory check is cached with the stable prefix: repeated calls do not re-query.
            await db.updateChannelAiBot(kiteBot.id, { brain_json: { memory: 'Back again.', past_stream_ids: [20004], timeline: [] } });
            const prefixBots = [await db.getChannelAiBot(kiteBot.id)];
            const holder = {};
            const origAll = db.all, origGet = db.get;
            let checks = 0;
            const count = (sql) => { if (/arena_opt_outs|rundown_deleted/.test(String(sql))) checks++; };
            db.all = function (sql, ...rest) { count(sql); return origAll.call(this, sql, ...rest); };
            db.get = function (sql, ...rest) { count(sql); return origGet.call(this, sql, ...rest); };
            let p1, p3;
            try {
                const args = { userId: 9801, stream: await db.getStreamById(20010), bots: prefixBots, settings: { runtime: {} }, cacheHolder: holder };
                p1 = await context.stablePrefix(args);
                const first = checks;
                assert.ok(first > 0, 'the first prefix checks the sources');
                await context.stablePrefix(args);
                await context.stablePrefix(args);
                assert.strictEqual(checks, first, 'later prefixes reuse the cached memory check');
                // Clearing the prefix (the engine does on every settings or bot change) clears the check with it.
                holder.stable = null;
                p3 = await context.stablePrefix(args);
                assert.ok(checks > first, 'a cleared prefix checks again');
            } finally { db.all = origAll; db.get = origGet; }
            assert.ok(p1.text.includes('Back again.') && p3.text.includes('Back again.'), 'an eligible memory reaches the prompt');
        } finally {
            aiRun.viewerRun = origRun;
            delete require.cache[foldPath];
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

        console.log('ai-viewers-past-streams: verified public past episodes/overviews/takes feed bounded fold memory; private/deleted/hidden/opted-out/other excluded; stored history decays; memory persists');
        process.exit(0);
    } finally {
        lookups.publicPartsForStreams = origPublicParts;
    }
})().catch((e) => { console.error(e); process.exit(1); });
