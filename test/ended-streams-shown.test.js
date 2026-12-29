'use strict';
/**
 * The owner, 2026-12-28, on a feed card of a stream whose recording they had deleted ("Alex went live", with its picture):
 * "These should prolly clear from feed when vod is deleted". The feed is OpenVibe.Network's, so Live answers it:
 *   GET /api/streams/shown?ids=… → { shown, hidden, unknown } by the rule every public reader on Live already has
 *   (media-proxy/hidden-streams.js): deleted or not public any more is hidden; never recorded, or live now, is not; a person
 *   Media does not answer for is unknown, never "hidden";
 * and the stream's first picture is no stranger's any more once its recording was deleted.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/ended-streams-shown.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ended-shown-'));
const say = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) say(...a); };
console.warn = () => {};

const db = require('../server/db/database');

(async () => {
    await db.initDb();
    for (const [id, name] of [[991, 'endalex'], [992, 'enddown']]) {
        await db.getDb().prepare('INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)').run(id, name, name, name.padEnd(32, 'k'));
    }
    const past = '2026-12-20 10:00:00';
    const stream = async (userId, { vod = null, live = 0 } = {}) => {
        const id = Number((await db.run('INSERT INTO streams (user_id, is_live, title, started_at, ended_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
            [userId, live, 'T', past, live ? null : past])).lastInsertRowid);
        if (vod) await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 600, ?)", [id, vod]);
        return id;
    };
    const open = await stream(991, { vod: 9301 }), unlisted = await stream(991, { vod: 9302 }), deleted = await stream(991, { vod: 9303 });
    const never = await stream(991), onAir = await stream(991, { vod: 9304, live: 1 }), down = await stream(992, { vod: 9401 });

    const media = require('../server/media-client');
    const vods = [[9301, open, 'public'], [9302, unlisted, 'unlisted'], [9303, deleted, 'public'], [9304, onAir, 'unlisted']];
    media.listVods = async (q = {}) => {
        if (Number(q.user_id) !== 991) throw new Error('Media does not answer');
        const list = vods.map(([id, stream_id, visibility]) => ({ id, user_id: 991, stream_id, visibility, is_public: visibility === 'public', status: 'ready' }));
        return { vods: list.slice(Number(q.offset) || 0), total: list.length };
    };
    const hidden = require('../server/media-proxy/hidden-streams');
    const liveThumbs = require('../server/media-proxy/live-thumbs');
    for (const id of [open, deleted, onAir]) {
        fs.mkdirSync(path.dirname(liveThumbs.firstThumbPath(id)), { recursive: true });
        fs.writeFileSync(liveThumbs.firstThumbPath(id), Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(5000, 7)]));
    }
    const express = require('express');
    const app = express();
    app.use('/api/streams', require('../server/streaming/routes'));
    app.use('/api/thumbnails', require('../server/media-proxy/thumbnails'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const get = (p) => fetch(`http://127.0.0.1:${server.address().port}${p}`, { redirect: 'manual' });
    const shown = async (ids) => { const r = await get(`/api/streams/shown?ids=${ids.join(',')}`); assert.strictEqual(r.status, 200); assert.strictEqual(r.headers.get('cache-control'), 'no-store'); return await r.json(); };
    try {
        const before = await shown([open, deleted]);
        assert.deepStrictEqual(before, { shown: [open, deleted], hidden: [], unknown: [] }, 'both recordings are public');
        assert.strictEqual((await get(`/api/thumbnails/first-${deleted}.jpg`)).status, 200);

        // The streamer deletes one: Media has it no more, and Live notes it on the stream (media-proxy/vods.js).
        vods.splice(vods.findIndex(([id]) => id === 9303), 1);
        await db.run("UPDATE streams SET replay_removed_at = ov_now(), replay_removed_by = 'streamer' WHERE id = ?", [deleted]);
        hidden.forget(991);
        const all = await shown([open, unlisted, deleted, never, onAir, down, 99999999]);
        assert.deepStrictEqual(all, { shown: [open, never, onAir], hidden: [unlisted, deleted, 99999999], unknown: [down] });
        const pic = await get(`/api/thumbnails/first-${deleted}.jpg`);
        assert.deepStrictEqual([pic.status, pic.headers.get('cache-control')], [404, 'no-store'], 'its picture goes with it');
        const kept = await get(`/api/thumbnails/first-${open}.jpg`);
        assert.deepStrictEqual([kept.status, kept.headers.get('cache-control')], [200, 'public, max-age=600'], 'another stream keeps its own');

        // Live again under the same number (a reconnect after a deleted part): it is being watched, with its picture.
        await db.run('UPDATE streams SET is_live = 1, ended_at = NULL WHERE id = ?', [deleted]);
        hidden.forget(991);
        assert.deepStrictEqual((await shown([deleted])).shown, [deleted]);
        assert.strictEqual((await get(`/api/thumbnails/first-${deleted}.jpg`)).status, 200);

        for (const bad of ['', '?ids=', '?ids=1,x', '?ids=-1', `?ids=${Array.from({ length: 101 }, (_, i) => i + 1).join(',')}`]) {
            assert.strictEqual((await get(`/api/streams/shown${bad}`)).status, 400, `"${bad.slice(0, 20)}" is refused`);
        }
    } finally { server.close(); }
    console.log('ended-streams-shown: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
