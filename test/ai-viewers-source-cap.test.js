'use strict';
/**
 * AI viewers: a saved memory cites at most MAX_SOURCES past streams (brain_json / settings_json past_stream_ids).
 * Before the cap, every fold kept the old sources and added the current ones, so a channel that streams on and on
 * grew the list without end; each fold asks Media about every source (one request per stream, six at a time, within
 * 3 s), and once the list outgrew that, the memory stayed "not known" on every fold and never updated again.
 * Now a memory that would pass the cap starts over from the current streams (no source is dropped while its words
 * remain, so a withdrawn stream still clears it); a memory saved with more before the cap is not asked about with
 * Media and not sent, a local withdrawal still clears it, and the next fold replaces it.
 */
const assert = require('assert');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE
        VALUES (9831, 'capmem', 'Cap Memory', ?)`).run('c'.repeat(32));
    await db.ensureChannel(9831);
    const ch = await db.getChannelByUserId(9831);
    const day = (n) => `2026-11-${String(n).padStart(2, '0')}`;
    // One past stream per day, each with an AI overview (a recording, so the fold asks Media about it).
    const addPast = (n) => raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, ai_overview, started_at, ended_at, created_at)
        OVERRIDING SYSTEM VALUE VALUES (?, 9831, ?, ?, 'irl', 'rtmp', 0, ?, ?, ?, ?)`)
        .run(20300 + n, ch.id, `Stream ${n}`, `We did thing ${n}.`, `${day(n)} 10:00:00`, `${day(n)} 11:00:00`, `${day(n)} 10:00:00`);
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, started_at, created_at)
        OVERRIDING SYSTEM VALUE VALUES (20300, 9831, ?, 'Live now', 'irl', 'rtmp', 1, '2026-12-30 10:00:00', '2026-12-30 10:00:00')`).run(ch.id);

    // Media answers through the real lookup (its 3 s budget, six at a time): every recording is public.
    const media = require('../server/media-client');
    const origList = media.listVods;
    let mediaDelayMs = 0;
    media.listVods = async ({ stream_id: sid }) => {
        if (mediaDelayMs) await new Promise((r) => setTimeout(r, mediaDelayMs));
        return { vods: [{ id: sid * 10, stream_id: sid, visibility: 'public' }], total: 1, hasMore: false };
    };
    const ps = require('../server/ai/viewers/past-streams');
    const origStatus = ps.sourceStatus;
    let askedMedia = [];
    ps.sourceStatus = async (uid, ids, opts = {}) => {
        if (!opts.localOnly) askedMedia.push(...ids);
        return origStatus(uid, ids, opts);
    };
    const aiRun = require('../server/ai/viewers/ai-run');
    const origRun = aiRun.viewerRun;
    let sent = null;
    let reply = null;
    aiRun.viewerRun = async (workflow, input) => { sent = input; return { output: reply, cost: 0, usage: {}, model: 'stub' }; };
    const foldPath = require.resolve('../server/ai/viewers/fold');
    delete require.cache[foldPath];
    const fold = require(foldPath);
    const context = require('../server/ai/context');
    const brainOf = async (id) => JSON.parse((await db.getChannelAiBot(id)).brain_json);
    const savedChannel = async () => JSON.parse((await db.getChannelAiConfig(9831)).settings_json);
    const live = await db.getStreamById(20300);
    try {
        assert.strictEqual(ps.MAX_SOURCES, 12, 'two rounds of six Media requests');
        const bot = await db.createChannelAiBot({
            channel_user_id: 9831, username: 'cap_bot', display_name: 'Cap', source: 'ambient',
            persona_json: {}, brain_json: { memory: '', timeline: [] },
        });
        // The channel streams 20 times; after each one, a fold during the next stream.
        let prev = '';
        let restarted = 0;
        for (let n = 1; n <= 20; n++) {
            await addPast(n);
            askedMedia = [];
            reply = { memories: [{ bot: 'cap_bot', memory: `Fold ${n}.` }], channel_memory: `bits ${n}` };
            const worker = { userId: 9831, streamId: 20300, bots: [await db.getChannelAiBot(bot.id)],
                botLines: new Map([[bot.id, ['a', 'b', 'c']]]), settings: {} };
            const res = await fold.foldAll(worker, { provider: null });
            assert.ok(res && res.updated === 1, `fold ${n} updated the memory`);
            const brain = await brainOf(bot.id);
            assert.strictEqual(brain.memory, `Fold ${n}.`, `fold ${n} saved the new memory`);
            assert.ok(brain.past_stream_ids.length <= ps.MAX_SOURCES, `fold ${n}: the bot cites ${brain.past_stream_ids.length} sources`);
            const settings = await savedChannel();
            assert.ok(settings.past_stream_ids.length <= ps.MAX_SOURCES, `fold ${n}: the channel cites ${settings.past_stream_ids.length} sources`);
            assert.ok(new Set(askedMedia).size <= ps.MAX_SOURCES, `fold ${n} asked Media about ${new Set(askedMedia).size} saved sources`);
            const persona = sent.personas[0].memory;
            if (prev && !persona.includes(prev)) {
                restarted++;
                // Started over: it cites only the streams it was shown, and no old words are kept beside them.
                assert.ok(!sent.channel_memory, 'the old channel memory is not sent when it starts over');
                assert.ok(brain.past_stream_ids.length <= ps.MAX_ITEMS, 'a restarted memory cites only the current streams');
            }
            prev = `Fold ${n}.`;
        }
        assert.ok(restarted >= 1, 'the memory started over at least once in 20 streams');

        // The oldest source the memory still cites is withdrawn: the fold clears it.
        const kept = (await brainOf(bot.id)).past_stream_ids;
        const oldest = Math.min(...kept);
        await raw.prepare('INSERT INTO rundown_deleted (stream_id, user_id) VALUES (?, 9831)').run(oldest);
        reply = { memories: [], channel_memory: '' };
        await fold.foldAll({ userId: 9831, streamId: 20300, bots: [await db.getChannelAiBot(bot.id)],
            botLines: new Map([[bot.id, ['a', 'b', 'c']]]), settings: {} }, { provider: null });
        assert.strictEqual((await brainOf(bot.id)).memory, '', 'a withdrawn source still clears a capped memory');
        assert.strictEqual((await savedChannel()).channel_memory, '', 'and the capped channel memory');

        // Saved before the cap: 18 sources, all public. Media is slow (0.7 s a request), so asking about all of them
        // would run past the 3 s budget and this memory would never update.
        for (let n = 21; n <= 26; n++) await addPast(n);
        const many = [];
        for (let n = 2; n <= 26; n++) if (20300 + n !== oldest && many.length < 18) many.push(20300 + n);
        const oldBot = await db.createChannelAiBot({
            channel_user_id: 9831, username: 'old_bot', display_name: 'Old', source: 'ambient',
            persona_json: {}, brain_json: { memory: 'Ancient memory.', past_stream_ids: many, timeline: [] },
        });
        const before = await context.stablePrefix({ userId: 9831, stream: live, bots: [await db.getChannelAiBot(oldBot.id)], settings: {} });
        assert.ok(!before.text.includes('Ancient memory.'), 'a memory with more sources than the fold checks is not sent to live prompts');
        mediaDelayMs = 700;
        askedMedia = [];
        sent = null;
        reply = { memories: [{ bot: 'old_bot', memory: 'Fresh memory.' }], channel_memory: '' };
        const res = await fold.foldAll({ userId: 9831, streamId: 20300, bots: [await db.getChannelAiBot(oldBot.id)],
            botLines: new Map([[oldBot.id, ['a', 'b', 'c']]]), settings: {} }, { provider: null });
        mediaDelayMs = 0;
        assert.ok(res && res.updated === 1, 'the over-cap memory is replaced by the fold');
        assert.ok(!many.some((id) => askedMedia.includes(id)), 'its sources were not asked about with Media');
        assert.ok(!sent.personas[0].memory.includes('Ancient memory.'), 'the over-cap memory is not sent to the fold');
        const fresh = await brainOf(oldBot.id);
        assert.strictEqual(fresh.memory, 'Fresh memory.');
        assert.ok(fresh.past_stream_ids.length <= ps.MAX_ITEMS, 'the new memory cites only the current streams');

        // Saved before the cap, one source withdrawn (the local check sees it): cleared, even with no lines to fold.
        const stale = await db.createChannelAiBot({
            channel_user_id: 9831, username: 'stale_bot', display_name: 'Stale', source: 'ambient',
            persona_json: {}, brain_json: { memory: 'Remembers a deleted stream.', past_stream_ids: [...many, oldest], timeline: [] },
        });
        const quiet = await db.createChannelAiBot({
            channel_user_id: 9831, username: 'quiet_bot', display_name: 'Quiet', source: 'ambient',
            persona_json: {}, brain_json: { memory: '', timeline: [] },
        });
        await fold.foldAll({ userId: 9831, streamId: 20300, bots: [await db.getChannelAiBot(stale.id), await db.getChannelAiBot(quiet.id)],
            botLines: new Map([[quiet.id, ['a', 'b', 'c']]]), settings: {} }, { provider: null });
        const cleared = await brainOf(stale.id);
        assert.strictEqual(cleared.memory, '', 'a withdrawn source clears an over-cap memory');
        assert.deepStrictEqual(cleared.past_stream_ids, [], 'and its sources');

        // A channel memory saved before the cap is not sent and is replaced the same way.
        await db.mergeChannelAiConfigSettings(9831, (current) => ({ ...current, channel_memory: 'ancient bits', past_stream_ids: many }));
        const prompt = await context.stablePrefix({ userId: 9831, stream: live, bots: [], settings: {} });
        assert.ok(!prompt.text.includes('ancient bits'), 'an over-cap channel memory is not sent to live prompts');
        sent = null;
        reply = { memories: [{ bot: 'quiet_bot', memory: 'Quiet memory.' }], channel_memory: 'new bits' };
        await fold.foldAll({ userId: 9831, streamId: 20300, bots: [await db.getChannelAiBot(quiet.id)],
            botLines: new Map([[quiet.id, ['d', 'e', 'f']]]), settings: {} }, { provider: null });
        assert.strictEqual(sent.channel_memory, '', 'the over-cap channel memory is not sent to the fold');
        const ch2 = await savedChannel();
        assert.strictEqual(ch2.channel_memory, 'new bits');
        assert.ok(ch2.past_stream_ids.length <= ps.MAX_ITEMS, 'the new channel memory cites only the current streams');
    } finally {
        media.listVods = origList;
        ps.sourceStatus = origStatus;
        aiRun.viewerRun = origRun;
        delete require.cache[foldPath];
    }
    console.log('ai-viewers-source-cap: a memory cites at most 12 past streams, keeps updating, and a withdrawn one still clears it');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
