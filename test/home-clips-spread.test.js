/**
 * The home's Recent Clips row: no more than two clips of one recording among its first eight (the owner, 12-23: four
 * clips of one stream side by side "look like the same clip"), the rest further back, none dropped, and the same order
 * on every page of the row (GET /api/clips?spread=recording, server/media-proxy/clip-spread.js).
 *
 *   node test/home-clips-spread.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

// ── Media's newest-first list. Clips 1–4 and 9 are one broadcast (stream 10: its first part VOD 100, clip 4 on part
// 101, clip 9 filed only under VOD 100); 5–6 one recording with no stream (VOD 200); the rest one recording each. ──
const SOURCE = [];
for (let id = 1; id <= 70; id++) {
    let c = { id, stream_id: 1000 + id, vod_id: 5000 + id };
    if ([1, 2, 3].includes(id)) c = { id, stream_id: 10, vod_id: 100 };
    if (id === 4) c = { id, stream_id: 10, vod_id: 101 };
    if (id === 9) c = { id, stream_id: null, vod_id: 100 };
    if (id === 5 || id === 6) c = { id, stream_id: null, vod_id: 200 };
    SOURCE.push({ ...c, title: `clip ${id}`, visibility: 'public', status: 'ready', auto_generated: false });
}
let rows = SOURCE;
let down = false;
const asked = [];

let failures = 0;
async function check(name, fn) {
    try { asked.length = 0; rows = SOURCE; down = false; await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();

    const media = require('../server/media-client');
    media.listClips = async (q = {}) => {
        asked.push({ ...q });
        if (down) throw new Error('Media down');
        const offset = Number(q.offset || 0);
        const limit = Math.min(Number(q.limit || 50), 500);
        return { clips: rows.slice(offset, offset + limit).map((c) => ({ ...c })), total: rows.length, limit, offset };
    };

    const express = require('express');
    const app = express();
    app.use('/api/clips', require('../server/media-proxy/clips'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const call = (p) => new Promise((resolve, reject) => {
        http.get({ port: server.address().port, path: p }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json }); });
        }).on('error', reject);
    });
    const page = async (offset, limit) => {
        const r = await call(`/api/clips?limit=${limit}&offset=${offset}&auto_generated=0&spread=recording`);
        assert.strictEqual(r.status, 200);
        return r.json;
    };
    const ids = (out) => out.clips.map((c) => c.id);
    const recording = (id) => ([1, 2, 3, 4, 9].includes(id) ? 'stream 10' : [5, 6].includes(id) ? 'vod 200' : `own ${id}`);

    quiet('Home Recent Clips, spread over recordings');

    await check('the first eight hold at most two clips of one recording, the newest first', async () => {
        const first = ids(await page(0, 8));
        assert.deepStrictEqual(first, [1, 2, 5, 6, 7, 8, 10, 11]);
        const per = {};
        for (const id of first) per[recording(id)] = (per[recording(id)] || 0) + 1;
        assert.ok(Object.values(per).every((n) => n <= 2), JSON.stringify(per));
        assert.strictEqual(asked[0].offset, 0, 'Media is asked for the newest clips');
        assert.strictEqual(asked[0].auto_generated, '0', 'the filters still reach Media');
        assert.ok(!('spread' in asked[0]), 'Media is not sent the switch');
    });

    await check('the clips held back come in their own order as soon as they fit, and none is dropped', async () => {
        const all = ids(await page(0, 70));
        assert.deepStrictEqual(all.slice(8, 17), [3, 4, 12, 13, 14, 15, 16, 17, 9]);
        assert.deepStrictEqual([...all].sort((a, b) => a - b), SOURCE.map((c) => c.id));
    });

    await check('any eight cards in a row hold at most two of one recording, the 6-column home\'s second row too', async () => {
        // 12-23: one stream's six newest clips. The first load of a 6-column home is twelve cards; with the held-back
        // clips put right after the first eight, its second row was ". . S S S S": four of one stream side by side.
        rows = Array.from({ length: 6 }, (_, i) => ({ id: 800 + i, stream_id: 10, vod_id: 100, visibility: 'public' }))
            .concat(Array.from({ length: 54 }, (_, i) => ({ id: 900 + i, stream_id: 3000 + i, vod_id: 7000 + i, visibility: 'public' })));
        const first = (await page(0, 12)).clips;
        const ofStream = (list) => list.filter((c) => c.stream_id === 10).length;
        assert.ok(ofStream(first.slice(6, 12)) <= 2, `second row: ${first.slice(6, 12).map((c) => c.id)}`);
        const all = (await page(0, 60)).clips;
        for (let at = 0; at + 8 <= 48; at++) assert.ok(ofStream(all.slice(at, at + 8)) <= 2, `cards ${at}–${at + 7}: ${all.slice(at, at + 8).map((c) => c.id)}`);
        assert.deepStrictEqual(all.filter((c) => c.stream_id === 10).map((c) => c.id), [800, 801, 802, 803, 804, 805], 'held back in their own order');
    });

    await check('every page of the row is cut from the same order, across the end of the window too', async () => {
        const all = ids(await page(0, 70));
        const walked = [];
        for (const [o, l] of [[0, 8], [8, 3], [11, 5], [16, 30], [46, 4], [50, 20]]) {
            const out = await page(o, l);
            assert.strictEqual(out.offset, o);
            walked.push(...ids(out));
        }
        assert.deepStrictEqual(walked, all);
        assert.deepStrictEqual(ids(await page(44, 8)), all.slice(44, 52));
    });

    await check('a page past the window is Media\'s own page', async () => {
        const out = await page(56, 8);
        assert.deepStrictEqual(ids(out), SOURCE.slice(56, 64).map((c) => c.id));
        assert.strictEqual(asked.length, 1);
        assert.strictEqual(Number(asked[0].offset), 56);
        assert.strictEqual(out.total, 70);
        assert.strictEqual(out.hasMore, true);
        assert.strictEqual((await page(64, 8)).hasMore, false);
    });

    await check('a stream and a VOD of one recording are one group whatever order the clips come in', async () => {
        // The review's order (12-23): the clip that ties stream 10 to VOD 100 comes after both were first seen apart.
        const shapes = [[10, 101], [null, 100], [10, 100], [null, 100], [10, 100]];
        rows = shapes.map(([s, v], i) => ({ id: 600 + i, stream_id: s, vod_id: v, visibility: 'public' }))
            .concat(Array.from({ length: 10 }, (_, i) => ({ id: 700 + i, stream_id: 2000 + i, vod_id: 6000 + i, visibility: 'public' })));
        const first = ids(await page(0, 8));
        assert.deepStrictEqual(first, [600, 601, 700, 701, 702, 703, 704, 705]);
        assert.strictEqual(first.filter((id) => id < 700).length, 2, 'two clips of the one recording, not four');
        assert.deepStrictEqual(ids(await page(0, 15)).slice(8), [602, 603, 706, 707, 708, 709, 604], 'the rest as soon as they fit, in order');
    });

    await check('a window of one recording only still fills the first cards', async () => {
        rows = SOURCE.slice(0, 4).concat(SOURCE.slice(0, 4).map((c) => ({ ...c, id: c.id + 100 })));
        assert.deepStrictEqual(ids(await page(0, 8)), [1, 2, 3, 4, 101, 102, 103, 104]);
    });

    await check('a window of one broadcast keeps the same first cards on a long page as on a short one', async () => {
        rows = Array.from({ length: 50 }, (_, i) => ({ id: 200 + i, stream_id: 10, vod_id: 100, visibility: 'public' }))
            .concat(Array.from({ length: 10 }, (_, i) => ({ id: 300 + i, stream_id: null, vod_id: null, visibility: 'public' })));
        const short = ids(await page(0, 8));
        assert.deepStrictEqual(short, [200, 201, 202, 203, 204, 205, 206, 207], 'only the window decides');
        assert.deepStrictEqual(ids(await page(0, 60)).slice(0, 8), short);
    });

    await check('clips made before Media kept a stream or a VOD are each their own', async () => {
        rows = Array.from({ length: 10 }, (_, i) => ({ id: 400 + i, visibility: 'public' }));
        assert.deepStrictEqual(ids(await page(0, 8)), [400, 401, 402, 403, 404, 405, 406, 407]);
    });

    await check('a list without the switch keeps Media\'s order', async () => {
        const r = await call('/api/clips?limit=8&offset=0&auto_generated=0');
        assert.deepStrictEqual(ids(r.json), [1, 2, 3, 4, 5, 6, 7, 8]);
        assert.strictEqual(Number(asked[0].limit), 8);
    });

    await check('Media down is an error, not an empty row', async () => {
        down = true;
        const r = await call('/api/clips?limit=8&offset=0&auto_generated=0&spread=recording');
        assert.strictEqual(r.status, 502);
    });

    await check('the home asks for the spread row', async () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
        const body = src.slice(src.indexOf('async function loadHomeClips('), src.indexOf('async function loadHomePastes('));
        assert.match(body, /apiSWR\(`\/clips\?[^`]*&spread=recording`/);
    });

    server.close();
    quiet(failures ? `\n${failures} failed` : '\nAll passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet(e); process.exit(1); });
