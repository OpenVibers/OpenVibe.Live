/**
 * Hover previews over the DVR bar (M24, public/js/stream-player.js): the preview layer maps a bar
 * position to elapsed ms on the recording object (null inside an earlier part, whose frames are a
 * different object), resolves the cell through ov-timeline (640 px still while paused, sheet tile
 * while playing), and preloads each sheet once. The bar's own seek mapping is _dvrSpan's (see
 * player-dvr-parts.test.js); this test pins only the preview layer's arithmetic.
 *
 *   node test/player-dvr-preview.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');
function extract(name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++; else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(m.index, i + 1); }
    }
    throw new Error(`unbalanced ${name}`);
}

const images = [];
const otCalls = [];
const fakeOT = {
    frameFor: (frames, atMs, ranges) => { otCalls.push(['frameFor', atMs, ranges]); if (ranges && ranges.length && !ranges.some((r) => atMs >= r.from && atMs <= r.to)) return null; return { kind: 'sheet', url: '/f/s0.webp', x: 160, y: 0, w: 160, h: 90, cols: 12, rows: 1 }; },
    frameUrlFor: (frames, atMs, ranges) => { otCalls.push(['frameUrlFor', atMs, ranges]); return atMs >= 0 && atMs <= 60000 ? `/f/image?at_ms=${Math.round(atMs)}` : null; },
};
function ImageStub() { this._src = ''; }
Object.defineProperty(ImageStub.prototype, 'src', { set(v) { this._src = v; images.push(v); }, get() { return this._src; } });

const ctx = {
    Math, Number, URL, AbortController, performance: { now: () => 10 }, window: { OpenVibeTimeline: fakeOT }, Image: ImageStub,
    // Main's bar refactor: _dvrSpan delegates to _dvrModel (dvr-time.js).
    OVDvrTime: require('../public/js/dvr-time.js'),
    getLiveStreamElapsedSeconds: () => 1609,
};
vm.createContext(ctx);
vm.runInContext(['_dvrRecorded', '_dvrLiveEdge', '_dvrModel', '_dvrSpan', '_dvrObjectElapsedMs', '_dvrFramesCell', '_dvrPreloadFrames', '_dvrFrameIndexUrl', '_dvrFrameSpans', '_dvrAbsolutizeFrames', '_dvrGapAt', '_dvrNearMarker'].map(extract).join('\n'), ctx);
const set = (state) => vm.runInContext(`var dvrState = ${JSON.stringify({ framesEpoch: 0, framesExpiresAt: 20000, ...state })}; dvrState.framesPreloaded = new Set();`, ctx);

// Stream 2795's shape again: part 1 at 28..706 s, recording since 709 s, 900 s long so far (span start 28, total 1581).
const part1 = { vodId: 6025, at: 28, end: 706, src: 'https://media.test/o/med_1/master.m3u8', hls: true };
const FRAMES = {
    status: 'ready', max_distance_ms: 45000,
    sheets: [
        { url: '/f/s0.webp', from_ms: 0, to_ms: 600000, cols: 12, rows: 1, tile_w: 160, tile_h: 90, tiles: [] },
        { url: '/f/s1.webp', from_ms: 600000, to_ms: 900000, cols: 12, rows: 1, tile_w: 160, tile_h: 90, tiles: [] },
    ],
    recent: [{ at_ms: 895000, url: '/f/r.webp' }],
    frame_url_template: '/f/image?at_ms={at_ms}',
};
set({ duration: 900, seekable: true, earlier: [part1], activeAt: 709, framesPartAt: 709, frames: FRAMES, framesPreloaded: [] });
vm.runInContext('dvrState.framesPreloaded = new Set(dvrState.framesPreloaded)', ctx);

// Bar position (seconds from span start) → object elapsed: the recording's first second is bar 681 (stream 709).
assert.strictEqual(vm.runInContext('_dvrObjectElapsedMs(681)', ctx), 0, 'the recording starts at bar 681');
assert.strictEqual(vm.runInContext('_dvrObjectElapsedMs(691)', ctx), 10000, '10 s into the recording');
assert.strictEqual(vm.runInContext('_dvrObjectElapsedMs(100)', ctx), null, 'inside part 1 there is no recording-object frame');
assert.strictEqual(vm.runInContext('_dvrObjectElapsedMs(1581)', ctx), 900000, 'the live edge is the recording\u2019s current end');

// No matching history: do not guess object zero from the visible bar.
set({ duration: 300, seekable: true, earlier: [], activeAt: null, frames: FRAMES, framesPreloaded: [] });
vm.runInContext('dvrState.framesPreloaded = new Set(dvrState.framesPreloaded)', ctx);
assert.strictEqual(vm.runInContext('_dvrObjectElapsedMs(42)', ctx), null, 'without matching physical part metadata, frame time is unknown');

// Cell resolution: paused asks the 640 px still first; a null still falls back to the sheet tile.
set({ duration: 900, seekable: true, earlier: [part1], activeAt: 709, framesPartAt: 709, frames: FRAMES, framesPreloaded: [], ranges: [{ from: 0, to: 900000 }] });
vm.runInContext('dvrState.framesPreloaded = new Set(dvrState.framesPreloaded)', ctx);
otCalls.length = 0;
let cell = vm.runInContext('_dvrFramesCell(10000, true)', ctx);
assert.strictEqual(cell.url, '/f/image?at_ms=10000', 'paused paints the 640 px still');
assert.strictEqual(cell.cover, true, 'the still covers the preview box');
assert.deepStrictEqual(otCalls.map((c) => c[0]), ['frameUrlFor'], 'the still is asked before the tile');
cell = vm.runInContext('_dvrFramesCell(120000, true)', ctx);
assert.strictEqual(cell.kind, 'sheet', 'no still in reach (120 s > the fake\u2019s window): the tile paints');
cell = vm.runInContext('_dvrFramesCell(10000, false)', ctx);
assert.strictEqual(cell.kind, 'sheet', 'playing paints the tile, never the still');
assert.strictEqual(vm.runInContext('_dvrFramesCell(null, true)', ctx), null, 'an earlier part shows no frame');
vm.runInContext('window.OpenVibeTimeline = undefined', ctx);
assert.strictEqual(vm.runInContext('_dvrFramesCell(10000, true)', ctx), null, 'without ov-timeline (pre-pin) previews stay time-only');
ctx.window.OpenVibeTimeline = fakeOT;

// Preload: the sheet holding the moment and its neighbours load once; repeated hovers do not reload.
images.length = 0;
vm.runInContext('_dvrPreloadFrames(10000)', ctx);
assert.deepStrictEqual([...images].sort(), ['/f/s0.webp', '/f/s1.webp'], 'the hovered sheet and its neighbour preload');
vm.runInContext('_dvrPreloadFrames(20000)', ctx);
vm.runInContext('_dvrPreloadFrames(610000)', ctx);
assert.strictEqual(images.filter((u) => u === '/f/s0.webp').length, 1, 's0 loads once however often its area is hovered');
vm.runInContext('_dvrPreloadFrames(895000)', ctx);
assert.ok(images.includes('/f/r.webp'), 'a recent frame in reach preloads near the live edge');

// Only the configured Media index's exact object paths survive the frame URL projection.
const oid = 'med_01J8Z6Q3KX0000000000000001';
const indexUrl = `https://openvibe.media/v1/timelines/${oid}`;
const prefix = `/v1/frames/${oid}`;
const canonical = { status: 'ready', max_distance_ms: 1500, sheets: [{ url: prefix + '/assets/old.webp',
    from_ms: 0, to_ms: 10000, cols: 2, rows: 1, tile_w: 160, tile_h: 90, tiles: [{ index: 0, at_ms: 9000 }] }],
    recent: [{ at_ms: 10000, url: prefix + '/assets/new.webp' }], frame_url_template: prefix + '/image?at_ms={at_ms}' };
ctx.indexUrl = indexUrl;
const inspect = (frames, ranges = [{ from: 0, to: 10000 }, { from: 10000, to: 20000 }]) => {
    ctx.indexFrames = frames;
    ctx.indexRanges = ranges;
    return vm.runInContext('_dvrAbsolutizeFrames(indexFrames, _dvrFrameIndexUrl(indexUrl), indexRanges)', ctx);
};
const abs = inspect(canonical);
assert.strictEqual(abs.sheets[0].url, 'https://openvibe.media' + prefix + '/assets/old.webp');
assert.strictEqual(abs.recent[0].url, 'https://openvibe.media' + prefix + '/assets/new.webp');
assert.strictEqual(abs.frame_url_template, 'https://openvibe.media' + prefix + '/image?at_ms={at_ms}');
for (const url of ['https://cdn.test/a.webp', '//cdn.test/a.webp', '/v1/frames/med_other/assets/s.webp',
    prefix + '/assets/../image', prefix + '/assets/new.webp?token=not-an-asset', prefix + '/assets/file.svg']) {
    assert.strictEqual(inspect({ ...canonical, recent: [{ at_ms: 10000, url }] }), null, 'reject unbound asset ' + url);
}
assert.strictEqual(inspect({ ...canonical, max_distance_ms: 30001 }), null, 'cannot exceed the public distance limit');
assert.strictEqual(inspect({ ...canonical, frame_url_template: 'https://cdn.test/image?at_ms={at_ms}' }), null);
assert.strictEqual(inspect({ ...canonical, sheets: [{ ...canonical.sheets[0], to_ms: 10100 }] }), null, 'a sheet cannot cross the ingest epoch boundary');
assert.strictEqual(inspect(canonical, [{ from: 0, to: 10000 }]), null, 'sample at the exclusive end is outside');
assert.strictEqual(vm.runInContext('_dvrFrameIndexUrl(indexUrl + "?key=not-an-index")', ctx), null);

// The pinned Shared implementation considers its end inclusive. The adapter must
// bound both target and candidates using the actual half-open Media epoch spans.
const realOT = require('../node_modules/openvibe-shared/ov-timeline.js');
ctx.window.OpenVibeTimeline = realOT;
set({ duration: 20, frames: abs, ranges: [{ from: 0, to: 10000 }, { from: 10000, to: 20000 }] });
assert.strictEqual(realOT.frameFor(abs, 9750, [{ from: 0, to: 10000 }, { from: 10000, to: 20000 }]).at, 10000,
    'old resolver would cross into the next epoch');
assert.strictEqual(vm.runInContext('_dvrFramesCell(9750, false).at', ctx), 9000, 'the old epoch never uses its neighbor’s boundary tile');
assert.strictEqual(vm.runInContext('_dvrFramesCell(9500, true).url', ctx), 'https://openvibe.media' + prefix + '/image?at_ms=9000');
assert.strictEqual(vm.runInContext('_dvrFramesCell(10000, false).at', ctx), 10000, 'the boundary belongs to the next epoch');
vm.runInContext('dvrState.ranges = [{ from: 0, to: 10000 }]', ctx);
assert.strictEqual(vm.runInContext('_dvrFramesCell(10000, true)', ctx), null, 'exclusive end with a gap shows time only');
vm.runInContext('dvrState.ranges = null', ctx);
assert.strictEqual(vm.runInContext('_dvrFramesCell(9000, false)', ctx), null, 'unknown availability is not a whole-span frame');
ctx.window.OpenVibeTimeline = fakeOT;

// M27: the snapshot gaps/markers name the preview and drive the reconnecting chip.
set({ duration: 900, seekable: true, earlier: [], activeAt: 0, frames: FRAMES, framesPreloaded: [], gaps: [{ from: 120000, to: 145000, reason: 'restart' }], markers: [{ at_ms: 300000, kind: 'restart' }, { at_ms: 600000, kind: 'chapter', label: 'Q and A' }] });
assert.strictEqual(vm.runInContext('JSON.stringify(_dvrGapAt(130000))', ctx), JSON.stringify({ from: 120000, to: 145000, reason: 'restart' }));
assert.strictEqual(vm.runInContext('_dvrGapAt(145000)', ctx), null, 'the gap end is watchable again');
assert.strictEqual(vm.runInContext('_dvrGapAt(null)', ctx), null);
assert.strictEqual(vm.runInContext('_dvrNearMarker(605000) && _dvrNearMarker(605000).kind', ctx), 'chapter');
assert.strictEqual(vm.runInContext('_dvrNearMarker(500000)', ctx), null, 'too far from any marker: no naming');

// Two-part rollover (batch 7): with the snapshot ranges on the state, a moment inside the gap
// between the recording's parts resolves to no frame (quiet glyph), never a tile across the gap;
// and an earlier-part moment (elapsed null) never reaches the frames at all.
set({ duration: 900, seekable: true, earlier: [part1], activeAt: 709, framesPartAt: 709, frames: FRAMES, framesPreloaded: [], ranges: [{ from: 0, to: 120000 }, { from: 145000, to: 900000 }] });
assert.strictEqual(vm.runInContext('_dvrFramesCell(130000, false)', ctx), null, 'in the gap between parts: no frame');
assert.ok(vm.runInContext('_dvrFramesCell(200000, false)', ctx), 'inside the later part: a frame');
assert.strictEqual(vm.runInContext('_dvrFramesCell(null, false)', ctx), null, 'an earlier part moment has no cell on this object');
assert.strictEqual(JSON.stringify(otCalls[otCalls.length - 1][2]), JSON.stringify([{ from: 145000, to: 899999 }]), 'only the selected epoch is converted to the resolver’s inclusive convention');

// Re-check: confirmed-empty ranges (ranges: []) stay empty — no whole-span fallback preview; and
// the frames fetch retries pending/transient failures with bounded backoff per active object.
set({ duration: 900, seekable: true, earlier: [], activeAt: 0, frames: FRAMES, framesPreloaded: [], ranges: [] });
otCalls.length = 0;
assert.strictEqual(vm.runInContext('_dvrFramesCell(10000, false)', ctx), null, 'confirmed-empty ranges resolve no frame');
assert.strictEqual(vm.runInContext('_dvrFramesCell(10000, true)', ctx), null, 'confirmed-empty ranges resolve no paused still either');
assert.strictEqual(otCalls.length, 0, 'the resolver is never consulted for a confirmed-empty snapshot (real ov-timeline reads [] as unrestricted)');

(async () => {
    const timers = [];
    ctx.setTimeout = (fn, ms) => { if (ms !== 6000 && ms !== 20000) timers.push([fn, ms]); return timers.length; };
    ctx.clearTimeout = () => {};
    ctx._dvrPreviewHide = () => {};
    vm.runInContext(['_ensureOvTimeline', '_clearDvrFrameView', '_setDvrFramesUrl', '_scheduleDvrFramesRetry', '_loadDvrFrames'].map(extract).join('\n'), ctx);
    vm.runInContext(src.slice(src.indexOf('const _DVR_FRAMES_BACKOFF'), src.indexOf('\n', src.indexOf('const _DVR_FRAMES_BACKOFF')) + 1), ctx);
    let fetchN = 0;
    const snapshot = { object_id: oid, ranges: [{ from_ms: 0, to_ms: 20000 }], gaps: [] };
    ctx.fetch = async (_url, options) => {
        assert.equal(options.credentials, 'omit');
        assert.equal(options.cache, 'no-store');
        assert.equal(options.redirect, 'error');
        fetchN++;
        if (fetchN === 1) throw new Error('transient');
        if (fetchN === 2) return { ok: true, json: async () => ({ ...snapshot, frames: { status: 'pending' } }) };
        return { ok: true, json: async () => ({ ...snapshot, frames: canonical }) };
    };
    const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
    set({ duration: 900, seekable: true, earlier: [], activeAt: 0, frames: null, framesUrl: indexUrl, framesPreloaded: [], framesRetry: null });
    await vm.runInContext('_loadDvrFrames()', ctx);
    assert.strictEqual(fetchN, 1);
    assert.deepStrictEqual(timers.map((x) => x[1]), [2000], 'a thrown fetch schedules the first backoff retry on the same URL');
    timers.shift()[0]();
    await flush();
    assert.strictEqual(fetchN, 2, 'the retry fetched again');
    assert.deepStrictEqual(timers.map((x) => x[1]), [5000], 'a still-pending index backs off further (not one retry only)');
    timers.shift()[0]();
    await flush();
    assert.strictEqual(fetchN, 3);
    assert.strictEqual(vm.runInContext('dvrState.framesRetry', ctx), null, 'a ready index clears the tracker');
    assert.deepStrictEqual(vm.runInContext('JSON.stringify(dvrState.ranges)', ctx), JSON.stringify([{ from: 0, to: 20000 }]));
    // A retry scheduled for an object the viewer has left never fires.
    vm.runInContext("dvrState.framesUrl = 'https://media.test/v1/timelines/med_2'; _scheduleDvrFramesRetry('https://media.test/v1/timelines/med_1')", ctx);
    const before = fetchN;
    timers.shift()[0]();
    await flush();
    assert.strictEqual(fetchN, before, 'a stale object retry does not fetch');
    // An older request with the same URL must not reinstall content after leaving and returning.
    let reply;
    ctx.fetch = () => new Promise(resolve => { reply = resolve; });
    vm.runInContext('dvrState.framesUrl = indexUrl; dvrState.framesFlight = null', ctx);
    const late = vm.runInContext('_loadDvrFrames()', ctx);
    vm.runInContext('_setDvrFramesUrl(null); dvrState.framesUrl = indexUrl', ctx);
    reply({ ok: true, json: async () => ({ ...snapshot, frames: canonical }) });
    await late;
    assert.strictEqual(vm.runInContext('dvrState.frames', ctx), null, 'an earlier epoch response cannot resurrect a removed frame');

    set({ frames: abs, ranges: [{ from: 0, to: 10000 }], framesExpiresAt: 10 });
    ctx.window.OpenVibeTimeline = realOT;
    assert.strictEqual(vm.runInContext('_dvrFramesCell(9000, false)', ctx), null, 'the frame lease is half-open and expired at 20 seconds');
    console.log('player-dvr-preview: bar\u2192object elapsed (parts/no-parts), paused still vs tile, preload once, URL resolution, M27 gap/marker naming, batch-7 ranges, re-check empty+backoff');
})().catch((e) => { console.error(e); process.exit(1); });
