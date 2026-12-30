'use strict';
// Hover previews over the live DVR bar (M24) in real Chrome: the shipped preview layer from
// public/js/stream-player.js (extracted verbatim, as player-dvr-parts.test.js does) over the real
// channel.css and the real ov-timeline resolver — a paused hover paints the 640 px still, a
// playing hover paints the sheet tile (loaded once per area), a hover inside an earlier recording
// part shows the time on the quiet glyph, and leaving the bar hides the preview.
//
// With LIVE_SHARED_PLAYER on (test/helpers/shared-bar.js) the same hovers on the shared bar (ov-timeline.js in the
// shared row, the real channel page, stream-player.js and stream-player-shared.js), read by its own classes: the paused
// still, the playing tile (loaded once), the time alone over the earlier part, no picture for a snapshot whose ranges
// are confirmed empty, none from across a gap inside the recording, and leaving the bar hides it. Where there is no
// picture the shared preview shows the time alone with no box (emptyPicture 'time'), as Live's does, and no painted
// frame ever shows an empty box.
//
//   node test/player-dvr-preview-chrome.test.js      (OV_SHARED_PLAYER_MODES=off|on: one of the two)
//   OV_TIMELINE_PATH=/path/to/ov-timeline.js node test/player-dvr-preview-chrome.test.js  (override; the pin serves it from 4.465.0)
//
// Skips (exit 0) where Chrome is unavailable or the pinned openvibe-shared has no ov-timeline.js yet.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const SB = require('./helpers/shared-bar');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('player-dvr-preview-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');

function findTimelineJs() {
    if (process.env.OV_TIMELINE_PATH && fs.existsSync(process.env.OV_TIMELINE_PATH)) return process.env.OV_TIMELINE_PATH;
    try {
        const p = require.resolve('openvibe-shared/ov-timeline');
        if (fs.existsSync(p)) return p;
    } catch { /* fall through to the direct path */ }
    const direct = path.join(__dirname, '..', 'node_modules', 'openvibe-shared', 'ov-timeline.js');
    if (fs.existsSync(direct)) return direct;
    return null;
}
const timelineJs = findTimelineJs();
if (!timelineJs) {
    console.log('player-dvr-preview-chrome: skipped (no ov-timeline.js in the pin yet; set OV_TIMELINE_PATH)');
    process.exit(0);
}

const src = fs.readFileSync(path.join(root, 'public/js/stream-player.js'), 'utf8')
    + '\n' + fs.readFileSync(path.join(root, 'public/js/dvr-markers.js'), 'utf8');
function extract(name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++; else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(m.index, i + 1); }
    }
    throw new Error(`unbalanced ${name}`);
}
const DVR_FNS = ['_dvrRecorded', '_dvrLiveEdge', '_dvrModel', '_dvrLandable', '_dvrSpan', '_dvrFmtTime', '_dvrObjectElapsedMs', '_dvrFramesCell', '_dvrPreloadFrames', '_dvrFrameImage', '_dvrAbsolutizeFrames', '_dvrGapAt', '_dvrNearMarker', '_probeDvrPlaylist', '_dvrPreviewHide', '_dvrPreviewPaint', 'setupDVRSeek'].map(extract).join('\n');

// Span shape (player-dvr-parts): part 1 at 28..706 s, recording since 709 s, 900 s long (total 1581).
const FRAMES = {
    status: 'ready',
    max_distance_ms: 45000,
    sheets: [
        {
            url: '/frames/s0.webp', from_ms: 0, to_ms: 12000, cols: 12, rows: 1, tile_w: 160, tile_h: 90,
            tiles: Array.from({ length: 12 }, (_, i) => ({ index: i, at_ms: i * 1000 })),
        },
        {
            url: '/frames/s1.webp', from_ms: 600000, to_ms: 900000, cols: 12, rows: 1, tile_w: 160, tile_h: 90,
            tiles: [{ index: 0, at_ms: 600000 }, { index: 1, at_ms: 660000 }],
        },
    ],
    recent: [{ at_ms: 895000, url: '/frames/recent.webp' }],
    frame_url_template: '/frames/image?at_ms={at_ms}',
};

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/channel.css"></head>
<body style="margin:0;background:#0b1220">
<section id="page-channel" class="page active">
<video id="video-element" muted playsinline></video>
<div class="video-overlay" style="position:relative;width:900px;height:120px;margin:60px auto 0">
  <div class="dvr-progress-wrap" id="dvr-progress-wrap">
    <div class="dvr-preview" id="dvr-preview" hidden aria-hidden="true">
      <div class="dvr-preview-thumb is-empty"><svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3 9.5h18M3 14.5h18M7.5 5v14M16.5 5v14"/></svg></div>
      <div class="dvr-preview-t"><b></b><span></span></div>
    </div>
    <div class="dvr-progress-bar" id="dvr-progress-bar">
      <div class="dvr-progress-buffer" id="dvr-progress-buffer"></div>
      <div class="dvr-progress-fill" id="dvr-progress-fill"></div>
    </div>
    <button id="dvr-live-btn" type="button">Go live</button>
  </div>
</div>
</section>
<script src="/ov-timeline.js"></script>
<script src="/dvr-time.js"></script>
<script>
window.__paused = true;
window.getLiveStreamElapsedSeconds = () => 1609;
const __video = document.getElementById('video-element');
Object.defineProperty(__video, 'paused', { get: () => window.__paused });
function switchToDVR() {}
function jumpToLive() {}
function updateDVRUI() {}
var dvrState = ${JSON.stringify({
    active: true, isLive: false, seekable: true, vodFile: '/api/vods/6026/file', hlsUrl: null,
    duration: 900, earlier: [{ vodId: 6025, at: 28, end: 706, src: 'https://media.test/o/med_1/master.m3u8', hls: true }],
    activeAt: 709, playingPart: null, seeking: false, frames: FRAMES, framesUrl: null,
})};
dvrState.framesPreloaded = new Set();
${DVR_FNS}
setupDVRSeek();
window.__ready = true;
window.__hoverFrac = (frac) => {
    const w = document.getElementById('dvr-progress-bar') || document.getElementById('dvr-progress-wrap'); const r = w.getBoundingClientRect();
    w.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width * frac, clientY: r.top + 5, pointerType: 'mouse', bubbles: true }));
};
window.__thumb = () => {
    const th = document.querySelector('.dvr-preview-thumb');
    return { bg: th.style.backgroundImage, empty: th.classList.contains('is-empty'), hidden: document.getElementById('dvr-preview').hidden, title: document.querySelector('.dvr-preview-t b').textContent, sub: document.querySelector('.dvr-preview-t span').textContent };
};
</script>
</body></html>`;

// With the switch on: the whole channel page with the real player and the shared row, the same span and pictures.
const START = Date.parse('2026-12-29T10:00:00Z');
const onHtml = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Preview</title>'
    + '<link rel="stylesheet" href="/shared/theme-loader.css"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/channel.css"></head><body>'
    + '<section id="page-channel" class="page active">' + fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8') + '</section>'
    + '<script src="/shared/ov-timeline.js"></script><script src="/dvr-time.js"></script><script src="/js/stream-player.js"></script></body></html>';
function setupOn(frames, start) {
    document.getElementById('ch-live-area').style.display = 'block';
    document.querySelector('.video-placeholder').style.display = 'none';
    document.getElementById('video-container').classList.add('always-show-controls');
    playerType = 'webrtc';
    const c = document.createElement('canvas');
    c.width = 320; c.height = 180;
    c.getContext('2d').fillRect(0, 0, 320, 180);
    const video = document.getElementById('video-element');
    video.srcObject = c.captureStream(5);
    window.__paused = true;
    Object.defineProperty(video, 'paused', { configurable: true, get: () => window.__paused });
    window.__ct = 0;
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => window.__ct, set: (v) => { window.__ct = v; } });
    switchToDVR = () => {};
    jumpToLive = () => {};
    // Rewound in the recording (as the light page above), 1609 s into the stream, on a verified clock.
    Object.assign(dvrState, { active: true, isLive: false, seekable: true, vodFile: '/api/vods/6026/file', hlsUrl: null, vodId: 6026,
        duration: 900, earlier: [{ vodId: 6025, at: 28, end: 706, src: 'https://media.test/o/med_1/master.m3u8', hls: true }],
        activeAt: 709, playingPart: null, seeking: false, frames, framesUrl: null, ranges: null, framesPreloaded: new Set(), framesImages: new Map(),
        streamStartTime: start, serverNow: 1609, serverNowAt: Infinity, epoch: 'preview', streamId: 41, _edgeTracker: null });
    return window.__sharedUp();
}
function thumbOn() {
    const prev = document.querySelector('#video-overlay .ovtl-preview'), th = prev.querySelector('.ovtl-thumb');
    return { bg: th.style.backgroundImage, empty: th.classList.contains('is-empty'), shown: prev.classList.contains('is-show'),
        alone: prev.classList.contains('is-text') && getComputedStyle(th).display === 'none' };
}
const onPage = SB.inPage + '\n' + [setupOn, thumbOn].map((f) => `window.__${f.name} = ${f.toString()};`).join('\n');

const hits = {};
const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    hits[p] = (hits[p] || 0) + 1;
    if (p === '/on') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(onHtml); }
    if (p === '/js/stream-player.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(path.join(root, 'public/js/stream-player.js'))); }
    const shared = p !== '/shared/ov-timeline.js' && SB.sharedFile(p);
    if (shared) { res.writeHead(200, { 'content-type': p.endsWith('.css') ? 'text/css' : 'application/javascript' }); return res.end(fs.readFileSync(shared)); }
    if (p === '/shared/ov-timeline.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(timelineJs)); }
    if (p === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    if (p === '/channel.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/features/channel.css'))); }
    if (p === '/ov-timeline.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(timelineJs)); }
    if (p === '/dvr-time.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(path.join(root, 'public/js/dvr-time.js'))); }
    if (p.startsWith('/frames/')) { res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="90"><rect width="1920" height="90" fill="#345"/></svg>'); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(html);
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ovdvrp-')) });
    try {
      if (SB.modes().includes('off')) {
        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 800 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
        const until = async (expr) => { const end = Date.now() + 8000; while (Date.now() < end) { const v = await p.evaluate(expr); if (v) return v; await wait(50); } return false; };
        assert.ok(await until(`!!window.__ready`), 'the DVR preview layer mounts');

        // Paused hover 10 s into the recording (bar 691 of 1581): the 640 px still at the resolved frame.
        await p.evaluate(`window.__hoverFrac(${691 / 1581})`);
        await wait(400);
        let t = await p.evaluate(`window.__thumb()`);
        assert.ok(!t.hidden && !t.empty, 'the paused hover shows a frame');
        assert.ok(t.bg.includes('/frames/image?at_ms=10000'), `the paused still is the 640 px frame (${t.bg})`);
        assert.strictEqual(t.title, '11:59', 'the title is the stream moment (719 s)');

        // Playing: the sheet tile at that moment, loaded once across repeated hovers.
        await p.evaluate(`window.__paused = false`);
        const before = hits['/frames/s0.webp'] || 0;
        for (const f of [691 / 1581, 695 / 1581, 691 / 1581]) {
            await p.evaluate(`window.__hoverFrac(${f})`);
            await wait(300);
        }
        t = await p.evaluate(`window.__thumb()`);
        assert.ok(t.bg.includes('/frames/s0.webp'), `the playing hover paints the sheet tile (${t.bg})`);
        assert.ok((hits['/frames/s0.webp'] || 0) <= before + 2, `the sheet loads once per area (${before} -> ${hits['/frames/s0.webp']})`);

        // A hover inside the earlier part (stream 128 s): no recording frame — the time on the glyph.
        await p.evaluate(`window.__hoverFrac(${100 / 1581})`);
        await wait(400);
        t = await p.evaluate(`window.__thumb()`);
        assert.ok(!t.hidden && t.empty, 'an earlier part shows the glyph with the time');
        assert.strictEqual(t.title, '2:08', 'the title is that moment in the stream (128 s)');

        // Confirmed-empty ranges (ranges: []): real ov-timeline reads [] as unrestricted,
        // so Live must short-circuit before the lookup — the glyph with the time, no frame.
        await p.evaluate(`dvrState.ranges = []`);
        await p.evaluate(`window.__hoverFrac(${691 / 1581})`);
        await wait(400);
        t = await p.evaluate(`window.__thumb()`);
        assert.ok(!t.hidden && t.empty && !t.bg.includes('/frames/'), `confirmed-empty ranges show no frame against real Shared (${JSON.stringify(t)})`);
        await p.evaluate(`dvrState.ranges = null`);

        // Leaving the bar hides the preview.
        await p.evaluate(`document.getElementById('dvr-progress-wrap').dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }))`);
        await wait(200);
        t = await p.evaluate(`window.__thumb()`);
        assert.ok(t.hidden, 'leaving the bar hides the preview');

        console.log('player-dvr-preview-chrome: switch off: paused still, playing tile once, earlier-part glyph, confirmed-empty short-circuit, leave hides');
        await p.close();
      }

        // ── The switch on: the same hovers on the shared bar ──
        for (const width of SB.modes().includes('on') ? [1280, 390] : []) {
            const W = `switch on, ${width}px`;
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 800 });
            await p.goto(`http://127.0.0.1:${server.address().port}/on`, { maxMs: 8000 });
            await p.evaluate(onPage);
            assert.ok(await p.evaluate(`window.__setupOn(${JSON.stringify(FRAMES)}, ${START})`), `${W}: the shared bar is up`);
            const b = await SB.settled(p);
            const hover = (sec) => p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(SB.xAt(b, START + sec * 1000)), y: Math.round(b.y), button: 'none' });
            const look = async (sec, ok, what) => {
                await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(SB.xAt(b, START + (sec - 40) * 1000)), y: Math.round(b.y), button: 'none' });
                await hover(sec);
                let t;
                const end = Date.now() + 4000;
                while (Date.now() < end) { t = await p.evaluate('window.__thumbOn()'); if (ok(t)) return t; await wait(50); }
                assert.fail(`${W}: ${what} (${JSON.stringify(t)})`);
            };
            // Paused, 10 s into the recording (stream 719 s): the 640 px still of that moment.
            await look(719, (t) => t.shown && !t.empty && t.bg.includes('/frames/image?at_ms=10000'), 'the paused hover shows the 640 px still');
            // Playing: the sheet tile at that moment, loaded once across repeated hovers.
            await p.evaluate('window.__paused = false');
            const before = hits['/frames/s0.webp'] || 0;
            for (const sec of [719, 723, 719]) await look(sec, (t) => t.shown && t.bg.includes('/frames/s0.webp'), 'the playing hover paints the sheet tile');
            assert.ok((hits['/frames/s0.webp'] || 0) <= before + 2, `${W}: the sheet loads once per area (${before} -> ${hits['/frames/s0.webp']})`);
            // Over the earlier part (stream 128 s): no recording picture, the time alone.
            await look(128, (t) => t.shown && t.alone && !t.bg, 'over the earlier part the time alone, with no box');
            // A snapshot whose ranges are confirmed empty: no picture, though the index has one near.
            await p.evaluate('dvrState.ranges = []');
            await look(719, (t) => t.shown && t.alone && !t.bg.includes('/frames/'), 'confirmed-empty ranges show no picture');
            // A restarted recording: a gap from 5 s to 15 s of it. A moment in the gap shows no still from across it.
            await p.evaluate('dvrState.ranges = [{ from: 0, to: 5000 }, { from: 15000, to: 900000 }]');
            await look(719, (t) => t.shown && t.alone && !t.bg.includes('/frames/'), 'a moment in a gap of the recording shows no picture from across it');
            await look(711, (t) => t.shown && t.bg.includes('/frames/s0.webp'), 'a moment before the gap still has its own');
            await p.evaluate('dvrState.ranges = null');
            // Leaving the bar hides the preview.
            await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5, button: 'none' });
            const end = Date.now() + 3000;
            let gone = false;
            while (!gone && Date.now() < end) { gone = !(await p.evaluate('window.__thumbOn()')).shown; if (!gone) await wait(50); }
            assert.ok(gone, `${W}: leaving the bar hides the preview`);
            assert.strictEqual(await p.evaluate('window.__emptyBoxes()'), 0, `${W}: no painted frame showed an empty picture box`);
            const errors = p.state.errors.filter((e) => !/favicon|404/.test(`${e.url || ''} ${e.text || ''}`)).map((e) => e.source + ': ' + e.text);
            assert.deepStrictEqual(errors, [], `${W}: no page errors`);
            await p.close();
        }
        if (SB.modes().includes('on')) console.log('player-dvr-preview-chrome: switch on: paused still, playing tile once, time alone over the earlier part, none for empty ranges or across a gap, leave hides');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
