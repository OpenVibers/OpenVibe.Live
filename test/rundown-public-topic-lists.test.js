'use strict';
/**
 * The Rundown's public topic lists name only topics everyone may see (server/rundown/read.js):
 *   who's been talking (home and browse): a streamer's top topics come from their Everyone takes only, not from an
 *     Only me episode, an episode staff hid, or a take staff hid
 *   a topic page's related topics: only ones that come up in an Everyone episode beside this topic, never ones from an
 *     Only me episode, an episode staff hid, or a take staff hid; the streamer's own private episode does not add any
 *     for them either (the topic pages show Everyone only)
 */
const assert = require('assert');
const db = require('../server/db/database');

(async () => {
await db.initDb();
const read = require('../server/rundown/read');
const sharing = require('../server/rundown/sharing');

const SUB_GOOSE = 'usr_01HQZX9K3M5N7P8R9T0V1W2XYZ';
const NOW = new Date().toISOString().slice(0, 19).replace('T', ' ');

const mk = async (username) => {
    await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
    const id = Number((await db.get('SELECT id FROM users WHERE username = ?', [username])).id);
    await db.ensureChannel(id);
    return id;
};
const goose = await mk('goosely');

const stream = async (title) => {
    const id = Number((await db.createStream({ user_id: goose, title, category: 'Just Chatting', protocol: 'rtmp' })).lastInsertRowid);
    await db.run("UPDATE streams SET is_live = 0, started_at = datetime('now', '-180 minutes'), ended_at = datetime('now', '-60 minutes'), duration_seconds = 7200 WHERE id = ?", [id]);
    await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, logline, vod_id, minutes, aired_at) VALUES (?, ?, ?, 'Talk.', ?, 120, ?)", [id, goose, title, 9000 + id, NOW]);
    return id;
};
const topicIds = new Map();
const topic = async (slug, title) => {
    await db.run("INSERT INTO rundown_topics (slug, title, kind, first_seen_at, last_seen_at, takes, streamers) VALUES (?, ?, 'other', ?, ?, 1, 1)", [slug, title, NOW, NOW]);
    topicIds.set(slug, Number((await db.get('SELECT id FROM rundown_topics WHERE slug = ?', [slug])).id));
};
let sec = 0;
const take = async (streamId, slug, status = 'live') => {
    sec += 60;
    await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, score, quotes_json, mentions, vod_id, said_at, status)
        VALUES (?, ?, ?, ?, ?, ?, 'goosely talked', 3, '[]', '{}', ?, ?, ?)`, [streamId, goose, topicIds.get(slug), sec, sec + 30, `On ${slug}`, 9000 + streamId, NOW, status]);
};

await topic('fridges', 'Fridges');
await topic('ovens', 'Ovens');
await topic('my-diary', 'My diary');
await topic('taken-down', 'Taken down');
await topic('hidden-take', 'Hidden take');

// An Everyone episode: fridges and ovens, and a take on another topic that staff hid.
const open = await stream('Kitchen talk');
await take(open, 'fridges');
await take(open, 'ovens');
await take(open, 'hidden-take', 'hidden');
await take(open, 'hidden-take', 'hidden');
await take(open, 'hidden-take', 'hidden');
// An Only me episode with fridges in it too, and a topic only it has (more takes than any public one).
const mine = await stream('Late night');
await sharing.register(mine, SUB_GOOSE, 'private');
await take(mine, 'fridges');
for (let i = 0; i < 3; i += 1) await take(mine, 'my-diary');
// An episode staff hid (its takes left 'live', as before that rule) with fridges and a topic only it has.
const gone = await stream('Pulled');
await db.run("UPDATE rundown_episodes SET status = 'hidden' WHERE stream_id = ?", [gone]);
await take(gone, 'fridges');
for (let i = 0; i < 3; i += 1) await take(gone, 'taken-down');

// ── Who's been talking ──
{
    const voices = await read.voices();
    const me = voices.find((v) => v.user.username === 'goosely');
    assert.ok(me, 'the streamer is listed for their Everyone takes');
    const slugs = me.top_topics.map((t) => t.slug).sort();
    assert.deepStrictEqual(slugs, ['fridges', 'ovens'], `top topics come from Everyone takes only (got ${slugs.join(', ')})`);
    const home = await read.home({ viewer: null });
    const onHome = home.voices.find((v) => v.user.username === 'goosely');
    assert.ok(onHome && onHome.top_topics.every((t) => ['fridges', 'ovens'].includes(t.slug)), 'the home page shows the same');
}

// ── A topic page's related topics ──
{
    const page = await read.topic('fridges', { viewer: null });
    assert.ok(page, 'the topic page opens');
    const related = page.related.map((r) => r.slug).sort();
    assert.deepStrictEqual(related, ['ovens'], `related topics come from Everyone episodes only (got ${related.join(', ')})`);
    const own = await read.topic('fridges', { viewer: { key: `user:${goose}`, userId: goose, subject: SUB_GOOSE } });
    assert.deepStrictEqual(own.related.map((r) => r.slug), ['ovens'], 'the streamer\'s own private episode adds none either');
}

// ── Made Everyone again: its topics come back ──
await db.run("UPDATE shares SET audience = 'public' WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(mine)]);
{
    const me = (await read.voices()).find((v) => v.user.username === 'goosely');
    assert.ok(me.top_topics.some((t) => t.slug === 'my-diary'), 'an episode made Everyone counts again');
    assert.ok((await read.topic('fridges', { viewer: null })).related.some((r) => r.slug === 'my-diary'), 'and is related again');
}

console.log('rundown-public-topic-lists: ok');
process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
