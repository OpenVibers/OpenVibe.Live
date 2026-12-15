'use strict';
/**
 * One log line per channel visit with a player (12-15: real phones' p75 was 15.4 s to the first live picture, and the
 * RUM reservoirs keep each step apart, so a slow visit's own chain of steps was never seen): its steps together, at
 * most 30 lines a minute, no address and no channel.
 */
const assert = require('assert');
const { createRum } = require('../server/web/rum');

let t = Date.UTC(2026, 11, 15, 10, 0, 0);
const rum = createRum({ now: () => t });
const lines = [];
const log = console.log;
console.log = (...a) => { const s = a.join(' '); if (s.startsWith('[RUM]')) lines.push(s); else log(...a); };
try {
    rum.record({ path: '/@alex', w: 390, ttfb: 840, lcp: 6200, tplayer: 7300, rtc_ws: 7900, rtc_ready: 8200, rtc_ice: 9400, rtc_track: 9300, ttff: 15400, ttff_webrtc: 15400 });
    assert.strictEqual(lines.length, 1, 'a channel visit with a player: one line');
    assert.ok(/^\[RUM\] channel phone via=webrtc ttff=15400 tplayer=7300 rtc_ws=7900 rtc_ready=8200 rtc_ice=9400 rtc_track=9300 ttfb=840 lcp=6200$/.test(lines[0]), lines[0]);
    assert.ok(!/alex|\d+\.\d+\.\d+\.\d+/.test(lines[0]), 'no channel and no address');
    rum.record({ path: '/', w: 390, ttfb: 300, lcp: 2000 });
    rum.record({ path: '/@alex', w: 1280, ttfb: 300, lcp: 2000 });
    assert.strictEqual(lines.length, 1, 'no line for the home, nor for a channel visit without a player');
    for (let i = 0; i < 40; i++) rum.record({ path: '/@x', w: 1280, tplayer: 2000 + i });
    assert.strictEqual(lines.length, 30, 'at most 30 a minute');
    t += 60000;
    rum.record({ path: '/@x', w: 800, tplayer: 2500 });
    assert.strictEqual(lines.length, 31, 'the next minute logs again');
    assert.ok(/^\[RUM\] channel tablet via=- tplayer=2500$/.test(lines[30]), lines[30]);
} finally { console.log = log; }
console.log('rum-viewer-steps: one line per channel visit with a player, its steps together, at most 30 a minute');
