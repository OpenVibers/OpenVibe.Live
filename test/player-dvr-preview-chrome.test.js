'use strict';
// Hover previews over the live DVR bar (M24) in real Chrome: the shipped preview layer from
// public/js/stream-player.js (extracted verbatim, as player-dvr-parts.test.js does) over the real
// channel.css and the real ov-timeline resolver — a paused hover paints the 640 px still, a
// playing hover paints the sheet tile (loaded once per area), a hover inside an earlier recording
// part shows the time on the quiet glyph, and leaving the bar hides the preview.
//
//   node test/player-dvr-preview-chrome.test.js
//   OV_TIMELINE_PATH=/path/to/ov-timeline.js node test/player-dvr-preview-chrome.test.js  (override; the pin serves it from 4.465.0)
//
// Skips (exit 0) where Chrome is unavailable or the pinned openvibe-shared has no ov-timeline.js yet.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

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

const src = fs.readFileSync(path.join(root, 'public/js/stream-player.js'), 'utf8');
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
const DVR_FNS = ['_dvrRecorded', '_dvrLiveEdge', '_dvrModel', '_dvrLandable', '_dvrSpan', '_dvrFmtTime', '_dvrObjectElapsedMs', '_dvrFramesCell', '_dvrPreloadFrames', '_dvrAbsolutizeFrames', '_dvrGapAt', '_dvrNearMarker', '_probeDvrPlaylist', '_dvrPreviewHide', '_dvrPreviewPaint', 'setupDVRSeek'].map(extract).join('\n');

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
    activeAt: 709, framesPartAt: 709, framesExpiresAt: Number.MAX_SAFE_INTEGER, playingPart: null, seeking: false, frames: FRAMES, framesUrl: null, ranges: [{ from: 0, to: 900000 }],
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

const hits = {};
const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    hits[p] = (hits[p] || 0) + 1;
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
        await p.evaluate(`dvrState.ranges = [{ from: 0, to: 900000 }]`);

        // Leaving the bar hides the preview.
        await p.evaluate(`document.getElementById('dvr-progress-wrap').dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }))`);
        await wait(200);
        t = await p.evaluate(`window.__thumb()`);
        assert.ok(t.hidden, 'leaving the bar hides the preview');

        console.log('player-dvr-preview-chrome: paused still, playing tile once, earlier-part glyph, confirmed-empty short-circuit, leave hides');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
