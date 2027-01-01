'use strict';
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const media = require('../server/media-client');
const visibility = require('../server/rundown/visibility');
const share = require('../server/rundown/sharing');
const read = require('../server/rundown/read');
const ai = require('../server/ai/ai-analysis');
const aiService = require('../server/ai/ai-service');
const chats = require('../server/chat/chat-reads');
const insights = require('../server/chat/insight-client');

(async () => {
    await db.initDb();
    const user = Number((await db.createUser({ username: 'rundown-title-fixture', display_name: 'Fixture streamer', stream_key: 'fixture-not-a-credential' })).lastInsertRowid);
    assert.ok(user > 0);
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const SUB = 'usr_01HQZX9K3M5N7P8R9T0V1W2XYZ';
    let next = 400, count = 0;
    const canonicalProof = new Map();
    const calls = [];
    let duringProof;
    media.rundownSourceAuthority = async (streamId, vodId) => {
        calls.push([streamId, vodId]);
        await duringProof?.(streamId, vodId);
        return canonicalProof.get(streamId + ':' + vodId) ?? null;
    };
    const topic = async (title) => {
        const slug = 'fixture-topic-' + (++count);
        return Number((await db.run("INSERT INTO rundown_topics (slug, title, kind, first_seen_at, last_seen_at) VALUES (?, ?, 'tech', ?, ?) RETURNING id", [slug, title, now, now])).lastInsertRowid);
    };
    const take = async ({ topicId, title, own = 'public', vod = 'public', authority = { exists: true, visibility: 'public' },
        date = now, status = 'live', noVod = false, episode = null, agent = undefined, deleteSlot = false, unlistedSlot = false } = {}) => {
        const streamId = Number((await db.createStream({ user_id: user, title: 'Fixture stream', category: 'Other', protocol: 'rtmp' })).lastInsertRowid);
        if (agent !== undefined) {   // a session of an agent stream; null = an agent slot with no agent_streams row
            const slot = Number((await db.run("INSERT INTO managed_streams (user_id, title, kind, public_id) VALUES (?, 'Agent desk', 'agent', ?) RETURNING id",
                [user, `ags_01J0000000000000000000SL${streamId}`])).lastInsertRowid);
            if (agent) await db.run("INSERT INTO agent_streams (managed_stream_id, task, visibility, mode, state, allow_sites, started_at) VALUES (?, '{}'::jsonb, ?, 'watch', 'ended', '[]'::jsonb, now())", [slot, agent]);
            await db.run('UPDATE streams SET managed_stream_id = ? WHERE id = ?', [slot, streamId]);
            if (deleteSlot) await db.deleteManagedStream(slot, user);   // its sessions keep kept_unlisted, the slot link goes
        }
        if (unlistedSlot) {   // a plain slot its streamer set unlisted after the take was written
            const slot = Number((await db.run("INSERT INTO managed_streams (user_id, title, unlisted) VALUES (?, 'Quiet desk', true) RETURNING id", [user])).lastInsertRowid);
            await db.run('UPDATE streams SET managed_stream_id = ? WHERE id = ?', [slot, streamId]);
        }
        if (own) await share.register(streamId, SUB, own);
        if (vod) await visibility.noteVodVisibility(streamId, vod);
        const vodId = noVod ? null : ++next;
        if (vodId) canonicalProof.set(streamId + ':' + vodId, authority);
        await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, score, vod_id, said_at, status)
                       VALUES (?, ?, ?, 0, 30, ?, 'Synthetic transcript', 4, ?, ?, ?)`, [streamId, user, topicId, title, vodId, date, status]);
        if (episode) await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, aired_at, status) VALUES (?, ?, 'Fixture episode', ?, ?)", [streamId, user, date, episode]);
        return { streamId, vodId };
    };

    const prompts = [];
    ai.isEnabled = async () => true;
    ai.withinBudget = async () => true;
    aiService.structured = async (name, input) => {
        assert.equal(name, 'live.hero.slogans');
        prompts.push(input);
        return { audiences: ['Radio listeners', 'Map makers', 'Star spotters', 'Quiet minds', 'Camp cooks', 'Boat builders'] };
    };
    chats.topChatters = async () => [];
    insights.getGlobal = async () => ({ overview: 'Public community notes' });
    media.listVods = async () => ({ vods: [] });
    const job = require('../server/ai/slogan-job');
    const pub = await topic('Synthetic display catalog title');
    const good = await take({ topicId: pub, title: 'Repairing a public radio' });
    await job.tick();
    assert.match(prompts.at(-1)?.global || '', /Public Rundown takes: Repairing a public radio/, 'public take title, not the aggregate topic label');
    assert.ok(!prompts.at(-1).global.includes('Synthetic display catalog title'));
    assert.deepEqual(calls, [[good.streamId, good.vodId]]);

    const allPublic = await topic('Second display catalog title');
    await take({ topicId: allPublic, title: 'Assembling a public telescope' });
    await take({ topicId: allPublic, title: 'Testing a public telescope' });
    const mixed = await topic('Mixed source catalog title');
    await take({ topicId: mixed, title: 'Mixed fixture one' });
    await take({ topicId: mixed, title: 'Mixed fixture two', own: 'private' });
    for (const [label, change] of [
        ['private episode', { own: 'private' }], ['link episode', { own: 'link' }], ['unknown episode', { own: null }],
        ['private recording', { vod: 'private' }], ['link recording', { vod: 'link' }], ['unknown recording', { vod: null }],
        ['unpublished recording', { noVod: true }], ['withdrawn recording', { authority: { exists: true, visibility: 'private' } }],
        ['missing recording', { authority: { exists: false, visibility: null } }], ['authority unavailable', { authority: null }],
        ['hidden take', { status: 'hidden' }], ['old take', { date: '2020-01-01 00:00:00' }],
        // Staff hid the episode, but this take of it is still 'live' (KEPT, server/rundown/read.js).
        ['hidden episode', { episode: 'hidden' }],
        // Episode and recording Everyone, but the agent stream is private, or its slot has no agent_streams row.
        ['private agent stream', { agent: 'private' }], ['unlisted agent stream', { agent: 'unlisted' }], ['agent slot with no row', { agent: null }],
        // A private agent stream whose slot was deleted since, and a plain slot set unlisted: on no list, so no AI
        // (migration 0078, db.listedSql).
        ['deleted private agent stream', { agent: 'private', deleteSlot: true }], ['unlisted slot', { unlistedSlot: true }],
    ]) await take({ topicId: await topic(label), title: 'Excluded fixture ' + label, ...change });
    const agentTake = await take({ topicId: await topic('Public agent catalog'), title: 'Public agent desk take', agent: 'public' });
    const titles = await read.sloganTakeTitles();
    assert.equal(titles.length, 3, titles.join(' | '));
    assert.ok(titles.includes('Public agent desk take'), 'a public agent stream answers as before');
    // The agent stream made private while Media answered: the read after the answers leaves its take out.
    duringProof = async (sid) => {
        if (sid !== agentTake.streamId) return;
        duringProof = null;
        await db.run('UPDATE agent_streams SET visibility = \'private\' WHERE managed_stream_id = (SELECT managed_stream_id FROM streams WHERE id = ?)', [sid]);
    };
    const afterPrivate = await read.sloganTakeTitles();
    assert.equal(duringProof, null, 'Media was asked about the agent take');
    assert.ok(!afterPrivate.includes('Public agent desk take'), afterPrivate.join(' | '));
    assert.equal(afterPrivate.length, 2);
    assert.ok(titles.includes('Repairing a public radio'));
    assert.ok(titles.some((s) => /a public telescope/.test(s)));
    assert.equal(titles.filter((s) => /telescope/.test(s)).length, 1, 'one actual take title per wholly proven topic');

    duringProof = async (sid) => {
        if (sid !== good.streamId) return;
        duringProof = null;
        await db.run("UPDATE shares SET audience = 'private' WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(sid)]);
    };
    await job.tick();
    assert.doesNotMatch(prompts.at(-1).global, /Repairing a public radio|Excluded fixture|Mixed fixture|catalog title/);
    assert.match(prompts.at(-1).global, /Public community notes\nPublic Rundown takes: .*a public telescope/);
    assert.deepEqual(Object.keys(prompts.at(-1)).sort(), ['count', 'global', 'streamers', 'usernames', 'users', 'vods']);
    for (let i = 0; i < 14; i++) await take({ topicId: await topic('Additional public catalog'), title: 'Additional public take ' + i });
    calls.length = 0;
    assert.equal((await read.sloganTakeTitles()).length, 4, 'prompt title count is bounded');
    assert.ok(calls.length <= 12, 'fresh Media authority reads are bounded even with many topics');
    console.log('rundown slogan titles: exact fresh public reads, mixed/unknown/hidden refusal and in-flight withdrawal passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
