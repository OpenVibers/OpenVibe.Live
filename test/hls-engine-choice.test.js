'use strict';
/**
 * Which HLS player a live channel uses, and the browser's own player's recovery (12-10: Chrome answers "maybe" for HLS
 * now, so every Chrome viewer got the native player, and on the playback rig a 20 s network drop left it in error 4
 * for good). Checked here:
 *   - stream-player.js takes the native player only without MediaSource (an iPhone); the server's hls.js preload hint
 *     follows the same rule;
 *   - _startNativeHls (run as written, on a fake video): an error reloads the playlist after 2 s, then 4 s; playing
 *     resets the wait; nothing reloads while the page is hidden, and the return reloads at once; the network coming
 *     back reloads a dead source; destroy removes its listeners and timer.
 *
 *   node test/hls-engine-choice.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');
assert.match(src, /if \(typeof window\.MediaSource !== 'function' && video\.canPlayType\('application\/vnd\.apple\.mpegurl'\)\) \{\s*_startNativeHls\(hlsUrl, video\);/,
    'the native player only without MediaSource');
assert.strictEqual((src.match(/canPlayType\('application\/vnd\.apple\.mpegurl'\)/g) || []).length, 2, 'the live choice and the DVR fallback only');
assert.match(src, /if \(player\._nativeOff\) player\._nativeOff\(\);/, 'destroyPlayer takes the native player\'s listeners away');
const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'seo', 'pages.js'), 'utf8');
assert.match(pages, /if\(typeof window\.MediaSource!=='function'&&document\.createElement\('video'\)\.canPlayType\('application\/vnd\.apple\.mpegurl'\)\)return;/, 'the preload hint decides the same way');

// hls.js: a network error loads again, and without a backup feed it never stops trying (12-10); behind another app it
// waits for the return.
assert.match(src, /if \(data\.type === Hls\.ErrorTypes\.NETWORK_ERROR && \(netRetries < 3 \|\| !flvUrl\)\) \{/, 'no dead end without a backup feed');
assert.match(src, /if \(window\.OVPlaybackLife && window\.OVPlaybackLife\.hidden\) \{ hlsOnShow = load; return; \}/, 'a hidden page loads on its return');
assert.match(src, /onShow: \(\) => \{ const f = hlsOnShow; hlsOnShow = null; if \(f\) f\(\); \},/, 'and the return runs it');

// _startNativeHls as written, on a fake video
const fnSrc = src.slice(src.indexOf('function _startNativeHls('), src.indexOf('\nfunction _attachMediaElementLife('));
assert.ok(fnSrc.length > 500, 'found _startNativeHls');
const timers = [];
const listeners = {};
const video = {
    src: '', error: null, networkState: 2, muted: false, loads: 0, plays: 0,
    addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener: (t, fn) => { listeners[t] = (listeners[t] || []).filter((f) => f !== fn); },
    load() { this.loads++; },
    play() { this.plays++; return Promise.resolve(); },
};
const fire = (t) => (listeners[t] || []).slice().forEach((fn) => fn());
let lifeExtra = null;
const life = { hidden: false };
const ctx = {
    window: { OVPlaybackLife: life },
    console: { log() {}, warn() {} },
    Math, Promise,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, done: false }); return timers.length; },
    clearTimeout: (id) => { if (id && timers[id - 1]) timers[id - 1].done = true; },
    _setPlayerStatus: () => {},
    showUnmuteOverlay: () => {},
    _attachMediaElementLife: (kind, v, extra) => { assert.strictEqual(kind, 'hls-native'); lifeExtra = extra; },
};
vm.createContext(ctx);
vm.runInContext(`let player = null;\n${fnSrc}\nthis.start = _startNativeHls; this.current = () => player;`, ctx);
const runTimer = () => { const t = timers.filter((x) => !x.done).pop(); assert.ok(t, 'a timer is waiting'); t.done = true; t.fn(); return t.ms; };
const pending = () => timers.filter((x) => !x.done).length;

ctx.start('https://openvibe.live/hls/a/index.m3u8', video);
const me = ctx.current();
assert.strictEqual(me.native, true);
assert.strictEqual(video.src, 'https://openvibe.live/hls/a/index.m3u8');
assert.strictEqual(video.muted, true, 'starts muted, as autoplay needs');

// an error: again after 2 s, then 4 s; one timer at a time
video.error = { code: 4 }; video.networkState = 3;
fire('error'); fire('error');
assert.strictEqual(pending(), 1, 'one wait at a time');
assert.strictEqual(runTimer(), 2000);
assert.strictEqual(video.loads, 1, 'reloaded');
fire('error');
assert.strictEqual(runTimer(), 4000, 'backs off');
assert.strictEqual(video.loads, 2);
// playing again resets the wait
video.error = null; video.networkState = 2;
fire('playing');
fire('error');
assert.strictEqual(runTimer(), 2000, 'back to 2 s once it played');
assert.strictEqual(video.loads, 3);

// hidden: an error waits, but nothing reloads behind another app; the return reloads at once
video.error = { code: 2 }; video.networkState = 3;
life.hidden = true;
fire('error');
runTimer();
assert.strictEqual(video.loads, 3, 'no reload while hidden');
life.hidden = false;
lifeExtra.onShow();
assert.strictEqual(video.loads, 4, 'reloaded on return');
// the network back: a dead source reloads, a healthy one is left alone
lifeExtra.onNetwork();
assert.strictEqual(video.loads, 5);
video.error = null; video.networkState = 2;
lifeExtra.onNetwork();
lifeExtra.onShow();
assert.strictEqual(video.loads, 5, 'a healthy source is not reloaded');

// destroy: listeners and the timer go
fire('error');
assert.strictEqual(pending(), 1);
me._nativeOff();
assert.strictEqual(pending(), 0, 'the timer is cleared');
assert.strictEqual((listeners.error || []).length + (listeners.playing || []).length, 0, 'the listeners are removed');

console.log('hls-engine-choice: hls.js wherever MediaSource exists; the native player recovers, never while hidden: passed');
