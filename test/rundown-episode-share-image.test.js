'use strict';
/**
 * The share image (og:image) of /rundown/e/:id is the episode's own picture (server/seo/pages.js _episodePicture):
 *   a finished picture is the og:image and twitter:image, made absolute when Media stored a relative address
 *   no picture yet, one still pending or refused: the Rundown's generic card, as before
 *   an NSFW stream, or a channel forced NSFW: the generic card (the cards never show those pictures either)
 *   the NSFW check failing: the generic card, never the picture
 *   a stored address that is not a web address: the generic card
 *   an episode a stranger may not open has no head at all, picture or not
 *
 *   node test/rundown-episode-share-image.test.js
 */
const assert = require('assert');
process.env.NODE_ENV = 'test';
const db = require('../server/db/database');

(async () => {
await db.initDb();
const media = require('../server/media-client');
const pages = require('../server/seo/pages');
const social = require('openvibe-shared/social');
const GENERIC = social.url('live-rundown') || social.url('live') || '/og-image.png';   // the Rundown's own card, as pages.js picks it

// Media's address: a stored relative path becomes Media's public one, as media-client does.
media.publicUrl = (u) => (u ? (/^https?:\/\//i.test(String(u)) ? String(u) : `https://openvibe.media${String(u).startsWith('/') ? '' : '/'}${u}`) : null);
media.getVod = async (id) => ({ id: Number(id), watch_id: 'dQw4w9WgXcQ', visibility: 'public' });

const RUN = Date.now().toString(36).slice(-6);   // the names are this run's own: a kept data folder never collides
const mk = async (name) => {
    const username = `${name}${RUN}`;
    await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
    const id = Number((await db.get('SELECT id FROM users WHERE username = ?', [username])).id);
    await db.ensureChannel(id);
    return id;
};
const NOW = new Date().toISOString().slice(0, 19).replace('T', ' ');
let vod = 5100;
const episode = async (uid, { nsfw = false, picture = null, status = 'done', title = 'The Fridge Files' } = {}) => {
    const id = Number((await db.createStream({ user_id: uid, title, category: 'Science & Technology', protocol: 'rtmp', is_nsfw: nsfw })).lastInsertRowid);
    await db.run("UPDATE streams SET is_live = 0, started_at = datetime('now', '-180 minutes'), ended_at = datetime('now', '-60 minutes'), duration_seconds = 7200 WHERE id = ?", [id]);
    vod++;
    await db.run("INSERT INTO rundown_segments (stream_id, user_id, start_sec, end_sec, title, what, score, quotes_json, vod_id, said_at) VALUES (?, ?, 0, 30, 'French fridges', 'they talked about fridges', 5, '[]', ?, ?)", [id, uid, vod, NOW]);
    await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, logline, vod_id, minutes, aired_at) VALUES (?, ?, ?, 'Cold takes.', ?, 120, ?)", [id, uid, title, vod, NOW]);
    if (picture !== null) {
        await db.run('INSERT INTO rundown_pictures (stream_id, user_id, status, media_url) VALUES (?, ?, ?, ?)', [id, uid, status, picture]);
    }
    return id;
};
const meta = async (id) => pages._pageMeta(`/rundown/e/${id}`);
const ogImage = (html) => (html.match(/<meta property="og:image" content="([^"]*)"/) || [])[1];

const goose = await mk('goosely');
const forced = await mk('forcedchan');
await db.run('UPDATE channels SET force_nsfw = 1 WHERE user_id = ?', [forced]);

// A finished picture is the share image, in the page's head too.
{
    const id = await episode(goose, { picture: 'https://openvibe.media/f/rundown-1.jpg' });
    const m = await meta(id);
    assert.ok(m, 'the episode has a head');
    assert.strictEqual(m.image, 'https://openvibe.media/f/rundown-1.jpg', 'the episode\'s own picture is its share image');
    const html = pages.render(m, `/rundown/e/${id}`);
    assert.ok(html, 'the page renders');
    assert.strictEqual(ogImage(html), 'https://openvibe.media/f/rundown-1.jpg', 'og:image in the head is the picture');
    assert.ok(/<meta name="twitter:image" content="https:\/\/openvibe\.media\/f\/rundown-1\.jpg"/.test(html), 'and twitter:image too');
    console.log('  ✓ a finished picture is the og:image');
}
// Stored relative: made absolute.
{
    const id = await episode(goose, { picture: '/f/rundown-2.jpg' });
    assert.strictEqual((await meta(id)).image, 'https://openvibe.media/f/rundown-2.jpg', 'a relative Media address is made absolute');
    console.log('  ✓ a relative address is made absolute');
}
// None yet, pending, refused: the generic card.
{
    const none = await episode(goose);
    const pending = await episode(goose, { picture: null });
    await db.run("INSERT INTO rundown_pictures (stream_id, user_id, status) VALUES (?, ?, 'pending')", [pending, goose]);
    const refused = await episode(goose, { picture: 'https://openvibe.media/f/rundown-x.jpg', status: 'refused' });
    for (const id of [none, pending, refused]) assert.strictEqual((await meta(id)).image, GENERIC, `episode ${id} without a finished picture keeps the generic card`);
    console.log('  ✓ no finished picture keeps the generic card');
}
// NSFW stream, forced NSFW channel: the generic card.
{
    const nsfw = await episode(goose, { nsfw: true, picture: 'https://openvibe.media/f/rundown-n.jpg' });
    const chan = await episode(forced, { picture: 'https://openvibe.media/f/rundown-c.jpg' });
    assert.strictEqual((await meta(nsfw)).image, GENERIC, 'an NSFW stream\'s picture is not its share image');
    assert.strictEqual((await meta(chan)).image, GENERIC, 'a forced-NSFW channel\'s picture is not its share image');
    console.log('  ✓ NSFW keeps the generic card');
}
// A stored address that is not a web address.
{
    const id = await episode(goose, { picture: 'javascript:alert(1)' });
    media.publicUrl = ((orig) => (u) => (String(u).startsWith('javascript:') ? String(u) : orig(u)))(media.publicUrl);
    assert.strictEqual((await meta(id)).image, GENERIC, 'a non-web address is never the share image');
    console.log('  ✓ a non-web address keeps the generic card');
}
// The NSFW check failing is not read as "not NSFW".
{
    const id = await episode(goose, { picture: 'https://openvibe.media/f/rundown-f.jpg' });
    const get = db.get;
    db.get = async (sql, params) => (/force_nsfw/.test(sql) ? Promise.reject(new Error('db down')) : get.call(db, sql, params));
    try {
        const m = await meta(id);
        assert.ok(m, 'the head is still there');
        assert.strictEqual(m.image, GENERIC, 'a failed NSFW check keeps the generic card');
    } finally { db.get = get; }
    console.log('  ✓ a failed check keeps the generic card');
}
// An episode only its streamer may open has no head, so no picture leaks.
{
    const id = await episode(goose, { picture: 'https://openvibe.media/f/rundown-p.jpg' });
    await require('../server/rundown/sharing').register(id, 'usr_01HQZX9K3M5N7P8R9T0V1W2XYZ', 'public');
    assert.strictEqual((await meta(id)).image, 'https://openvibe.media/f/rundown-p.jpg', 'Everyone: the head carries the picture');
    await db.run("UPDATE shares SET audience = 'private' WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(id)]);
    assert.strictEqual(await meta(id), null, 'Only me: no head, no picture');
    console.log('  ✓ a private episode has no head');
}

console.log('rundown-episode-share-image: ok');
process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
