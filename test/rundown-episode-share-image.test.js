'use strict';
/**
 * The share image (og:image) of /rundown/e/:id is the episode's own picture (server/seo/pages.js _episodePicture):
 *   a finished picture is the og:image and twitter:image, made absolute when Media stored a relative address
 *   no picture yet, one still pending or refused: the Rundown's generic card, as before
 *   a remake in progress (pending, the last file still stored): that last picture, as main's cards show it (#1783)
 *   an NSFW stream, or a channel forced NSFW: the generic card (the cards never show those pictures either)
 *   the NSFW check failing: the generic card, never the picture
 *   a stored address that is not a web address: the generic card
 *   an episode a stranger may not open has no head at all, picture or not
 *   a kept head (the five-minute page cache) loses the picture at once when the stream or its channel is marked NSFW
 *   (the admin routes), when the owner's remake refuses the words, or when that check fails: never on the next five
 *   minutes; a remake keeps the last picture until the new one is done, which then replaces it at once
 * Merge of main's last good copy (LIVE_SEO_STALE, #1748) and stalled upstreams (#1749):
 *   - a stale copy whose picture was taken down since is never sent when the render fails; one whose picture still
 *     stands is, as main sends any Rundown page's copy;
 *   - a picture check that stalls holds neither a kept head nor a fresh render: the generic card, in a bounded time
 * Merge of main's bounded Rundown page reads (#1827):
 *   - a failed episode read sends the last good copy when its picture still stands, and the 503 when it was taken down;
 *   - while a picture check hangs, no second one is started for that stream (it is one of the page's bounded reads)
 * A withdrawal (invalidateRundown) that lands while a kept head's or a copy's picture check is in flight: that page is
 *   not sent, the page is read again (withdrawal-during-cache-recheck)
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
// pages.js _pictureNow's own query, and only it: main's episode read (read.js EPISODE_COLS) also names rundown_pictures
// and force_nsfw, so a fault put on those words would break the episode read instead of the picture check.
const pictureCheck = (sql) => /^SELECT p\.media_url, s\.is_nsfw\b/.test(String(sql));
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
// Main's rule (#1783, read.js): a remake goes back to pending but keeps its stored file, shown until the new one is done.
{
    const remaking = await episode(goose, { picture: 'https://openvibe.media/f/rundown-rm.jpg', status: 'pending' });
    assert.strictEqual((await meta(remaking)).image, 'https://openvibe.media/f/rundown-rm.jpg', 'a remake in progress keeps the last picture as the share image, as the cards do');
    console.log('  ✓ a remake in progress keeps the last picture');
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
    db.get = async (sql, params) => (pictureCheck(sql) ? Promise.reject(new Error('db down')) : get.call(db, sql, params));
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

// A kept head is asked again: the stream or its channel marked NSFW, or the picture remade, after the page was kept.
{
    const express = require('express');
    const admin = require('../server/admin/routes');
    const handler = (method, path) => {
        const layer = admin.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
        assert.ok(layer, `the admin route ${path} exists`);
        const fns = layer.route.stack.map((x) => x.handle);
        return (params, body) => new Promise((resolve, reject) => {
            const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ status: this.statusCode, body: b }); return this; } };
            Promise.resolve(fns[fns.length - 1]({ params, body, user: { id: 1, role: 'admin' } }, res, reject)).catch(reject);
        });
    };
    pages._clearCache();
    const app = express();
    app.use(pages.middleware);
    app.use((req, res) => res.status(404).end('fallback'));
    const server = await new Promise((r) => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
    // The rendered head names the generic card by its absolute address: read it back as the card's own.
    const served = async (id) => { const u = ogImage(await (await fetch(`http://127.0.0.1:${server.address().port}/rundown/e/${id}`)).text()); return u && u.endsWith(GENERIC) ? GENERIC : u; };
    try {
        // Nothing changed: the kept head is served, with its picture.
        const kept = await episode(goose, { picture: 'https://openvibe.media/f/rundown-k.jpg' });
        assert.strictEqual(await served(kept), 'https://openvibe.media/f/rundown-k.jpg');
        assert.strictEqual(await served(kept), 'https://openvibe.media/f/rundown-k.jpg', 'a kept head whose picture still stands keeps it');

        // An admin marks the ended stream NSFW (PUT /api/admin/streams/:id/nsfw).
        const marked = await episode(goose, { picture: 'https://openvibe.media/f/rundown-m.jpg' });
        assert.strictEqual(await served(marked), 'https://openvibe.media/f/rundown-m.jpg', 'kept with its picture');
        assert.strictEqual((await handler('put', '/streams/:id/nsfw')({ id: String(marked) }, { is_nsfw: true })).status, 200);
        assert.strictEqual(await served(marked), GENERIC, 'a stream marked NSFW after its head was kept loses the picture at once');

        // An admin forces the channel NSFW (PUT /api/admin/channels/:id/force-nsfw).
        const chanUser = await mk('latechan');
        const chanEp = await episode(chanUser, { picture: 'https://openvibe.media/f/rundown-lc.jpg' });
        assert.strictEqual(await served(chanEp), 'https://openvibe.media/f/rundown-lc.jpg', 'kept with its picture');
        const channelId = (await db.get('SELECT id FROM channels WHERE user_id = ?', [chanUser])).id;
        assert.strictEqual((await handler('put', '/channels/:id/force-nsfw')({ id: String(channelId) }, { force: true })).status, 200);
        assert.strictEqual(await served(chanEp), GENERIC, 'a channel forced NSFW after the head was kept loses the picture at once');

        // The owner remakes the picture: main's rule (#1783) keeps the last one shown until the new one is done, which
        // then replaces it on the kept head at once.
        const pictures = require('../server/rundown/pictures');
        const remade = await episode(goose, { picture: 'https://openvibe.media/f/rundown-r.jpg' });
        assert.strictEqual(await served(remade), 'https://openvibe.media/f/rundown-r.jpg', 'kept with its picture');
        assert.strictEqual((await pictures.remake(remade)).status, 'pending');
        assert.strictEqual(await served(remade), 'https://openvibe.media/f/rundown-r.jpg', 'a remake in progress keeps the last picture, as the cards do');
        await db.run("UPDATE rundown_pictures SET status = 'done', media_url = 'https://openvibe.media/f/rundown-r2.jpg' WHERE stream_id = ?", [remade]);
        assert.strictEqual(await served(remade), 'https://openvibe.media/f/rundown-r2.jpg', 'the new picture replaces the kept one at once');

        // A remake that judges the words unpicturable (refused) takes the picture down at once.
        const refusedNow = await episode(goose, { picture: 'https://openvibe.media/f/rundown-rf.jpg' });
        assert.strictEqual(await served(refusedNow), 'https://openvibe.media/f/rundown-rf.jpg', 'kept with its picture');
        await db.run("UPDATE rundown_episodes SET title = 'Porn night', logline = 'A night of porn.' WHERE stream_id = ?", [refusedNow]);
        assert.strictEqual((await pictures.remake(refusedNow)).status, 'refused', 'the remake refuses the explicit words');
        assert.strictEqual(await served(refusedNow), GENERIC, 'a refused remake is not the share image of the kept head');

        // The check failing on a kept head is not read as "still shown".
        const failing = await episode(goose, { picture: 'https://openvibe.media/f/rundown-ff.jpg' });
        assert.strictEqual(await served(failing), 'https://openvibe.media/f/rundown-ff.jpg', 'kept with its picture');
        const get = db.get;
        db.get = async (sql, params) => (pictureCheck(sql) ? Promise.reject(new Error('db down')) : get.call(db, sql, params));
        try {
            assert.strictEqual(await served(failing), GENERIC, 'a failed check on a kept head keeps the generic card');
        } finally { db.get = get; }

        // withdrawal-during-cache-recheck: the episode stops being Everyone's while the kept head's picture check is in
        // flight (its sharing turned private, then read.js forgetRenderedPages -> invalidateRundown). The kept head the
        // request already holds is not sent: the page is read again, and a stranger now gets no head and no picture.
        const withdrawn = await episode(goose, { picture: 'https://openvibe.media/f/rundown-wd.jpg' });
        await require('../server/rundown/sharing').register(withdrawn, 'usr_01HQZX9K3M5N7P8R9T0V1W2XYZ', 'public');
        assert.strictEqual(await served(withdrawn), 'https://openvibe.media/f/rundown-wd.jpg', 'kept with its picture');
        let withdrew = 0;
        db.get = async (sql, params) => {
            const row = await get.call(db, sql, params);
            if (pictureCheck(sql) && !withdrew++) {
                await db.run("UPDATE shares SET audience = 'private' WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(withdrawn)]);
                pages.invalidateRundown();
            }
            return row;
        };
        try {
            const res = await fetch(`http://127.0.0.1:${server.address().port}/rundown/e/${withdrawn}`);
            const body = await res.text();
            assert.strictEqual(withdrew, 1, 'the withdrawal landed during the kept head\'s recheck');
            assert.ok(!body.includes('rundown-wd.jpg'), 'a kept head dropped while its picture was rechecked is not sent');
            assert.strictEqual(body, 'fallback', 'the page is read again: the episode is no longer Everyone\'s, so no head');
        } finally { db.get = get; }
    } finally { server.close(); pages._clearCache(); }
    console.log('  ✓ a kept head loses the picture when it is taken down');
}

// Main's last good copy (LIVE_SEO_STALE): the copy of an episode head is asked the same as a kept head, and a stalled
// picture check holds no page.
{
    const express = require('express');
    const config = require('../server/config');
    const read = require('../server/rundown/read');
    const realEpisode = read.episode;
    const realNow = Date.now;
    let shift = 0;
    Date.now = () => realNow() + shift;
    const savedStale = config.seoStale;
    config.seoStale = { enabled: true, afterMs: 200, maxAgeMs: 60 * 60_000 };
    const warn = console.warn;
    console.warn = () => {};
    pages._clearCache();
    const app = express();
    app.use(pages.middleware);
    app.use((req, res) => res.status(404).end('fallback'));
    const server = await new Promise((r) => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
    const page = async (id) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/rundown/e/${id}`, { signal: AbortSignal.timeout(8000) });
        const body = await r.text();
        const u = ogImage(body);
        return { body, image: u && u.endsWith(GENERIC) ? GENERIC : u };
    };
    let release = () => {};
    try {
        // A stalled episode read gets the copy after afterMs. The stalled read answers "not found" once the request has
        // decided (release), so nothing is left hanging.
        const stall = () => { read.episode = () => new Promise((resolve) => { release = () => { read.episode = realEpisode; resolve(null); }; }); };
        // The copy of a head whose picture still stands is sent, marked stale, when the render stalls.
        const standing = await episode(goose, { picture: 'https://openvibe.media/f/rundown-s1.jpg' });
        assert.strictEqual((await page(standing)).image, 'https://openvibe.media/f/rundown-s1.jpg', 'kept with its picture');
        shift += 6 * 60_000;
        stall();
        let r = await page(standing);
        release();
        assert.ok(r.body.includes('data-ov-stale'), 'a stalled render sends the last good copy');
        assert.strictEqual(r.image, 'https://openvibe.media/f/rundown-s1.jpg', 'with its picture, which still stands');

        // The stream is marked NSFW after its head was kept, the head ages out, the render stalls: never that copy.
        const late = await episode(goose, { picture: 'https://openvibe.media/f/rundown-s2.jpg' });
        assert.strictEqual((await page(late)).image, 'https://openvibe.media/f/rundown-s2.jpg', 'kept with its picture');
        await db.run('UPDATE streams SET is_nsfw = 1 WHERE id = ?', [late]);
        shift += 6 * 60_000;
        stall();
        // The copy's picture check answers, then the stalled read does: the request is not held by the test.
        const get0 = db.get;
        db.get = async (sql, params) => {
            const row = await get0.call(db, sql, params);
            if (pictureCheck(sql)) setImmediate(() => release());
            return row;
        };
        try { r = await page(late); } finally { db.get = get0; release(); }
        assert.ok(!r.body.includes('rundown-s2.jpg'), 'the copy of a head whose picture was taken down is not sent');
        assert.ok(!r.body.includes('data-ov-stale'), 'no copy is sent');

        // Main's rule (#1827): a read that fails is the page's 503, and with LIVE_SEO_STALE its last good copy is sent
        // instead. A copy whose picture still stands is; one whose picture was taken down since is not (the 503 is).
        const failRead = () => { read.episode = () => Promise.reject(new Error('db down')); };
        const failing = await episode(goose, { picture: 'https://openvibe.media/f/rundown-s4.jpg' });
        assert.strictEqual((await page(failing)).image, 'https://openvibe.media/f/rundown-s4.jpg', 'kept with its picture');
        shift += 6 * 60_000;
        failRead();
        try { r = await page(failing); } finally { read.episode = realEpisode; }
        assert.ok(r.body.includes('data-ov-stale'), 'a failed episode read sends the last good copy');
        assert.strictEqual(r.image, 'https://openvibe.media/f/rundown-s4.jpg', 'with its picture, which still stands');
        const failingGone = await episode(goose, { picture: 'https://openvibe.media/f/rundown-s5.jpg' });
        assert.strictEqual((await page(failingGone)).image, 'https://openvibe.media/f/rundown-s5.jpg', 'kept with its picture');
        await db.run('UPDATE streams SET is_nsfw = 1 WHERE id = ?', [failingGone]);
        shift += 6 * 60_000;
        failRead();
        let status;
        try {
            const res = await fetch(`http://127.0.0.1:${server.address().port}/rundown/e/${failingGone}`, { signal: AbortSignal.timeout(8000) });
            status = res.status;
            r = { body: await res.text() };
        } finally { read.episode = realEpisode; }
        assert.ok(!r.body.includes('rundown-s5.jpg'), 'the copy of a head whose picture was taken down is not sent on a failed read');
        assert.strictEqual(status, 503, 'the failed read is main\'s 503 instead');

        // withdrawal-during-cache-recheck, the last good copy: the render stalls, and while the copy's picture check is in
        // flight the episode stops being Everyone's (invalidateRundown drops the copy). That copy is never sent.
        const withdrawnCopy = await episode(goose, { picture: 'https://openvibe.media/f/rundown-wc.jpg' });
        await require('../server/rundown/sharing').register(withdrawnCopy, 'usr_01HQZX9K3M5N7P8R9T0V1W2XYZ', 'public');
        assert.strictEqual((await page(withdrawnCopy)).image, 'https://openvibe.media/f/rundown-wc.jpg', 'kept with its picture');
        shift += 6 * 60_000;
        stall();
        const get1 = db.get;
        let withdrew = 0;
        db.get = async (sql, params) => {
            const row = await get1.call(db, sql, params);
            if (pictureCheck(sql) && !withdrew++) {
                await db.run("UPDATE shares SET audience = 'private' WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(withdrawnCopy)]);
                pages.invalidateRundown();
                setImmediate(() => release());
            }
            return row;
        };
        try { r = await page(withdrawnCopy); } finally { db.get = get1; release(); }
        assert.strictEqual(withdrew, 1, 'the withdrawal landed during the copy\'s recheck');
        assert.ok(!r.body.includes('rundown-wc.jpg'), 'a copy dropped while its picture was rechecked is not sent');
        assert.ok(!r.body.includes('data-ov-stale'), 'no copy is sent');

        // The picture check stalls: a kept head is built again, and the new head has the generic card, in bounded time.
        // While the check hangs no second one is started for that stream (main's bounded page reads, #1827): the kept
        // head's recheck is the only one, and the head built after it is "no picture" at once.
        const stalled = await episode(goose, { picture: 'https://openvibe.media/f/rundown-s3.jpg' });
        assert.strictEqual((await page(stalled)).image, 'https://openvibe.media/f/rundown-s3.jpg', 'kept with its picture');
        const get = db.get;
        let asked = 0;
        const hanging = [];
        db.get = (sql, params) => (pictureCheck(sql) ? (asked++, new Promise((resolve) => hanging.push(() => resolve(null)))) : get.call(db, sql, params));
        try {
            r = await page(stalled);
            assert.strictEqual(r.image, GENERIC, 'a stalled check on a kept head gives the generic card, not a held page');
            assert.strictEqual(asked, 1, 'one picture check per stream while it hangs, not one more for the head built after it');
        } finally { db.get = get; for (const done of hanging) done(); }
    } finally {
        release();
        read.episode = realEpisode;
        Date.now = realNow;
        config.seoStale = savedStale;
        console.warn = warn;
        server.close();
        pages._clearCache();
    }
    console.log('  ✓ the last good copy and a stalled check follow the picture');
}

console.log('rundown-episode-share-image: ok');
process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
