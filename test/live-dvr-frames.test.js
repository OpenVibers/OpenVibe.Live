'use strict';
/**
 * DVR hover pictures from the stream's own thumbnails (live-dvr-frames.js):
 *
 *   keep    every fresh live thumbnail still is filed as a 160 px tile of the
 *           active recording part; 12 tiles press into one sprite sheet
 *   index   the frames index names the active part's sheets + recent tiles,
 *           at_ms from the part's start, with ranges over the part alone
 *   access  the picture gate follows the stream gate + the recording VOD row:
 *           unlisted, private and agent streams stay closed to who may not see
 *           them, and such answers are never cached
 *   urls    every picture the index names resolves, against the frames URL
 *           live-info hands the bar, to the picture route
 *           (/api/streams/<id>/dvr-frames/<file>), never a path no route has
 *   cap     a hard per-part sheet cap, a hard total byte cap, and a sweep that
 *           deletes a dead stream's parts some time after it ends; a note
 *           under the cap does not stat every picture on disk
 *   restart a restarted stream records a new part: the old part's pictures go
 *           at once and the index never names another part
 *
 *   node test/live-dvr-frames.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-dvr-frames-'));
process.env.DATA_DIR = tmp;
process.env.NODE_ENV = 'test';

const frames = require('../server/streaming/live-dvr-frames');
const sharp = require('sharp');
assert.ok(frames.dir().startsWith(tmp), 'frames live under DATA_DIR (server/paths.js)');

const savedConfig = { ...frames.config };
const restoreConfig = () => Object.assign(frames.config, savedConfig);

const srcJpg = (tag, color) => {
    const p = path.join(tmp, `src-${tag}.jpg`);
    return sharp({ create: { width: 640, height: 360, channels: 3, background: color } })
        .jpeg({ quality: 80 }).toFile(p).then(() => p);
};
const T0 = Date.now() - 10 * 60 * 1000;
const note = (sid, vod, at, src) => frames.noteThumbnail(sid, src, { vodId: vod, partStartMs: T0, now: T0 + at });

(async () => {
    try {
        const a = await srcJpg('a', { r: 200, g: 30, b: 30 });
        const b = await srcJpg('b', { r: 30, g: 200, b: 30 });
        const c = await srcJpg('c', { r: 30, g: 30, b: 200 });

        // ── keep: three stills become three tiles of the active part ──
        frames.config.sheetCols = 2; frames.config.sheetRows = 2;   // 4 tiles per sheet here
        assert.strictEqual((await note(41, 100, 1000, a)).atMs, 1000);
        assert.strictEqual((await note(41, 100, 31000, b)).atMs, 31000);
        await note(41, 100, 61000, c);
        let idx = frames.indexFor(41, 100, { now: T0 + 90000 });
        assert.strictEqual(idx.frames.status, 'ready');
        assert.strictEqual(idx.frames.sheets.length, 0, 'three tiles do not fill a sheet yet');
        assert.deepStrictEqual(idx.frames.recent.map((r) => r.at_ms), [1000, 31000, 61000]);
        assert.deepStrictEqual(idx.ranges, [{ from_ms: 0, to_ms: 90000 }], 'ranges span the active part alone');
        assert.deepStrictEqual(idx.gaps, []);
        assert.strictEqual(idx.frames.max_distance_ms, frames.config.maxDistanceMs);
        for (const r of idx.frames.recent) assert.ok(frames.framePath(41, 100, path.basename(r.url)), 'every recent tile is served');
        // The bar resolves each picture against the frames URL live-info hands it
        // (media-proxy/vods.js: absolute, no trailing slash), as _dvrAbsolutizeFrames does.
        const framesUrl = new URL('/api/streams/41/dvr-frames', 'https://openvibe.live').href;
        const ROUTE = /^\/api\/streams\/41\/dvr-frames\/((?:sheet-\d+|t-\d+)\.jpg)$/;   // streaming/routes.js GET /:id/dvr-frames/:file
        assert.deepStrictEqual(idx.frames.recent.map((r) => r.url),
            ['/api/streams/41/dvr-frames/t-1000.jpg', '/api/streams/41/dvr-frames/t-31000.jpg', '/api/streams/41/dvr-frames/t-61000.jpg'],
            'recent tiles are named by their picture route');
        for (const r of idx.frames.recent) {
            const m = ROUTE.exec(new URL(r.url, framesUrl).pathname);
            assert.ok(m && frames.framePath(41, 100, m[1]), `a recent tile resolves to the picture route (${new URL(r.url, framesUrl).pathname})`);
        }

        // ── the fourth tile presses the first sprite sheet ──
        const d = await srcJpg('d', { r: 200, g: 200, b: 30 });
        await note(41, 100, 91000, d);
        idx = frames.indexFor(41, 100, { now: T0 + 120000 });
        assert.strictEqual(idx.frames.sheets.length, 1, 'four tiles press one sheet');
        assert.deepStrictEqual(idx.frames.recent, [], 'sheeted tiles leave recent');
        const sh = idx.frames.sheets[0];
        assert.deepStrictEqual([sh.cols, sh.rows, sh.tile_w, sh.tile_h], [2, 2, 160, 90]);
        assert.deepStrictEqual(sh.tiles, [1000, 31000, 61000, 91000].map((at, i) => ({ index: i, at_ms: at })));
        assert.ok(frames.framePath(41, 100, path.basename(sh.url)), 'the sheet is served');
        assert.strictEqual(new URL(sh.url, framesUrl).href, 'https://openvibe.live/api/streams/41/dvr-frames/sheet-0.jpg',
            'the sheet resolves to its picture route, not /api/streams/41/sheet-0.jpg');
        assert.ok(frames.framePath(41, 100, ROUTE.exec(new URL(sh.url, framesUrl).pathname)[1]), 'and that route serves it');
        assert.strictEqual(frames.framePath(41, 100, '../x.jpg'), null, 'no path escapes the part folder');
        assert.strictEqual(frames.framePath(41, 100, 'sheet-9.jpg'), null, 'no unlisted sheet resolves');
        assert.strictEqual(frames.indexFor(41, 999, { now: Date.now() }), null, 'another VOD is never this part');

        // ── restart: a new part deletes the old part's pictures at once ──
        await note(41, 101, 5000, a);
        assert.strictEqual(frames.indexFor(41, 100), null, 'the old part resolves nothing after the restart');
        assert.ok(!fs.existsSync(path.join(frames.dir(), '41', '100')), 'the old part folder is gone');
        const idx2 = frames.indexFor(41, 101, { now: T0 + 60000 });
        assert.strictEqual(idx2.frames.status, 'ready', 'the new part keeps its own tiles');
        assert.deepStrictEqual(idx2.frames.recent.map((r) => r.at_ms), [5000]);

        // ── cap: a very long stream keeps its latest sheets ──
        frames.config.maxSheetsPerPart = 1;
        for (let i = 0; i < 8; i++) await note(42, 200, 1000 + i * 30000, i % 2 ? b : a);
        const capped = frames.indexFor(42, 200, { now: T0 + 300000 });
        assert.strictEqual(capped.frames.sheets.length, 1, 'the per-part sheet cap holds');
        assert.deepStrictEqual(capped.frames.sheets[0].tiles.map((t) => t.at_ms),
            [121000, 151000, 181000, 211000], 'the latest sheet survives');
        restoreConfig();

        // ── cap in total: the oldest pictures fall off first ──
        frames.config.maxTotalBytes = 1;
        frames.enforceTotalCap();
        assert.strictEqual(frames.indexFor(41, 101).frames.status, 'pending',
            'over the total cap the oldest pictures go first and the index waits again');
        restoreConfig();

        // ── cap without a full count: a note under the cap stats no other picture ──
        {
            const other = path.join(frames.dir(), '50', '500');
            fs.mkdirSync(other, { recursive: true });
            for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(other, `t-${i}.jpg`), Buffer.alloc(100));
            frames.enforceTotalCap();   // a full count: the tally starts from what is on disk
            const realStat = fs.statSync;
            let stats = 0;
            fs.statSync = function (p, ...rest) { if (String(p).startsWith(other)) stats++; return realStat.call(this, p, ...rest); };
            const realNow = Date.now;
            try {
                await note(45, 500, 1000, a);
                assert.strictEqual(stats, 0, 'a note under the cap does not stat every picture on disk');
                // Two streams noting at once still add up: the cap is the sum.
                await Promise.all([note(45, 500, 31000, b), note(46, 600, 1000, c)]);
                assert.strictEqual(stats, 0, 'two notes at once under the cap count nothing either');
                // Later, the clock moved past the recount: a full count again.
                Date.now = () => realNow() + frames.config.capRecountMs + 1000;
                await note(45, 500, 61000, c);
                assert.ok(stats >= 40, `past the recount a note counts the folder again (${stats} stats)`);
                Date.now = realNow;
                // The tally reaching the cap counts at once and the oldest pictures go.
                stats = 0;
                frames.enforceTotalCap();
                stats = 0;
                const onDisk = () => fs.readdirSync(other).length;
                frames.config.maxTotalBytes = 40 * 100 + 4 * 1024 * 1024;   // room enough before this note
                await note(45, 500, 91000, d);
                assert.strictEqual(stats, 0, 'still under the cap: no count');
                assert.strictEqual(onDisk(), 40);
                frames.config.maxTotalBytes = 1;
                await note(46, 600, 31000, a);
                assert.ok(stats >= 1, 'a note that may cross the cap counts');
                assert.strictEqual(onDisk(), 0, 'over the cap the oldest pictures fall off at once');
                restoreConfig();
                // A folder the count could not read is not an empty one: the next note counts again.
                for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(other, `t-${i}.jpg`), Buffer.alloc(100));
                const realReaddir = fs.readdirSync;
                fs.readdirSync = function (p, ...rest) {
                    if (String(p) === path.join(frames.dir(), '50')) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; }
                    return realReaddir.call(this, p, ...rest);
                };
                try { frames.enforceTotalCap(); } finally { fs.readdirSync = realReaddir; }
                stats = 0;
                await note(45, 500, 121000, a);
                assert.ok(stats >= 40, `after a count that could not read a folder, the next note counts again (${stats} stats)`);
            } finally { fs.statSync = realStat; Date.now = realNow; restoreConfig(); }
            fs.rmSync(path.join(frames.dir(), '50'), { recursive: true, force: true });
            for (const sid of ['45', '46']) fs.rmSync(path.join(frames.dir(), sid), { recursive: true, force: true });
        }

        // ── clean: a dead stream's parts die some time after it ends ──
        await note(43, 300, 1000, a);
        await note(44, 400, 1000, b);
        const old = Date.now() - frames.config.retentionMs - 1000;
        for (const f of [path.join(frames.dir(), '43', '300'), path.join(frames.dir(), '44', '400')]) {
            for (const n of fs.readdirSync(f)) fs.utimesSync(path.join(f, n), old / 1000, old / 1000);
        }
        const swept = await frames.sweep({ liveIds: new Set([44]), now: Date.now() });
        assert.strictEqual(swept.removed, 1, 'only the dead stream is swept');
        assert.ok(!fs.existsSync(path.join(frames.dir(), '43')), 'the dead part folder is gone');
        assert.ok(fs.existsSync(path.join(frames.dir(), '44', '400')), 'the live stream keeps its pictures');
        await frames.sweep({ liveIds: new Set(), now: Date.now() + frames.config.retentionMs + 2000 });
        assert.ok(!fs.existsSync(path.join(frames.dir(), '44')), 'past retention the ended stream goes too');

        // ── access: the picture gate follows the thumbnail rule ──
        const gateRow = (over = {}) => ({
            id: 41, user_id: 7, managed_stream_id: 3, is_live: 1, protocol: 'webrtc',
            kept_unlisted: false, unlisted: false, managed_stream_slug: null,
            agent_hidden: false, managed_stream_kind: 'normal', ...over,
        });
        const fakes = (over = {}) => ({
            db: {
                get: async () => gateRow(over.row),
                resolveStreamVodVisibility: async () => over.slotVis || 'public',
            },
            recorder: { getActiveRecording: () => (over.rec === undefined ? { vodId: 100, mediaStartedAt: T0 } : over.rec) },
            media: { getVod: async () => { if (over.mediaDown) throw new Error('down'); return over.vod === undefined ? { id: 100, visibility: 'public' } : over.vod; } },
            access: { canView: async (user, row) => over.seen === undefined ? row.visibility !== 'private' : over.seen },
        });
        const anon = {};
        let got = await frames.checkAccess({ ...anon, query: {} }, 41, fakes());
        assert.strictEqual(got.denied, undefined, 'a public recording opens to anyone');
        assert.strictEqual(got.cache, 'public, max-age=10');

        got = await frames.checkAccess({ ...anon, query: {} }, 41, fakes({ seen: false }));
        assert.strictEqual(got.denied, 404, 'a private recording shows nothing to who may not see it');

        got = await frames.checkAccess({ user: { id: 7 }, query: {} }, 41, fakes({ seen: true, vod: { id: 100, visibility: 'private' } }));
        assert.strictEqual(got.denied, undefined, 'the streamer still sees their private pictures');
        assert.strictEqual(got.cache, 'private, no-store', 'and such pictures are never cached');

        got = await frames.checkAccess({ ...anon, query: {} }, 41, fakes({ row: { managed_stream_kind: 'agent' } }));
        assert.strictEqual(got.denied, 404, 'an agent stream shows nothing to strangers');
        got = await frames.checkAccess({ user: { id: 1, role: 'admin' }, query: {} }, 41,
            { ...fakes({ row: { managed_stream_kind: 'agent' } }), access: { canView: async () => true } });
        assert.strictEqual(got.denied, undefined, 'staff still see the agent stream');

        got = await frames.checkAccess({ ...anon, query: {} }, 41, fakes({ rec: null }));
        assert.strictEqual(got.denied, 404, 'no active recording: no pictures');
        got = await frames.checkAccess({ ...anon, query: {} }, 41, fakes({ rec: { vodId: 100, mediaStartedAt: T0, clipsOnly: true } }));
        assert.strictEqual(got.denied, 404, 'a clips-only capture has no hover pictures');

        got = await frames.checkAccess({ ...anon, query: {} }, 41, fakes({ mediaDown: true }));
        assert.strictEqual(got.denied, undefined, 'Media down falls back to the slot default, like the live VOD read');
        got = await frames.checkAccess({ ...anon, query: {} }, 41, fakes({ mediaDown: true, slotVis: 'private' }));
        assert.strictEqual(got.denied, 404, 'a private-by-default slot stays closed when Media is down');
        got = await frames.checkAccess({ ...anon, query: {} }, 'nope', fakes());
        assert.strictEqual(got.denied, 404, 'a bad id is a 404, never a throw');

        restoreConfig();
        console.log('\n✅ live DVR frame index checks passed');
        process.exit(0);
    } catch (e) { console.error(e); process.exit(1); }
})();
