'use strict';
// The Rundown's bar (server/rundown/browse.js): a search that finds nothing suggests the closest topics, and those are
// only topics with a take everyone may see, each with the count of those takes. A topic whose takes are all Only me, or
// from an episode staff hid, is not suggested to anyone.
//   node --import ./test/helpers/pg-preload.mjs test/rundown-closest-topics.test.js
const assert = require('assert');
process.env.NODE_ENV = 'test';
const db = require('../server/db/database');

(async () => {
    await db.initDb();
    const browse = require('../server/rundown/browse');
    const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`.replace(/[0-9]/g, (c) => 'abcdefghij'[c]);
    const ago = (mins) => new Date(Date.now() - mins * 60000).toISOString().slice(0, 19).replace('T', ' ');
    const mk = async (name) => {
        const username = `${name}${run}`;
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = Number((await db.get('SELECT id FROM users WHERE username = ?', [username])).id);
        await db.ensureChannel(id);
        return id;
    };
    const stream = async (uid) => Number((await db.createStream({ user_id: uid, title: 'Talk', category: 'Science & Technology', protocol: 'rtmp' })).lastInsertRowid);
    const topic = async (slug, title, storedTakes) => Number((await db.get(`INSERT INTO rundown_topics (slug, title, kind, takes, first_seen_at, last_seen_at)
        VALUES (?, ?, 'tech', ?, ?, ?) RETURNING id`, [slug, title, storedTakes, ago(600), ago(5)])).id);
    const take = async (sid, uid, tid, i) => db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, score, quotes_json, said_at, status)
        VALUES (?, ?, ?, ?, ?, 'A take', 'what was said', 4, '[]', ?, 'live')`, [sid, uid, tid, 60 * i, 60 * i + 30, ago(30 + i)]);

    const ann = await mk('ctann'), bo = await mk('ctbo'), cy = await mk('ctcy');
    const open = await stream(ann), mine = await stream(bo), staffHidden = await stream(cy);
    await db.run("INSERT INTO rundown_visibility (stream_id, vod_audience) VALUES (?, 'private')", [mine]);
    await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, minutes, aired_at, status) VALUES (?, ?, 'Hidden', 'x', 'x', 30, ?, 'hidden')", [staffHidden, cy, ago(60)]);

    const word = `quokka${run}`;
    const shared = await topic(`${word}-public`, `${word} public talk`, 40);
    const onlyMe = await topic(`${word}-only-me`, `${word} only me plans`, 7);
    const hidden = await topic(`${word}-hidden`, `${word} hidden plans`, 5);
    await take(open, ann, shared, 1);
    await take(mine, bo, shared, 2);      // an Only me take on the public topic: not counted
    await take(mine, bo, onlyMe, 3);
    await take(staffHidden, cy, hidden, 4);

    // A search that finds nothing: one word in the topics' names, one in nothing at all.
    for (const viewer of [null, { key: `u:${bo}`, userId: bo }]) {
        const out = await browse.browse({ q: `${word} zzqnothing${run}` }, { viewer });
        assert.ok(out.suggestion, 'nothing matched: the page is offered a way out');
        const slugs = out.suggestion.topics.map((t) => t.slug);
        assert.deepStrictEqual(slugs.filter((s) => s.startsWith(word)), [`${word}-public`], 'only the topic with a take everyone may see is suggested');
        const pub = out.suggestion.topics.find((t) => t.slug === `${word}-public`);
        assert.strictEqual(pub.takes, 1, 'its count is the takes everyone may see, not the stored total');
    }
    console.log('rundown closest topics are only topics everyone may see: OK');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
