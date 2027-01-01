'use strict';
/**
 * DVR hover pictures from the stream's own thumbnails (live-dvr-frames.js):
 *
 *   keep    every fresh live thumbnail still is filed as a 160 px tile of the
 *           active recording part; 12 tiles press into one sprite sheet
 *   index   the frames index names the active part's sheets + recent tiles,
 *           at_ms from the part's start, with ranges over the part alone
 *   access  the picture gate follows the stream gate + the recording VOD row as
 *           Media says it is now: unlisted, private and agent streams stay
 *           closed to who may not see them; a VOD Media cannot vouch for (down,
 *           404, no row, a row naming no audience) opens nothing, never the
 *           slot's default; the effective audience decides (a recording shared
 *           with named people that still says visibility 'public' is its
 *           owners' only); only a public recording on a listed, non-agent slot
 *           is cached shared, and then for a minute; a slot hidden or a new
 *           part started while Media answered denies the read
 *   urls    every picture the index names resolves, against the frames URL
 *           live-info hands the bar, to the picture route
 *           (/api/streams/<id>/dvr-frames/<vod>/<file>): the part is in every
 *           URL, so part 2's sheet-0.jpg is never part 1's cached one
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
        // The reach follows the stills' real spacing (30 s here): a little more than half of it.
        assert.strictEqual(idx.frames.spacing_ms, 30000, 'the index names the stills\' spacing');
        assert.strictEqual(idx.frames.max_distance_ms, 30000, 'every moment between two stills is within reach of one');
        // Stills every 30 s with one gap of 50 s: the middle of that gap keeps its picture; stills 80 s apart reach further.
        assert.ok(frames.reachMs(frames.stillSpacingMs([0, 30000, 60000, 90000, 140000, 170000, 200000])) >= 25000, 'one wider gap keeps its pictures');
        assert.strictEqual(frames.reachMs(80000), 48000, 'wide spacing: more than half of it');
        const S = frames.stillSpacingMs;
        assert.strictEqual(S([]), frames.config.spacingMs, 'no gap yet: the usual spacing');
        assert.strictEqual(S([5000]), frames.config.spacingMs, 'one still: the usual spacing');
        assert.strictEqual(S([0, 38000, 80000, 118000, 163000]), 45000, 'jitter (gaps of 38 to 45 s): the wider gaps are covered');
        assert.strictEqual(S([0, 40000, 80000, 120000, 720000, 760000, 800000]), 40000, 'one long pause does not stretch it');
        assert.strictEqual(S([0, 1000, 2000]), frames.config.minSpacingMs, 'at least 5 s');
        assert.strictEqual(S([0, 600000]), frames.config.maxSpacingMs, 'at most 2 min');
        for (const r of idx.frames.recent) assert.ok(frames.framePath(41, 100, path.basename(r.url)), 'every recent tile is served');
        // The bar resolves each picture against the frames URL live-info hands it
        // (media-proxy/vods.js: absolute, no trailing slash), as _dvrAbsolutizeFrames does.
        const framesUrl = new URL(frames.indexUrl(41, 100), 'https://openvibe.live').href;
        assert.strictEqual(framesUrl, 'https://openvibe.live/api/streams/41/dvr-frames/100', 'the index is the part\'s own');
        const ROUTE = /^\/api\/streams\/41\/dvr-frames\/100\/((?:sheet-\d+|t-\d+)\.jpg)$/;   // streaming/routes.js GET /:id/dvr-frames/:vod/:file
        assert.deepStrictEqual(idx.frames.recent.map((r) => r.url),
            ['/api/streams/41/dvr-frames/100/t-1000.jpg', '/api/streams/41/dvr-frames/100/t-31000.jpg', '/api/streams/41/dvr-frames/100/t-61000.jpg'],
            'recent tiles are named by their picture route, the part in it');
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
        assert.strictEqual(new URL(sh.url, framesUrl).href, 'https://openvibe.live/api/streams/41/dvr-frames/100/sheet-0.jpg',
            'the sheet resolves to its picture route, the part in it');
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
        assert.deepStrictEqual(idx2.frames.recent.map((r) => r.url), ['/api/streams/41/dvr-frames/101/t-5000.jpg'],
            'the new part\'s pictures are named by the new part, never by a URL part 1 had');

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
        // The real access rule (media-proxy/access.js) on rows without stream_id: no database read.
        const gateRow = (over = {}) => ({
            id: 41, user_id: 7, managed_stream_id: 3, is_live: 1, protocol: 'webrtc',
            kept_unlisted: false, unlisted: false, managed_stream_slug: null,
            agent_hidden: false, managed_stream_kind: 'normal', ...over,
        });
        const notFound = () => Object.assign(new Error('not found'), { name: 'MediaApiError', status: 404 });
        const fakes = (over = {}) => {
            let gateReads = 0, recReads = 0;
            return {
                db: {
                    get: async () => { gateReads++; return gateRow(typeof over.row === 'function' ? over.row(gateReads) : over.row); },
                    resolveStreamVodVisibility: async () => over.slotVis || 'public',
                },
                recorder: { getActiveRecording: () => {
                    recReads++;
                    if (typeof over.rec === 'function') return over.rec(recReads);
                    return over.rec === undefined ? { vodId: 100, mediaStartedAt: T0 } : over.rec;
                } },
                media: { getVod: async () => {
                    if (over.mediaErr) throw over.mediaErr();
                    return over.vod === undefined ? { id: 100, user_id: 7, visibility: 'public' } : over.vod;
                } },
            };
        };
        const anon = { query: {} };
        const owner = { user: { id: 7, role: 'streamer' }, query: {} };
        const stranger = { user: { id: 8, role: 'streamer' }, query: {} };
        const staff = { user: { id: 1, role: 'admin' }, query: {} };
        let got = await frames.checkAccess(anon, 41, fakes());
        assert.strictEqual(got.denied, undefined, 'a public recording opens to anyone');
        assert.strictEqual(got.cache, 'public, max-age=60', 'its pictures cache shared for a minute, never a year');
        assert.strictEqual(got.indexCache, 'public, max-age=10');

        got = await frames.checkAccess(anon, 41, fakes({ vod: { id: 100, user_id: 7, visibility: 'private' } }));
        assert.strictEqual(got.denied, 404, 'a private recording shows nothing to who may not see it');
        got = await frames.checkAccess(owner, 41, fakes({ vod: { id: 100, user_id: 7, visibility: 'private' } }));
        assert.strictEqual(got.denied, undefined, 'the streamer still sees their private pictures');
        assert.strictEqual(got.cache, 'private, no-store', 'and such pictures are never cached');
        assert.strictEqual(got.indexCache, 'private, no-store');

        // Point 1: Media cannot vouch for the VOD → nothing, whatever the slot's default says.
        got = await frames.checkAccess(anon, 41, fakes({ mediaErr: () => new Error('down') }));
        assert.strictEqual(got.denied, 503, 'Media down on a public-default slot: no pictures (a private VOD would leak)');
        got = await frames.checkAccess(owner, 41, fakes({ mediaErr: () => new Error('down') }));
        assert.strictEqual(got.denied, 503, 'not even the owner\'s read is guessed');
        got = await frames.checkAccess(anon, 41, fakes({ mediaErr: notFound }));
        assert.strictEqual(got.denied, 404, 'Media has no such VOD: 404');
        got = await frames.checkAccess(anon, 41, fakes({ vod: null }));
        assert.strictEqual(got.denied, 404, 'no row: no pictures');
        got = await frames.checkAccess(anon, 41, fakes({ vod: { id: 99, user_id: 7, visibility: 'public' } }));
        assert.strictEqual(got.denied, 404, 'another VOD\'s row proves nothing about this one');
        got = await frames.checkAccess(anon, 41, fakes({ vod: { id: 100, user_id: 7 } }));
        assert.strictEqual(got.denied, 404, 'a row that names no audience is not public');
        got = await frames.checkAccess(anon, 41, fakes({ vod: { id: 100, user_id: 7, visibility: 'friends' } }));
        assert.strictEqual(got.denied, 404, 'a visibility word nobody knows is not public');

        // Point 2: the effective audience, and the stream's restrictions in the cache decision.
        const shared = { id: 100, user_id: 7, visibility: 'public', audience: 'people' };
        got = await frames.checkAccess(anon, 41, fakes({ vod: shared }));
        assert.strictEqual(got.denied, 404, 'a recording shared with named people that says public shows strangers nothing');
        got = await frames.checkAccess(stranger, 41, fakes({ vod: shared }));
        assert.strictEqual(got.denied, 404, 'nor another account');
        got = await frames.checkAccess(owner, 41, fakes({ vod: shared }));
        assert.strictEqual(got.denied, undefined, 'its owner still sees it');
        assert.strictEqual(got.cache, 'private, no-store', 'and its pictures are never cached shared');
        got = await frames.checkAccess(staff, 41, fakes({ vod: shared }));
        assert.strictEqual(got.denied, undefined, 'staff too');
        got = await frames.checkAccess(anon, 41, fakes({ vod: { id: 100, user_id: 7, visibility: 'people' } }));
        assert.strictEqual(got.denied, 404, 'visibility people alone is named people too');
        got = await frames.checkAccess(anon, 41, fakes({ vod: { id: 100, user_id: 7, visibility: 'public', audience: 'private' } }));
        assert.strictEqual(got.denied, 404, 'an audience private beats a visibility public');
        got = await frames.checkAccess(anon, 41, fakes({ vod: { id: 100, user_id: 7, visibility: 'unlisted' } }));
        assert.strictEqual(got.denied, undefined, 'a link-only recording opens to whoever reached it (as its VOD page does)');
        assert.strictEqual(got.cache, 'private, no-store', 'but is never cached shared');
        got = await frames.checkAccess(anon, 41, fakes({ vod: { id: 100, user_id: 7, visibility: 'public', audience: 'link' } }));
        assert.strictEqual(got.cache, 'private, no-store', 'audience link on a public row: never cached shared');
        got = await frames.checkAccess(owner, 41, fakes({ row: { unlisted: true, managed_stream_slug: 'secret-room' } }));
        assert.strictEqual(got.denied, undefined, 'the owner reads their named unlisted slot');
        assert.strictEqual(got.cache, 'private, no-store', 'a named unlisted slot with a public VOD is never cached shared');
        got = await frames.checkAccess(anon, 41, fakes({ row: { unlisted: true, managed_stream_slug: 'secret-room' } }));
        assert.strictEqual(got.denied, 404, 'the number alone opens no named unlisted slot');
        got = await frames.checkAccess({ query: { slot: 'secret-room' } }, 41, fakes({ row: { unlisted: true, managed_stream_slug: 'secret-room' } }));
        assert.strictEqual(got.denied, undefined, 'its name does');
        assert.strictEqual(got.cache, 'private, no-store', 'and is still not cached shared');
        got = await frames.checkAccess(anon, 41, fakes({ row: { unlisted: true, managed_stream_slug: null } }));
        assert.strictEqual(got.denied, 404, 'the number opens no unlisted slot with no name either');
        got = await frames.checkAccess({ query: { slot: '3' } }, 41, fakes({ row: { unlisted: true, managed_stream_slug: null } }));
        assert.strictEqual(got.denied, 404, 'nor does naming the slot by its number (?slot=3)');
        got = await frames.checkAccess(owner, 41, fakes({ row: { unlisted: true, managed_stream_slug: null } }));
        assert.strictEqual(got.denied, undefined, 'its streamer still reads an unnamed unlisted slot');
        assert.strictEqual(got.cache, 'private, no-store', 'an unnamed unlisted slot is not cached shared either');
        got = await frames.checkAccess(owner, 41, fakes({ row: { kept_unlisted: true } }));
        assert.strictEqual(got.cache, 'private, no-store', 'a kept-unlisted stream is not cached shared');

        // Changed while Media answered: checked again after it.
        got = await frames.checkAccess(anon, 41, fakes({ row: (n) => (n > 1 ? { unlisted: true, managed_stream_slug: 'secret-room' } : {}) }));
        assert.strictEqual(got.denied, 404, 'a slot hidden while Media answered opens nothing');
        got = await frames.checkAccess(anon, 41, fakes({ rec: (n) => ({ vodId: n > 1 ? 101 : 100, mediaStartedAt: T0 }) }));
        assert.strictEqual(got.denied, 404, 'a new part started while Media answered: the old part\'s answer is not used');
        got = await frames.checkAccess(anon, 41, fakes({ rec: (n) => (n > 1 ? null : { vodId: 100, mediaStartedAt: T0 }) }));
        assert.strictEqual(got.denied, 404, 'the recording stopped while Media answered: nothing');

        got = await frames.checkAccess(anon, 41, fakes({ row: { managed_stream_kind: 'agent' } }));
        assert.strictEqual(got.denied, 404, 'an agent stream shows nothing to strangers');
        got = await frames.checkAccess(staff, 41, fakes({ row: { managed_stream_kind: 'agent' } }));
        assert.strictEqual(got.denied, undefined, 'staff still see the agent stream');
        assert.strictEqual(got.cache, 'private, no-store', 'never cached shared');

        got = await frames.checkAccess(anon, 41, fakes({ rec: null }));
        assert.strictEqual(got.denied, 404, 'no active recording: no pictures');
        got = await frames.checkAccess(anon, 41, fakes({ rec: { vodId: 100, mediaStartedAt: T0, clipsOnly: true } }));
        assert.strictEqual(got.denied, 404, 'a clips-only capture has no hover pictures');
        got = await frames.checkAccess(anon, 'nope', fakes());
        assert.strictEqual(got.denied, 404, 'a bad id is a 404, never a throw');

        assert.strictEqual(frames.vodAudience({ visibility: 'public', audience: 'people' }), 'people');
        assert.strictEqual(frames.vodAudience({ is_public: 1 }), 'public', 'a legacy public row');
        assert.strictEqual(frames.vodAudience({ is_public: 0 }), 'private');
        assert.strictEqual(frames.vodAudience({}), 'private');

        restoreConfig();
        console.log('\n✅ live DVR frame index checks passed');
        process.exit(0);
    } catch (e) { console.error(e); process.exit(1); }
})();
