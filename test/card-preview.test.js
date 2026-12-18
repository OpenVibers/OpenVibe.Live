'use strict';
// A card's moving preview (public/js/card-preview.js, ask 355): which rows get one, how unsafe addresses are refused,
// and that the home and channel features load it before the files that render cards.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'public/js/card-preview.js'), 'utf8');
const listeners = [];
const win = {
    matchMedia: () => ({ matches: false }),
    addEventListener: (t) => listeners.push(`window:${t}`),
    innerHeight: 800,
};
const doc = {
    documentElement: { getAttribute: () => null },
    addEventListener: (t) => listeners.push(`document:${t}`),
    querySelectorAll: () => [],
    head: { appendChild() {} },
};
const ctx = { window: win, document: doc, navigator: {}, setTimeout, clearTimeout };
win.window = win;
vm.createContext(ctx);
vm.runInContext(src, ctx);

const { previewAttrs } = win.cardPreview;

// 11-28: a panel over the page (the body's ov-panel-open, Shared's panels.js) hides the cards: a settled scroll inside it
// measures none of them (the home's "Open the feed" tap spent 161 ms at 4x in settle).
{
    let asked = 0;
    const qsa = doc.querySelectorAll;
    doc.querySelectorAll = (...a) => { asked++; return qsa(...a); };
    doc.body = { classList: { contains: (c) => c === 'ov-panel-open' } };
    win.cardPreview.settle();
    assert.strictEqual(asked, 0, 'a panel is open: no card is measured');
    doc.body = { classList: { contains: () => false }, style: { position: 'fixed' } };
    win.cardPreview.settle();
    assert.strictEqual(asked, 0, 'the menu or search sheet holds the page still (surfaces.js): no card is measured');
    doc.body = { classList: { contains: () => false }, style: { position: '' } };
    win.cardPreview.settle();
    assert.strictEqual(asked, 1, 'no panel: the cards are measured as before');
    delete doc.body;
    doc.querySelectorAll = qsa;
}
assert.strictEqual(typeof win.previewAttrs, 'function', 'renderers call the global previewAttrs');

// A recording or clip: the MP4 with the WebM beside it.
const vod = previewAttrs({ preview_url: 'https://openvibe.media/t/vod-6329-1.mp4', preview_webm_url: 'https://openvibe.media/t/vod-6329-1.webm' });
assert.strictEqual(vod, ' data-preview="https://openvibe.media/t/vod-6329-1.mp4" data-preview-webm="https://openvibe.media/t/vod-6329-1.webm"');
// A live row: the DVR playlist, marked as HLS.
assert.strictEqual(previewAttrs({ preview_url: 'https://openvibe.media/v/6337/dvr.m3u8' }), ' data-preview="https://openvibe.media/v/6337/dvr.m3u8" data-preview-hls');
// Same-origin paths are fine; nothing, protocol-relative, javascript: and http: are not.
assert.ok(previewAttrs({ preview_url: '/t/x.mp4' }).includes('data-preview="/t/x.mp4"'));
for (const bad of [null, '', '//evil.example/x.mp4', 'javascript:alert(1)', 'http://openvibe.media/t/x.mp4']) {
    assert.strictEqual(previewAttrs({ preview_url: bad }), '', `refused: ${bad}`);
}
assert.strictEqual(previewAttrs(null), '');
// An attribute value cannot break out of its quotes.
assert.ok(!/"[^"]*"x/.test(previewAttrs({ preview_url: 'https://a.example/"x.mp4' })) && previewAttrs({ preview_url: 'https://a.example/"x.mp4' }).includes('&quot;'));
// The WebM is only added when it is safe too.
assert.strictEqual(previewAttrs({ preview_url: 'https://a.example/x.mp4', preview_webm_url: 'javascript:1' }), ' data-preview="https://a.example/x.mp4"');

// It listens for the mouse, the keyboard, the scroll and leaving the page.
for (const t of ['document:pointerover', 'document:pointerout', 'document:focusin', 'document:focusout', 'window:scroll', 'document:visibilitychange']) {
    assert.ok(listeners.includes(t), `listens for ${t}`);
}

// A card preview that plays on a card with a view ref counts as a preview view in OpenVibe's view store:
// OpenVibeViews.preview(ref, duration), ticked by played seconds, and stopped when the preview ends.
{
    const events = {};
    const makeVideo = () => ({
        className: '', muted: false, defaultMuted: false, playsInline: false, preload: '', disablePictureInPicture: false,
        tabIndex: 0, duration: 6, currentTime: 0, style: { setProperty() {} },
        setAttribute() {}, appendChild() {}, removeAttribute() {}, replaceChildren() {}, remove() {},
        pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); },
        addEventListener(t, f) { (events[t] = events[t] || []).push(f); },
    });
    const fakeDoc = {
        documentElement: { getAttribute: () => null },
        addEventListener() {}, querySelectorAll: () => [], head: { appendChild() {} },
        createElement: (tag) => { const v = makeVideo(); (fakeDoc.created = fakeDoc.created || []).push(v); return v; },
        body: { classList: { contains: () => false }, style: {} },
    };
    const calls = []; const ticks = []; let stopped = 0;
    const fakeWin = {
        matchMedia: () => ({ matches: true }), addEventListener() {}, innerHeight: 800,
        OpenVibeViews: { preview(ref, of) { calls.push([ref, of]); return { tick(s) { ticks.push(s); }, stop() { stopped++; } }; } },
    };
    fakeWin.window = fakeWin;
    const box = { window: fakeWin, document: fakeDoc, navigator: {}, setTimeout, clearTimeout };
    vm.createContext(box);
    vm.runInContext(src, box);
    const thumb = { querySelector: () => null, insertBefore() {}, appendChild() {} };
    const card = {
        isConnected: true, dataset: { preview: 'https://openvibe.media/t/vod-7.mp4' },
        classList: { add() {}, remove() {} },
        getAttribute: (n) => (n === 'data-ov-view' ? 'media:vod:7' : n === 'data-ov-view-site' ? 'live' : null),
        hasAttribute: () => false,
        querySelector: (sel) => (sel === '.stream-card-thumb' ? thumb : null),
    };
    fakeWin.cardPreview.start(card);
    for (const f of events.playing || []) f();
    assert.strictEqual(calls.length, 1, 'preview counted once when the video plays');
    assert.strictEqual(JSON.stringify(calls[0][0]), JSON.stringify({ service: 'media', kind: 'vod', id: '7', site: 'live' }));
    assert.strictEqual(calls[0][1], 6, 'the preview video duration goes with it');
    const v = (fakeDoc.created || [])[0];
    assert.ok(v, 'video was created');
    const sum = () => ticks.reduce((a, b) => a + b, 0);
    const seekTo = (time) => {
        v.currentTime = time; v.seeking = true;
        for (const f of events.seeking || []) f();
        for (const f of events.timeupdate || []) f();   // a timeupdate during the seek never counts
        v.seeking = false;
        for (const f of events.seeked || []) f();
        for (const f of events.timeupdate || []) f();
    };
    v.currentTime = 1.4; for (const f of events.timeupdate || []) f();
    assert.strictEqual(sum(), 1.4, 'played seconds are ticked');
    seekTo(0.5);                                    // backward seek, not a loop
    assert.strictEqual(sum(), 1.4, 'a backward seek adds no watched seconds');
    v.currentTime = 1.5; for (const f of events.timeupdate || []) f();   // played forward from the seek
    assert.ok(Math.abs(ticks[ticks.length - 1] - 1) < 1e-9, 'playback after a seek resumes from its new place');
    const beforeShort = sum();
    seekTo(2.0);                                    // short forward seek (under 2 s) is still a seek
    assert.strictEqual(sum(), beforeShort, 'a short forward seek adds no watched seconds');
    v.currentTime = 2.3; for (const f of events.timeupdate || []) f();
    assert.ok(Math.abs(ticks[ticks.length - 1] - 0.3) < 1e-9, 'playback after a short forward seek ticks only real play');
    seekTo(5.9);                                    // reach the end zone without counting the jump
    const beforeNear = sum();
    seekTo(0.1);                                    // near-end to start seek: looks like a wrap, but is a seek
    assert.strictEqual(sum(), beforeNear, 'a near-end-to-start seek is not counted as a loop');
    seekTo(5.9);
    v.currentTime = 0.2; for (const f of events.timeupdate || []) f();   // the 6 s preview actually looped
    assert.ok(Math.abs(ticks[ticks.length - 1] - 0.2) < 1e-9, 'an actual loop wrap ticks the new loop from zero');
    seekTo(5.9);
    const beforeZero = sum();
    seekTo(0);                                      // exact-zero seek from near the end: not a loop tail
    assert.strictEqual(sum(), beforeZero, 'a seek from near the end to exactly zero credits no unplayed tail');
    fakeWin.cardPreview.stop();
    assert.strictEqual(stopped, 1, 'leaving the card stops the preview view');
}

// A timeupdate before playback (e.g. the browser showing a frame) creates no preview beacon, and leaving before
// playback never stops a beacon that was never opened.
{
    const events = {};
    const makeVideo = () => ({
        className: '', muted: false, defaultMuted: false, playsInline: false, preload: '', disablePictureInPicture: false,
        tabIndex: 0, duration: 6, currentTime: 0, style: { setProperty() {} },
        setAttribute() {}, appendChild() {}, removeAttribute() {}, replaceChildren() {}, remove() {},
        pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); },
        addEventListener(t, f) { (events[t] = events[t] || []).push(f); },
    });
    const fakeDoc = {
        documentElement: { getAttribute: () => null },
        addEventListener() {}, querySelectorAll: () => [], head: { appendChild() {} },
        createElement: () => { const v = makeVideo(); (fakeDoc.created = fakeDoc.created || []).push(v); return v; },
        body: { classList: { contains: () => false }, style: {} },
    };
    const calls = []; let stopped = 0;
    const fakeWin = {
        matchMedia: () => ({ matches: true }), addEventListener() {}, innerHeight: 800,
        OpenVibeViews: { preview(ref) { calls.push(ref); return { tick() {}, stop() { stopped++; } }; } },
    };
    fakeWin.window = fakeWin;
    const box = { window: fakeWin, document: fakeDoc, navigator: {}, setTimeout, clearTimeout };
    vm.createContext(box);
    vm.runInContext(src, box);
    const thumb = { querySelector: () => null, insertBefore() {}, appendChild() {} };
    const card = {
        isConnected: true, dataset: { preview: 'https://openvibe.media/t/vod-9.mp4' },
        classList: { add() {}, remove() {} },
        getAttribute: (n) => (n === 'data-ov-view' ? 'media:vod:9' : null),
        hasAttribute: () => false,
        querySelector: (sel) => (sel === '.stream-card-thumb' ? thumb : null),
    };
    fakeWin.cardPreview.start(card);
    const v = (fakeDoc.created || [])[0];
    v.currentTime = 0.3; for (const f of events.timeupdate || []) f();
    assert.strictEqual(calls.length, 0, 'a pre-play timeupdate opens no preview view');
    fakeWin.cardPreview.stop();
    assert.strictEqual(calls.length, 0, 'leaving before playback creates no preview view');
    assert.strictEqual(stopped, 0, 'nothing to stop when no preview view was opened');
}

// The shared view client loads lazily: if it arrives after the preview started playing, the next timeupdate
// attaches the counter instead of missing the whole preview.
{
    const events = {};
    const makeVideo = () => ({
        className: '', muted: false, defaultMuted: false, playsInline: false, preload: '', disablePictureInPicture: false,
        tabIndex: 0, duration: 6, currentTime: 0, style: { setProperty() {} },
        setAttribute() {}, appendChild() {}, removeAttribute() {}, replaceChildren() {}, remove() {},
        pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); },
        addEventListener(t, f) { (events[t] = events[t] || []).push(f); },
    });
    const fakeDoc = {
        documentElement: { getAttribute: () => null },
        addEventListener() {}, querySelectorAll: () => [], head: { appendChild() {} },
        createElement: () => { const v = makeVideo(); (fakeDoc.created = fakeDoc.created || []).push(v); return v; },
        body: { classList: { contains: () => false }, style: {} },
    };
    const calls = []; const ticks = []; let stopped = 0;
    const fakeWin = { matchMedia: () => ({ matches: true }), addEventListener() {}, innerHeight: 800 };
    fakeWin.window = fakeWin;
    const box = { window: fakeWin, document: fakeDoc, navigator: {}, setTimeout, clearTimeout };
    vm.createContext(box);
    vm.runInContext(src, box);
    const thumb = { querySelector: () => null, insertBefore() {}, appendChild() {} };
    const card = {
        isConnected: true, dataset: { preview: 'https://openvibe.media/t/vod-8.mp4' },
        classList: { add() {}, remove() {} },
        getAttribute: (n) => (n === 'data-ov-view' ? 'media:vod:8' : null),
        hasAttribute: () => false,
        querySelector: (sel) => (sel === '.stream-card-thumb' ? thumb : null),
    };
    fakeWin.cardPreview.start(card);
    const v = (fakeDoc.created || [])[0];
    assert.ok(v, 'video was created');
    v.currentTime = 0.4; for (const f of events.timeupdate || []) f();
    assert.strictEqual(calls.length, 0, 'a pre-play timeupdate never opens a preview view');
    for (const f of events.playing || []) f();
    assert.strictEqual(calls.length, 0, 'no view client yet when playback starts');
    fakeWin.OpenVibeViews = { preview(ref, of) { calls.push([ref, of]); return { tick(s) { ticks.push(s); }, stop() { stopped++; } }; } };
    v.currentTime = 0.5; for (const f of events.timeupdate || []) f();
    assert.strictEqual(calls.length, 1, 'preview attaches when the lazy client arrives after playback started');
    assert.strictEqual(calls[0][1], 6, 'duration goes with the late attach');
    assert.strictEqual(ticks.length, 0, 'the seconds before attaching are not replayed');
    v.currentTime = 1.5; for (const f of events.timeupdate || []) f();
    assert.strictEqual(ticks[ticks.length - 1], 1, 'played seconds are counted after attaching');
    fakeWin.cardPreview.stop();
    assert.strictEqual(stopped, 1, 'late preview view is stopped on leave');
}

// A live HLS preview never loops: a backwards playhead jump is a seek or a stream reset, never played time.
{
    const events = {};
    const makeVideo = () => ({
        className: '', muted: false, defaultMuted: false, playsInline: false, preload: '', disablePictureInPicture: false,
        tabIndex: 0, duration: 6, currentTime: 0, style: { setProperty() {} },
        setAttribute() {}, appendChild() {}, removeAttribute() {}, replaceChildren() {}, remove() {},
        pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); },
        canPlayType: () => 'probably',
        addEventListener(t, f) { (events[t] = events[t] || []).push(f); },
    });
    const fakeDoc = {
        documentElement: { getAttribute: () => null },
        addEventListener() {}, querySelectorAll: () => [], head: { appendChild() {} },
        createElement: () => { const v = makeVideo(); (fakeDoc.created = fakeDoc.created || []).push(v); return v; },
        body: { classList: { contains: () => false }, style: {} },
    };
    const calls = []; const ticks = [];
    const fakeWin = {
        matchMedia: () => ({ matches: true }), addEventListener() {}, innerHeight: 800,
        OpenVibeViews: { preview(ref) { calls.push(ref); return { tick(s) { ticks.push(s); }, stop() {} }; } },
    };
    fakeWin.window = fakeWin;
    const box = { window: fakeWin, document: fakeDoc, navigator: {}, setTimeout, clearTimeout };
    vm.createContext(box);
    vm.runInContext(src, box);
    const thumb = { querySelector: () => null, insertBefore() {}, appendChild() {} };
    const card = {
        isConnected: true, dataset: { preview: 'https://openvibe.media/v/9/dvr.m3u8' },
        classList: { add() {}, remove() {} },
        getAttribute: (n) => (n === 'data-ov-view' ? 'live:stream:9' : null),
        hasAttribute: (n) => n === 'data-preview-hls',
        querySelector: (sel) => (sel === '.stream-card-thumb' ? thumb : null),
    };
    fakeWin.cardPreview.start(card);
    for (const f of events.playing || []) f();
    assert.strictEqual(calls.length, 1, 'live preview view starts');
    const v = (fakeDoc.created || [])[0];
    v.currentTime = 2; for (const f of events.timeupdate || []) f();
    assert.strictEqual(ticks.reduce((a, b) => a + b, 0), 2, 'live playback seconds tick');
    v.currentTime = 0.1; for (const f of events.timeupdate || []) f();   // HLS reset or seek backward
    assert.strictEqual(ticks.reduce((a, b) => a + b, 0), 2, 'a backward discontinuity adds nothing');
    fakeWin.cardPreview.stop();
}

// Loaded before the files that render cards.
const feats = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/features.json'), 'utf8'));
const F = feats.features || feats;
for (const [name, renderer] of [['home', '/js/app-home.js'], ['channel', '/js/app-channel.js']]) {
    const js = F[name].js;
    assert.ok(js.indexOf('/js/card-preview.js') >= 0 && js.indexOf('/js/card-preview.js') < js.indexOf(renderer), `${name} loads card-preview.js before ${renderer}`);
}
// The cards that have previews ask for them.
const home = fs.readFileSync(path.join(ROOT, 'public/js/app-home.js'), 'utf8');
assert.ok(/previewAttrs\(s\.is_nsfw \? null : \(isLive \? s :/.test(home), 'home cards: live DVR or the recording; never on an 18+ card');
const channel = fs.readFileSync(path.join(ROOT, 'public/js/app-channel.js'), 'utf8');
assert.strictEqual((channel.match(/previewAttrs\(cl\)/g) || []).length, 3, 'every clip grid');
assert.ok(channel.includes('previewAttrs(v)') && channel.includes('previewAttrs(ls)'), 'recordings and the recording in progress');
console.log('card-preview: rows, refused addresses, listeners, load order, cards');
