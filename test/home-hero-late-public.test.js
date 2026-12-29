'use strict';
// A late "public" answer does not bring back a moment Media has since called private (plan 68). Two Home asks overlap:
// the first is slow, and Media answers it "public" (the recording was public when that ask began); the second, begun
// after the owner made it private, is answered "private" first. When the slow answer lands, the outage grace must not
// start again from it: during a Media outage after that, the moment stays out of the hero.
//   node --import ./test/helpers/pg-preload.mjs test/home-hero-late-public.test.js
const assert = require('node:assert/strict');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const media = require('../server/media-client');

    // Unique per run, so a database kept from an earlier run does not get in the way.
    const tag = Math.floor(Math.random() * 1e9);
    const vod = 900_000_000 + tag;
    const owner = Number((await db.run('INSERT INTO users (username, display_name, stream_key) VALUES (?, ?, ?) RETURNING id', [`lateowl${tag}`, 'Late Owl', String(tag).padStart(32, 'l')])).lastInsertRowid);
    const stream = Number((await db.run('INSERT INTO streams (user_id) VALUES (?) RETURNING id', [owner])).lastInsertRowid);
    await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 10, ?)", [stream, vod]);
    // Stamped by the moments job (freshUntil: until when it may be shown, well past every instant asked below).
    const freshUntil = Date.now() + 3_600_000;
    await db.setState('home_hero_moments', JSON.stringify({ moments: [
        { vodId: vod, title: 'Owl Moment', thumbnail: 'https://img.example/owl.jpg', userId: owner, offset: 5, freshUntil },
    ] }));

    // Each call to Media waits for the test to answer it.
    const pending = [];
    media.rundownSourceAuthority = (streamId, vodId) => new Promise((resolve) => pending.push({ vodId, resolve }));
    const answered = async () => { while (!pending.length) await new Promise((r) => setImmediate(r)); return pending.shift(); };

    const home = require('../server/home/routes');
    const t0 = Date.now();
    const titles = (list) => list.map((m) => m.title);

    // Confirmed public once: shown.
    let ask = home.heroShownMoments({ now: t0 });
    (await answered()).resolve({ exists: true, visibility: 'public' });
    assert.deepEqual(titles(await ask), ['Owl Moment']);

    // A slow ask begins while it is still public; the owner makes it private; a later ask is answered first.
    const slow = home.heroShownMoments({ now: t0 + 60_000 });
    const slowCall = await answered();
    const fast = home.heroShownMoments({ now: t0 + 61_000 });
    (await answered()).resolve({ exists: true, visibility: 'private' });
    assert.deepEqual(await fast, [], 'the private answer drops it');
    slowCall.resolve({ exists: true, visibility: 'public' });
    assert.deepEqual(await slow, [], 'the slow ask, answered after the newer private one, does not send it either');

    // Media is now down: the older public answer must not keep the moment on the hero.
    media.rundownSourceAuthority = async () => null;
    assert.deepEqual(await home.heroShownMoments({ now: t0 + 62_000 }), [], 'a late public answer does not undo a newer private one');
    assert.deepEqual(await home.heroMoments(), [], 'nor on the hero and the pulse');

    // Media says public again later: it comes back, and an outage after that keeps it within the grace.
    media.rundownSourceAuthority = async () => ({ exists: true, visibility: 'public' });
    assert.deepEqual(titles(await home.heroShownMoments({ now: t0 + 120_000 })), ['Owl Moment'], 'public again: shown');
    media.rundownSourceAuthority = async () => null;
    assert.deepEqual(titles(await home.heroShownMoments({ now: t0 + 130_000 })), ['Owl Moment'], 'kept through a short outage');
    console.log('home-hero-late-public: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
