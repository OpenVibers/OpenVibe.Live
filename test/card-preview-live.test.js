'use strict';
// Live's side of the shared card preview (public/js/card-preview-live.js; openvibe-shared ov-card-preview.js plays it, ask 57):
// which rows get which attributes, refused addresses, the hls.js it names, preview views counted from ov:card-preview,
// and that every card that has a preview (home, channel, /content) asks for it in its picture. Live's own card-preview.js is gone.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'public/js/card-preview-live.js'), 'utf8');

function load(win = {}) {
    const handlers = {};
    const doc = { addEventListener: (t, f) => { (handlers[t] = handlers[t] || []).push(f); } };
    win.window = win;
    const ctx = { window: win, document: doc };
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    const fire = (card, detail) => { for (const f of handlers['ov:card-preview'] || []) f({ target: card, detail }); };
    return { win, handlers, fire };
}

// ── The attributes ──
const { win, handlers } = load();
const { previewAttrs } = win.cardPreviewLive;
assert.strictEqual(win.previewAttrs, previewAttrs, 'renderers call the global previewAttrs');
// A recording or clip: the MP4 with the WebM beside it.
assert.strictEqual(previewAttrs({ preview_url: 'https://openvibe.media/t/vod-6329-1.mp4', preview_webm_url: 'https://openvibe.media/t/vod-6329-1.webm' }),
    ' data-ov-preview="https://openvibe.media/t/vod-6329-1.mp4" data-ov-preview-webm="https://openvibe.media/t/vod-6329-1.webm"');
// A live row: its DVR playlist as HLS, playing by itself while it is on screen.
assert.strictEqual(previewAttrs({ preview_url: 'https://openvibe.media/v/6337/dvr.m3u8', preview_webm_url: 'https://openvibe.media/x.webm' }),
    ' data-ov-preview-hls="https://openvibe.media/v/6337/dvr.m3u8"', 'a live card plays only when somebody asks for it');
assert.ok(previewAttrs({ preview_url: 'https://openvibe.media/v/1/dvr.m3u8?t=1' }).includes('data-ov-preview-hls'), 'a playlist with a query is live too');
// Same-origin paths are fine; nothing, protocol-relative, javascript: and http: are not.
assert.strictEqual(previewAttrs({ preview_url: '/t/x.mp4' }), ' data-ov-preview="/t/x.mp4"');
for (const bad of [null, '', '//evil.example/x.mp4', 'javascript:alert(1)', 'http://openvibe.media/t/x.mp4', 42]) {
    assert.strictEqual(previewAttrs({ preview_url: bad }), '', `refused: ${bad}`);
}
assert.strictEqual(previewAttrs(null), '', 'an 18+ card passes null: no preview');
// A value cannot break out of its quotes, and the WebM is added only when it is safe too.
const quoted = previewAttrs({ preview_url: 'https://a.example/"x.mp4' });
assert.ok(!/"[^"]*"x/.test(quoted) && quoted.includes('&quot;'), quoted);
assert.strictEqual(previewAttrs({ preview_url: 'https://a.example/x.mp4', preview_webm_url: 'javascript:1' }), ' data-ov-preview="https://a.example/x.mp4"');
// Nothing but the one event: the shared file listens for the mouse, the keyboard, the finger and the scroll.
assert.deepStrictEqual(Object.keys(handlers), ['ov:card-preview']);

// ── Live's hls.js for the shared preview: before it loads, or on it when it came first ──
assert.deepStrictEqual(JSON.parse(JSON.stringify(win.OVCardPreview)), { hlsSrc: '/js/vendor/hls-1.7.4.min.js' });
{
    const api = { stop() {}, hlsSrc: '' };
    const { win: w } = load({ OVCardPreview: api });
    assert.strictEqual(w.OVCardPreview, api, 'the shared file already loaded: its own object stays');
    assert.strictEqual(api.hlsSrc, '/js/vendor/hls-1.7.4.min.js', 'and it learns where hls.js is');
    const own = { stop() {}, hlsSrc: '/elsewhere/hls.js' };
    load({ OVCardPreview: own });
    assert.strictEqual(own.hlsSrc, '/elsewhere/hls.js', 'an address it was given stays');
}

// ── Preview views from ov:card-preview ──
function fakeVideo(over = {}) {
    const on = {};
    return Object.assign({
        duration: 6, currentTime: 0, loop: true, seeking: false, isConnected: true, on,
        addEventListener(t, f) { (on[t] = on[t] || []).push(f); },
        removeEventListener(t, f) { on[t] = (on[t] || []).filter((g) => g !== f); },
        emit(t) { for (const f of (on[t] || []).slice()) f(); },
    }, over);
}
const cardWith = (ref, site) => ({ getAttribute: (n) => (n === 'data-ov-view' ? ref : n === 'data-ov-view-site' ? site || null : null) });
function views() {
    const calls = []; const ticks = []; const s = { stopped: 0 };
    return { calls, ticks, s, sum: () => ticks.reduce((a, b) => a + b, 0),
        api: { preview(ref, of) { calls.push([ref, of]); return { tick(x) { ticks.push(x); }, stop() { s.stopped++; } }; } } };
}

// A recording's preview that plays: one view with its length, ticked by played seconds, stopped when it ends.
{
    const c = views();
    const { fire } = load({ OpenVibeViews: c.api });
    const card = cardWith('media:vod:7', 'live');
    const v = fakeVideo();
    fire(card, { on: true, video: v });
    v.currentTime = 0.3; v.emit('timeupdate');
    assert.strictEqual(c.calls.length, 0, 'a frame shown before playing opens no view');
    v.emit('playing');
    assert.strictEqual(c.calls.length, 1, 'counted once when the video plays');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(c.calls[0][0])), { service: 'media', kind: 'vod', id: '7', site: 'live' });
    assert.strictEqual(c.calls[0][1], 6, 'the preview length goes with it');
    const seekTo = (t) => { v.currentTime = t; v.seeking = true; v.emit('seeking'); v.emit('timeupdate'); v.seeking = false; v.emit('seeked'); v.emit('timeupdate'); };
    v.currentTime = 1.6; v.emit('timeupdate');
    assert.ok(Math.abs(c.sum() - 1.3) < 1e-9, 'played seconds are ticked');
    seekTo(0.5);
    assert.ok(Math.abs(c.sum() - 1.3) < 1e-9, 'a backward seek adds nothing');
    v.currentTime = 1.5; v.emit('timeupdate');
    assert.ok(Math.abs(c.ticks[c.ticks.length - 1] - 1) < 1e-9, 'playing on from the seek counts from there');
    const before = c.sum();
    seekTo(2.0);
    assert.strictEqual(c.sum(), before, 'a short forward seek adds nothing');
    seekTo(5.9);
    v.currentTime = 0.2; v.emit('timeupdate');
    assert.ok(Math.abs(c.ticks[c.ticks.length - 1] - 0.2) < 1e-9, 'a real loop counts the new loop from zero');
    v.currentTime = 2.9; v.emit('timeupdate');
    const jump = c.sum(); v.currentTime = 5.5; v.emit('timeupdate');
    assert.strictEqual(c.sum(), jump, 'a jump of more than 2 s without seek events is no played time');
    fire(card, { on: false });
    assert.strictEqual(c.s.stopped, 1, 'the preview ending stops the view');
    v.currentTime = 5.9; v.emit('timeupdate');
    assert.strictEqual(c.sum(), jump, 'nothing counts after the end');
}
// A live HLS preview never loops: a backward jump is a reset, never played time.
{
    const c = views();
    const { fire } = load({ OpenVibeViews: c.api });
    const v = fakeVideo({ loop: false, duration: Infinity });
    fire(cardWith('live:stream:9'), { on: true, video: v });
    v.emit('playing');
    assert.strictEqual(c.calls[0][1], undefined, 'no length for a live picture');
    v.currentTime = 2; v.emit('timeupdate');
    v.currentTime = 0.1; v.emit('timeupdate');
    assert.strictEqual(c.sum(), 2, 'a backward jump adds nothing');
}
// The view client comes late: the next timeupdate attaches it; a still (Calm, Off, Data Saver) never plays.
{
    const c = views();
    const { win: w, fire } = load({});
    const v = fakeVideo();
    fire(cardWith('media:clip:8'), { on: true, video: v });
    v.emit('playing');
    w.OpenVibeViews = c.api;
    v.currentTime = 0.5; v.emit('timeupdate');
    assert.strictEqual(c.calls.length, 1, 'attached when the client arrives');
    assert.strictEqual(c.ticks.length, 0, 'the seconds before are not replayed');
    v.currentTime = 1.5; v.emit('timeupdate');
    assert.strictEqual(c.sum(), 1);

    const still = fakeVideo();
    const card = cardWith('media:vod:3');
    fire(card, { on: true, video: still });
    still.currentTime = 3; still.emit('seeked'); still.emit('timeupdate');
    fire(card, { on: false });
    assert.strictEqual(c.calls.length, 1, 'a still opens no view');
}
// A card without a ref, or a strip with no video, counts nothing; a card taken off the page ends its count.
{
    const c = views();
    const { fire } = load({ OpenVibeViews: c.api });
    const bare = fakeVideo();
    fire(cardWith(''), { on: true, video: bare });
    bare.emit('playing');
    fire(cardWith('media:vod:1'), { on: true, video: null });
    assert.strictEqual(c.calls.length, 0);
    const v = fakeVideo();
    fire(cardWith('media:vod:2'), { on: true, video: v });
    v.emit('playing');
    v.emit('emptied');
    assert.strictEqual(c.s.stopped, 0, 'emptied while on the page is not the end');
    v.isConnected = false; v.emit('emptied');
    assert.strictEqual(c.s.stopped, 1, 'the shared preview emptied it off the page: the view stops');
    v.emit('emptied');
    assert.strictEqual(c.s.stopped, 1, 'once');
}

// ── Where it is loaded and used ──
const feats = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/features.json'), 'utf8'));
const F = feats.features || feats;
for (const [name, renderer] of [['home', '/js/app-home.js'], ['channel', '/js/app-channel.js'], ['feeds', '/js/content-feed.js']]) {
    const js = F[name].js;
    assert.ok(js.indexOf('/js/card-preview-live.js') >= 0 && js.indexOf('/js/card-preview-live.js') < js.indexOf(renderer), `${name} loads card-preview-live.js before ${renderer}`);
}
assert.ok(!JSON.stringify(feats).includes('/js/card-preview.js'), 'Live\'s own preview is gone from every feature');
assert.strictEqual(fs.readFileSync(path.join(ROOT, 'public/js/card-preview.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').trim(), '', 'an old open page still gets the file (test/n-1.test.js), with nothing in it');
const home = fs.readFileSync(path.join(ROOT, 'public/js/app-home.js'), 'utf8');
assert.ok(/previewAttrs\(s\.is_nsfw \? null : \(isLive \? s :/.test(home), 'home cards: live DVR or the recording; never on an 18+ card');
assert.ok(/<div class="stream-card-thumb"[^>]*data-ov-preview-box[ >]/.test(home), 'the home card plays in its picture');
const channel = fs.readFileSync(path.join(ROOT, 'public/js/app-channel.js'), 'utf8');
assert.strictEqual((channel.match(/previewAttrs\(cl\)/g) || []).length, 3, 'every clip grid');
assert.ok(channel.includes('previewAttrs(v)') && channel.includes('previewAttrs(ls)'), 'recordings and the recording in progress');
// Every channel card that asks for a preview plays it in its picture, not over its words.
for (const m of channel.matchAll(/previewAttrs\((?:cl|v|ls)\)[\s\S]{0,900}?<div class="stream-card-thumb([^"]*)"([^>]*)>/g)) {
    assert.ok(/data-ov-preview-box/.test(m[2]), `a channel card's picture is the preview's box: ${m[0].slice(0, 60)}`);
}
assert.strictEqual((channel.match(/data-ov-preview-box/g) || []).length, 5, 'five channel cards');
// /content: a recording with Media's preview plays it in its picture; one without asks for nothing.
const feed = fs.readFileSync(path.join(ROOT, 'public/js/content-feed.js'), 'utf8');
const vodCard = feed.slice(feed.indexOf('function vodCard('), feed.indexOf('function clipCard('));
assert.ok(vodCard.includes("'data-ov-preview-box': !!it.preview_url") && vodCard.includes("'data-ov-preview': it.preview_url || null"), '/content recording cards');
const css = fs.readFileSync(path.join(ROOT, 'public/css/style.css'), 'utf8');
assert.ok(!/video\.card-preview|\.card-preview-bar|is-previewing/.test(css), 'the old preview\'s styles are gone');
console.log('card-preview-live: attributes, refused addresses, hls.js, preview views, load order, cards');
