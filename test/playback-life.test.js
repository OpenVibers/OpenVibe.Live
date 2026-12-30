'use strict';
/**
 * Live playback across the page's life (public/js/ov-playback-life.js, 12-10: the owner on a phone, "often never
 * recovers … especially if you switch apps", and background play for every streaming method).
 *
 *   A. Behind another app and back: onHide once, onShow once with how long the page was away, even when the browser
 *      sends both visibilitychange and resume (a frozen page); a back-forward restore is a return too.
 *   B. The phone's media controls: metadata, play/pause/stop reach the session; picture-in-picture only for a video
 *      that can float; detach clears them.
 *   C. guardSocket: a socket still connecting after the limit is closed (its own onclose retries); an open one is left.
 *   D. catchUp: back to just behind the newest media when far behind, untouched when close.
 *
 *   node test/playback-life.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// The page's wake is public/js/ov-wake.js (12-30), which the site loads before this file and this file follows.
const wake = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'ov-wake.js'), 'utf8');
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'ov-playback-life.js'), 'utf8');

function load() {
    const listeners = { doc: {}, win: {} };
    const on = (bag) => (t, f) => { (bag[t] ||= []).push(f); };
    const fire = (bag, t, e = {}) => (bag[t] || []).forEach((f) => f(e));
    const handlers = {};
    const timers = [];
    let clock = 1000;
    const document = { visibilityState: 'visible', pictureInPictureEnabled: true, pictureInPictureElement: null, addEventListener: on(listeners.doc) };
    const mediaSession = { metadata: null, playbackState: 'none', setActionHandler(a, f) { if (a === 'unknownaction') throw new Error('no'); handlers[a] = f; } };
    class MediaMetadata { constructor(m) { Object.assign(this, m); } }
    const window = {
        addEventListener: on(listeners.win),
        performance: { now: () => clock },
        MediaMetadata,
    };
    window.window = window;
    const sandbox = {
        window, document, navigator: { mediaSession }, console: { log() {}, warn() {} },
        setTimeout: (f, ms) => { timers.push({ f, at: clock + ms }); return timers.length; },
        clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].f = null; },
        Date, Math, JSON, Object, Array, String, Number,
    };
    vm.createContext(sandbox);
    vm.runInContext(wake, sandbox, { filename: 'ov-wake.js' });
    vm.runInContext(src, sandbox, { filename: 'ov-playback-life.js' });
    const advance = (ms) => { clock += ms; for (const t of timers) if (t.f && t.at <= clock) { const f = t.f; t.f = null; f(); } };
    const hide = () => { document.visibilityState = 'hidden'; fire(listeners.doc, 'visibilitychange'); };
    const show = () => { document.visibilityState = 'visible'; fire(listeners.doc, 'visibilitychange'); };
    return { L: window.OVPlaybackLife, document, mediaSession, handlers, advance, hide, show,
        resume: () => fire(listeners.doc, 'resume'), freeze: () => fire(listeners.doc, 'freeze'),
        pageshow: (persisted) => fire(listeners.win, 'pageshow', { persisted }), online: () => fire(listeners.win, 'online') };
}
function adapter(extra = {}) {
    const calls = { hide: 0, show: [], net: 0, play: 0, pause: 0 };
    const a = Object.assign({
        kind: 'test', media: null, audible: () => true,
        onHide: () => { calls.hide++; }, onShow: (away) => { calls.show.push(away); },
        onNetwork: () => { calls.net++; }, play: () => { calls.play++; }, pause: () => { calls.pause++; },
    }, extra);
    return { a, calls };
}

let failures = 0;
function check(name, fn) {
    try { fn(); console.log('  ✓', name); }
    catch (e) { failures++; console.log('  ✗', name, '\n     ', e.message); }
}

check('A1 behind another app and back: one onHide, one onShow with the time away', () => {
    const t = load(); const { a, calls } = adapter();
    t.L.attach(a);
    t.hide();
    assert.equal(t.L.hidden, true);
    t.advance(45000);
    t.show();
    assert.equal(calls.hide, 1);
    assert.deepStrictEqual(calls.show, [45000]);
    assert.equal(t.L.hidden, false);
});
check('A2 a frozen page that sends visibilitychange and resume is one return', () => {
    const t = load(); const { a, calls } = adapter();
    t.L.attach(a);
    t.hide(); t.freeze(); t.advance(120000);
    t.show(); t.resume();
    assert.deepStrictEqual(calls.show, [120000], 'onShow once');
});
check('A3 resume while still hidden waits for the page to be in front', () => {
    const t = load(); const { a, calls } = adapter();
    t.L.attach(a);
    t.hide(); t.freeze(); t.advance(5000); t.resume();
    assert.deepStrictEqual(calls.show, [], 'no onShow while hidden');
    t.advance(1000); t.show();
    assert.deepStrictEqual(calls.show, [6000]);
});
check('A4 a page restored from the back-forward cache is a return; a fresh pageshow is not', () => {
    const t = load(); const { a, calls } = adapter();
    t.L.attach(a);
    t.pageshow(false);
    assert.deepStrictEqual(calls.show, []);
    t.pageshow(true);
    assert.equal(calls.show.length, 1);
    assert.ok(calls.show[0] >= 60000, 'counted as a long absence');
});
check('A5 the network coming back reaches the session; a detached session hears nothing', () => {
    const t = load(); const { a, calls } = adapter();
    t.L.attach(a); t.online();
    assert.equal(calls.net, 1);
    t.L.detach(a); t.online(); t.hide(); t.show();
    assert.equal(calls.net, 1); assert.equal(calls.hide, 0);
});
check('B1 the phone shows the stream: title, channel, picture', () => {
    const t = load(); const { a } = adapter();
    t.L.setMeta({ title: 'Sjw', artist: 'Alex', artwork: [{ src: 'https://x/a.jpg' }, { src: '' }] });
    t.L.attach(a);
    assert.equal(t.mediaSession.metadata.title, 'Sjw');
    assert.equal(t.mediaSession.metadata.artist, 'Alex');
    assert.equal(t.mediaSession.metadata.album, 'OpenVibe.Live');
    assert.deepStrictEqual(t.mediaSession.metadata.artwork.map((x) => x.src), ['https://x/a.jpg'], 'an empty picture is left out');
});
check('B2 play, pause and stop from the phone reach the session; no seeking on a live stream', () => {
    const t = load(); const { a, calls } = adapter();
    t.L.attach(a);
    t.handlers.play(); t.handlers.pause(); t.handlers.stop();
    assert.deepStrictEqual([calls.play, calls.pause], [1, 2]);
    assert.equal(t.handlers.seekto, null); assert.equal(t.handlers.seekbackward, null);
});
check('B3 picture-in-picture only for a video that can float', () => {
    const t = load();
    let asked = 0;
    const video = { paused: false, addEventListener() {}, removeEventListener() {}, requestPictureInPicture: () => { asked++; return Promise.resolve(); } };
    t.L.attach(adapter({ media: video }).a);
    assert.equal(typeof t.handlers.enterpictureinpicture, 'function');
    t.handlers.enterpictureinpicture();
    assert.equal(asked, 1);
    const t2 = load();
    t2.L.attach(adapter({ media: null }).a);
    assert.equal(t2.handlers.enterpictureinpicture, null, 'a canvas (JSMpeg) does not offer it');
});
check('B4 detach clears the controls; a second session replaces the first', () => {
    const t = load(); const one = adapter(); const two = adapter();
    t.L.setMeta({ title: 'x' });
    t.L.attach(one.a); t.L.attach(two.a);
    assert.equal(t.L.current, two.a);
    t.handlers.play();
    assert.deepStrictEqual([one.calls.play, two.calls.play], [0, 1]);
    t.L.detach(two.a);
    assert.equal(t.L.current, null);
    assert.equal(t.handlers.play, null);
    assert.equal(t.mediaSession.metadata, null);
});
check('C1 a socket still connecting after the limit is closed; an open one is left', () => {
    const t = load();
    const mk = (state) => ({ readyState: state, closed: 0, close() { this.closed++; this.readyState = 3; }, addEventListener() {} });
    const stuck = t.L.guardSocket(mk(0), 10000);
    const open = t.L.guardSocket(mk(1), 10000);
    t.advance(9999);
    assert.equal(stuck.closed, 0, 'not before the limit');
    t.advance(1);
    assert.equal(stuck.closed, 1, 'closed at the limit, so its onclose retries');
    assert.equal(open.closed, 0, 'an open socket is never touched');
});
check('D1 catchUp goes back to just behind the newest media only when far behind', () => {
    const t = load();
    const video = (cur, end) => ({ currentTime: cur, buffered: { length: 1, end: () => end } });
    const far = video(10, 30);
    assert.equal(t.L.catchUp(far, 4), true);
    assert.ok(Math.abs(far.currentTime - 29.4) < 1e-9, 'just behind the newest media');
    const near = video(27, 30);
    assert.equal(t.L.catchUp(near, 4), false);
    assert.equal(near.currentTime, 27, 'close to live: untouched');
    assert.equal(t.L.catchUp({ currentTime: 0, buffered: { length: 0 } }, 4), false, 'nothing buffered: nothing to do');
});

if (failures) { console.log(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nplayback life: all checks passed');
