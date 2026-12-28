'use strict';
/**
 * The Rundown's gathered pages ask the agent stream, as its episode page does (server/rundown/read.js VISIBLE and
 * TAKE_SHOWN, server/rundown/day.js, through visibility.AGENT_OPEN_SQL):
 *   - a session of a private agent stream, or of an agent slot with no agent_streams row, shows nothing on the topic
 *     list, a topic page, the streamer's page, the browse page or the day page to a stranger or to another account,
 *     even with its episode and its recording both Everyone; its owner still sees all of it;
 *   - a topic page written from such a take shows no headline or summary to anyone;
 *   - the day summary's source check calls such a take not public;
 *   - a public agent stream and an ordinary stream answer as before.
 *   node --import ./test/helpers/pg-preload.mjs test/rundown-agent-stream-closed.test.js
 */
const assert = require('assert');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const db = require('../server/db/database');
(async () => {
    await db.initDb();
    const read = require('../server/rundown/read');
    const browse = require('../server/rundown/browse');
    const day = require('../server/rundown/day');
    const DATE = '2026-11-21';
    const SAID = `${DATE} 12:00:00`;

    const mk = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        return Number((await db.getUserByUsername(username)).id);
    };
    const ann = await mk('rdagentann');
    const bob = await mk('rdagentbob');

    let n = 0;
    const agentSlot = async (visibility) => {
        n += 1;
        const id = Number((await db.run("INSERT INTO managed_streams (user_id, title, kind, public_id) VALUES (?, 'Agent desk', 'agent', ?) RETURNING id", [ann, `ags_01J0000000000000000000RD${n}`])).lastInsertRowid);
        if (visibility) await db.run("INSERT INTO agent_streams (managed_stream_id, task, visibility, mode, state, allow_sites, started_at) VALUES (?, '{}'::jsonb, ?, 'watch', 'ended', '[]'::jsonb, now())", [id, visibility]);
        return id;
    };
    const session = async (slot, title) => {
        const id = Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at, ended_at, duration_seconds, created_at)
            VALUES (?, ?, ?, 'webrtc', 0, ov_now(), ov_now(), 7200, ov_now()) RETURNING id`, [ann, slot, title])).lastInsertRowid);
        await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, logline, vod_id, minutes, aired_at) VALUES (?, ?, ?, 'Talk.', ?, 120, ?)", [id, ann, title, 9000 + id, SAID]);
        return id;
    };
    const topicIds = new Map();
    const topic = async (slug) => {
        await db.run("INSERT INTO rundown_topics (slug, title, kind, first_seen_at, last_seen_at, takes, streamers) VALUES (?, ?, 'other', ?, ?, 1, 1)", [slug, slug, SAID, SAID]);
        topicIds.set(slug, Number((await db.get('SELECT id FROM rundown_topics WHERE slug = ?', [slug])).id));
    };
    let sec = 0;
    const take = async (streamId, slug, mentions = '{}') => {
        sec += 60;
        return Number((await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, score, quotes_json, mentions, vod_id, said_at, status)
            VALUES (?, ?, ?, ?, ?, ?, 'ann talked', 3, '["a line"]', ?, ?, ?, 'live') RETURNING id`,
        [streamId, ann, topicIds.get(slug), sec, sec + 30, `Take on ${slug}`, mentions, 9000 + streamId, SAID])).lastInsertRowid);
    };

    for (const slug of ['rd-kettles', 'rd-shared', 'rd-agent-only', 'rd-rowless-only', 'rd-public-agent']) await topic(slug);
    const normal = await session(null, 'A real show');
    const normalTake = await take(normal, 'rd-kettles');
    const sharedPublicTake = await take(normal, 'rd-shared');
    const closed = await session(await agentSlot('private'), 'Private agent run');
    const closedTake = await take(closed, 'rd-agent-only', `{${bob}}`);
    const sharedClosedTake = await take(closed, 'rd-shared');
    const rowless = await session(await agentSlot(null), 'Rowless agent run');
    await take(rowless, 'rd-rowless-only');
    const open = await session(await agentSlot('public'), 'Public agent run');
    const openTake = await take(open, 'rd-public-agent');
    // rd-shared's page was written from its public take and the private agent stream's take.
    await db.run("UPDATE rundown_topics SET headline = 'Shared headline', summary = 'Shared summary' WHERE id = ?", [topicIds.get('rd-shared')]);
    for (const t of [sharedPublicTake, sharedClosedTake]) await db.run('INSERT INTO rundown_topic_summary_takes (topic_id, take_id, included) VALUES (?, ?, true)', [topicIds.get('rd-shared'), t]);

    const CLOSED = ['Private agent run', 'Rowless agent run'];
    const OPEN = ['A real show', 'Public agent run'];
    const strangers = [['a stranger', null], ['another account', { userId: bob }]];
    const owner = { userId: ann };

    // The topic list (everyone's: it has no reader).
    const listed = (await read.topics({ limit: 100 })).topics.filter((t) => t.slug.startsWith('rd-'));
    const slugs = listed.map((t) => t.slug).sort();
    assert.deepStrictEqual(slugs, ['rd-kettles', 'rd-public-agent', 'rd-shared'], `the topic list leaves the closed agent streams out (got ${slugs.join(', ')})`);
    const shared = listed.find((t) => t.slug === 'rd-shared');
    assert.strictEqual(shared.takes, 1, 'rd-shared counts its public take only');
    assert.strictEqual(shared.headline, null, 'a page written from a closed agent stream\'s take is not shown');
    assert.strictEqual(shared.summary, null);

    for (const [who, viewer] of strangers) {
        assert.strictEqual(await read.topic('rd-agent-only', { viewer }), null, `${who}: the closed agent stream's topic is not there`);
        assert.strictEqual(await read.topic('rd-rowless-only', { viewer }), null, `${who}: nor the row-less agent slot's`);
        const page = await read.topic('rd-shared', { viewer });
        assert.deepStrictEqual(page.takes.map((t) => t.id), [sharedPublicTake], `${who}: the shared topic shows the public take only`);
        assert.strictEqual(page.topic.headline, null, `${who}: and no headline written from the closed take`);
        assert.ok(await read.topic('rd-public-agent', { viewer }), `${who}: a public agent stream's topic is there`);

        const s = await read.streamer('rdagentann', { viewer });
        const eps = s.episodes.map((e) => e.title);
        for (const t of CLOSED) assert.ok(!eps.includes(t), `${who}: the streamer page leaves "${t}" out`);
        for (const t of OPEN) assert.ok(eps.includes(t), `${who}: the streamer page keeps "${t}"`);
        assert.ok(!s.topics.some((t) => ['rd-agent-only', 'rd-rowless-only'].includes(t.slug)), `${who}: and its topics`);
        assert.ok(!s.lines.some((l) => l.id === closedTake), `${who}: and its lines`);

        const found = await browse.browse({ streamer: 'rdagentann' }, { viewer });
        assert.ok(!found.episodes.some((e) => CLOSED.includes(e.title)), `${who}: browse leaves the closed episodes out`);
        assert.ok(!found.takes.some((t) => [closedTake, sharedClosedTake].includes(t.id)), `${who}: and their takes`);
        assert.ok(found.takes.some((t) => t.id === openTake), `${who}: browse keeps the public agent stream's take`);

        const onDay = (await day.dayData(DATE, { limit: 100, viewer: viewer || {} })).all.filter((t) => [closed, rowless, normal, open].includes(t.stream_id));
        assert.ok(!onDay.some((t) => [closed, rowless].includes(t.stream_id)), `${who}: the day page leaves the closed agent streams out`);
        assert.ok(onDay.some((t) => t.id === normalTake) && onDay.some((t) => t.id === openTake), `${who}: and keeps the rest`);
    }
    const bobs = await read.streamer('rdagentbob', { viewer: { userId: bob } });
    assert.ok(!bobs.crossovers.some((t) => t.id === closedTake), 'a take that names bob on a closed agent stream is no crossover on his page');

    // The owner keeps what is theirs.
    assert.ok(await read.topic('rd-agent-only', { viewer: owner }), 'the owner sees their own agent stream\'s topic');
    const mine = await read.streamer('rdagentann', { viewer: owner });
    for (const t of [...CLOSED, ...OPEN]) assert.ok(mine.episodes.some((e) => e.title === t), `the owner's page keeps "${t}"`);
    const myDay = (await day.dayData(DATE, { limit: 100, viewer: owner })).all;
    assert.ok(myDay.some((t) => t.id === closedTake), 'the owner\'s day page keeps their own agent take');

    // The day summary's source check.
    assert.strictEqual((await day.sources([closedTake])).public, false, 'a closed agent stream\'s take is no public source');
    assert.strictEqual((await day.sources([normalTake, openTake])).public, true, 'an ordinary and a public agent take are');

    quiet('rundown: closed agent streams stay off the gathered pages: ok');
    process.exit(0);
})().catch((e) => { quiet(e && e.stack || String(e)); process.exit(1); });
