'use strict';
/**
 * The live rewind spans every recording part of the stream, and only what can really be watched (public/js/stream-player.js
 * _dvrModel, _dvrLandable, _dvrBarTime, _dvrSeekBar, _dvrNudge, _dvrForward, _dvrPartEnded, updateDVRUI, on
 * public/js/dvr-time.js). Stream 2795 (2026-10-26) was recorded in two parts after its broadcaster reconnected, and the
 * rewind only knew the part being recorded. With the stream's history (GET /api/streams/:id/history) the bar runs from
 * the first part's start to the live edge, in stream time:
 * - a point in the recording part seeks the live recording at that part's time;
 * - a point in an earlier part plays that part's VOD at its own time (never past its end);
 * - with no history the bar is the recording part alone, as before;
 * - nudging by 5 s moves within what is playing, and into the next part across a boundary; five seconds past the end
 *   of what the recording has goes back to live;
 * - a point past the end of what the recording's playlist has goes to the newest playable moment, or back to live when
 *   the recording is within a few seconds of live. The bar draws that part apart, and the label says how far behind
 *   live the viewer is (stream 3413, 2026-12-17: 443.58 s of a 1,980 s recording, the stream 1,990 s old);
 * - a part the history reports with no end and no URL stays on the bar with nothing to play (its end is read only from
 *   the length of its own finished recording, never guessed), and a seek aimed there goes on to the next part that
 *   can be played;
 * - nothing is offered that has not been read: a recording whose playlist has not been read yet offers nothing;
 * - a poll that changes nothing does not move the clock of the paused frame (the playing part is an older object).
 *
 *   node test/player-dvr-parts.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'public', 'js', 'stream-player.js'), 'utf8');
function extract(name) {
    const m = new RegExp('(?:async )?function ' + name + '\\(').exec(src);
    assert.ok(m, name + '() must exist');
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error('unbalanced ' + name);
}

const calls = [];
const video = { currentTime: 0 };
let live = 0;   // the stream's elapsed time (history now_sec)
const els = {
    'dvr-progress-fill': { style: {} },
    'dvr-progress-pending': { hidden: false, style: {} },
    'dvr-progress-missing': { hidden: false, style: {}, children: [], appendChild(el) { this.children.push(el); } },
    'dvr-time-display': { hidden: false, textContent: '', title: '' },
    'video-container': { classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); } } },
    'video-element': video,
};
const ctx = {
    Math, Number, Date, calls, video,
    document: { getElementById: (id) => els[id] || null, createElement: () => ({ hidden: false, style: {} }) },
    OVDvrTime: require('../public/js/dvr-time.js'),
    getLiveStreamElapsedSeconds: () => live,
    jumpToLive: () => calls.push(['live']),
    switchToDVR: (t, part = null) => calls.push([Math.round(t * 10) / 10, part ? part.vodId : 'rec']),
};
vm.createContext(ctx);
vm.runInContext(['_dvrFmtTime', '_dvrRecorded', '_dvrLiveEdge', '_dvrModel', '_dvrLandable', '_dvrSpan', '_dvrBarTime', '_dvrRecordingReady', '_dvrGo', '_dvrSeekBar', '_dvrArmLanding', '_dvrCancelLanding', '_dvrNudge', '_dvrForward', '_dvrPartEnded', '_dvrObjectElapsedMs', '_dvrGapAt', '_dvrGapPaint', 'updateDVRUI'].map(extract).join('\n'), ctx);
vm.runInContext(src.slice(src.indexOf('const _DVR_GAP_WORDS'), src.indexOf('\n', src.indexOf('const _DVR_GAP_WORDS')) + 1), ctx);

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, a + ' is not ' + b);
const set = (state) => vm.runInContext('var dvrState = ' + JSON.stringify({ partEnds: {}, ...state }) + ';', ctx);

// Stream 2795's shape: part 1 (VOD 6025) from 28 s to 706 s, part 2 recording since 709 s and 900 s long so far.
const part1 = { vodId: 6025, at: 28, end: 706, src: 'https://media.test/o/med_1/master.m3u8', hls: true };
set({ duration: 900, seekable: true, hlsUrl: 'https://media.test/v/6026/dvr.m3u8', vodFile: null, earlier: [part1], activeAt: 709, playingPart: null, recorded: 900 });

const span = vm.runInContext('_dvrSpan()', ctx);
assert.deepStrictEqual({ ...span }, { start: 28, total: 709 - 28 + 900 }, 'the bar runs from part 1\'s start to the live edge');

vm.runInContext('_dvrSeekBar(1500)', ctx);   // stream 1528 s: part 2 at 819 s
assert.deepStrictEqual(calls.pop(), [819, 'rec']);
vm.runInContext('_dvrSeekBar(100)', ctx);    // stream 128 s: part 1 at 100 s
assert.deepStrictEqual(calls.pop(), [100, 6025]);
vm.runInContext('_dvrSeekBar(679.9)', ctx);  // stream 707.9 s, the reconnect's gap: part 1, just before its end
assert.deepStrictEqual(calls.pop(), [677.5, 6025]);

// The bar time of what plays: part 1 at 650 s is 650 s in; the recording at 10 s is (709 - 28) + 10.
vm.runInContext('dvrState.playingPart = dvrState.earlier[0];', ctx);
video.currentTime = 650;
assert.strictEqual(vm.runInContext('_dvrBarTime(video)', ctx), 650);
vm.runInContext('dvrState.playingPart = null;', ctx);
video.currentTime = 10;
assert.strictEqual(vm.runInContext('_dvrBarTime(video)', ctx), 691);

// Nudging: within the recording part it moves the video; back across the boundary it plays part 1 near its end.
vm.runInContext('_dvrNudge(video, 5)', ctx);
assert.strictEqual(video.currentTime, 15);
assert.strictEqual(calls.length, 0, 'no new source for a move within it');
video.currentTime = 2;
vm.runInContext('_dvrNudge(video, -5)', ctx);   // bar 683 - 5 = 678 → stream 706: part 1 at 677.5 (half a second before its end)
assert.deepStrictEqual(calls.pop(), [677.5, 6025]);

// Five seconds on: within what the recording has it moves the video; past its end there is nothing to land in, so live.
video.currentTime = 800;
vm.runInContext('_dvrForward(video)', ctx);
assert.strictEqual(video.currentTime, 805);
video.currentTime = 897;
vm.runInContext('_dvrForward(video)', ctx);   // 709 + 897 + 5 = 1611 > 1609: past the recording's end
assert.deepStrictEqual(calls.pop(), ['live']);

// Part 1 played to its end: on at the start of part 2 (the recording), not back to part 1's end across the gap.
vm.runInContext('dvrState.isLive = false; dvrState.playingPart = dvrState.earlier[0]; _dvrPartEnded();', ctx);
assert.deepStrictEqual(calls.pop(), [0, 'rec']);
// With a part between, the next earlier part.
vm.runInContext('dvrState.earlier.push(' + JSON.stringify({ vodId: 6027, at: 710, end: 800, src: 'https://media.test/v/6027', hls: false }) + '); dvrState.activeAt = 805; dvrState.playingPart = dvrState.earlier[0]; _dvrPartEnded();', ctx);
assert.deepStrictEqual(calls.pop(), [0, 6027]);

// No history: the bar is the recording part alone, as before.
set({ duration: 300, seekable: true, hlsUrl: 'https://media.test/v/7/dvr.m3u8', vodFile: null, earlier: [], activeAt: null, playingPart: null, recorded: 300 });
assert.deepStrictEqual({ ...vm.runInContext('_dvrSpan()', ctx) }, { start: 0, total: 300 });
vm.runInContext('_dvrSeekBar(120)', ctx);
assert.deepStrictEqual(calls.pop(), [120, 'rec']);

// History for a single part (no earlier ones): seconds into the recording, wherever it starts in the stream.
set({ duration: 300, seekable: true, hlsUrl: 'https://media.test/v/7/dvr.m3u8', vodFile: null, earlier: [], activeAt: 40, playingPart: null, recorded: 300 });
vm.runInContext('_dvrSeekBar(120)', ctx);
assert.deepStrictEqual(calls.pop(), [120, 'rec']);
video.currentTime = 50;
assert.strictEqual(vm.runInContext('_dvrBarTime(video)', ctx), 50);

// The recording part has nothing to play with yet (no file, no playlist: its live-info is not there). A point in it
// plays the part before it to its end, not a picture with nothing behind it; with no part before it, nothing happens.
live = 1609;
set({ duration: 0, seekable: false, hlsUrl: null, vodFile: null, earlier: [part1], activeAt: 709, playingPart: null });
vm.runInContext('_dvrSeekBar(1000)', ctx);   // stream 709 s: where the recording part starts, which has nothing yet
assert.deepStrictEqual(calls.pop(), [677.5, 6025]);
vm.runInContext('dvrState.playingPart = dvrState.earlier[0];', ctx);
vm.runInContext('_dvrSeekBar(1000)', ctx);
assert.strictEqual(calls.length, 0, 'already on the part before it: it plays on');
set({ duration: 0, seekable: false, hlsUrl: null, vodFile: null, earlier: [], activeAt: 709, playingPart: null });
vm.runInContext('_dvrSeekBar(1000)', ctx);
assert.strictEqual(calls.length, 0, 'nothing to play at all');

// The recording's playlist holds less than its wall clock (stream 3413, 2026-12-17: 443.58 s of 1,980 s, the stream
// 1,990 s old). The bar still runs to the live edge, but nothing past the playlist's end can be landed in.
live = 1990;
set({ active: true, isLive: true, duration: 1980, seekable: true, hlsUrl: 'https://media.test/v/7074/dvr.m3u8', vodFile: null, earlier: [], activeAt: 2.4, playingPart: null, recorded: 443.58 });
assert.deepStrictEqual({ ...vm.runInContext('_dvrSpan()', ctx) }, { start: 2.4, total: 1990 - 2.4 }, 'the bar ends at the live edge');
vm.runInContext('_dvrSeekBar(0.1 * 1987.6)', ctx);   // 10% of the bar: stream 201.2 s, in the recording
assert.deepStrictEqual(calls.pop(), [198.8, 'rec'], 'a point inside the recording lands where it was aimed');
vm.runInContext('_dvrSeekBar(0.96 * 1987.6)', ctx);  // 96% of the bar: stream 1910.5 s, far past the playlist's end
assert.deepStrictEqual(calls.pop(), [443.1, 'rec'], 'it goes to the newest playable moment (443.58 - 0.5), not to live');
vm.runInContext('_dvrSeekBar(1987.6)', ctx);         // the very end of the bar
assert.deepStrictEqual(calls.pop(), [443.1, 'rec']);
vm.runInContext('_dvrSeekBar(_dvrSpan().total - 10)', ctx);   // the keyboard's first rewind: 10 s before the live edge
assert.deepStrictEqual(calls.pop(), [443.1, 'rec'], 'which the recording does not have either');

// The bar draws that part apart — from the playlist's end to the live edge — and says where the viewer really is.
vm.runInContext('updateDVRUI()', ctx);
assert.strictEqual(els['dvr-progress-fill'].style.width, '100%', 'at the live edge the thumb is at the end');
assert.strictEqual(els['dvr-progress-pending'].hidden, false);
near(parseFloat(els['dvr-progress-pending'].style.left), 443.58 / 1987.6 * 100);
near(parseFloat(els['dvr-progress-pending'].style.width), (1 - 443.58 / 1987.6) * 100);
assert.strictEqual(els['dvr-time-display'].hidden, true, 'at the live edge the uptime is the one clock');

vm.runInContext('dvrState.isLive = false;', ctx);
video.currentTime = 443.08;   // the newest playable moment: where the owner's click at 96% of the bar went
vm.runInContext('updateDVRUI()', ctx);
near(parseFloat(els['dvr-progress-fill'].style.width), 443.08 / 1987.6 * 100, 1e-6);
assert.strictEqual(els['dvr-time-display'].hidden, false);
assert.strictEqual(els['dvr-time-display'].textContent, '\u221225:44', '25:44 behind live, not the 0:59 a full bar would say');
assert.strictEqual(els['dvr-time-display'].title, '7:25 of 33:10; behind live');
assert.ok(els['video-container'].classList.set.has('dvr-rewound'));

// Five seconds on from there: nothing to land in, so back to live.
vm.runInContext('_dvrForward(video)', ctx);
assert.deepStrictEqual(calls.pop(), ['live']);
video.currentTime = 400;
vm.runInContext('_dvrForward(video)', ctx);
assert.strictEqual(video.currentTime, 405, 'within the recording it moves the video');

// The recording is keeping up (its playlist ends 1.6 s before live): nothing is drawn apart, a point past its end
// goes back to live.
set({ active: true, isLive: true, duration: 1990, seekable: true, hlsUrl: 'https://media.test/v/7074/dvr.m3u8', vodFile: null, earlier: [], activeAt: 2.4, playingPart: null, recorded: 1986 });
vm.runInContext('updateDVRUI()', ctx);
assert.strictEqual(els['dvr-progress-pending'].hidden, true);
vm.runInContext('_dvrSeekBar(1980)', ctx);           // stream 1982.4 s: inside the recording
assert.deepStrictEqual(calls.pop(), [1980, 'rec']);
vm.runInContext('_dvrSeekBar(1987.6)', ctx);         // the live edge, 1.6 s past the playlist's end
assert.deepStrictEqual(calls.pop(), ['live']);

// The same on a short stream (5 minutes old, the last 3 s not in the playlist yet): nothing is drawn apart.
live = 300;
set({ active: true, isLive: true, duration: 300, seekable: true, hlsUrl: 'https://media.test/v/7075/dvr.m3u8', vodFile: null, earlier: [], activeAt: 2.4, playingPart: null, recorded: 294.6 });
vm.runInContext('updateDVRUI()', ctx);
assert.strictEqual(els['dvr-progress-pending'].hidden, true, 'within a few seconds of live nothing is drawn apart');
vm.runInContext('_dvrSeekBar(297.6)', ctx);         // the live edge, 3 s past the playlist's end
assert.deepStrictEqual(calls.pop(), ['live']);

// The overlay is in the channel's bar, drawn apart from the fill and never hit; the model is loaded before the player.
const fragment = fs.readFileSync(path.join(root, 'public', 'fragments', 'channel.html'), 'utf8');
assert.ok(fragment.includes('<div class="dvr-progress-pending" id="dvr-progress-pending" hidden></div>'), 'the overlay is in the bar');
const css = fs.readFileSync(path.join(root, 'public', 'css', 'style.css'), 'utf8');
assert.match(css, /\.dvr-progress-pending \{[^}]*position: absolute;[^}]*repeating-linear-gradient[^}]*pointer-events: none;/);
assert.match(css, /\.dvr-progress-pending\[hidden\] \{ display: none; \}/);
assert.ok(fragment.includes('<div class="dvr-progress-missing" id="dvr-progress-missing" hidden></div>'), 'and so is the stretch with nothing to play');
assert.match(css, /\.dvr-progress-missing \{[^}]*position: absolute;[^}]*pointer-events: none;/);
assert.match(css, /\.dvr-progress-missing\[hidden\] \{ display: none; \}/);
assert.match(src, /function switchToDVR\(targetTime, part = null\) \{\n    if \(!part && !_dvrRecordingReady\(\)\) return;/, 'the recording part is switched to only when there is something verified to play');
const features = JSON.parse(fs.readFileSync(path.join(root, 'public', 'features.json'), 'utf8')).features.player.js;
assert.ok(features.indexOf('/js/dvr-time.js') >= 0 && features.indexOf('/js/dvr-time.js') < features.indexOf('/js/stream-player.js'), 'dvr-time.js is loaded before the player');

// ── A part the history reports with no end and no URL stays on the bar, with nothing to play (stream 3413, 2026-12-17:
//    part 1 after the recording rolled to part 2 at 4,125.3 s; it dropped off the bar, which then began at 4,125.3 s) ──
const lost1 = { vodId: null, at: 2.4, end: null, src: null, hls: false, playable: false };
live = 4730.7;
set({ active: true, isLive: true, duration: 605, seekable: true, hlsUrl: 'https://media.test/v/7075/dvr.m3u8', vodFile: null, earlier: [lost1], activeAt: 4125.3, playingPart: null, recorded: 600 });
assert.deepStrictEqual({ ...vm.runInContext('_dvrSpan()', ctx) }, { start: 2.4, total: 4730.7 - 2.4 }, 'the bar still begins where part 1 did');
vm.runInContext('updateDVRUI()', ctx);
const missing = els['dvr-progress-missing'];
assert.strictEqual(missing.hidden, false, 'the stretch with nothing to play is drawn');
assert.strictEqual(missing.children.length, 1);
near(parseFloat(missing.children[0].style.left), 0);
near(parseFloat(missing.children[0].style.width), (4125.3 - 2.4) / (4730.7 - 2.4) * 100);
calls.length = 0;
vm.runInContext('_dvrSeekBar(1000)', ctx);   // stream 1,002.4 s: in the stretch with nothing to play
assert.deepStrictEqual(calls.pop(), [0, 'rec'], 'it goes to the start of the recording part, the next thing that can be played');

// The recording's playlist has not been read yet (its first probe failed, or is on its way): the recorder's wall
// clock is not offered as if the playlist had it.
set({ active: true, isLive: true, duration: 1980, seekable: true, hlsUrl: 'https://media.test/v/7075/dvr.m3u8', vodFile: '/api/vods/7075/file', earlier: [part1], activeAt: 709, playingPart: null, recorded: null });
assert.strictEqual(vm.runInContext('_dvrRecorded()', ctx), 0);
assert.strictEqual(vm.runInContext('_dvrRecordingReady()', ctx), false, 'its file is what a playlist that fails falls back to, not a second answer');
vm.runInContext('_dvrSeekBar(1000)', ctx);   // stream 1,028 s: in the recording part, which has nothing verified
assert.deepStrictEqual(calls.pop(), [677.5, 6025], 'the newest moment of the part before it, not a picture with nothing behind it');
set({ active: true, isLive: true, duration: 1980, seekable: true, hlsUrl: 'https://media.test/v/7075/dvr.m3u8', vodFile: '/api/vods/7075/file', earlier: [], activeAt: 2.4, playingPart: null, recorded: null });
vm.runInContext('_dvrSeekBar(1000)', ctx);
assert.strictEqual(calls.length, 0, 'with no part before it, nothing happens');
set({ active: true, isLive: true, duration: 1980, seekable: true, hlsUrl: 'https://media.test/v/7075/dvr.m3u8', vodFile: '/api/vods/7075/file', earlier: [], activeAt: 2.4, playingPart: null, recorded: 443.58 });
assert.strictEqual(vm.runInContext('_dvrRecordingReady()', ctx), true, 'once the playlist has been read, the recording is offered again');
// A recording that is a plain file is its own timeline: its reported length is what it has.
set({ active: true, isLive: true, duration: 900, seekable: true, hlsUrl: null, vodFile: '/api/vods/7/file', earlier: [], activeAt: 0, playingPart: null, recorded: null });
assert.strictEqual(vm.runInContext('_dvrRecorded()', ctx), 900);
assert.strictEqual(vm.runInContext('_dvrRecordingReady()', ctx), true);

// A part with nothing to play between two that can be played: the one playing to its end carries on with the next
// one that can be played, not with the part that has nothing.
const lost2 = { vodId: null, at: 710, end: null, src: null, hls: false, playable: false };
const part3 = { vodId: 6030, at: 800, end: 900, src: 'https://media.test/v/6030', hls: false, playable: true };
set({ duration: 100, seekable: true, hlsUrl: 'https://media.test/v/6031/dvr.m3u8', vodFile: null, earlier: [part1, lost2, part3], activeAt: 905, playingPart: part1, recorded: 80 });
vm.runInContext('dvrState.isLive = false; _dvrPartEnded();', ctx);
assert.deepStrictEqual(calls.pop(), [0, 6030]);
vm.runInContext('_dvrSeekBar(750)', ctx);   // stream 778 s: inside the stretch with nothing to play
assert.deepStrictEqual(calls.pop(), [0, 6030], 'a click there goes on to the next part that can be played');

// The recording rolls to another part (stream 3413, 2026-12-17: part 1 ended and part 2 began at 4,125 s). The new
// part's playlist starts again: its own total is what the bar may offer, and until it can be read the old part's
// length is not the new part's. An answer for a part that is no longer the current one is not stored either.
(async () => {
    vm.runInContext(['pollDVR', '_probeDvrPlaylist', '_pollDvrParts', '_dvrPartEnd'].map(extract).join('\n'), ctx);
    ctx.setTimeout = () => 0;
    ctx.showDVRControls = () => {};
    ctx.window = { dispatchEvent: () => {} };
    ctx.CustomEvent = function () {};
    // A poll stamps the server's clock as it answers, and the live edge is that clock plus the time since. With the
    // wall clock running, a millisecond passing before a check moved the edge (4,730.701 s instead of 4,730.7 s).
    ctx.Date = { now: () => 1700000000000 };
    const playlist = (total) => '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n' + Array.from({ length: Math.round(total / 6) }, () => '#EXTINF:6.000000,\nseg.m4s\n').join('');
    const before = { duration: 1980, seekable: true, hlsUrl: 'https://media.test/v/7074/dvr.m3u8', recorded: 443.58, vodFile: null, earlier: [], activeAt: 2.4, playingPart: null, serverNow: null, serverNowAt: 0 };
    const part2 = { id: 7075, duration: 605, hls: 'https://media.test/v/7075/dvr.m3u8' };
    const history = { now_sec: 4730.7, parts: [{ part: 2, vod_id: 7075, at: 4125.3, end: null, recording: true }] };
    const poll = async (answer) => {
        set(before);
        ctx.api = async (p) => {
            if (p === '/vods/stream/3413/live') return { vod: { id: part2.id, file_path: 'vod-live-7075.mp4', is_recording: true } };
            if (p === '/vods/' + part2.id + '/live-info') return { duration: part2.duration, seekable: true, dvr_hls: part2.hls };
            if (p === '/streams/3413/history') return history;
            throw new Error('unexpected ' + p);
        };
        ctx.fetch = async (url) => answer(url);
        await vm.runInContext('pollDVR(3413)', ctx);
        return vm.runInContext('({ hlsUrl: dvrState.hlsUrl, recorded: dvrState.recorded, activeAt: dvrState.activeAt, serverNow: dvrState.serverNow, active: dvrState.active })', ctx);
    };

    const missing = await poll(async () => ({ ok: false, status: 404 }));   // the new part's playlist is not there yet
    assert.strictEqual(missing.hlsUrl, 'https://media.test/v/7075/dvr.m3u8');
    assert.strictEqual(missing.recorded, null, 'the old part\'s 443.58 s is not the new part\'s');
    assert.strictEqual(missing.activeAt, 4125.3, 'the recording part starts where the history says');
    assert.strictEqual(missing.serverNow, 4730.7, 'the live edge is the server\'s clock');
    assert.strictEqual(missing.active, true);

    const fresh = await poll(async () => ({ ok: true, text: async () => playlist(12) }));
    assert.strictEqual(fresh.recorded, 12, 'the new part is measured by its own playlist');

    const stale = await poll(async () => {
        vm.runInContext('dvrState.hlsUrl = "https://media.test/v/7076/dvr.m3u8";', ctx);   // another roll while the answer was on its way
        return { ok: true, text: async () => playlist(600) };
    });
    assert.strictEqual(stale.recorded, null, 'an answer for a part that is no longer the current one is not stored');

    // An unchanged poll while rewound: the history answers the same, the parts are new objects, and the paused frame's
    // clock stays where it was (stream 2795: part 1 from 28 s, 20 s in → 48 s; by object identity it jumped to the
    // recording part's start, 130 s).
    set({ duration: 900, seekable: true, hlsUrl: 'https://media.test/v/6026/dvr.m3u8', recorded: 900, vodFile: null, earlier: [], activeAt: null, playingPart: null, serverNow: null, serverNowAt: 0 });
    ctx.api = async (p) => {
        if (p === '/vods/stream/2795/live') return { vod: { id: 6026, file_path: 'vod-live-6026.mp4', is_recording: true } };
        if (p === '/vods/6026/live-info') return { duration: 900, seekable: true, dvr_hls: 'https://media.test/v/6026/dvr.m3u8' };
        if (p === '/streams/2795/history') return { now_sec: 1609, parts: [
            { part: 1, vod_id: 6025, at: 28, end: 706, recording: false, src: 'https://media.test/o/med_1/master.m3u8', hls: true },
            { part: 2, vod_id: 6026, at: 709, end: null, recording: true, src: null, hls: false }] };
        throw new Error('unexpected ' + p);
    };
    ctx.fetch = async () => ({ ok: true, text: async () => playlist(900) });
    await vm.runInContext('pollDVR(2795)', ctx);
    const first = vm.runInContext('dvrState.earlier[0]', ctx);
    vm.runInContext('dvrState.isLive = false; dvrState.playingPart = dvrState.earlier[0];', ctx);
    video.currentTime = 20;
    const clockBefore = vm.runInContext('_dvrBarTime(video)', ctx);
    assert.strictEqual(clockBefore, 20, 'part 1 from 28 s, 20 s in: 48 s into the stream');
    await vm.runInContext('pollDVR(2795)', ctx);
    assert.notStrictEqual(vm.runInContext('dvrState.earlier[0]', ctx), first, 'the poll rebuilt the parts');
    assert.strictEqual(vm.runInContext('dvrState.playingPart', ctx), first, 'and the player still holds the older object');
    assert.strictEqual(vm.runInContext('_dvrBarTime(video)', ctx), clockBefore, 'the clock of the paused frame has not moved');
    vm.runInContext('_dvrNudge(video, 5)', ctx);
    assert.strictEqual(video.currentTime, 25, 'five seconds on moves within the part, with no new source');
    assert.strictEqual(calls.length, 0);
    // The recording part has nothing verified to play (its playlist has not been read): a click in it lets the part
    // playing play on, though the poll rebuilt it.
    vm.runInContext('dvrState.recorded = null;', ctx);
    vm.runInContext('_dvrSeekBar(1000)', ctx);   // stream 1,028 s: in the recording part
    assert.strictEqual(calls.length, 0, 'the part playing is not started again');

    // The reported part 1 with end: null and src: null (the dot's review, stream 3413): it stays on the bar with nothing
    // to play. No URL is made up for it, and the next part's start is not taken for its end. With a URL for this viewer,
    // its end is the length of its own finished recording — and only that.
    const rolled = async (part1, info, keep = false) => {
        if (!keep) set({ duration: 605, seekable: true, hlsUrl: 'https://media.test/v/7075/dvr.m3u8', recorded: 600, vodFile: null, earlier: [], activeAt: 4125.3, playingPart: null, serverNow: null, serverNowAt: 0 });
        let asked = 0;
        ctx.api = async (p) => {
            if (p === '/vods/stream/3413/live') return { vod: { id: 7075, file_path: 'vod-live-7075.mp4', is_recording: true } };
            if (p === '/vods/7075/live-info') return { duration: 605, seekable: true, dvr_hls: 'https://media.test/v/7075/dvr.m3u8' };
            if (p === '/streams/3413/history') return { now_sec: 4730.7, parts: [Object.assign({ part: 1, at: 2.4, end: null, recording: false }, part1), { part: 2, vod_id: 7075, at: 4125.3, end: null, recording: true }] };
            if (p === '/vods/7074/live-info') { asked++; if (info instanceof Error) throw info; return info; }
            throw new Error('unexpected ' + p);
        };
        ctx.fetch = async () => ({ ok: true, text: async () => playlist(600) });
        await vm.runInContext('pollDVR(3413)', ctx);
        return { earlier: JSON.parse(vm.runInContext('JSON.stringify(dvrState.earlier)', ctx)), asked, span: { ...vm.runInContext('_dvrSpan()', ctx) } };
    };
    const seen1 = { vod_id: 7074, src: 'https://media.test/v/7074/master.m3u8', hls: true };
    const none = await rolled({ vod_id: null, src: null, hls: false }, null);
    assert.deepStrictEqual(none.earlier, [{ vodId: null, at: 2.4, end: null, src: null, hls: false, playable: false }]);
    assert.strictEqual(none.asked, 0, 'with no VOD to ask about, nothing is asked');
    assert.deepStrictEqual(none.span, { start: 2.4, total: 4730.7 - 2.4 }, 'the bar still begins where part 1 did');
    // A VOD id but no URL for this viewer (the history gives a URL only when the VOD has one): nothing is asked about
    // it, and no URL is made up for it.
    const noUrl = await rolled({ vod_id: 7074, src: null, hls: false }, { duration: 4108, isRecording: false, seekable: true, dvr_hls: null });
    assert.deepStrictEqual(noUrl.earlier, [{ vodId: 7074, at: 2.4, end: null, src: null, hls: false, playable: false }]);
    assert.strictEqual(noUrl.asked, 0, 'with no URL for this viewer, nothing is asked');
    assert.deepStrictEqual(noUrl.span, { start: 2.4, total: 4730.7 - 2.4 }, 'it stays on the bar');
    // A part this viewer may not see, though the history knows its end: its end is not an offer to play it.
    const hidden = await rolled({ vod_id: null, src: null, hls: false, end: 4110.4 }, null);
    assert.deepStrictEqual(hidden.earlier, [{ vodId: null, at: 2.4, end: 4110.4, src: null, hls: false, playable: false }]);
    assert.strictEqual(hidden.asked, 0);
    assert.deepStrictEqual(hidden.span, { start: 2.4, total: 4730.7 - 2.4 }, 'it stays on the bar');

    const seen = await rolled(seen1, { duration: 4108, isRecording: false, seekable: true, dvr_hls: null });
    assert.deepStrictEqual(seen.earlier, [{ vodId: 7074, at: 2.4, end: 4110.4, src: 'https://media.test/v/7074/master.m3u8', hls: true, playable: true }], 'its end is the length of its own finished recording');
    const once = await rolled(seen1, { duration: 4108, isRecording: false, seekable: true, dvr_hls: null }, true);
    assert.strictEqual(once.asked, 0, 'a verified end is not asked for again');
    assert.deepStrictEqual(once.earlier, seen.earlier);

    for (const [why, info] of [
        ['a recording still being written', { duration: 4108, isRecording: true }],
        ['no length', { duration: 0, isRecording: false }],
        ['a length that runs into the next part', { duration: 4200, isRecording: false }],
        ['a recording this viewer may not see', new Error('404')],
    ]) {
        const r = await rolled(seen1, info);
        assert.strictEqual(r.earlier[0].end, null, why + ': no end is guessed');
        assert.strictEqual(r.earlier[0].playable, false, why + ': nothing to play it with');
        assert.strictEqual(r.earlier[0].src, 'https://media.test/v/7074/master.m3u8', why + ': the URL is still the one the history gave');
        assert.strictEqual(r.span.start, 2.4, why + ': it stays on the bar');
    }

    // D25: the reconnect completes during replay. The next live receiver is saved for Go live,
    // and cannot replace the replay source or reset its cursor while it is on screen.
    set({ active: true, isLive: false, duration: 300, seekable: true, earlier: [], activeAt: 0 });
    vm.runInContext(['_attachSfuLiveStream', 'jumpToLive'].map(extract).join('\n'), ctx);
    ctx.playerType = 'webrtc';
    ctx._destroyDvrHls = () => {};
    ctx.console = { log() {} };
    const freshLive = { id: 'new receiver' };
    const previousLive = { id: 'closed receiver' };
    ctx.dvrState.savedSrcObject = previousLive;
    const replay = 'https://media.test/v/7074/replay.mp4';
    Object.assign(video, {
        srcObject: null, src: replay, style: {}, currentTime: 123,
        removeAttribute(name) { delete this[name]; }, play: async () => {},
    });
    live = 400;
    ctx.updateDVRUI();
    const replayBar = els['dvr-progress-fill'].style.width;
    ctx._attachSfuLiveStream(video, freshLive);
    ctx.updateDVRUI();
    assert.equal(video.src, replay);
    assert.equal(video.srcObject, null);
    assert.equal(video.currentTime, 123);
    assert.equal(els['dvr-progress-fill'].style.width, replayBar);
    assert.equal(els['dvr-time-display'].hidden, false);
    assert.equal(ctx.dvrState.isLive, false);
    ctx.jumpToLive();
    assert.equal(video.src, undefined);
    assert.strictEqual(video.srcObject, freshLive);
    assert.equal(els['dvr-progress-fill'].style.width, '100%');
    assert.equal(els['dvr-time-display'].hidden, true);

    // A genuine reset (review of #1623): the display edge's tracker lives on dvrState, and a new DVR session (another
    // stream, within a minute of the last one's edge) must start from its own clock. Before destroyDVR cleared it, the
    // old stream's edge was carried over and slewed in 1 s a poll: the bar stood ~39 s short of stream B's live edge for
    // minutes, so its right end said "Live edge" while a click there landed 39 s behind.
    vm.runInContext(extract('destroyDVR'), ctx);
    els['dvr-time-display'].style = {};
    set({ active: true, isLive: false, streamId: 'A', epoch: 3, duration: 600, seekable: true, hlsUrl: 'https://media.test/v/8001/dvr.m3u8', vodFile: null, earlier: [], activeAt: 0, playingPart: null, recorded: 300, serverNow: 600, serverNowAt: Date.now() });
    near(vm.runInContext('_dvrSpan().total', ctx), 600, 0.5);
    vm.runInContext('destroyDVR(); Object.assign(dvrState, { epoch: dvrState.epoch + 1, streamId: "B", active: true, isLive: false, seekable: true, hlsUrl: "https://media.test/v/8002/dvr.m3u8", activeAt: 0, recorded: 300, serverNow: 640, serverNowAt: Date.now() });', ctx);
    near(vm.runInContext('_dvrSpan().total', ctx), 640, 0.5);
    video.currentTime = 160;
    ctx.updateDVRUI();
    near(parseFloat(els['dvr-progress-fill'].style.width), 25, 0.1);

    console.log('player dvr parts: ok');
})().catch((e) => { console.error(e); process.exit(1); });
