/**
 * An after-show report shows its recording's and its clips' pictures as OpenVibe.Media names them now, not the names
 * stored when the report was written. Media gives an item made private new picture names and takes the old ones away
 * (OpenVibe.Media private-pictures.js), so a stored name is a blank picture after that, also once it is public again.
 *   - the streamer's own report of a recording made private shows Media's new (signed) name;
 *   - a public report of a recording made private and public again shows the new name: the page, its share picture
 *     (og:image in the page head) and its Moments card; a clip made private and public again too;
 *   - a reader let in as Everyone gets no picture of a recording Media now says is private, a link reader one of an
 *     unlisted recording but not of a private one;
 *   - Media not answering, or the recording gone: no picture, never the stored name; the report is still served.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/recap-picture-now.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OV_NETWORK_INTERNAL_URL = 'http://127.0.0.1:9';
const say = console.log;
console.log = () => {};
console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');

(async () => {
    await db.initDb();
    const chatReads = require('../server/chat/chat-reads');
    chatReads.windowStatsPeek = async () => ({ messages: 0 });
    chatReads.windowStats = async () => ({ messages: 0 });
    chatReads.streamStats = async () => ({ messages: 0, chatters: 0, sounds: 0 });
    chatReads.topChatters = async () => [];
    await db.getDb().prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
        VALUES (61, 'wren', 'Wren', 'wren@x', 'x', 'streamer', '2025-01-01 00:00:00')`).run();
    await db.ensureChannel(61);
    const channel = await db.getChannelByUserId(61);
    const visibility = require('../server/rundown/visibility');
    const stream = async (vodId, audience) => {
        const id = Number((await db.createStream({ user_id: 61, channel_id: channel.id, title: 'Night', protocol: 'rtmp' })).lastInsertRowid);
        await db.endStream(id);
        await db.run("UPDATE streams SET started_at = datetime('now', '-3 hours'), duration_seconds = 3600 WHERE id = ?", [id]);
        await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 3600, ?)", [id, vodId]);
        await visibility.noteVodVisibility(id, audience);
        return id;
    };
    // Reports stored before the change to private: they hold the old picture names.
    const report = async (id, vodId, clips = []) => {
        const json = { stream: { id, title: 'Night stream', duration_seconds: 3600, peak_viewers: 4, ended_at: '2026-12-20 10:00:00' },
            write: { headline: `Headline ${id}`, summary: 'Summary', grade: 'A' }, chat: { messages: 3, chatters: 1, top: [] },
            viewers: { curve: [] }, vod: { id: vodId, thumbnail_url: `/t/vod-${vodId}-old.jpg`, duration_seconds: 3600 },
            clips, streamer: { id: 61, username: 'wren', display_name: 'Wren' } };
        await db.run(`INSERT INTO stream_recaps (stream_id, user_id, json, ai, created_at) VALUES (?, 61, ?, 1, datetime('now', '-1 minutes'))`, [id, JSON.stringify(json)]);
    };
    const mine = await stream(71, 'private');      // the streamer made it private: Only me
    const back = await stream(72, 'public');       // made private, then public again
    await report(mine, 71);
    await report(back, 72, [{ id: 801, title: 'Big laugh', thumbnail_url: '/t/clip-801-old.jpg', duration_seconds: 20 }]);

    // OpenVibe.Media now: 71 private with a new signed name, 72 public with its new name, clip 801 public with its new name.
    const media = require('../server/media-client');
    const VODS = {
        71: { id: 71, user_id: 61, stream_id: mine, visibility: 'private', is_public: false, status: 'ready', duration_seconds: 3600, thumbnail_url: '/t/vod-71-new.jpg?exp=1&sig=abc' },
        72: { id: 72, user_id: 61, stream_id: back, visibility: 'public', is_public: true, status: 'ready', duration_seconds: 3600, thumbnail_url: '/t/vod-72-new.jpg' },
    };
    let down = false;
    media.getVod = async (id) => {
        if (down) throw new media.MediaApiError('Media unreachable', 0);
        const v = VODS[Number(id)];
        if (!v) throw new media.MediaApiError('Not found', 404);
        return { ...v };
    };
    media.listVods = async (q = {}) => {
        const list = Object.values(VODS).filter((v) => (q.include_private || v.is_public) && (!q.stream_id || v.stream_id === Number(q.stream_id)));
        return { vods: list.map((v) => ({ ...v })), total: list.length };
    };
    media.listClips = async (q = {}) => ({ clips: Number(q.stream_id) === back
        ? [{ id: 801, stream_id: back, vod_id: 72, title: 'Big laugh', visibility: 'public', status: 'ready', thumbnail_url: '/t/clip-801-new.jpg' }] : [] });
    const now = (u) => media.publicUrl(u);

    const express = require('express');
    const app = express();
    app.use((req, res, next) => { if (req.headers['x-as']) req.user = { id: Number(req.headers['x-as']) }; next(); });
    app.use('/api/recap', require('../server/recap/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const hidden = require('../server/media-proxy/hidden-streams');
    const get = async (p, as = null) => {
        hidden._reset(); media._forgetSharedReads();
        const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: as ? { 'x-as': String(as) } : {} });
        return { status: r.status, json: await r.json().catch(() => null) };
    };
    try {
        // The streamer's own report of a recording made private: Media's new name, not the stored one.
        let got = await get(`/api/recap/${mine}`, 61);
        assert.strictEqual(got.status, 200, JSON.stringify(got.json));
        assert.strictEqual(got.json.recap.vod.thumbnail_url, now('/t/vod-71-new.jpg?exp=1&sig=abc'), 'the streamer sees the picture Media names now');
        assert.ok(!JSON.stringify(got.json).includes('vod-71-old'), 'the stored name is not sent');
        assert.strictEqual((await get(`/api/recap/${mine}`)).status, 404, 'a stranger still gets nothing');

        // Made private and public again: everyone gets the new names, the recording's and the clip's.
        got = await get(`/api/recap/${back}`);
        assert.strictEqual(got.status, 200, JSON.stringify(got.json));
        assert.strictEqual(got.json.recap.vod.thumbnail_url, now('/t/vod-72-new.jpg'));
        assert.deepStrictEqual(got.json.recap.clips.map((c) => c.thumbnail_url), [now('/t/clip-801-new.jpg')], 'the clip too');
        assert.ok(!JSON.stringify(got.json).includes('-old.jpg'), 'no stored name');

        // The page head's share picture and the Moments card.
        const seo = require('../server/seo/pages');
        seo._clearCache();
        const meta = JSON.stringify(await seo._pageMeta(`/recap/${back}`));
        assert.ok(meta.includes(now('/t/vod-72-new.jpg')) && !meta.includes('vod-72-old'), `og:image is the new name: ${meta.slice(0, 300)}`);
        const feed = require('../server/content/feed');
        const row = await db.get('SELECT stream_id, user_id, json, created_at FROM stream_recaps WHERE stream_id = ?', [back]);
        const card = await feed._items.recapItem(row);
        assert.ok(card, 'the Moments card is there');
        assert.strictEqual(card.thumbnail_url, now('/t/vod-72-new.jpg'), 'the Moments card shows the new name');

        // Media does not answer: no picture, never the stored name; the report is still served to its streamer.
        down = true;
        got = await get(`/api/recap/${mine}`, 61);
        assert.strictEqual(got.status, 200);
        assert.strictEqual(got.json.recap.vod.thumbnail_url, null, 'no picture while Media is silent');
        assert.strictEqual(got.json.recap.chat.messages, 3, 'the rest of the report is there');
        down = false;

        // Asked by what the reader was let in by: Everyone gets no picture of a recording Media now says is private;
        // a link reader one of an unlisted recording, but not of a private one. The streamer gets it whatever it is.
        const r = { vod: { id: 72, thumbnail_url: '/t/vod-72-old.jpg' } };
        const recap = require('../server/recap/recap');
        const pic = async (vis, audience) => { if (vis) VODS[72] = { ...VODS[72], visibility: vis, is_public: vis === 'public' }; media._forgetSharedReads();
            return (await recap.vodPictureNow(r, { audience })).vod.thumbnail_url; };
        assert.strictEqual(await pic('private', 'public'), null, 'made private while it waited: no picture for Everyone');
        assert.strictEqual(await pic('unlisted', 'public'), null);
        assert.strictEqual(await pic('unlisted', 'link'), now('/t/vod-72-new.jpg'), 'a link reader, an unlisted recording');
        assert.strictEqual(await pic('private', 'link'), null);
        assert.strictEqual(await pic('private', null), now('/t/vod-72-new.jpg'), 'the streamer');
        assert.strictEqual(await pic('public', 'public'), now('/t/vod-72-new.jpg'));
        delete VODS[72];
        assert.strictEqual(await pic(null, null), null, 'a recording that is gone: no picture');
        assert.strictEqual(r.vod.thumbnail_url, '/t/vod-72-old.jpg', 'the stored report is left as it was');
    } finally {
        server.close();
    }
    say('recap picture now: a report shows the pictures Media names now, never a stored name');
    process.exit(0);
})().catch((err) => { say(err); process.exit(1); });
