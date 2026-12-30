'use strict';
/**
 * The live DVR highlights track (plan-dvr §4/§5): the canonical recording timeline is the marker feed, its markers
 * are bound to a verified recording part and local offset, refreshed at the same URL across parts, validated through
 * the real seek resolver and verified playable ranges, and drawn as ticks with previous/next controls.
 *
 *   node test/player-dvr-highlights.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'public/js/stream-player.js'), 'utf8');
const markerSrc = fs.readFileSync(path.join(root, 'public/js/dvr-markers.js'), 'utf8');
const allSrc = src + '\n' + markerSrc;
function extract(name) {
    const m = new RegExp('(?:async )?function ' + name + '\\(').exec(allSrc);
    assert.ok(m, `${name}() must exist`);
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (allSrc[i] === '(') parens++; else if (allSrc[i] === ')') parens--; }
    i = allSrc.indexOf('{', i);
    for (let depth = 0; i < allSrc.length; i++) {
        if (allSrc[i] === '{') depth++;
        else if (allSrc[i] === '}') { depth--; if (depth === 0) return allSrc.slice(m.index, i + 1); }
    }
    throw new Error(`unbalanced ${name}`);
}

function node() {
    return {
        style: {}, children: [], firstChild: null, className: '', attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; },
        appendChild(n) { this.children.push(n); if (!this.firstChild) this.firstChild = n; },
        removeChild(n) { const i = this.children.indexOf(n); if (i >= 0) this.children.splice(i, 1); this.firstChild = this.children[0] || null; },
    };
}
const els = {
    'video-element': { currentTime: 0 },
    'dvr-progress-bar': null,
    'dvr-progress-markers': null,
    'dvr-prev-marker': { hidden: true, disabled: true, title: '', onclick: null },
    'dvr-next-marker': { hidden: true, disabled: true, title: '', onclick: null },
};
const switched = [];
let liveSec = 310;
let fetchImpl = async () => { throw new Error('unexpected fetch'); };
const ctx = {
    Math, Number, String, Date, JSON, Array, Set, Map, RegExp, Error, Promise, URL, AbortController,
    setTimeout, clearTimeout,
    document: { hidden: false, getElementById: (id) => els[id] || null, createElement: () => node() },
    fetch: (url, opts) => fetchImpl(url, opts),
    OVDvrTime: require('../public/js/dvr-time.js'),
    getLiveStreamElapsedSeconds: () => liveSec,
    switchToDVR: (t, part = null) => switched.push({ local: Math.round(t * 1000) / 1000, part: part ? part.vodId : null }),
    jumpToLive: () => switched.push({ live: true }),
    updateDVRUI: () => {},
};
vm.createContext(ctx);
vm.runInContext([
    '_dvrFmtTime', '_dvrRecorded', '_dvrLiveEdge', '_dvrModel', '_dvrSpan', '_dvrRecordingReady', '_dvrGo', '_dvrSeekBar',
    '_dvrGapAt', '_dvrMarkerFeedFromInfo', '_dvrVerifiedSpans', '_dvrIndexedTransitions', '_dvrBindMarkers', '_clearDvrMarkerRows', '_setDvrMarkerFeed',
    '_updateDvrMarkerFeed', '_loadDvrMarkers', '_dvrNearMarker', '_dvrMarkerTarget', '_dvrMarkerRows', '_dvrMarkerNav',
    '_dvrStepMarker', '_dvrMarkersPaint', '_dvrSeekStream',
].map(extract).join('\n'), ctx);
vm.runInContext(src.slice(src.indexOf('const _DVR_GAP_WORDS'), src.indexOf('\n', src.indexOf('const _DVR_GAP_WORDS')) + 1), ctx);

const OBJ = 'med_' + 'A'.repeat(26);
const PART1 = { vodId: 6025, at: 2, end: 9, src: 'https://media.test/p1', hls: true };
// Canonical recording timeline: part 1 occupies 0..7 s (stream 2..9 s); the recording part 7..307 s (stream 10..310 s).
const PARTS = [
    { vod_id: 6025, start_sec: 0, duration_sec: 7, stream_offset_sec: 2 },
    { vod_id: 6026, start_sec: 7, duration_sec: 300, stream_offset_sec: 10 },
];
const FEED_INFO = { marker_feed: { url: `https://media.test/v1/timelines/${OBJ}`, object_id: OBJ, parts: PARTS } };
const feedFrom = (info = FEED_INFO) => vm.runInContext('_dvrMarkerFeedFromInfo(' + JSON.stringify(info) + ')', ctx);

// Verified ranges split at the part boundary (Media's epochs) as well as at the gap.
const RANGES = [{ from_ms: 0, to_ms: 7000 }, { from_ms: 7000, to_ms: 120000 }, { from_ms: 150000, to_ms: 307000 }];
const GAPS = [{ from_ms: 120000, to_ms: 150000, reason: 'restart' }];
const RAW = [
    { id: 'intro', at_ms: 57000, kind: 'chapter', label: 'Intro' },       // canonical 57 s -> stream 60 s (local 50 s of part 6026)
    { id: 'laugh', at_ms: 257000, kind: 'highlight', label: 'Laugh' },     // canonical 257 s -> stream 260 s (local 250)
    { id: 'gap', at_ms: 130000, kind: 'highlight', label: 'In gap' },      // inside the canonical gap: left out
    { id: 'future', at_ms: 400000, kind: 'highlight', label: 'Future' },   // beyond the verified ranges: left out
    { id: 'early', at_ms: 3000, kind: 'highlight', label: 'Early' },       // part 6025 local 3 s -> stream 5 s
    { id: 'edge', at_ms: 6999, kind: 'highlight', label: 'At part end' },  // resolves clamped to 6.5 s -> different moment: left out
    { id: 'tail', at_ms: 306999, kind: 'highlight', label: 'At tail' },    // resolver clamps to newest playable moment: left out
];
const snap = (markers = RAW, extra = {}) => JSON.stringify({
    object_id: OBJ, revision: 3, snapshot_at: '2026-12-18T00:00:00Z', started_at: null,
    live_edge_at: null, live_edge_ms: 307000, ranges: RANGES, gaps: GAPS, markers, ...extra,
});
const set = (state) => {
    const prev = vm.runInContext('(typeof dvrState === "undefined" || !dvrState ? null : ({ markers: dvrState.markers, markerFeed: dvrState.markerFeed, markerFeedKey: dvrState.markerFeedKey, markerObjectId: dvrState.markerObjectId, markerRevision: dvrState.markerRevision, markerGen: dvrState.markerGen }))', ctx);
    const keep = prev ? JSON.parse(JSON.stringify(prev)) : {};
    for (const k of Object.keys(keep)) if (k in state) delete keep[k];
    return vm.runInContext('var dvrState = ' + JSON.stringify({
        active: true, isLive: true, seekable: true, vodFile: '/api/vods/6026/file', hlsUrl: null, earlier: [PART1],
        activeAt: 10, playingPart: null, duration: 300, recorded: 300, streamId: 9001, epoch: 1, vodId: 6026,
        streamStartTime: 0, gaps: null, markers: null, markerFeed: null, markerFeedKey: null, markerObjectId: null,
        markerRevision: null, markerGen: 0, markerFlight: null, _mr: null, _mkey: null, ...keep, ...state,
    }) + ';', ctx);
};
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
async function waitFor(fn, ms = 500) {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 2)); }
}
async function loadFeed(feed, bodyText, opts = {}) {
    fetchImpl = async () => {
        if (opts.reject) throw new Error('Media down');
        return { ok: opts.ok !== false, json: async () => JSON.parse(bodyText) };
    };
    vm.runInContext('_setDvrMarkerFeed(' + JSON.stringify(feed) + ')', ctx);
    await flush();
    await waitFor(() => vm.runInContext('dvrState.markerFlight === null', ctx));
}

// ── Pure feed/marker binding ───────────────────────────────────────────────
assert.ok(feedFrom(), 'a well-formed marker feed is accepted');
assert.strictEqual(feedFrom({ marker_feed: { ...FEED_INFO.marker_feed, url: 'http://media.test/v1/timelines/' + OBJ } }), null, 'plain http is refused');
assert.strictEqual(feedFrom({ marker_feed: { ...FEED_INFO.marker_feed, object_id: 'med_B' + 'A'.repeat(25) } }), null, 'the URL object id must match');
assert.strictEqual(feedFrom({ marker_feed: { ...FEED_INFO.marker_feed, parts: [{ ...PARTS[0], stream_offset_sec: null }] } }), null, 'every part needs a verified stream offset');
assert.strictEqual(
    feedFrom({ marker_feed: { ...FEED_INFO.marker_feed, parts: [PARTS[1], PARTS[0]] } }).key,
    feedFrom().key,
    'parts are sorted into canonical order',
);
// A rollover's new part with zero duration or an unknown stream offset is dropped, keeping earlier verified parts.
const earlyFeed = feedFrom({ marker_feed: { ...FEED_INFO.marker_feed, parts: [PARTS[0]] } });
assert.ok(earlyFeed && earlyFeed.parts.length === 1);
for (const [what, added] of [
    ['zero duration', { ...PARTS[1], duration_sec: 0 }],
    ['unknown stream offset', { ...PARTS[1], stream_offset_sec: null }],
]) {
    const partial = feedFrom({ marker_feed: { ...FEED_INFO.marker_feed, parts: [PARTS[0], added] } });
    assert.ok(partial, `a new part with ${what} keeps the earlier verified highlights`);
    assert.deepStrictEqual(partial.parts, earlyFeed.parts);
    assert.strictEqual(partial.pending.length, 1, `a new part with ${what} stays as pending ambiguity data`);
    assert.strictEqual(partial.key, earlyFeed.key, `a new part with ${what} keeps the same marker feed key`);
}
assert.strictEqual(vm.runInContext(`_dvrVerifiedSpans([{from_ms:0,to_ms:10},{from_ms:5,to_ms:20}])`, ctx), null, 'overlapping ranges are not a verified proof');

els['dvr-progress-bar'] = node();
els['dvr-progress-markers'] = node();
set({});
const feed = feedFrom();
let bound = vm.runInContext(`_dvrBindMarkers(${JSON.stringify(RAW)}, ${JSON.stringify(feed)}, ${JSON.stringify(RANGES.map(r => ({ from: r.from_ms, to: r.to_ms })))}, ${JSON.stringify(GAPS.map(g => ({ from: g.from_ms, to: g.to_ms, reason: g.reason })))}, 3)`, ctx);
bound = JSON.parse(JSON.stringify(bound));
assert.strictEqual(JSON.stringify(bound.map((m) => m.id)), JSON.stringify(['early', 'edge', 'intro', 'laugh', 'tail']), 'only markers inside verified ranges/parts bind; gap and future markers are left out');
const byId = Object.fromEntries(bound.map((m) => [m.id, m]));
assert.deepStrictEqual({ part: byId.intro.partVodId, local: byId.intro.localSec, stream: byId.intro.streamSec }, { part: 6026, local: 50, stream: 60 }, 'a recording marker is bound to its verified part and offset');
assert.deepStrictEqual({ part: byId.early.partVodId, local: byId.early.localSec, stream: byId.early.streamSec }, { part: 6025, local: 3, stream: 5 }, 'an earlier part marker is bound to that earlier part');
assert.deepStrictEqual({ recording: byId.intro.recordingId, revision: byId.intro.revision }, { recording: OBJ, revision: 3 });

// ── An unindexed/partially indexed earlier part: a later part binds uniquely only when its verified VOD
//    is the sole complete placement; any older part that could still own that indexed span withholds it. ──
{
    const marker = [{ id: 'second_part_5s', at_ms: 5000, kind: 'highlight' }];
    const UNIQUE = feedFrom({ marker_feed: { ...FEED_INFO.marker_feed, parts: [
        { vod_id: 6100, start_sec: 0, duration_sec: 10, stream_offset_sec: 0 },
        { vod_id: 6101, start_sec: 10, duration_sec: 50, stream_offset_sec: 110 },
    ] } });
    const boundSecond = JSON.parse(JSON.stringify(vm.runInContext(
        `_dvrBindMarkers(${JSON.stringify(marker)}, ${JSON.stringify(UNIQUE)}, [{from:0,to:50000}], [], 2)`, ctx)));
    assert.strictEqual(boundSecond.length, 1);
    assert.deepStrictEqual({ part: boundSecond[0].partVodId, local: boundSecond[0].localSec, stream: boundSecond[0].streamSec },
        { part: 6101, local: 5, stream: 115 }, 'the sole complete indexed placement binds the later VOD at its own local offset');
    for (const [name, TUNABLE, ranges] of [
        ['matching range endpoints with two equal-length candidates', [
            { vod_id: 6100, start_sec: 0, duration_sec: 100, stream_offset_sec: 0 },
            { vod_id: 6101, start_sec: 100, duration_sec: 100, stream_offset_sec: 110 },
        ], [{ from: 0, to: 100000 }]],
        ['a partly indexed previous part on the next reconnect', [
            { vod_id: 6100, start_sec: 0, duration_sec: 50, stream_offset_sec: 0 },
            { vod_id: 6101, start_sec: 50, duration_sec: 60, stream_offset_sec: 110 },
        ], [{ from: 0, to: 50000 }]],
        ['later unknown-offset pending part and older partial candidate', [
            { vod_id: 6100, start_sec: 0, duration_sec: 100, stream_offset_sec: 0 },
            { vod_id: 6101, start_sec: 100, duration_sec: 50, stream_offset_sec: null },
        ], [{ from: 0, to: 50000 }]],
        ['a finished part matching a later span while also filling the full recording', [
            { vod_id: 6100, start_sec: 0, duration_sec: 100, stream_offset_sec: 0 },
            { vod_id: 6101, start_sec: 100, duration_sec: 50, stream_offset_sec: 110 },
        ], [{ from: 0, to: 50000 }, { from: 50000, to: 100000 }]],
        ['a finished part whose full duration matches a later range span can still be partly indexed', [
            { vod_id: 6100, start_sec: 0, duration_sec: 50, stream_offset_sec: 0 },
            { vod_id: 6101, start_sec: 50, duration_sec: 40, stream_offset_sec: 110 },
        ], [{ from: 0, to: 10000 }, { from: 10000, to: 50000 }]],
    ]) {
        const FEED = feedFrom({ marker_feed: { ...FEED_INFO.marker_feed, parts: TUNABLE } });
        const withheld = JSON.parse(JSON.stringify(vm.runInContext(
            `_dvrBindMarkers(${JSON.stringify(marker)}, ${JSON.stringify(FEED)}, ${JSON.stringify(ranges)}, [], 2)`, ctx)));
        assert.deepStrictEqual(withheld, [], `${name} stay ambiguous and withheld`);
    }
    const ACTIVE_AMBIG = feedFrom({ marker_feed: { ...FEED_INFO.marker_feed, active_vod_id: 6101, parts: [
        { vod_id: 6100, start_sec: 0, duration_sec: 50, stream_offset_sec: 0 },
        { vod_id: 6101, start_sec: 50, duration_sec: 60, stream_offset_sec: 110 },
    ] } });
    const partialWithheld = JSON.parse(JSON.stringify(vm.runInContext(
        `_dvrBindMarkers(${JSON.stringify(marker)}, ${JSON.stringify(ACTIVE_AMBIG)}, [{from:0,to:50000}], [], 2)`, ctx)));
    assert.deepStrictEqual(partialWithheld, [], 'a partially indexed active part and an older part of the same indexed duration are ambiguous');
    const ACTIVE_ALIGNED = feedFrom({ marker_feed: { ...FEED_INFO.marker_feed, active_vod_id: 6101, parts: [
        { vod_id: 6100, start_sec: 0, duration_sec: 50, stream_offset_sec: 0 },
        { vod_id: 6101, start_sec: 50, duration_sec: 60, stream_offset_sec: 110 },
    ] } });
    const alignedMarkers = [{ id: 'old_10s', at_ms: 10000, kind: 'highlight' }, { id: 'active_60s', at_ms: 60000, kind: 'highlight' }];
    const alignedBound = JSON.parse(JSON.stringify(vm.runInContext(
        `_dvrBindMarkers(${JSON.stringify(alignedMarkers)}, ${JSON.stringify(ACTIVE_ALIGNED)}, [{from:0,to:50000},{from:50000,to:100000}], [], 2)`, ctx)));
    assert.deepStrictEqual(alignedBound.map((m) => [m.id, m.partVodId, m.localSec, m.streamSec]), [
        ['old_10s', 6100, 10, 10], ['active_60s', 6101, 10, 120],
    ], 'an older indexed part and a shorter indexed prefix of the active part bind to their own VOD offsets');
}

// ── The marker feed loader, refresh, stale-clearing and proof failures ─────
(async () => {
    set({});
    ctx.document.hidden = false;
    await loadFeed(feed, snap());
    vm.runInContext('_dvrMarkersPaint(_dvrModel())', ctx);
    const state = { n: vm.runInContext('dvrState.markers.length', ctx), obj: vm.runInContext('dvrState.markerObjectId', ctx), rev: vm.runInContext('dvrState.markerRevision', ctx) };
    assert.deepStrictEqual({ ...state, ticks: els['dvr-progress-markers'].children.length }, { n: 5, obj: OBJ, rev: 3, ticks: 3 });

    // The same URL is refreshed on the next DVR poll; a new marker appears.
    const updated = snap([...RAW, { id: 'new', at_ms: 107000, kind: 'highlight', label: 'New' }], { revision: 4 });
    fetchImpl = async () => ({ ok: true, json: async () => JSON.parse(updated) });
    vm.runInContext(`_updateDvrMarkerFeed(${JSON.stringify(feed)})`, ctx);
    await flush(); await waitFor(() => vm.runInContext('dvrState.markers && dvrState.markers.length === 6', ctx));
    assert.strictEqual(vm.runInContext('dvrState.markerRevision', ctx), 4, 'the same feed URL refreshes to the newer snapshot');
    assert.ok(vm.runInContext('dvrState.markers.some((m) => m.id === "new")', ctx), 'new saved markers appear without a URL change');

    // A failed read clears old controls immediately (no stale enabled marker survives).
    vm.runInContext('_dvrMarkersPaint(_dvrModel())', ctx);
    assert.strictEqual(els['dvr-prev-marker'].hidden, false, 'controls were visible before the failed read');
    fetchImpl = async () => { throw new Error('Media down'); };
    vm.runInContext('_loadDvrMarkers().catch(() => {})', ctx);
    await flush(); await waitFor(() => vm.runInContext('dvrState.markerFlight === null', ctx));
    assert.strictEqual(vm.runInContext('dvrState.markers', ctx), null, 'a failed marker read clears the bound markers');
    assert.strictEqual(els['dvr-prev-marker'].hidden, true, 'a failed marker read hides the old controls');
    assert.strictEqual(els['dvr-next-marker'].hidden, true);
    assert.strictEqual(els['dvr-progress-markers'].children.length, 0, 'a failed marker read clears the stale ticks');

    // A proof mismatch (wrong object id / stale revision / malformed ranges) also clears markers and controls.
    set({});
    await loadFeed(feed, snap());
    assert.strictEqual(vm.runInContext('dvrState.markers.length', ctx), 5);
    fetchImpl = async () => ({ ok: true, json: async () => JSON.parse(snap([], { object_id: 'med_' + 'B'.repeat(26) })) });
    vm.runInContext(`_loadDvrMarkers()`, ctx);
    await flush(); await waitFor(() => vm.runInContext('dvrState.markerFlight === null', ctx));
    assert.strictEqual(vm.runInContext('dvrState.markers', ctx), null, 'a mismatched object id fails the proof');
    assert.strictEqual(els['dvr-prev-marker'].hidden, true);

    set({});
    await loadFeed(feed, snap());
    fetchImpl = async () => ({ ok: true, json: async () => JSON.parse(snap([], { revision: 0 })) });
    vm.runInContext('_loadDvrMarkers()', ctx);
    await flush(); await waitFor(() => vm.runInContext('dvrState.markerFlight === null', ctx));
    assert.strictEqual(vm.runInContext('dvrState.markers', ctx), null, 'a missing revision fails the proof');

    set({});
    await loadFeed(feed, snap());
    fetchImpl = async () => ({ ok: true, json: async () => JSON.parse(snap([RAW[0], RAW[0]])) });
    vm.runInContext('_loadDvrMarkers()', ctx);
    await flush(); await waitFor(() => vm.runInContext('dvrState.markerFlight === null', ctx));
    assert.strictEqual(vm.runInContext('dvrState.markers', ctx), null, 'duplicate marker ids fail the proof');

    set({});
    await loadFeed(feed, snap());
    fetchImpl = async () => ({ ok: true, json: async () => JSON.parse(snap([], { started_at: 'not-a-time' })) });
    vm.runInContext('_loadDvrMarkers()', ctx);
    await flush(); await waitFor(() => vm.runInContext('dvrState.markerFlight === null', ctx));
    assert.strictEqual(vm.runInContext('dvrState.markers', ctx), null, 'a malformed started_at fails the proof');

    // A rollover new part that is not verified yet keeps the earlier part's highlights and controls.
    set({});
    const earlySnap = JSON.stringify({
        object_id: OBJ, revision: 3, snapshot_at: '2026-12-18T00:00:00Z', started_at: null,
        live_edge_at: null, live_edge_ms: 7000, ranges: [{ from_ms: 0, to_ms: 7000 }], gaps: [], markers: RAW,
    });
    await loadFeed(earlyFeed, earlySnap);
    vm.runInContext('_dvrMarkersPaint(_dvrModel())', ctx);
    assert.strictEqual(vm.runInContext('dvrState.markers.some((m) => m.id === "early")', ctx), true);
    assert.strictEqual(els['dvr-prev-marker'].hidden, false);
    for (const added of [{ ...PARTS[1], duration_sec: 0 }, { ...PARTS[1], stream_offset_sec: null }]) {
        const nextFeed = feedFrom({ marker_feed: { ...FEED_INFO.marker_feed, active_vod_id: 6026, parts: [PARTS[0], added] } });
        fetchImpl = async () => ({ ok: true, json: async () => JSON.parse(earlySnap) });
        vm.runInContext(`_updateDvrMarkerFeed(${JSON.stringify(nextFeed)})`, ctx);
        assert.strictEqual(vm.runInContext('dvrState.markerFeed.key', ctx), earlyFeed.key);
        await flush(); await waitFor(() => vm.runInContext('dvrState.markerFlight === null', ctx));
        assert.strictEqual(vm.runInContext('dvrState.markers.some((m) => m.id === "early")', ctx), true,
            'an incomplete new part keeps earlier verified markers');
        assert.strictEqual(els['dvr-progress-markers'].children.length > 0, true);
    }

    // A changed verified part map clears old controls at once, before the replacement feed lands.
    set({});
    await loadFeed(feed, snap());
    const feed2 = feedFrom({ marker_feed: { ...FEED_INFO.marker_feed, parts: [...PARTS, { vod_id: 6027, start_sec: 307, duration_sec: 10, stream_offset_sec: 320 }] } });
    let release;
    fetchImpl = async () => await new Promise((resolve) => { release = () => resolve({ ok: true, json: async () => JSON.parse(snap([], { revision: 5 })) }); });
    vm.runInContext(`_updateDvrMarkerFeed(${JSON.stringify(feed2)})`, ctx);
    assert.strictEqual(vm.runInContext('dvrState.markers', ctx), null, 'a new part map drops markers from the previous part map immediately');
    assert.strictEqual(els['dvr-prev-marker'].hidden, true, 'and hides old controls before the new feed lands');
    await waitFor(() => typeof release === 'function');
    release();
    await flush(); await waitFor(() => vm.runInContext('dvrState.markerFlight === null', ctx));
    assert.strictEqual(vm.runInContext('dvrState.markerRevision', ctx), 5, 'the replacement feed loads its own bound markers');

    // ── Validation through the real seek resolver and controls ────────────
    set({});
    await loadFeed(feed, snap());
    els['video-element'].currentTime = 0;
    vm.runInContext('_dvrMarkersPaint(_dvrModel())', ctx);
    assert.strictEqual(els['dvr-progress-markers'].children.length, 3, 'three watchable markers paint as ticks');
    assert.strictEqual(els['dvr-progress-markers'].children[0].className, 'dvr-marker is-highlight');
    assert.strictEqual(els['dvr-progress-markers'].children[1].className, 'dvr-marker is-chapter');
    assert.strictEqual(els['dvr-prev-marker'].hidden, false);
    assert.strictEqual(els['dvr-prev-marker'].disabled, false);
    assert.strictEqual(els['dvr-prev-marker'].title, 'Previous highlight: Laugh');
    assert.strictEqual(els['dvr-next-marker'].disabled, true, 'nothing after the live edge');

    // Live → previous highlight: the actual resolver maps stream 260 s to the recording part at local 250 s.
    assert.strictEqual(vm.runInContext('_dvrStepMarker(1)', ctx), false);
    assert.strictEqual(vm.runInContext('_dvrStepMarker(-1)', ctx), true);
    assert.deepStrictEqual(switched.pop(), { local: 250, part: null }, 'previous from live lands at the bound moment on the recording part');

    // A press at the bar's end, 90 s past what the recording is known to have, waits for its playlist (held here);
    // Previous highlight meanwhile is newer, and the press's late answer seeks nowhere.
    liveSec = 400;
    set({ hlsUrl: 'https://media.test/p2.m3u8', seekSeq: 0 });
    const held = [];
    ctx._probeDvrPlaylist = () => new Promise((ok) => held.push(ok));
    switched.length = 0;
    const pressed = vm.runInContext('_dvrSeekStream((m) => m.live)', ctx);
    assert.strictEqual(held.length, 1, 'a press past the recording asks its playlist first');
    assert.strictEqual(vm.runInContext('_dvrStepMarker(-1)', ctx), true);
    assert.deepStrictEqual(switched, [{ local: 250, part: null }], 'previous highlight lands at once');
    held.splice(0).forEach((ok) => ok());
    await pressed;
    assert.deepStrictEqual(switched, [{ local: 250, part: null }], 'and the press that waited for the playlist seeks nowhere after it');
    delete ctx._probeDvrPlaylist;
    liveSec = 310;
    set({});

    // Rewound between markers: next and previous use the real resolver to land on each bound part/local offset.
    set({ isLive: false, playingPart: null });
    els['video-element'].currentTime = 100;   // stream 110; Intro is at 60, Laugh at 260
    assert.strictEqual(vm.runInContext('_dvrStepMarker(1)', ctx), true);
    assert.deepStrictEqual(switched.pop(), { local: 250, part: null });
    assert.strictEqual(vm.runInContext('_dvrStepMarker(-1)', ctx), true);
    assert.deepStrictEqual(switched.pop(), { local: 50, part: null });

    // Playing an earlier part: next selects the marker bound to that earlier part, not the recording's offset.
    set({ isLive: false, playingPart: PART1 });
    els['video-element'].currentTime = 0;   // stream 2; Early is at stream 5 on part 6025
    assert.strictEqual(vm.runInContext('_dvrStepMarker(1)', ctx), true);
    assert.deepStrictEqual(switched.pop(), { local: 3, part: 6025 }, 'an earlier part marker uses that part and its own offset');

    // An unindexed earlier part: a later indexed part with a distinct length binds to its own VOD/local
    // offset when it is the sole complete placement.
    set({ earlier: [{ vodId: 6100, at: 0, end: 10, src: 'https://media.test/a', hls: false }], activeAt: 110, vodId: 6101, duration: 60, isLive: true, playingPart: null });
    const unindexedFeed = feedFrom({ marker_feed: { ...FEED_INFO.marker_feed, active_vod_id: 6101, parts: [
        { vod_id: 6100, start_sec: 0, duration_sec: 10, stream_offset_sec: 0 },
        { vod_id: 6101, start_sec: 10, duration_sec: 50, stream_offset_sec: 110 },
    ] } });
    await loadFeed(unindexedFeed, JSON.stringify({
        object_id: OBJ, revision: 2, snapshot_at: '2026-12-18T00:00:00Z', started_at: null,
        live_edge_at: null, live_edge_ms: 50000, ranges: [{ from_ms: 0, to_ms: 50000 }], gaps: [],
        markers: [{ id: 'second_part_5s', at_ms: 5000, kind: 'highlight' }],
    }));
    const boundSecond = JSON.parse(JSON.stringify(vm.runInContext('dvrState.markers', ctx)));
    assert.strictEqual(boundSecond.length, 1);
    assert.deepStrictEqual({ part: boundSecond[0].partVodId, local: boundSecond[0].localSec, stream: boundSecond[0].streamSec },
        { part: 6101, local: 5, stream: 115 }, 'a later indexed VOD binds at its own local offset when uniquely proven');
    vm.runInContext('_dvrMarkersPaint(_dvrModel())', ctx);
    assert.strictEqual(els['dvr-prev-marker'].hidden, false, 'the uniquely mapped index marker is clickable');
    assert.strictEqual(els['dvr-progress-markers'].children.length, 1);
    // Equal-length candidates (and a partly indexed earlier part) stay ambiguous and withheld.
    const ambiguousFeed = feedFrom({ marker_feed: { ...FEED_INFO.marker_feed, active_vod_id: 6101, parts: [
        { vod_id: 6100, start_sec: 0, duration_sec: 50, stream_offset_sec: 0 },
        { vod_id: 6101, start_sec: 50, duration_sec: 60, stream_offset_sec: 110 },
    ] } });
    await loadFeed(ambiguousFeed, JSON.stringify({
        object_id: OBJ, revision: 2, snapshot_at: '2026-12-18T00:00:00Z', started_at: null,
        live_edge_at: null, live_edge_ms: 50000, ranges: [{ from_ms: 0, to_ms: 50000 }], gaps: [],
        markers: [{ id: 'second_part_5s', at_ms: 5000, kind: 'highlight' }],
    }));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(vm.runInContext('dvrState.markers', ctx))), [],
        'two candidate placements leave the marker ambiguous and withheld');
    vm.runInContext('_dvrMarkersPaint(_dvrModel())', ctx);
    assert.strictEqual(els['dvr-prev-marker'].hidden, true, 'ambiguous marker shows no control');
    assert.strictEqual(els['dvr-next-marker'].hidden, true);
    assert.strictEqual(els['dvr-progress-markers'].children.length, 0);

    // A marker whose resolver clamps or lands on another part is never enabled even if it is in the feed.
    set({ isLive: false, playingPart: PART1, activeAt: 10, recorded: 300, earlier: [PART1] });
    const clamped = JSON.parse(JSON.stringify(vm.runInContext(`_dvrMarkerRows(_dvrModel())`, ctx)));
    assert.ok(clamped.every((r) => Math.abs(r.localSec - (r.streamSec - (r.partVodId === 6025 ? 2 : 10))) < 1e-6));
    // A marker outside the verified ranges or in a gap was never bound; a marker aimed at the pending tail is disabled.
    set({ isLive: true, duration: 100 });  // recording part ends at stream 110; markers beyond are pending/tail
    await loadFeed(feed, snap());
    const tailRows = vm.runInContext('_dvrMarkerRows(_dvrModel()).map((r) => r.id)', ctx);
    assert.ok(!tailRows.includes('laugh'), 'a marker past the currently playable recording end is disabled');
    assert.ok(!tailRows.includes('edge') && !tailRows.includes('tail') && !tailRows.includes('gap'), 'clamped, tail and gap markers are not enabled');
    vm.runInContext('_dvrMarkersPaint(_dvrModel())', ctx);
    assert.strictEqual(els['dvr-next-marker'].disabled, true, 'no enabled next control for an unplayable target');

    // Preview naming uses the bound stream moments, not stale object offsets.
    set({});
    await loadFeed(feed, snap());
    assert.strictEqual(vm.runInContext('_dvrNearMarker(61) && _dvrNearMarker(61).label', ctx), 'Intro');
    assert.strictEqual(vm.runInContext('_dvrNearMarker(30)', ctx), null, 'too far from any marker: no naming');

    // Integration: fragment icon must be a glyph in the shared renderer (fa-backward-step is absent), controls wired, CSS present.
    const frag = fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8');
    assert.ok(frag.includes('id="dvr-progress-markers"') && frag.includes('id="dvr-prev-marker"') && frag.includes('id="dvr-next-marker"'));
    assert.ok(frag.includes('class="fa-solid fa-backward"') && !frag.includes('fa-backward-step'), 'Previous uses a supported shared glyph');
    const glyphs = fs.readFileSync(path.join(root, 'node_modules/openvibe-shared/ov-glyphs-fa.css'), 'utf8');
    assert.ok(glyphs.includes('.fa-backward::before') && glyphs.includes('.fa-forward-step::before'), 'both step glyphs exist in the shared renderer');
    const css = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');
    assert.match(css, /\.dvr-progress-markers \{[^}]*pointer-events: none;/);
    assert.match(css, /\.dvr-step-btn \{[^}]*width: 28px;/);
    assert.match(src, /_dvrGapPaint\(\);\n\s*if \(seen && typeof _dvrMarkersPaint === 'function'\) _dvrMarkersPaint\(m\);/);
    assert.match(src, /prevMoment\.onclick = \(e\) =>[\s\S]*_dvrStepMarker\(-1\)/);
    assert.match(src, /nextMoment\.onclick = \(e\) =>[\s\S]*_dvrStepMarker\(1\)/);
    assert.match(src, /_updateDvrMarkerFeed\(_dvrMarkerFeedFromInfo\(info\)\)/);
    assert.match(markerSrc, /marker_feed/);
    const features = JSON.parse(fs.readFileSync(path.join(root, 'public/features.json'), 'utf8')).features;
    const pjs = features.player.js;
    assert.ok(pjs.includes('/js/dvr-markers.js') && pjs.indexOf('/js/stream-player.js') < pjs.indexOf('/js/dvr-markers.js'),
        'the channel feature loads the markers track after the player (the embed does not)');

    console.log('player-dvr-highlights: canonical marker feed binding, refresh/proof/stale clearing, resolver validation, ticks and controls ok');
})().catch((err) => { console.error(err); process.exit(1); });
