'use strict';
// "Very dark" means nothing in the picture is lit (12-15, the owner on Go Live: "dark detector is too sensitive and
// imprecise": his dim room, with his face and a lit wall plainly visible, averaged under 28 and was called very dark).
// _bcLightOf judges a frame by its average and its brightest tenth and twentieth (the same rule as openvibe-shared 4.441.0's
// OVCapture.light); frames are 32 x 18 like the detector's.
//   node test/dark-detector.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const src = fs.readFileSync(path.join(__dirname, '../public/js/broadcast.js'), 'utf8');
const start = src.indexOf('function _bcLumaStats(');
const end = src.indexOf('/* What the camera did while live', start);
assert.ok(start > 0 && end > start, 'the rule is there');
const ctx = {};
vm.runInNewContext(src.slice(start, end) + '\nthis.stats = _bcLumaStats; this.lightOf = _bcLightOf;', ctx);

// A 64 x 36 frame (2304 pixels, the sample the studio reads since 12-20) from shares of grey levels: [[share, level], …].
const frame = (parts) => {
    const px = [];
    parts.forEach(([share, level]) => { const n = Math.round(share * 2304); for (let i = 0; i < n; i++) px.push(level, level, level, 255); });
    return ctx.stats(px);
};
// His frame: most of the room at 15, a lit wall strip and his face (about an eighth of the picture) at 80-140.
const his = frame([[0.82, 14], [0.08, 40], [0.06, 85], [0.04, 130]]);
assert.ok(his.mean < 28, `it averages under the old line (${his.mean.toFixed(1)})`);
assert.strictEqual(ctx.lightOf(his), 'ok', 'a dim room with a lit face and wall is fine');
// His second frame ("still way too sensitive"): dimmer still, his face (about a twentieth of the picture) plainly visible.
const second = frame([[0.84, 12], [0.1, 30], [0.06, 75]]);
assert.ok(second.mean < 20, `darker than the first (${second.mean.toFixed(1)})`);
assert.strictEqual(ctx.lightOf(second), 'ok', 'a face you can see is enough');
// 12-20 (the owner: "the black detection is bad and in the way … same with dark detection in general"): his studio's own
// readings that evening (production cam ev=light). "Black" at an average of 7, brightest tenth 10, while his face showed;
// "dark" at 9-18 (brightest tenth 14-30) through a night walk. All of them are fine now.
assert.strictEqual(ctx.lightOf({ mean: 7, p90: 10, p95: 11, p99: 14 }), 'ok', 'his dim face, once called only black');
assert.strictEqual(ctx.lightOf({ mean: 9, p90: 14, p95: 18, p99: 40 }), 'ok', 'a night street, once called very dark');
assert.strictEqual(ctx.lightOf({ mean: 16, p90: 28, p95: 34, p99: 60 }), 'ok', 'a face lit by a phone');
assert.strictEqual(ctx.lightOf(frame([[0.92, 9], [0.08, 30]])), 'ok', 'a dim room with a faint glow is a picture');
// Very dark: almost nothing in the picture.
assert.strictEqual(ctx.lightOf(frame([[0.96, 4], [0.04, 10]])), 'dark', 'nothing lit: very dark');
// A covered lens.
assert.strictEqual(ctx.lightOf(frame([[1, 3]])), 'black');
assert.strictEqual(ctx.lightOf(frame([[1, 1]])), 'black');
assert.strictEqual(ctx.lightOf(frame([[0.97, 2], [0.03, 40]])), 'dark', 'a light anywhere in the picture is not black (12-20): very dark');
// 12-21: a lit window across a dark room, 4 x 4 of the 2304 pixels, is a picture; the same light scattered as single
// pixels, or a covered lens's noise, is not.
const lit = (at) => {
    const px = [];
    for (let i = 0; i < 2304; i++) { const v = at(i % 64, Math.floor(i / 64), i); px.push(v, v, v, 255); }
    return ctx.stats(px);
};
const windowLit = lit((x, y) => (x >= 30 && x < 34 && y >= 10 && y < 14 ? 160 : 2));
assert.ok(windowLit.p99 < 8, 'the window is under a hundredth of the picture');
assert.strictEqual(ctx.lightOf(windowLit), 'dark', 'a small bright patch is not only black');
for (const [name, at] of Object.entries({
    'a loading bar across': (x, y) => y === 18 && x >= 24 && x < 40,
    'a bar down': (x, y) => x === 63 && y >= 10 && y < 20,
    'a thin slanted line': (x, y) => x === y && x >= 8 && x < 20,
    'a line of small text': (x, y) => y === 30 && x >= 10 && x < 14,
})) {
    const bar = lit((x, y) => (at(x, y) ? 120 : 1));
    assert.ok(bar.p99 < 8, name + ' is under a hundredth of the picture');
    assert.strictEqual(ctx.lightOf(bar), 'dark', name + ' is not only black');
}
assert.strictEqual(ctx.lightOf(lit((x, y) => (x % 63 === 0 && y > 9 && y < 13 ? 160 : 2))), 'black', 'two edges of a row are no neighbours');
assert.strictEqual(ctx.lightOf(lit((x, y) => (x % 16 === 5 && y % 9 === 4 ? 200 : 2))), 'black', 'hot pixels one by one are noise');
assert.strictEqual(ctx.lightOf(lit((x, y, i) => (i * 7919) % 6)), 'black', "a covered lens's noise");
assert.strictEqual(ctx.lightOf(lit((x, y) => (x > 20 && x < 40 && y > 8 ? 30 : 6))), 'ok', 'a face just visible in a dim room');
// A normal picture.
assert.strictEqual(ctx.lightOf(frame([[0.5, 60], [0.5, 150]])), 'ok');
// An average alone (an older reading).
assert.strictEqual(ctx.lightOf(5), 'dark');
assert.strictEqual(ctx.lightOf(2), 'dark', 'a coarse average cannot prove black');
assert.strictEqual(ctx.lightOf({ mean: 2, p95: 4 }), 'dark', 'no confirmed brightest-pixel data');
assert.strictEqual(ctx.lightOf(18), 'ok', 'an average of 18 is a picture (12-20)');
assert.strictEqual(ctx.lightOf(null), 'ok', 'nothing known is never dark');
// 12-20 review of #1626: the frame's own word decides (a dark frame is never said as black), an unknown frame clears a
// standing note instead of keeping it, a note put away comes back once its time is up, and the pre-live check says
// nothing without a frame.
assert.ok(/state = _bcLightOf\(seen\);/.test(src), 'the frame decides black or dark');
assert.ok(/!changed && \(state === 'black' \|\| state === 'dark'\)[^\n]*!document\.getElementById\('bc-light-note'\)\) \{\s*_showBroadcastLightNote\(state, screen\);/.test(src), 'a put-away note comes back while it is still true');
const ws = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast-workspace.js'), 'utf8');
const bcss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'broadcast.css'), 'utf8');
assert.ok(/#bc-light-note \{ flex-wrap/.test(bcss) && !/\n\.bc-light-note \{ flex-wrap/.test(bcss), 'the chip rules touch only the light note (the recording offer shares the class)');
const scss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
assert.ok(/\.camera-paused-note\.camera-dark-note \{[^}]*pointer-events: none/.test(scss), "the viewers' pill never takes the DVR bar's input");
// Use the real watcher and preview callbacks. Only the camera, transport, DOM note and clock are fake.
const live = src.slice(src.indexOf('const BC_LIGHT_READ'), src.indexOf("/** The studio's own preview when"));
const stop = src.slice(src.indexOf('function _stopBroadcastLight('), src.indexOf("/** The studio's own words"));
const pv = ws.slice(ws.indexOf('function _glPvLight('), ws.indexOf("/** The preview's microphone meter"));
const TRUE_BLACK = { mean: 1, p90: 1, p95: 1, p99: 1 };
const DARK = { mean: 4, p90: 7, p95: 7, p99: 7 };
const LIT_PATCH = { mean: 3, p90: 2, p95: 2, p99: 4, lit: 16 };
const DIM_FACE = { mean: 7, p90: 10, p95: 11, p99: 14 };
function fixture(screen, video, usePreview = false) {
    let now = 100000, callback, seen, reads = 0, note = '', mutedUntil = 0;
    const documentEvents = new EventTarget(), trackEvents = new EventTarget(), timers = new Map();
    let serial = 0;
    let track = { addEventListener: trackEvents.addEventListener.bind(trackEvents),
        removeEventListener: trackEvents.removeEventListener.bind(trackEvents), readyState: 'live', getSettings: () => screen ? { displaySurface: 'window' } : {} };
    const stream = { getVideoTracks: () => [track] };
    const hint = { hidden: true, textContent: '', dataset: {} }, sent = [];
    const ss = { localStream: stream, signalingWs: { readyState: 1, send: raw => sent.push(JSON.parse(raw)) } };
    const OVCapture = { light(_src, f) { callback = f; return () => {}; } };
    const c = { Date: { now: () => now }, WebSocket: { OPEN: 1 }, window: { OVCapture }, OVCapture, _glPv: { stream },
        setTimeout(fn, ms) { timers.set(++serial, { fn, at: now + ms }); return serial; },
        clearTimeout(id) { timers.delete(id); },
        document: { hidden: false, addEventListener: documentEvents.addEventListener.bind(documentEvents),
            removeEventListener: documentEvents.removeEventListener.bind(documentEvents), getElementById: id => id === 'gl-preview-video' && usePreview ? video : id === 'gl-pv-light' ? hint : id === 'bc-light-note' && note ? {} : null },
        getActiveStreamState: () => ss, _bcLightPreview: () => usePreview ? video : null, _bcCamDiag() {},
        _bcOpenFrameProbe: () => video, _bcCloseFrameProbe() {},
        _bcCameraLuma: () => { reads++; return seen; },
        _showBroadcastLightNote(state, type) { note = state === 'black' && now >= mutedUntil ? (type ? 'screen' : 'camera') : state === 'dark' ? 'dark' : ''; },
    };
    let sampler = '';
    if (video) {
        video.srcObject = stream;
        c.document.querySelectorAll = () => [video];
        // A browser can keep handing out a bitmap of its last frame after playback stops.
        if (usePreview) c.ImageCapture = class { async grabFrame() { return { width: 64, close() {} }; } };
        const data = new Uint8ClampedArray(64 * 36 * 4).fill(1);
        c.document.createElement = () => ({ getContext: () => ({ drawImage() {}, getImageData: () => ({ data }) }) });
        sampler = src.slice(src.indexOf('async function _bcCameraLuma('), start)
            + src.slice(src.indexOf('function _bcProbeHasFrame('), src.indexOf('function _bcCloseFrameProbe('));
    }
    vm.runInNewContext([src.slice(start, end), live, sampler, stop, pv, 'this.live = _watchBroadcastLight; this.preview = _glPvLight;'].join('\n'), c);
    return { sent, hint, live: () => c.live(ss), preview: () => c.preview(stream),
        get reads() { return reads; }, get note() { return note; },
        silence(ms) {
            now += ms;
            for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.fn(); }
        },
        hidden(value) { c.document.hidden = value; documentEvents.dispatchEvent(new Event('visibilitychange')); },
        mute(value) { track.muted = value; trackEvents.dispatchEvent(new Event(value ? 'mute' : 'unmute')); },
        dismiss() { note = ''; mutedUntil = now + 120000; },
        replaceTrack() { track = { ...track }; },
        tick(state, frame, elapsed = 16000) { now += elapsed; seen = frame; return callback({ state, luma: 2 }); },
    };
}
test('repeated reads of a frozen decoded frame cannot renew a black warning', async () => {
    for (const screen of [false, true]) {
        for (const mode of ['live', 'preview']) {
            let frames = 1;
            const video = { readyState: 4, videoWidth: 64, videoHeight: 36,
                getVideoPlaybackQuality: () => ({ totalVideoFrames: frames, droppedVideoFrames: 0 }) };
            const f = fixture(screen, video, mode === 'preview');
            f[mode]();
            const warned = () => mode === 'live' ? !!f.note : !f.hint.hidden;
            await f.tick('black', null, 0);
            frames++;
            await f.tick('black', null, 1000);
            assert.ok(warned(), mode + ' sees fresh black frames');
            for (let i = 0; i < 53; i++) {
                f.silence(1000);
                await f.tick('black', null, 0);
                if (i >= 8) assert.ok(!warned(), mode + ' expires despite repeated reads');
            }
            if (mode === 'live') assert.equal(f.sent.at(-1).state, 'ok');
            frames++;
            await f.tick('black', null, 1000);
            assert.ok(warned(), mode + ' sees a new frame with identical pixels');
        }
    }
});

test('video frame callbacks confirm only a new presentation from the watched track', async () => {
    for (const screen of [false, true]) {
        for (const mode of ['live', 'preview']) {
            let present;
            const video = { readyState: 4, videoWidth: 64, videoHeight: 36,
                requestVideoFrameCallback(fn) { present = fn; return 1; },
                cancelVideoFrameCallback() { present = null; } };
            const f = fixture(screen, video, mode === 'preview');
            f[mode]();
            const warned = () => mode === 'live' ? !!f.note : !f.hint.hidden;
            const first = f.tick('black', null, 0);
            present();
            await first;
            assert.ok(warned());
            const frozen = f.tick('black', null, 2500);
            f.silence(1500);
            await frozen;
            assert.ok(!warned(), 'no next presentation');
            assert.equal(present, null);
            const rebound = f.tick('black', null, 0);
            video.srcObject = { getVideoTracks: () => [] };
            present();
            await rebound;
            assert.ok(!warned(), 'the playback sink now shows a different track');
        }
    }
});

test('a coarse ok cannot contradict the fresh frame for a standing warning', async () => {
    for (const screen of [false, true]) {
        for (const mode of ['live', 'preview']) {
            const f = fixture(screen);
            f[mode]();
            const state = () => mode === 'preview' ? f.hint.dataset.state : f.sent.at(-1)?.state;
            await f.tick('dark', DARK);
            for (const [frame, expected] of [[DARK, 'dark'], [TRUE_BLACK, 'black'], [LIT_PATCH, 'dark'], [TRUE_BLACK, 'black'], [DARK, 'dark'], [DIM_FACE, 'ok']]) {
                await f.tick('ok', frame, 1000);
                assert.equal(state(), expected, mode + ' uses the fresh frame on a coarse ok');
            }
            await f.tick('black', TRUE_BLACK, 1000);
            await f.tick('ok', DARK, 1000);
            assert.equal(state(), 'dark', mode + ' reclassifies a standing black warning during cooldown');
            let finish;
            const retired = f.tick('ok', new Promise(resolve => { finish = resolve; }), 0);
            f.replaceTrack();
            f[mode]();
            finish(TRUE_BLACK);
            await retired;
            assert.ok(mode === 'live' ? !f.note : f.hint.hidden, mode + ' ignores the retired recovery read');
        }
    }
});

test('only a bright recovery starts the ten-minute dark cooldown', async () => {
    for (const screen of [false, true]) {
        const f = fixture(screen);
        f.live();
        await f.tick('dark', DARK);
        f.hidden(true);
        assert.equal(f.note, '');
        f.hidden(false);
        await f.tick('dark', DARK);
        assert.equal(f.note, 'dark', 'fresh dark after visibility loss');
        await f.tick('dark', null);
        await f.tick('dark', DARK);
        assert.equal(f.note, 'dark', 'fresh dark after an unknown reading');
        await f.tick('ok', DIM_FACE);
        await f.tick('dark', DARK, 61000);
        assert.equal(f.note, '', 'a bright recovery keeps the note quiet past one minute');
        await f.tick('dark', DARK, 540000);
        assert.equal(f.note, 'dark', 'the bright recovery cooldown ends');
    }
});

(async () => {
    for (const screen of [false, true]) {
        for (const mode of ['live', 'preview']) {
            for (const state of ['black', 'dark']) {
                for (const loss of ['no decoded frames', 'mute', 'hidden']) {
                    const f = fixture(screen);
                    f[mode]();
                    const frame = state === 'black' ? TRUE_BLACK : DARK;
                    await f.tick(state, frame);
                    const warned = () => mode === 'live' ? !!f.note : !f.hint.hidden;
                    assert.ok(warned(), `${mode} confirmed ${state}`);
                    let resolve;
                    const pending = f.tick(state, new Promise(r => { resolve = r; }), 1);
                    if (loss === 'mute') f.mute(true);
                    if (loss === 'hidden') f.hidden(true);
                    if (loss === 'no decoded frames') f.silence(10000);
                    assert.ok(!warned(), `${mode} clears ${state} on ${loss} without a callback`);
                    if (mode === 'live') assert.equal(f.sent.at(-1).state, 'ok');
                    if (loss === 'mute') f.mute(false);
                    if (loss === 'hidden') f.hidden(false);
                    resolve(frame); await pending;
                    assert.ok(!warned(), 'a confirmation started before evidence was lost is retired');
                }
                const f = fixture(screen);
                f[mode]();
                await f.tick(state, DARK);
                await f.tick(state, null);
                assert.ok(mode === 'live' ? !f.note : f.hint.hidden, 'repeated dark needs a current frame');
            }
        }
        const l = fixture(screen); l.live();
        await l.tick('black', null); assert.strictEqual(l.sent.length, 0);
        await l.tick('black', TRUE_BLACK); await l.tick('black', TRUE_BLACK);
        assert.deepStrictEqual(l.sent.slice(-2).map(x => [x.state, x.screen]), [['black', screen], ['black', screen]]);
        assert.strictEqual(l.reads, 3, 'repeated black still samples');
        l.dismiss(); await l.tick('black', TRUE_BLACK, 1000); assert.strictEqual(l.note, '');
        await l.tick('black', TRUE_BLACK, 120000); assert.strictEqual(l.note, screen ? 'screen' : 'camera');
        await l.tick('black', DARK); assert.strictEqual(l.sent.at(-1).state, 'dark');
        await l.tick('black', DIM_FACE); assert.strictEqual(l.sent.at(-1).state, 'ok');
        await l.tick('black', TRUE_BLACK); assert.strictEqual(l.sent.at(-1).state, 'black');
        await l.tick('black', null); assert.strictEqual(l.sent.at(-1).state, 'ok');
        let late;
        const old = l.tick('black', new Promise(r => { late = r; }));
        l.replaceTrack(); l.live(); await l.tick('ok', null); late(TRUE_BLACK); await old;
        assert.strictEqual(l.sent.at(-1).state, 'ok', 'former track cannot revive the warning');

        const p = fixture(screen); p.preview();
        await p.tick('black', null); assert.ok(p.hint.hidden);
        await p.tick('black', DARK); await p.tick('black', DARK); assert.strictEqual(p.hint.dataset.state, 'dark');
        assert.strictEqual(p.reads, 3);
        await p.tick('black', TRUE_BLACK); assert.strictEqual(p.hint.dataset.state, 'black');
        assert.match(p.hint.textContent, screen ? /screen share/ : /picture/);
        await p.tick('black', null); assert.ok(p.hint.hidden);
        await p.tick('black', TRUE_BLACK); await p.tick('black', DIM_FACE); assert.ok(p.hint.hidden);
        let pending;
        const stale = p.tick('black', new Promise(r => { pending = r; }));
        await p.tick('ok', null); pending(TRUE_BLACK); await stale;
        assert.ok(p.hint.hidden, 'late preview confirmation cannot overwrite a later fine reading');
    }
    console.log('dark detector: genuine black evidence for live and preview, camera and screen, repeat, dismissal and recovery');
})().catch(e => { console.error(e); process.exitCode = 1; });
