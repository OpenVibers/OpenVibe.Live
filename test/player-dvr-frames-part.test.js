/**
 * DVR hover pictures across recording parts (public/js/stream-player.js pollDVR, _dvrFramesUrl, _loadDvrFrames,
 * _dvrFrameImage). Every part's pictures start again at sheet-0.jpg, and a picture URL is cached by the browser: the
 * bar may only ever paint the part it plays.
 *   - Live's index is per part (/api/streams/<id>/dvr-frames/<vod>, live-info frames_url): the bar takes it, and only
 *     for the part being played (an index naming another part is no index);
 *   - a new part drops every picture state of the old one (index, ranges, preloads, the loaded/failed map), also
 *     where the index URL reads the same for both parts (Media's object timeline);
 *   - an index answer or a picture load of the old part that lands after the change is not kept;
 *   - an answer with no pictures yet (pending) is asked again on the backoff, and once that is spent on the 20 s poll:
 *     it is never kept for the whole visit.
 * Runs the real pollDVR with the network stubbed: no Media, no DB.
 *
 *   node test/player-dvr-frames-part.test.js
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
        if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}
const line = (start) => src.slice(src.indexOf(start), src.indexOf('\n', src.indexOf(start)) + 1);

const ORIGIN = 'https://openvibe.live';
const images = [];
function ImageStub() { images.push(this); }
const ctx = {
    Math, Number, String, URL, Map, Set, JSON, Promise, Array, Object, Error,
    Date: { now: () => 1700000000000 },
    window: { location: { origin: ORIGIN }, dispatchEvent: () => {} },
    document: { getElementById: () => null },
    CustomEvent: function () {},
    Image: ImageStub,
    setTimeout: () => 0,
    showDVRControls: () => {},
    _ensureOvTimeline: () => {},
};
vm.createContext(ctx);
vm.runInContext([line('const _DVR_FRAMES_BACKOFF'),
    ...['pollDVR', '_probeDvrPlaylist', '_pollDvrParts', '_dvrPartEnd', '_dvrFramesUrl', '_loadDvrFrames', '_scheduleDvrFramesRetry',
        '_dvrFramesRetrySpent', '_dvrAbsolutizeFrames', '_dvrFrameImage'].map(extract)].join('\n'), ctx);

const state = () => JSON.parse(vm.runInContext(`JSON.stringify({ framesUrl: dvrState.framesUrl, frames: dvrState.frames, ranges: dvrState.ranges,
    images: [...dvrState.framesImages.entries()], preloaded: [...dvrState.framesPreloaded] })`, ctx));
let answers;   // per index URL: a function giving the fetch answer
ctx.fetch = (url) => answers[url]();
const index = (vod) => ({ ok: true, json: async () => ({
    frames: { status: 'ready', max_distance_ms: 30000, sheets: [{ url: `/api/streams/41/dvr-frames/${vod}/sheet-0.jpg`, from_ms: 0, to_ms: 360001,
        cols: 4, rows: 3, tile_w: 160, tile_h: 90, tiles: [{ index: 0, at_ms: 0 }] }], recent: [] },
    ranges: [{ from_ms: 0, to_ms: 400000 }], gaps: [] }) });
const poll = async (vod, framesUrl) => {
    ctx.api = async (p) => {
        if (p === '/vods/stream/41/live') return { vod: { id: vod, is_recording: true } };
        if (p === `/vods/${vod}/live-info`) return { duration: 400, seekable: true, dvr_hls: null, frames_url: framesUrl };
        if (p === '/streams/41/history') return { now_sec: 1000, parts: [] };
        throw new Error(`unexpected ${p}`);
    };
    await vm.runInContext('pollDVR(41)', ctx);
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};

(async () => {
    vm.runInContext(`var dvrState = { streamId: 41, epoch: 1, duration: 0, seekable: false, hlsUrl: null, vodFile: null, earlier: [],
        frames: null, ranges: null, gaps: null, framesUrl: null, framesPreloaded: new Set(), framesImages: new Map(), framesRetry: null,
        framesReadAt: 0, partEnds: {} };`, ctx);

    // ── part 1 (VOD 100): Live's per-part index is taken and read ──
    const idx100 = `${ORIGIN}/api/streams/41/dvr-frames/100`;
    answers = { [idx100]: async () => index(100) };
    await poll(100, idx100);
    let s = state();
    assert.strictEqual(s.framesUrl, idx100, 'the bar takes the part\'s own index');
    assert.strictEqual(s.frames.sheets[0].url, `${ORIGIN}/api/streams/41/dvr-frames/100/sheet-0.jpg`, 'its pictures name the part');
    // The viewer hovered: part 1's first sheet loaded.
    const sheet100 = s.frames.sheets[0].url;
    assert.strictEqual(vm.runInContext(`_dvrFrameImage(${JSON.stringify(sheet100)})`, ctx), 'loading');
    const late100 = images.at(-1);
    images.at(-1).onload();
    assert.deepStrictEqual(state().images, [[sheet100, 'ok']]);

    // ── an index naming another part than the one played is no index ──
    answers = {};
    await poll(100, `${ORIGIN}/api/streams/41/dvr-frames/99`);
    assert.strictEqual(state().framesUrl, null, 'an index of another part is not taken');
    assert.deepStrictEqual(state().images, [], 'and nothing of the old one is kept');
    answers = { [idx100]: async () => index(100) };
    await poll(100, idx100);
    assert.strictEqual(vm.runInContext(`_dvrFrameImage(${JSON.stringify(sheet100)})`, ctx), 'loading');
    const again100 = images.at(-1);

    // ── the broadcaster reconnects: part 2 (VOD 101); part 1's index answer is slow ──
    const idx101 = `${ORIGIN}/api/streams/41/dvr-frames/101`;
    let releaseOld;
    answers = {
        [idx100]: () => new Promise((r) => { releaseOld = () => r(index(100)); }),
        [idx101]: async () => index(101),
    };
    vm.runInContext('dvrState.framesReadAt = 0; _loadDvrFrames()', ctx);   // the 20 s refresh of part 1, on its way
    await poll(101, idx101);
    s = state();
    assert.strictEqual(s.framesUrl, idx101, 'the new part has its own index');
    assert.strictEqual(s.frames.sheets[0].url, `${ORIGIN}/api/streams/41/dvr-frames/101/sheet-0.jpg`,
        'part 2\'s first sheet is not part 1\'s URL (a cached part 1 still cannot answer for it)');
    assert.deepStrictEqual(s.images, [], 'part 1\'s loaded pictures are forgotten');
    releaseOld();
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
    assert.strictEqual(state().frames.sheets[0].url, `${ORIGIN}/api/streams/41/dvr-frames/101/sheet-0.jpg`, 'part 1\'s late index is dropped');
    again100.onload();
    late100.onload();
    assert.deepStrictEqual(state().images, [], 'a part 1 picture that loads late is not kept');

    // ── the same index URL for two parts (Media's object timeline): the part change still drops the pictures ──
    const timeline = 'https://media.test/v1/timelines/med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    answers = { [timeline]: async () => index(102) };
    await poll(102, timeline);
    const sheet = state().frames.sheets[0].url;
    vm.runInContext(`_dvrFrameImage(${JSON.stringify(sheet)})`, ctx);
    images.at(-1).onload();
    vm.runInContext(`dvrState.framesPreloaded.add(${JSON.stringify(sheet)})`, ctx);
    assert.deepStrictEqual(state().images, [[sheet, 'ok']]);
    let reads = 0;
    answers = { [timeline]: async () => { reads++; return index(103); } };
    await poll(103, timeline);
    s = state();
    assert.deepStrictEqual(s.images, [], 'another part under the same index URL forgets the old part\'s pictures');
    assert.deepStrictEqual(s.preloaded, [], 'and its preloads');
    assert.strictEqual(reads, 1, 'and reads the index again for the new part');

    // ── an answer with no pictures yet: the backoff asks again, and once it is spent the 20 s poll does ──
    const idx104 = `${ORIGIN}/api/streams/41/dvr-frames/104`;
    const timers = [];
    // Only the frames retries run here (the poll's own next round is not this test's).
    ctx.setTimeout = (f) => { if (/_loadDvrFrames/.test(String(f))) timers.push(f); return 0; };
    let asked = 0, pictures = false;
    const pending = { ok: true, json: async () => ({ frames: { status: 'pending', max_distance_ms: 30000, sheets: [], recent: [] }, ranges: [], gaps: [] }) };
    answers = { [idx104]: async () => { asked++; return pictures ? index(104) : pending; } };
    const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
    await poll(104, idx104);
    assert.strictEqual(asked, 1, 'the new part\'s index is read');
    while (timers.length) { timers.shift()(); await flush(); }
    assert.strictEqual(asked, 6, 'a pending answer is asked again on each step of the backoff (five)');
    vm.runInContext('dvrState.framesReadAt = Date.now()', ctx);
    await poll(104, idx104);
    assert.strictEqual(asked, 6, 'a poll within 20 s of the last read does not ask');
    vm.runInContext('dvrState.framesReadAt = Date.now() - 20000', ctx);
    pictures = true;
    await poll(104, idx104);
    assert.strictEqual(asked, 7, 'with the backoff spent, the 20 s poll asks again: an answer without pictures is not kept for the visit');
    assert.strictEqual(state().frames.status, 'ready', 'and the pictures that came since are taken');
    assert.strictEqual(vm.runInContext('dvrState.framesRetry', ctx), null, 'the backoff is done with');

    // ── the backoff's last step (60 s) is still waiting: the 20 s poll leaves it be, and asks only once it is spent ──
    const idx105 = `${ORIGIN}/api/streams/41/dvr-frames/105`;
    timers.length = 0;
    asked = 0; pictures = false;
    answers = { [idx105]: async () => { asked++; return pictures ? index(105) : pending; } };
    await poll(105, idx105);
    for (let i = 0; i < 4; i++) { timers.shift()(); await flush(); }
    assert.strictEqual(asked, 5, 'the first read and four steps of the backoff');
    assert.strictEqual(timers.length, 1, 'the fifth step is waiting');
    vm.runInContext('dvrState.framesReadAt = Date.now() - 20000', ctx);
    await poll(105, idx105);
    vm.runInContext('dvrState.framesReadAt = Date.now() - 40000', ctx);
    await poll(105, idx105);
    assert.strictEqual(asked, 5, 'while the last step waits, the 20 s poll does not ask as well (no second read beside it)');
    timers.shift()(); await flush();
    assert.strictEqual(asked, 6, 'the last step asks');
    vm.runInContext('dvrState.framesReadAt = Date.now() - 20000', ctx);
    await poll(105, idx105);
    assert.strictEqual(asked, 7, 'and once it is spent the 20 s poll asks');
    assert.strictEqual(timers.length, 0, 'and no step is left to wait');

    console.log('player-dvr-frames-part: per-part index, a part change drops the old part\'s pictures, late answers ignored, a pending answer asked again');
})().catch((e) => { console.error(e); process.exit(1); });
