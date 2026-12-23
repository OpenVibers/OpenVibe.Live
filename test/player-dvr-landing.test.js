'use strict';
/**
 * Where a live rewind seek really lands (plan card 48, MEDIA-04): the bar moving proves nothing until the video shows a
 * frame there. public/js/stream-player.js arms public/js/dvr-landing.js just before it sends the video somewhere
 * (switchToDVR, a nudge within a part), which measures with OpenVibeTimeline.measureLanding (Shared) against the moment
 * the video was sent to, on the wall clock (the verified stream start + stream time), and the ranges that can be played.
 *
 * The real seek path (_dvrSeekBar → _dvrGo → switchToDVR → the part's player) is mounted on three inert fixtures, the
 * stream starting at 18:00:00 UTC:
 *   - a recording that is a plain file, keeping up with live;
 *   - a live recording whose playlist runs 90 s behind live;
 *   - two parts with the broadcaster's reconnect between them (stream 2795's shape).
 * Seeks at 25, 50, 75 and 95% of the bar and near live: the first shown frame is measured once, on the wall clock, as
 * ok / off (outside 500 ms) / gap (in the reconnect). Near live with the recording keeping up goes live: nothing to
 * measure. A newer seek replaces one still waiting; going live cancels it. Off unless localStorage ov_dvr_landing=1 (the
 * file is not even loaded), and nothing breaks while the pinned Shared has no measureLanding yet.
 *
 *   node test/player-dvr-landing.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'public', 'js', 'stream-player.js'), 'utf8');
const T = require('../public/js/dvr-time.js');
const L = require('../public/js/dvr-landing.js');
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

// Shared's measureLanding (OpenVibe.Shared #996) when the pinned release has it; until then a stand-in with its
// contract: armed before the seek, the first frame shown once the seek is done, base + mediaTime on the wall clock.
let measureLanding = require('openvibe-shared/ov-timeline').measureLanding;
if (typeof measureLanding !== 'function') {
    measureLanding = (video, { target, base = 0, seg = null, toleranceMs = 500, timeoutMs = 8000, onResult } = {}) => {
        let done = false, started = false;
        const onSeeking = () => { started = true; };
        const stop = () => { done = true; clearTimeout(timer); video.removeEventListener('seeking', onSeeking); };
        const timer = setTimeout(() => { if (!done) { stop(); onResult({ target, landed: null, errorMs: null, within: false, status: 'none', how: null, gap: null }); } }, timeoutMs);
        video.addEventListener('seeking', onSeeking);
        const onFrame = (_t, meta) => {
            if (done) return;
            if (!started || video.seeking) { video.requestVideoFrameCallback(onFrame); return; }
            stop();
            const landed = base + meta.mediaTime * 1000;
            const errorMs = Math.round(landed - target);
            const inRange = !seg || seg.ranges.some((r) => landed >= r.from && landed <= r.to);
            const gap = (seg && seg.gaps.find((g) => landed >= g.from && landed < g.to)) || null;
            onResult({ target, landed, errorMs, within: Math.abs(errorMs) <= toleranceMs, status: !inRange ? 'gap' : Math.abs(errorMs) <= toleranceMs ? 'ok' : 'off', how: 'frame', tookMs: 0, gap });
        };
        video.requestVideoFrameCallback(onFrame);
        return () => stop();
    };
}

// An inert video element: setting currentTime starts a seek; show(mediaTime) is the decoder presenting a frame.
function makeVideo() {
    const ls = {};
    let t = 0, frames = [];
    return {
        seeking: false, style: {}, srcObject: null,
        addEventListener(type, fn) { (ls[type] = ls[type] || new Set()).add(fn); },
        removeEventListener(type, fn) { if (ls[type]) ls[type].delete(fn); },
        requestVideoFrameCallback(cb) { frames.push(cb); return frames.length; },
        cancelVideoFrameCallback() {},
        play() { return Promise.resolve(); },
        get currentTime() { return t; },
        set currentTime(v) { t = v; this.seeking = true; [...(ls.seeking || [])].forEach((f) => f()); },
        show(mediaTime) {
            if (this.seeking) { this.seeking = false; [...(ls.seeked || [])].forEach((f) => f()); }
            const cbs = frames; frames = [];
            cbs.forEach((cb) => cb(performance.now(), { mediaTime }));
        },
    };
}

const video = makeVideo();
const logs = [];
const played = [];
let live = 0, ensured = 0;
const els = { 'video-element': video, 'dvr-progress-bar': { dataset: {} }, 'dvr-live-btn': { classList: { add() {} }, innerHTML: '' } };
const ctx = {
    Math, Number, Date, JSON, Object, Array, setTimeout, clearTimeout,
    document: { getElementById: (id) => els[id] || null },
    console: { log() {}, warn() {}, info: (s) => logs.push(s) },
    OVDvrTime: T,
    OpenVibeTimeline: { measureLanding },
    playerType: 'webrtc', player: null,
    getLiveStreamElapsedSeconds: () => live,
    updateDVRUI() {},
    _ensureOvTimeline: () => { ensured++; },
    // The part's player: hls.js's startPosition, or currentTime once the file's metadata is in. Either seeks the video.
    _playDvrHls: (v, at, from) => { played.push(['hls', from || 'rec', at]); v.currentTime = at; },
    _playDvrFile: (v, at, from) => { played.push(['file', from || 'rec', at]); v.currentTime = at; },
    jumpToLive: () => { played.push(['live']); vm.runInContext('_dvrCancelLanding()', ctx); },
};
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(['_dvrRecorded', '_dvrLiveEdge', '_dvrModel', '_dvrSpan', '_dvrRecordingReady', '_dvrGo', '_dvrSeekBar', '_dvrNudge',
    '_dvrCancelLanding', '_dvrArmLanding', 'switchToDVR'].map(extract).join('\n'), ctx);

const T0 = Date.UTC(2026, 11, 22, 18, 0, 0);
const set = (state) => vm.runInContext('var dvrState = ' + JSON.stringify({
    partEnds: {}, epoch: 1, isLive: true, playingPart: null, landing: null, streamStartTime: T0, ...state,
}) + ';', ctx);
const state = () => vm.runInContext('dvrState', ctx);
const iso = (ms) => new Date(ms).toISOString();

/** Seek to a fraction of the bar; the video shows its first frame `offBy` seconds from where it was sent. */
function seekAt(fraction, offBy = 0) {
    const before = played.length;
    vm.runInContext(`_dvrSeekBar(${fraction} * _dvrSpan().total)`, ctx);
    const step = played[played.length - 1];
    assert.strictEqual(played.length, before + 1, 'one seek');
    if (step[0] !== 'live') video.show(video.currentTime + offBy);
    return { step, landing: state().landing };
}

// ── Off by default: the measuring file loads only with the switch on; without it nothing is armed or kept. ──
const init = extract('initDVR');
assert.ok(init.includes("if (localStorage.getItem('ov_dvr_landing') === '1') loadExternalScriptOnce('/js/dvr-landing.js')"), 'loaded only with ov_dvr_landing=1');
live = 1609;
const part1 = { vodId: 6025, at: 28, end: 706, src: 'https://media.test/o/med_1/master.m3u8', hls: true };
set({ seekable: true, vodId: 6026, hlsUrl: 'https://media.test/v/6026/dvr.m3u8', earlier: [part1], activeAt: 709, recorded: 900, duration: 900 });
seekAt(0.5);
assert.strictEqual(state().landing, null, 'off unless the browser has ov_dvr_landing=1');
vm.runInContext(fs.readFileSync(path.join(root, 'public', 'js', 'dvr-landing.js'), 'utf8'), ctx);
const pending = () => vm.runInContext('OVDvrLanding.pending()', ctx);

// ── Two parts, the reconnect between them (706 s → 709 s), the recording keeping up with live. ──
// The bar runs from 28 s to 1609 s (1581 s).
const total = 1609 - 28;
for (const [f, part, local] of [[0.25, 6025, 0.25 * total], [0.5, 'rec', 28 + 0.5 * total - 709], [0.75, 'rec', 28 + 0.75 * total - 709], [0.95, 'rec', 28 + 0.95 * total - 709]]) {
    set({ seekable: true, vodId: 6026, hlsUrl: 'https://media.test/v/6026/dvr.m3u8', earlier: [part1], activeAt: 709, recorded: 900, duration: 900 });
    const { step, landing } = seekAt(f);
    assert.strictEqual(step[1], part === 'rec' ? 'rec' : part1.src, f + ': played from the part that holds it');
    assert.ok(Math.abs(step[2] - local) < 1e-6, f + ': sent to ' + local);
    const streamSec = 28 + f * total;
    assert.ok(landing, f + ': measured');
    assert.strictEqual(landing.status, 'ok', f + ': ' + JSON.stringify(landing));
    assert.strictEqual(landing.how, 'frame');
    assert.strictEqual(landing.errorMs, 0);
    assert.strictEqual(landing.vodId, part === 'rec' ? 6026 : 6025);
    assert.strictEqual(landing.clock, 'wall');
    assert.ok(Math.abs(landing.landed - (T0 + streamSec * 1000)) <= 1, f + ': on the wall clock, ' + iso(landing.landed));
    assert.strictEqual(els['dvr-progress-bar'].dataset.landing, 'ok');
}
assert.strictEqual(iso(state().landing.landed).slice(11, 19), '18:25:29', '95% of the bar: 28 + 1501.95 s after 18:00:00 (25:29.95)');

// Near live: the recording keeps up, so the seek goes live. Live is not a seek: nothing is measured.
const kept = state().landing;
assert.deepStrictEqual(seekAt(1).step, ['live']);
assert.strictEqual(state().landing, kept, 'the last measurement stands');
assert.strictEqual(pending(), false);

// The frame comes 2 s early: off, by -2000 ms.
set({ seekable: true, vodId: 6026, hlsUrl: 'https://media.test/v/6026/dvr.m3u8', earlier: [part1], activeAt: 709, recorded: 900, duration: 900 });
let r = seekAt(0.75, -2).landing;
assert.strictEqual(r.status, 'off');
assert.strictEqual(r.errorMs, -2000);
assert.strictEqual(els['dvr-progress-bar'].dataset.landing, 'off');

// A seek aimed into the reconnect plays part 1 just before its end; a frame shown past that end is in the gap.
set({ seekable: true, vodId: 6026, hlsUrl: 'https://media.test/v/6026/dvr.m3u8', earlier: [part1], activeAt: 709, recorded: 900, duration: 900 });
r = seekAt((707.9 - 28) / total, 2).landing;   // sent to 677.5 s of part 1 (stream 705.5 s); the frame at 707.5 s
assert.strictEqual(r.status, 'gap');
assert.deepStrictEqual({ ...r.gap }, { from: T0 + 706000, to: T0 + 709000, reason: 'restart' });
assert.strictEqual(els['dvr-progress-bar'].dataset.landing, 'gap');

// A nudge within the part playing moves the video and is measured too.
vm.runInContext('_dvrNudge(video, 5)', Object.assign(ctx, { video }));
video.show(video.currentTime);
assert.strictEqual(state().landing.status, 'ok');
assert.ok(Math.abs(state().landing.landed - (T0 + (28 + 677.5 + 5) * 1000)) <= 1);

// A newer seek replaces one still waiting for its frame: only the newer one is reported.
set({ seekable: true, vodId: 6026, hlsUrl: 'https://media.test/v/6026/dvr.m3u8', earlier: [part1], activeAt: 709, recorded: 900, duration: 900 });
vm.runInContext('_dvrSeekBar(0.25 * _dvrSpan().total)', ctx);
vm.runInContext('_dvrSeekBar(0.5 * _dvrSpan().total)', ctx);
video.show(video.currentTime);
assert.ok(Math.abs(state().landing.target - (T0 + (28 + 0.5 * total) * 1000)) <= 1, 'the newer seek is the one measured');
const reports = logs.length;
video.show(video.currentTime);
assert.strictEqual(logs.length, reports, 'reported once');

// Going live cancels a measurement still waiting.
vm.runInContext('_dvrSeekBar(0.25 * _dvrSpan().total)', ctx);
assert.ok(pending());
vm.runInContext('jumpToLive()', ctx);
assert.strictEqual(pending(), false);
const before = state().landing;
video.show(video.currentTime);
assert.strictEqual(state().landing, before, 'a cancelled measurement reports nothing');

// ── A live recording whose playlist runs 90 s behind live (stream started at 2.4 s; 1900 s recorded; live 1992.4 s). ──
live = 1992.4;
const rec = { seekable: true, vodId: 7074, hlsUrl: 'https://media.test/v/7074/dvr.m3u8', earlier: [], activeAt: 2.4, recorded: 1900, duration: 1990 };
for (const f of [0.25, 0.5, 0.75, 0.95]) {
    set(rec);
    const { step, landing } = seekAt(f);
    assert.strictEqual(step[1], 'rec');
    assert.strictEqual(landing.status, 'ok', f + ': ' + JSON.stringify(landing));
    assert.ok(Math.abs(landing.landed - (T0 + (2.4 + f * 1990) * 1000)) <= 1, f + ': ' + iso(landing.landed));
}
// Near live: the recording does not have it, so the newest playable moment (1900 - 0.5 s): measured there, not at live.
set(rec);
r = seekAt(0.999).landing;
assert.strictEqual(r.status, 'ok');
assert.ok(Math.abs(r.target - (T0 + (2.4 + 1899.5) * 1000)) <= 1, 'measured against where it was sent: ' + iso(r.target));

// ── A recording that is a plain file, keeping up; and no verified stream start: stream time. ──
live = 602;
const file = { seekable: true, vodId: 9001, hlsUrl: null, vodFile: 'https://media.test/v/9001.mp4', earlier: [], activeAt: 0, duration: 600, streamStartTime: 0 };
for (const f of [0.25, 0.5, 0.75, 0.95]) {
    set(file);
    const { step, landing } = seekAt(f);
    assert.strictEqual(step[0], 'file');
    assert.strictEqual(landing.status, 'ok');
    assert.strictEqual(landing.clock, 'stream');
    assert.ok(Math.abs(landing.landed - f * 602 * 1000) <= 1, f + ': stream ms ' + landing.landed);
}
set(file);
assert.deepStrictEqual(seekAt(0.999).step, ['live'], 'near live goes live');

// ── The pinned Shared has no measureLanding yet: the seek plays as before, and ov-timeline is asked for. ──
ctx.OpenVibeTimeline = {};
set(rec);
live = 1992.4;
assert.deepStrictEqual(seekAt(0.5).step.slice(0, 2), ['hls', 'rec']);
assert.strictEqual(state().landing, null);
assert.ok(ensured >= 1, 'ov-timeline is loaded for the next seek');
ctx.OpenVibeTimeline = { measureLanding };

// ── The ranges themselves: a part with nothing to play is an unavailable gap, not a reconnect. ──
const m = T.model({ parts: [{ at: 0, end: 100 }, { at: 100, end: null }, { at: 300, end: 400 }], recordingStart: 410, recorded: 50, liveEdge: 470 });
const plan = L.plan(m, null, 20, 1000);
assert.deepStrictEqual(plan.seg.ranges, [{ from: 1000, to: 101000 }, { from: 301000, to: 401000 }, { from: 411000, to: 461000 }]);
assert.deepStrictEqual(plan.seg.gaps, [{ from: 101000, to: 301000, reason: 'unavailable' }, { from: 401000, to: 411000, reason: 'restart' }]);
assert.strictEqual(plan.base, 411000);
assert.strictEqual(plan.target, 431000);
assert.strictEqual(L.plan(m, null, 'x', 0), null);
assert.strictEqual(L.plan(m, null, null, 0), null);
// An earlier part: its media time 0 is where it starts.
assert.strictEqual(L.plan(m, m.parts[1].ref, 10, 0).base, 300000);

console.log('player-dvr-landing: ok');
