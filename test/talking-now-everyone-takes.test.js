'use strict';
/**
 * What everybody is told a stream is about comes from what everybody may see:
 *   the Rundown's on-air row (server/rundown/read.js onAir, through talkingNow): no take of an Only me episode or of an
 *     episode staff hid, no take staff hid, no topic staff hid; the streamer still finds their own Only me take
 *   a recap's best takes (server/recap/recap.js gather): only takes the Rundown keeps; an earlier part's take only when
 *     everyone may see it; the last part's takes follow the report, so the streamer's own Only me report keeps them
 *   the AI viewers' context (server/ai/context/index.js streamerBlock): the streamer overview as the channel page shows
 *     it (hidden-streams.js overviewShown), and the combined blurb only beside it
 *
 *   node --import ./test/helpers/pg-preload.mjs test/talking-now-everyone-takes.test.js
 */
const assert = require('assert');

process.env.NODE_ENV = 'test';
process.env.OV_MEDIA_URL = 'http://127.0.0.1:9';
process.env.OV_MEDIA_INTERNAL_URL = 'http://127.0.0.1:9';
const say = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) say(...a); };
console.warn = () => {};

const db = require('../server/db/database');

(async () => {
await db.initDb();
const media = require('../server/media-client');
media.listVods = async () => ({ vods: [], total: 0 });
media.listClips = async () => ({ clips: [], total: 0 });
const chatReads = require('../server/chat/chat-reads');
chatReads.streamStats = async () => ({ messages: 0, chatters: 0, sounds: 0 });
chatReads.windowStats = async () => ({ messages: 0, chatters: 0 });
chatReads.topChatters = async () => [];

const read = require('../server/rundown/read');
const sharing = require('../server/rundown/sharing');
const recap = require('../server/recap/recap');

const SUB = 'usr_01HQZX9K3M5N7P8R9T0V1W2NWX';
const NOW = Date.now();
const ts = (minsAgo) => new Date(NOW - minsAgo * 60000).toISOString().replace('T', ' ').slice(0, 19);

await db.createUser({ username: 'nowhost', email: 'nowhost@x', password_hash: 'x', display_name: 'Now Host', stream_key: 'nowhost'.padEnd(32, '0') });
const host = Number((await db.get("SELECT id FROM users WHERE username = 'nowhost'")).id);
await db.ensureChannel(host);
const owner = { key: `user:${host}`, userId: host, subject: SUB };

const topic = async (slug, title, status = 'live') => Number((await db.run(
    "INSERT INTO rundown_topics (slug, title, kind, first_seen_at, last_seen_at, status) VALUES (?, ?, 'other', ?, ?, ?) RETURNING id",
    [slug, title, ts(200), ts(1), status])).lastInsertRowid);
const take = async (streamId, topicId, title, sec, { status = 'live', score = 3 } = {}) => db.run(
    `INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, score, quotes_json, mentions, said_at, status)
     VALUES (?, ?, ?, ?, ?, ?, 'said', ?, '[]', '{}', ?, ?)`, [streamId, host, topicId, sec, sec + 30, title, score, ts(5), status]);
const ovens = await topic('ovens', 'Ovens');
const pulled = await topic('pulled-topic', 'Pulled topic', 'hidden');

// ── The on-air row ──
{
    const live = Number((await db.createStream({ user_id: host, title: 'Kitchen live', category: 'Just Chatting', protocol: 'rtmp' })).lastInsertRowid);
    await db.run('UPDATE streams SET is_live = 1, viewer_count = 5 WHERE id = ?', [live]);
    const onAir = async () => (await read.onAir()).find((r) => r.stream_id === live);

    await take(live, ovens, 'Ovens are back', 60);
    await take(live, ovens, 'Staff pulled this take', 120, { status: 'hidden' });
    let row = await onAir();
    assert.ok(row, 'the live stream is on air');
    assert.strictEqual(row.talking_about, 'Ovens are back', 'its latest take everyone may see, not the one staff hid');
    assert.deepStrictEqual(row.topic, { slug: 'ovens', title: 'Ovens' });

    await take(live, pulled, 'On a pulled topic', 180);
    row = await onAir();
    assert.deepStrictEqual(row.topic, { slug: 'ovens', title: 'Ovens' }, 'a topic staff hid is not named');

    // An episode staff hid keeps its takes from before that rule 'live'.
    await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, aired_at, status) VALUES (?, ?, 'Pulled', ?, 'hidden')", [live, host, ts(1)]);
    row = await onAir();
    assert.ok(row, 'the stream itself stays on air');
    assert.strictEqual(row.talking_about, null, `an episode staff hid says nothing (got ${row.talking_about})`);
    assert.strictEqual(row.topic, null, 'and names no topic');
    await db.run('DELETE FROM rundown_episodes WHERE stream_id = ?', [live]);

    // Only me.
    assert.ok(await sharing.register(live, SUB, 'private'), 'the episode is made Only me');
    row = await onAir();
    assert.strictEqual(row.talking_about, null, `an Only me episode says nothing (got ${row.talking_about})`);
    assert.strictEqual(row.topic, null, 'and names no topic');
    assert.strictEqual((await read.talkingNow([live])).size, 0, 'the shared read answers nothing for it');
    // The streamer still sees their own take where they saw it before.
    const mine = await read.topic('ovens', { viewer: owner });
    assert.ok(mine && mine.takes.some((t) => t.title === 'Ovens are back'), 'the streamer still finds their Only me take');
    assert.strictEqual(await read.topic('ovens', { viewer: null }), null, 'a guest does not');

    await db.run("UPDATE shares SET audience = 'public' WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(live)]);
    row = await onAir();
    assert.strictEqual(row.talking_about, 'On a pulled topic', 'made Everyone, it is shown again');
    assert.deepStrictEqual(row.topic, { slug: 'ovens', title: 'Ovens' });
    await db.run('UPDATE streams SET is_live = 0, ended_at = ov_now() WHERE id = ?', [live]);
}

// ── A recap's best takes ──
const part = async (title, startedAgo, endedAgo, broadcast = null) => Number((await db.run(`INSERT INTO streams
    (user_id, title, category, protocol, is_live, started_at, ended_at, duration_seconds, broadcast_id, end_reason, deliberate_end)
    VALUES (?, ?, 'irl', 'webrtc', 0, ?, ?, ?, ?, 'streamer', 1) RETURNING id`,
[host, title, ts(startedAgo), ts(endedAgo), (startedAgo - endedAgo) * 60, broadcast])).lastInsertRowid);
const takesOf = async (id) => {
    const g = await recap.gather(id);
    assert.ok(g, `the report of ${id} is gathered`);
    return g.takes.map((t) => t.title).sort();
};
{
    // An Only me first part, then an Everyone last part: the report is read by whom the last part lets in.
    const first = await part('Diary', 300, 280);
    const last = await part('Diary (resumed)', 275, 250, first);
    await sharing.register(first, SUB, 'private');
    await take(first, ovens, 'From the Only me part', 10, { score: 5 });
    await take(last, ovens, 'From the Everyone part', 10, { score: 2 });
    assert.deepStrictEqual(await takesOf(last), ['From the Everyone part'], 'an Only me part adds no take to the report');

    // A single part whose episode staff hid.
    const gone = await part('Pulled show', 240, 220);
    await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, aired_at, status) VALUES (?, ?, 'Pulled', ?, 'hidden')", [gone, host, ts(220)]);
    await take(gone, ovens, 'From the pulled episode', 10);
    assert.deepStrictEqual(await takesOf(gone), [], 'an episode staff hid adds no take');

    // The streamer's own Only me report keeps its takes: only they and those it is shared with read it.
    const own = await part('Just me', 200, 180);
    await sharing.register(own, SUB, 'private');
    await take(own, ovens, 'From my own show', 10);
    await take(own, pulled, 'On a pulled topic', 50);
    const g = await recap.gather(own);
    assert.deepStrictEqual(g.takes.map((t) => t.title).sort(), ['From my own show', 'On a pulled topic'], 'the last part\'s takes follow the report');
    assert.strictEqual(g.takes.find((t) => t.title === 'On a pulled topic').topic, null, 'a topic staff hid is not named');
}

// ── The AI viewers' context ──
{
    const hidden = require('../server/media-proxy/hidden-streams');
    const { streamerBlock } = require('../server/ai/context');
    const block = async () => { hidden._reset(); return streamerBlock(host); };
    // The stored card line is shaped from the overview (database.js): set as written, so the test can look for it.
    const setOverview = async (text, sources) => {
        await db.upsertStreamerOverview(host, { overview: text, sources: JSON.stringify(sources) });
        await db.run('UPDATE streamer_overviews SET overview_short = ? WHERE user_id = ?', [text, host]);
    };
    await setOverview('Now Host bakes BREAD and fixes OVENS.', { pastes: 0 });
    await db.setState(`ai_whole_overview_${host}`, JSON.stringify({ text: 'A COMBINED BLURB.', generated_at: Date.now(), src: 'x' }));
    let text = await block();
    assert.ok(/BREAD/.test(text) && /COMBINED BLURB/.test(text), `an overview the channel page shows is in the context (got ${text})`);

    await db.run('UPDATE channels SET hide_ai_overview = 1 WHERE user_id = ?', [host]);
    text = await block();
    assert.ok(!/BREAD/.test(text) && !/COMBINED BLURB/.test(text), `one the streamer hid is not (got ${text})`);
    await db.run('UPDATE channels SET hide_ai_overview = 0 WHERE user_id = ?', [host]);

    // Written before one of the streamer's streams was hidden (no record of what it left out): withheld.
    await setOverview('Now Host bakes BREAD in private.', { memories: 3 });
    media.listVods = async (q = {}) => ({ vods: q.include_private ? [{ id: 77, user_id: host, stream_id: 999999, visibility: 'private', is_public: false, status: 'ready' }] : [], total: 0 });
    text = await block();
    assert.ok(!/BREAD/.test(text) && !/COMBINED BLURB/.test(text), `one that may tell of a hidden stream is not (got ${text})`);

    // Media does not answer: neither.
    media.listVods = async () => { throw new Error('down'); };
    await setOverview('Now Host bakes BREAD.', { pastes: 0 });
    text = await block();
    assert.ok(!/BREAD/.test(text) && !/COMBINED BLURB/.test(text), `a failed read sends neither (got ${text})`);
}

say('talking-now-everyone-takes: ok');
process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
