'use strict';
/**
 * AI viewers: the live prompt's channel memory ("Shared running bits") comes from the saved settings, not the running
 * worker's copy. The memory fold clears a channel memory whose past stream was withdrawn (write-up deleted, recording
 * made private) only in the database; the worker keeps the copy it loaded when the stream started. Before this, the
 * next prompt checked the now-empty saved sources, found nothing to withhold, and sent the worker's old copy: the
 * withdrawn stream was back in the AI viewers' prompt. A newer memory the fold saved reaches the prompt the same way.
 * A channel without its own channel memory inherits the admin's site-wide default; an explicitly cleared one does not.
 */
const assert = require('assert');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE
        VALUES (9811, 'savedmem', 'Saved Memory', ?)`).run('f'.repeat(32));
    await db.ensureChannel(9811);
    const ch = await db.getChannelByUserId(9811);
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, ai_overview, started_at, ended_at, created_at)
        OVERRIDING SYSTEM VALUE VALUES
        (20101, 9811, ?, 'Robot arm build', 'building', 'rtmp', 0, NULL, '2026-12-18 18:00:00', '2026-12-18 20:00:00', '2026-12-18 18:00:00'),
        (20102, 9811, ?, 'Live now', 'irl', 'rtmp', 1, NULL, '2026-12-19 20:00:00', NULL, '2026-12-19 20:00:00')`)
        .run(ch.id, ch.id);
    await raw.prepare(`INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, aired_at, status) VALUES
        (20101, 9811, 'Robot arm build', 'We built a robot arm.', NULL, '2026-12-18 20:00:00', 'live')`).run();
    await db.mergeChannelAiConfigSettings(9811, (current) => ({ ...current, channel_memory: 'robot arm bits', past_stream_ids: [20101] }));

    const lookups = require('../server/media-proxy/lookups');
    const origParts = lookups.publicPartsForStreams;
    lookups.publicPartsForStreams = async () => new Map();
    const aiRun = require('../server/ai/viewers/ai-run');
    const origRun = aiRun.viewerRun;
    aiRun.viewerRun = async () => ({ output: { memories: [{ bot: 'saved_bot', memory: 'Chatted about lunch.' }], channel_memory: '' }, cost: 0, usage: {}, model: 'stub' });
    try {
        const bot = await db.createChannelAiBot({
            channel_user_id: 9811, username: 'saved_bot', display_name: 'Saved', source: 'ambient',
            persona_json: {}, brain_json: { memory: '', timeline: [] },
        });
        // The running worker loaded the channel memory when the stream started.
        const workerSettings = { channel_memory: 'robot arm bits', runtime: {} };
        const context = require('../server/ai/context');
        const stream = await db.getStreamById(20102);
        const before = await context.stablePrefix({ userId: 9811, stream, bots: [bot], settings: workerSettings });
        assert.ok(before.text.includes('robot arm bits'), 'an eligible channel memory reaches the prompt');

        // The streamer deletes that stream's write-up; the next fold clears the channel memory in the database.
        await raw.prepare('INSERT INTO rundown_deleted (stream_id, user_id) VALUES (20101, 9811)').run();
        const fold = require('../server/ai/viewers/fold');
        await fold.foldAll({ userId: 9811, streamId: 20102, bots: [bot], botLines: new Map([[bot.id, ['a', 'b', 'c']]]), settings: workerSettings });
        const saved = JSON.parse((await db.getChannelAiConfig(9811)).settings_json);
        assert.strictEqual(saved.channel_memory, '', 'the fold cleared the withdrawn channel memory');

        const after = await context.stablePrefix({ userId: 9811, stream, bots: [await db.getChannelAiBot(bot.id)], settings: workerSettings });
        assert.ok(!after.text.includes('robot arm bits'), "the worker's old copy of a withdrawn channel memory never returns to the prompt");

        // A newer channel memory the fold saved is the one the prompt sends.
        await db.mergeChannelAiConfigSettings(9811, (current) => ({ ...current, channel_memory: 'lunch bits', past_stream_ids: [] }));
        const newer = await context.stablePrefix({ userId: 9811, stream, bots: [await db.getChannelAiBot(bot.id)], settings: workerSettings });
        assert.ok(newer.text.includes('Shared running bits in this chat: lunch bits'), 'the saved channel memory reaches the prompt');

        // The admin saves a site-wide channel memory default. A channel with its own key (even an explicitly cleared
        // one) keeps it; a channel without one inherits the default, as its resolved settings show it.
        await db.setSetting('ai_viewers_default_settings_json', JSON.stringify({ channel_memory: 'site bits' }));
        const settingsMod = require('../server/ai/viewers/settings');
        await db.mergeChannelAiConfigSettings(9811, (current) => ({ ...current, channel_memory: '', past_stream_ids: [] }));
        const cleared = await context.stablePrefix({ userId: 9811, stream, bots: [await db.getChannelAiBot(bot.id)], settings: await settingsMod.getSettings(9811) });
        assert.ok(!cleared.text.includes('Shared running bits in this chat'), 'an explicitly cleared channel memory stays empty');
        assert.ok(!cleared.text.includes('site bits'), 'an explicitly cleared channel memory does not inherit the site default');

        await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE
            VALUES (9812, 'sitemem', 'Site Memory', ?)`).run('e'.repeat(32));
        await db.ensureChannel(9812);
        const ch2 = await db.getChannelByUserId(9812);
        await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, started_at, created_at)
            OVERRIDING SYSTEM VALUE VALUES (20103, 9812, ?, 'Inherits', 'irl', 'rtmp', 1, '2026-12-19 20:00:00', '2026-12-19 20:00:00')`).run(ch2.id);
        const stream2 = await db.getStreamById(20103);
        const inheritSettings = await settingsMod.getSettings(9812);
        assert.strictEqual(inheritSettings.channel_memory, 'site bits', 'the resolved settings carry the site default');
        const noRow = await context.stablePrefix({ userId: 9812, stream: stream2, bots: [], settings: inheritSettings });
        assert.ok(noRow.text.includes('Shared running bits in this chat: site bits'), 'a channel with no settings row sends the site default');
        // An override row that does not set the channel memory still inherits it.
        await db.mergeChannelAiConfigSettings(9812, (current) => ({ ...current, tone: 'calm', past_stream_ids: [20101] }));
        const rowNoKey = await context.stablePrefix({ userId: 9812, stream: stream2, bots: [], settings: await settingsMod.getSettings(9812) });
        assert.ok(rowNoKey.text.includes('Shared running bits in this chat: site bits'), 'an override row without the key sends the site default');

        // The engine passes the worker itself as the cache holder, so the memory check is cached on it for up to 60 s.
        // Each case below primes that cache first, the way a running stream has it.
        await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE
            VALUES (9813, 'cachedmem', 'Cached Memory', ?)`).run('d'.repeat(32));
        await db.ensureChannel(9813);
        const ch3 = await db.getChannelByUserId(9813);
        await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, ai_overview, started_at, ended_at, created_at)
            OVERRIDING SYSTEM VALUE VALUES
            (20111, 9813, ?, 'Gear build', 'building', 'rtmp', 0, NULL, '2026-12-15 18:00:00', '2026-12-15 20:00:00', '2026-12-15 18:00:00'),
            (20113, 9813, ?, 'Kite day', 'irl', 'rtmp', 0, NULL, '2026-12-16 18:00:00', '2026-12-16 20:00:00', '2026-12-16 18:00:00'),
            (20114, 9813, ?, 'Beach walk', 'irl', 'rtmp', 0, 'We walked on the beach.', '2026-12-17 18:00:00', '2026-12-17 20:00:00', '2026-12-17 18:00:00'),
            (20112, 9813, ?, 'Live now', 'irl', 'rtmp', 1, NULL, '2026-12-19 20:00:00', NULL, '2026-12-19 20:00:00')`)
            .run(ch3.id, ch3.id, ch3.id, ch3.id);
        await raw.prepare(`INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, aired_at, status) VALUES
            (20111, 9813, 'Gear build', 'We built gears.', NULL, '2026-12-15 20:00:00', 'live'),
            (20113, 9813, 'Kite day', 'We flew kites.', NULL, '2026-12-16 20:00:00', 'live')`).run();
        const live3 = await db.getStreamById(20112);
        // The fold takes viewerRun when it loads: load it again after each stub.
        const foldPath = require.resolve('../server/ai/viewers/fold');
        const freshFold = () => { delete require.cache[foldPath]; return require(foldPath); };
        const prefixOf = (worker) => context.stablePrefix({ userId: worker.userId, stream: live3, bots: worker.bots, settings: worker.settings, cacheHolder: worker });

        // A fold that clears a withdrawn memory but returns null (the AI run gave no usable output): the engine then
        // neither refreshes its bots nor drops its cached prefix, so the cleared memories must not come back from it.
        await db.mergeChannelAiConfigSettings(9813, (current) => ({ ...current, channel_memory: 'gear bits', past_stream_ids: [20111] }));
        const gearBot = await db.createChannelAiBot({
            channel_user_id: 9813, username: 'gear_bot', display_name: 'Gear', source: 'ambient',
            persona_json: {}, brain_json: { memory: 'Remembers the gear stream.', past_stream_ids: [20111], timeline: [] },
        });
        const gearWorker = { userId: 9813, streamId: 20112, bots: [gearBot], botLines: new Map([[gearBot.id, ['a', 'b', 'c']]]),
            settings: { channel_memory: 'gear bits', runtime: {} } };
        const primed = await prefixOf(gearWorker);
        assert.ok(primed.text.includes('gear bits') && primed.text.includes('Remembers the gear stream.'), 'eligible memories reach the prompt');
        assert.ok(gearWorker.stable && gearWorker.stable.memories, 'the memory check is cached on the worker');
        await raw.prepare('INSERT INTO rundown_deleted (stream_id, user_id) VALUES (20111, 9813)').run();
        aiRun.viewerRun = async () => ({ output: null, cost: 0, usage: {}, model: 'stub' });
        assert.strictEqual(await freshFold().foldAll(gearWorker, { provider: null }), null, 'this fold returns null');
        const gearSaved = JSON.parse((await db.getChannelAiConfig(9813)).settings_json);
        assert.strictEqual(gearSaved.channel_memory, '', 'the fold cleared the withdrawn channel memory');
        assert.strictEqual(JSON.parse((await db.getChannelAiBot(gearBot.id)).brain_json).memory, '', 'and the withdrawn bot memory');
        const gearAfter = await prefixOf(gearWorker);
        assert.ok(!gearAfter.text.includes('gear bits'), 'a cleared channel memory never returns from the cached check');
        assert.ok(!gearAfter.text.includes('Remembers the gear stream.'), 'a cleared bot memory never returns from the worker copy or the cached check');

        // A fold that clears the withdrawn channel memory and returns null before the AI run (its only bot's memory
        // cannot be settled with Media now, so nothing is folded).
        await db.mergeChannelAiConfigSettings(9813, (current) => ({ ...current, channel_memory: 'kite bits', past_stream_ids: [20113] }));
        const beachBot = await db.createChannelAiBot({
            channel_user_id: 9813, username: 'beach_bot', display_name: 'Beach', source: 'ambient',
            persona_json: {}, brain_json: { memory: 'Remembers the beach.', past_stream_ids: [20114], timeline: [] },
        });
        const kiteWorker = { userId: 9813, streamId: 20112, bots: [beachBot], botLines: new Map([[beachBot.id, ['a', 'b', 'c']]]),
            settings: { channel_memory: 'kite bits', runtime: {} } };
        assert.ok((await prefixOf(kiteWorker)).text.includes('kite bits'), 'the eligible channel memory reaches the prompt');
        await raw.prepare('INSERT INTO rundown_deleted (stream_id, user_id) VALUES (20113, 9813)').run();
        let ran = false;
        aiRun.viewerRun = async () => { ran = true; return { output: { memories: [], channel_memory: '' }, cost: 0, usage: {}, model: 'stub' }; };
        assert.strictEqual(await freshFold().foldAll(kiteWorker, { provider: null }), null, 'this fold returns null');
        assert.strictEqual(ran, false, 'before any AI run');
        assert.strictEqual(JSON.parse((await db.getChannelAiConfig(9813)).settings_json).channel_memory, '', 'the channel memory was cleared');
        assert.ok(!(await prefixOf(kiteWorker)).text.includes('kite bits'), 'and it never returns from the cached check');

        // No fold at all: a newer saved channel memory, and a new site-wide default, reach a primed prompt at once.
        await db.mergeChannelAiConfigSettings(9813, (current) => ({ ...current, channel_memory: 'newer bits', past_stream_ids: [] }));
        assert.ok((await prefixOf(kiteWorker)).text.includes('Shared running bits in this chat: newer bits'), 'a newer saved memory replaces the cached one');

        // Media answers that a bot memory's past stream has no public recording any more: the fold clears that bot's
        // memory and returns null. The local check alone still finds the stream public, so only the fold can tell the
        // worker; its copy of the bot must not keep sending the cleared memory.
        await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, ai_overview, started_at, ended_at, created_at)
            OVERRIDING SYSTEM VALUE VALUES (20115, 9813, ?, 'Sand castle', 'irl', 'rtmp', 0, 'We built a sand castle.', '2026-12-18 10:00:00', '2026-12-18 11:00:00', '2026-12-18 10:00:00')`)
            .run(ch3.id);
        const sandBot = await db.createChannelAiBot({
            channel_user_id: 9813, username: 'sand_bot', display_name: 'Sand', source: 'ambient',
            persona_json: {}, brain_json: { memory: 'Remembers the sand castle.', past_stream_ids: [20115], timeline: [] },
        });
        const sandWorker = { userId: 9813, streamId: 20112, bots: [sandBot], botLines: new Map([[sandBot.id, ['a', 'b', 'c']]]),
            settings: { channel_memory: 'newer bits', runtime: {} } };
        assert.ok((await prefixOf(sandWorker)).text.includes('Remembers the sand castle.'), 'the eligible bot memory reaches the prompt');
        lookups.publicPartsForStreams = async (ids) => new Map((ids || []).map((id) => [id, []]));
        aiRun.viewerRun = async () => ({ output: null, cost: 0, usage: {}, model: 'stub' });
        try {
            assert.strictEqual(await freshFold().foldAll(sandWorker, { provider: null }), null, 'this fold returns null');
        } finally { lookups.publicPartsForStreams = async () => new Map(); }
        assert.strictEqual(JSON.parse((await db.getChannelAiBot(sandBot.id)).brain_json).memory, '', 'Media withdrew it: the fold cleared it');
        const sandAfter = await prefixOf(sandWorker);
        assert.ok(!sandAfter.text.includes('Remembers the sand castle.'), "the worker's copy of a cleared bot memory never returns to the prompt");
        assert.ok(sandAfter.text.includes('newer bits'), 'the channel memory it did not touch stays');
        const siteWorker = { userId: 9812, streamId: 20103, bots: [], settings: await settingsMod.getSettings(9812) };
        const sitePrefix = () => context.stablePrefix({ userId: 9812, stream: stream2, bots: [], settings: siteWorker.settings, cacheHolder: siteWorker });
        assert.ok((await sitePrefix()).text.includes('Shared running bits in this chat: site bits'), 'the site default reaches the prompt');
        await db.setSetting('ai_viewers_default_settings_json', JSON.stringify({ channel_memory: 'new site bits' }));
        assert.ok((await sitePrefix()).text.includes('Shared running bits in this chat: new site bits'), 'a new site default replaces the cached one');

        // An unreadable settings row sends no channel memory, cached or not.
        const origCfg = db.getChannelAiConfig;
        db.getChannelAiConfig = async () => { throw new Error('db down'); };
        try {
            assert.ok(!(await sitePrefix()).text.includes('Shared running bits in this chat'), 'a failed read sends no channel memory');
        } finally { db.getChannelAiConfig = origCfg; }
    } finally {
        lookups.publicPartsForStreams = origParts;
        aiRun.viewerRun = origRun;
        delete require.cache[require.resolve('../server/ai/viewers/fold')];
    }
    console.log('ai-viewers-channel-memory-saved: live prompts send the saved channel memory; a withdrawn one never comes back');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
