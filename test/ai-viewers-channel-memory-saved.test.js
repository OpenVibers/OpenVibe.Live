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
    } finally {
        lookups.publicPartsForStreams = origParts;
        aiRun.viewerRun = origRun;
    }
    console.log('ai-viewers-channel-memory-saved: live prompts send the saved channel memory; a withdrawn one never comes back');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
