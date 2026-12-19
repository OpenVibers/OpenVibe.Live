'use strict';
// "While you were away" return recap (plan-dvr §5): missed verified DVR highlights become a bounded ≤30 s recap
// from the recording timeline, then the player lands back at live. Unit tests cover the missed-marker selection,
// the wall-clock storage key and the bounded playback sequence; static checks pin the feature wiring.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const src = read('public/js/dvr-recap.js');

const start = 1_000_000;
const rows = [40, 120, 150, 200, 250, 280, 290].map((streamSec) => ({ id: 'm' + streamSec, streamSec, label: 'marker ' + streamSec }));
let nowMs = start + 300 * 1000;
const storage = new Map();
let goCalls = [];
let liveJumps = 0;
let timers = [];
const ctx = {
    Number, Math, String, Array, Object, console,
    currentUsername: 'alex',
    dvrState: { active: true, markers: rows, streamStartTime: start },
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => { storage.set(k, String(v)); } },
    _dvrLiveEdge: () => (nowMs - start) / 1000,
    _dvrModel: () => ({ resolve: (sec) => ({ streamSec: sec, toLive: false, pending: false }) }),
    _dvrMarkerRows: () => rows.slice(),
    _dvrGo: (m, r) => { goCalls.push(r.streamSec); },
    jumpToLive: () => { liveJumps++; },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
};
vm.createContext(ctx);
vm.runInContext(src, ctx);
vm.runInContext('this.api = { _dvrRecapCollect, _dvrRecapSeconds, _dvrRecapPlay, _dvrRecapSkip, _dvrRecapLoadLast, _dvrRecapSaveLast, dvrRecapState, DVR_RECAP_LIMIT, DVR_RECAP_STEP_MS, DVR_RECAP_MIN_AWAY_MS };', ctx);
const api = ctx.api;

assert.strictEqual(api.DVR_RECAP_LIMIT, 5);
assert.strictEqual(api.DVR_RECAP_STEP_MS, 6000);
assert.strictEqual(api.DVR_RECAP_MIN_AWAY_MS, 30000);

// Missed markers are those after the saved stream wall-clock moment, up to now; max five, oldest first.
const lastSeen = start + 130 * 1000;
const missed = api._dvrRecapCollect(lastSeen, nowMs);
assert.deepStrictEqual(Array.from(missed, (r) => r.streamSec), [150, 200, 250, 280, 290], 'only highlights since the last visit, newest five for the reel');
assert.strictEqual(api._dvrRecapCollect(start + 280 * 1000, nowMs).length, 0, 'a short away gap does not trigger a recap');
assert.strictEqual(api._dvrRecapCollect(nowMs, nowMs).length, 0, 'nothing missed, no recap');
assert.strictEqual(api._dvrRecapSeconds(missed), 30, 'five highlights cap the recap at 30 seconds');
assert.strictEqual(api._dvrRecapSeconds(missed.slice(0, 2)), 12, 'two highlights are a 12 second recap');

// Last-seen wall-clock moment is saved per channel on the verified stream clock.
assert.strictEqual(api._dvrRecapSaveLast(), true);
assert.strictEqual(api._dvrRecapLoadLast(), Math.round(nowMs));

// Playback walks the markers with a 6 s step, seeks through the verified model, and ends at live.
api.dvrRecapState.rows = missed.slice(0, 2);
assert.strictEqual(api._dvrRecapPlay(), true);
assert.deepStrictEqual(goCalls, [150]);
assert.strictEqual(timers[0].ms, 6000);
timers[0].fn();
assert.deepStrictEqual(goCalls, [150, 200]);
assert.strictEqual(timers[1].ms, 6000);
timers[1].fn();
assert.deepStrictEqual(goCalls, [150, 200]);
assert.strictEqual(liveJumps, 1, 'the recap returns to the live edge after the last marker');
assert.strictEqual(api.dvrRecapState.playing, false);
timers = [];
api.dvrRecapState.rows = missed.slice(0, 1);
api._dvrRecapPlay();
api._dvrRecapSkip();
assert.strictEqual(liveJumps, 2, 'Skip jumps live immediately');
assert.strictEqual(api.dvrRecapState.playing, false, 'Skip cancels the replay timer');

// Wiring: channel feature loads the module and its overlay CSS exists.
const features = JSON.parse(read('public/features.json')).features;
assert.ok(features.channel.js.includes('/js/dvr-recap.js'), 'channel loads the return recap module');
assert.ok(features.channel.deps.includes('player'), 'it runs after the player/dvr-marker modules');
const css = read('public/css/features/channel.css');
assert.ok(css.includes('.dvr-recap {') && css.includes('.dvr-recap[hidden] { display: none; }'), 'the recap overlay is styled and hidden when closed');
assert.ok(src.includes('ov-live:dvr-ready') && src.includes("addEventListener('visibilitychange'"), 'recap checks on DVR readiness and tab return');

console.log('dvr-recap: missed highlights, 30s bound, playback and feature wiring pass');
