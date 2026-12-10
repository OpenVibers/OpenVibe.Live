'use strict';
/**
 * The stall watchdog for the methods that play in the <video> element (HLS, the iPhone's own HLS, HTTP-FLV). 12-10, the
 * playback rig: HTTP-FLV back from a frozen page played its buffer out and stood still with no error, and these methods
 * had no watchdog at all. _attachMediaElementLife (run as written, on a fake video and clock) is checked for:
 *   - nothing before the picture has moved once (a slow first connection is the method's own start-up), unless the
 *     method asks to be judged from its start (a rebuilt connection);
 *   - in front, playing and live: 5 s without progress restarts the feed; still stuck, the next waits 10 s; progress
 *     resets the count;
 *   - just back in front (or the network just back): 2 s;
 *   - never while hidden, paused, paused by the viewer or in the recording (DVR);
 *   - the watch ends with the session.
 *
 *   node test/media-still-watch.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');
const start = src.indexOf('function _attachMediaElementLife(');
const fnSrc = src.slice(start, src.indexOf('\n}\n', start) + 2);
assert.ok(fnSrc.includes('_ovStillWatch'), 'found the watchdog');
assert.match(src, /if \(player\._ovStillWatch\) \{ clearInterval\(player\._ovStillWatch\); player\._ovStillWatch = 0; \}/, 'destroyPlayer stops it');
// HTTP-FLV back in front: the buffer must grow within 1.5 s, or a new connection now (a frozen page's connection sends
// nothing; the rig, 12-10).
// JSMpeg back in front: a closed relay socket opens again now; an open one that brings no new frame within 1.5 s is
// replaced (the rig, 12-10: back from a frozen page it waited out its own 5 s reconnect).
assert.match(src, /if \(src\.socket && src\.socket\.readyState > 1\) \{ console\.log\('\[JSMPEG\] Relay closed while away — reconnecting now'\); fresh\(\); return; \}/, 'JSMpeg reconnects a closed relay on return');
assert.match(src, /console\.warn\('\[JSMPEG\] No new frame since the return — a new relay connection'\);\s*fresh\(\);/, 'and replaces a silent one');
assert.match(src, /if \(end\(\) > before \+ 0\.3\) return;\s*console\.warn\('\[FLV\] Nothing arrived since the return — a new connection'\);\s*restartFlv\(\);/, 'FLV checks that media arrives after a return');

function rig(extraOver = {}) {
    const r = { now: 1e6, ticks: null, restarts: 0, life: null, hidden: false, wantsPaused: false, live: true };
    r.video = { currentTime: 0, paused: false, muted: false, volume: 1, ended: false, seekable: { length: 0 }, play: () => Promise.resolve() };
    const ctx = {
        console: { log() {}, warn() {} },
        Date: { now: () => r.now },
        Math, Number,
        setInterval: (fn) => { r.ticks = fn; return 7; },
        clearInterval: () => { r.ticks = null; },
        document: { get visibilityState() { return r.hidden ? 'hidden' : 'visible'; } },
        window: { OVPlaybackLife: { attach: (l) => { r.life = l; }, catchUp: () => false } },
        viewerWantsPaused: () => r.wantsPaused,
        setViewerPausedIntent: () => {},
        showUnmuteOverlay: () => {},
        dvrState: { get isLive() { return r.live; } },
    };
    vm.createContext(ctx);
    vm.runInContext(`var player = { id: 1 };\n${fnSrc}\nthis.attach = _attachMediaElementLife; this.end = () => { player = { id: 2 }; }; this.owner = () => player;`, ctx);
    ctx.attach('flv', r.video, Object.assign({ restart: () => { r.restarts++; } }, extraOver));
    r.ctx = ctx;
    // one second: the picture moves by `adv` seconds
    r.sec = (adv = 0, n = 1) => { for (let i = 0; i < n; i++) { r.now += 1000; r.video.currentTime += adv; if (r.ticks) r.ticks(); } };
    return r;
}

// nothing before the picture has moved once
{
    const r = rig();
    r.sec(0, 30);
    assert.strictEqual(r.restarts, 0, 'a first connection that has not played yet is left to its start-up');
}
// a rebuilt connection is judged from its start
{
    const r = rig({ judgeFromStart: true });
    r.sec(0, 7);
    assert.strictEqual(r.restarts, 1, 'judged from the start');
}
// 5 s, then 10 s; progress resets
{
    const r = rig();
    r.sec(1, 3);
    r.sec(0, 5);
    assert.strictEqual(r.restarts, 0, 'not before 5 s of standing still');
    r.sec(0, 2);
    assert.strictEqual(r.restarts, 1, 'restarted after 5 s');
    r.sec(0, 9);
    assert.strictEqual(r.restarts, 1, 'the second waits longer');
    r.sec(0, 3);
    assert.strictEqual(r.restarts, 2, 'then 10 s');
    r.sec(1, 3);
    r.sec(0, 7);
    assert.strictEqual(r.restarts, 3, 'moving again resets it to 5 s');
}
// just back in front: 2 s
{
    const r = rig();
    r.sec(1, 3);
    r.life.onShow(30000);
    r.sec(0, 4);
    assert.strictEqual(r.restarts, 1, 'back in front, a stall is a dead connection: 2 s');
}
// never hidden, paused, paused by the viewer, or in the recording
{
    const r = rig();
    r.sec(1, 3);
    r.hidden = true; r.sec(0, 20); r.hidden = false;
    r.video.paused = true; r.sec(0, 20); r.video.paused = false;
    r.wantsPaused = true; r.sec(0, 20); r.wantsPaused = false;
    r.live = false; r.sec(0, 20); r.live = true;
    assert.strictEqual(r.restarts, 0, 'none of those is a stall');
}
// the watch ends with the session
{
    const r = rig();
    r.sec(1, 3);
    r.ctx.end();
    r.sec(0, 1);
    assert.strictEqual(r.ticks, null, 'stopped when another session took over');
    assert.strictEqual(r.restarts, 0);
}
console.log('media-still-watch: a picture that stands still is started again, at the right times only: passed');
