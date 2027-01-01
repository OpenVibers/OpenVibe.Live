'use strict';
// node --import ./test/helpers/pg-preload.mjs test/moment-views-public-only.test.js
// Actual route, database, public stream policy and opaque keys; synthetic source answers only.
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const media = require('../server/media-client');
const home = require('../server/home/routes');
const { videoUrl } = require('../server/web/video-url');
(async () => {
    await db.initDb();
    const route = require('../server/content/routes').stack.find(x => x.route?.path === '/moments/views/check');
    assert.ok(route, 'cards can ask for fresh moment refs, independently of the kept page');
    const ask = async keys => {
        let result;
        await route.route.stack[0].handle({ body: { keys } }, {
            set(k, v) { assert.equal(k, 'Cache-Control'); assert.equal(v, 'no-store'); },
            json(o) { result = o.items; },
        });
        return result;
    };
    await db.createUser({ username: 'momenttest', display_name: 'Moment', stream_key: 'm'.repeat(32) });
    const uid = Number((await db.get("SELECT id FROM users WHERE username = 'momenttest'")).id);
    await db.ensureChannel(uid);
    const sid = Number((await db.createStream({ user_id: uid, title: 'Frame', protocol: 'rtmp' })).lastInsertRowid);
    await db.run('INSERT INTO stream_recaps (stream_id, user_id, json, ai) VALUES (?, ?, ?, 1)', [sid, uid, JSON.stringify({ stream: {}, write: { headline: 'A recap' } })]);
    const vod = { id: 7, stream_id: sid, visibility: 'public' };
    const clip = { id: 1, auto_generated: true, visibility: 'public', vod_id: 7, status: 'ready' };
    const paste = { slug: 'shot', origin: 'ai', visibility: 'public', stream_id: sid, metadata: { vod_id: 7 } };
    const pick = { owner: uid, vodId: 7, streamId: sid, offset: 25, freshUntil: Date.now() + 60000 };
    home.heroShownMoments = async () => [pick];
    media.getClip = async () => clip;
    media.getVod = async () => vod;
    require('../server/pastes-client').getPaste = async () => paste;
    require('../server/recap/recap').shownToEveryone = async () => true;
    const streams = require('../server/media-proxy/hidden-streams');
    streams.forUser = async (_, opts) => ({ complete: opts.fresh, hidden: new Set() });
    const keys = ['clip:1', 'paste:shot', 'recap:' + sid, 'hero:' + videoUrl('vod', 7, 25)];
    const got = await ask(keys);
    assert.deepEqual(got.map(i => i.key), keys);
    assert.equal(new Set(got.map(i => i.view_ref)).size, 4);
    for (const i of got) assert.match(i.view_ref, /^live:moment:[\w-]{24}$/);
    assert.deepEqual(await ask(keys), got);
    clip.auto_generated = false; paste.is_nsfw = true; pick.owner = undefined;
    await db.run('UPDATE stream_recaps SET ai = 0 WHERE stream_id = ?', [sid]);
    assert.deepEqual(await ask(keys), [], 'human clip, adult picture, retired recap, grace-only frame');
    clip.auto_generated = true; paste.is_nsfw = false; pick.owner = uid;
    vod.visibility = 'private';
    assert.deepEqual(await ask(keys), []);
    vod.visibility = 'public';
    await db.run('UPDATE streams SET is_nsfw = 1 WHERE id = ?', [sid]);
    assert.deepEqual(await ask(keys), []);
    await db.run('UPDATE streams SET is_nsfw = 0 WHERE id = ?', [sid]);
    assert.deepEqual(await ask([keys[0]]), [got[0]]);
    streams.forUser = async () => {
        paste.is_nsfw = true;
        clip.visibility = 'private';
        pick.freshUntil = Date.now();
        return { complete: true, hidden: new Set() };
    };
    assert.deepEqual(await ask(keys), [], 'paste marked, clip withdrawn and frame expired mid-check');
    paste.is_nsfw = false;
    clip.visibility = 'public';
    pick.freshUntil = Date.now() + 60000;
    streams.forUser = async () => {
        await db.run('UPDATE channels SET force_nsfw = 1 WHERE user_id = ?', [uid]);
        return { complete: true, hidden: new Set() };
    };
    assert.deepEqual(await ask(keys), [], 'channel switches while the source is being checked');
    await db.run('UPDATE channels SET force_nsfw = 0 WHERE user_id = ?', [uid]);
    streams.forUser = async () => { throw Error('no answer'); };
    assert.deepEqual(await ask(keys), []);
    console.log('moment refs: four independent stable keys, public only, no stale or unknown grants');
})().catch(e => { console.error(e); process.exitCode = 1; });
