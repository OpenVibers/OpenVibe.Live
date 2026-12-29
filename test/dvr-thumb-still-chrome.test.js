'use strict';
/**
 * The rewound seek thumb does not jump by itself (12-20, the owner's phone note, L6): while rewound and
 * PAUSED (the playhead fixed at 300 s into a 600 s stream), the history poll re-anchors the live edge every
 * ~20 s — here simulated at 10 s (−8 s) and 30 s (+25 s). The real public/js/stream-player.js and
 * dvr-time.js run in Chrome at 390 px on the page's own clock (Date.now, stepped 250 ms a sample, no waiting);
 * the fill width is sampled every 250 ms of that clock for 60 s.
 *   - no single step moves the thumb by more than the bar's real growth plus the edge tracker's slew
 *     (0.35 % of the bar here) — a poll re-anchor must not jump it;
 *   - after 60 s the thumb sits where the grown bar puts a fixed 300 s moment (no drift to an edge);
 *   - with the stream's clock frozen (serverNowAt: Infinity, as dvr-seek-chrome.test.js holds it) the thumb
 *     does not move at all.
 * Before the tracker, the −8 s re-anchor alone stepped the thumb +0.64 % in one sample.
 *
 *   node test/dvr-thumb-still-chrome.test.js   (OV_SKIP_BROWSER=1 or no Chrome: skipped)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('dvr-thumb-still-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

const ROOT = path.join(__dirname, '..');
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>DVR thumb</title><link rel="icon" href="data:,">
<style>body{margin:0;background:#111}#video-container{width:390px;height:844px;position:relative;background:#222}
.dvr-progress-wrap{position:absolute;left:12px;right:12px;bottom:16px}.dvr-progress-bar{position:relative;height:6px;background:#444}
#dvr-progress-fill{height:100%;width:0%;background:#4da3ff}#dvr-progress-pending{background:#666}
#dvr-progress-buffer{height:100%;background:#888;width:100%}</style></head>
<body>
<div class="video-container" id="video-container">
  <video id="video-element" autoplay playsinline muted></video>
  <div class="dvr-progress-wrap" id="dvr-progress-wrap">
    <div class="dvr-progress-bar" id="dvr-progress-bar">
      <div class="dvr-progress-buffer" id="dvr-progress-buffer"></div>
      <div class="dvr-progress-fill" id="dvr-progress-fill"></div>
      <div class="dvr-progress-pending" id="dvr-progress-pending" hidden></div>
      <div class="dvr-progress-missing" id="dvr-progress-missing" hidden></div>
      <div class="dvr-progress-markers" id="dvr-progress-markers" aria-hidden="true"></div>
    </div>
    <span class="dvr-time-display" id="dvr-time-display" style="display:none" hidden></span>
    <button id="dvr-live-btn" style="display:none">LIVE</button>
  </div>
</div>
<script src="/dvr-time.js"></script>
<script src="/stream-player.js"></script>
</body></html>`;
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(PAGE); }
    const file = { '/dvr-time.js': 'dvr-time.js', '/stream-player.js': 'stream-player.js' }[u.pathname];
    if (file) { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(fs.readFileSync(path.join(ROOT, 'public/js', file))); }
    res.writeHead(404); return res.end();
});
const SETUP = `(() => {
  window.__clock = 1e12; Date.now = () => window.__clock;
  const v = document.getElementById('video-element');
  Object.defineProperty(v, 'currentTime', { configurable: true, get: () => 300, set: () => {} });
  dvrState.active = true; dvrState.isLive = false; dvrState.epoch = 3; dvrState.streamId = 3413;
  dvrState.earlier = []; dvrState.activeAt = null; dvrState.playingPart = null;
  dvrState.serverNow = 600; dvrState.serverNowAt = Date.now();
  dvrState.recorded = 600; dvrState.hlsUrl = null; dvrState.dvrHls = null; dvrState.dvrSrc = null;
  dvrState.duration = 600; dvrState.seekable = true;
  updateDVRUI();
  return document.getElementById('dvr-progress-fill').style.width;
})()`;
const SAMPLE = `(() => { window.__clock += 250; updateDVRUI(); return parseFloat(document.getElementById('dvr-progress-fill').style.width || '0'); })()`;
const POLL_BACK = `(() => { dvrState.serverNow = 602; dvrState.serverNowAt = Date.now(); return true; })()`;
const POLL_FWD = `(() => { dvrState.serverNow = 655; dvrState.serverNowAt = Date.now(); return true; })()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-dvr-thumb-')) });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await p.goto(`${base}/`);
        const first = await p.evaluate(SETUP);
        assert.ok(Math.abs(parseFloat(first) - 50) < 1, `thumb starts at the paused moment (got ${first})`);
        const widths = [parseFloat(first)];
        for (let i = 1; i <= 240; i++) {
            if (i === 40) await p.evaluate(POLL_BACK);
            if (i === 120) await p.evaluate(POLL_FWD);
            widths.push(await p.evaluate(SAMPLE));
        }
        assert.strictEqual(await p.evaluate('window.__clock - 1e12'), 60000, `sampled for a full minute (${widths.length} samples)`);
        let maxStep = 0; let maxAt = -1;
        for (let i = 1; i < widths.length; i++) {
            const step = Math.abs(widths[i] - widths[i - 1]);
            if (step > maxStep) { maxStep = step; maxAt = i; }
        }
        assert.ok(maxStep <= 0.35, `thumb never jumps (max 250 ms step ${maxStep.toFixed(3)}% at sample ${maxAt})`);
        const last = widths[widths.length - 1];
        assert.ok(last > 40 && last < 50, `paused thumb ends where the grown bar puts 300 s (got ${last}%)`);
        // Part join (pre-review Muse 9): the epoch (the tracker's part key) rolls while the bar
        // keeps growing; the thumb must glide across the join under the same step bound.
        await p.evaluate(`(() => { dvrState.epoch = 4; dvrState.serverNow = 657; dvrState.serverNowAt = Date.now(); dvrState.recorded = 602; return true; })()`);
        const joinWidths = [];
        for (let i = 0; i < 32; i++) joinWidths.push(await p.evaluate(SAMPLE));
        let joinMax = 0;
        for (let i = 1; i < joinWidths.length; i++) joinMax = Math.max(joinMax, Math.abs(joinWidths[i] - joinWidths[i - 1]));
        assert.ok(Math.abs(joinWidths[0] - last) <= 0.35, `no snap in the first sample after the join (was ${last}%, became ${joinWidths[0]}%)`);
        assert.ok(joinMax <= 0.35, `thumb glides across the part join (max step ${joinMax.toFixed(3)}%)`);
        // The stream's clock frozen (dvr-seek-chrome.test.js holds it so for exact numbers): a minute of the page's
        // clock does not move the thumb. The wall-clock tracker grew the bar anyway, and the thumb crept left.
        // (A fresh tracker, so no correction from the polls above is still being given back.)
        await p.evaluate(`(() => { dvrState._edgeTracker = null; dvrState.serverNowAt = Infinity; return true; })()`);
        const frozenFrom = await p.evaluate(SAMPLE);
        for (let i = 0; i < 240; i++) {
            const w = await p.evaluate(SAMPLE);
            assert.strictEqual(w, frozenFrom, `a frozen stream clock keeps the thumb still (sample ${i}: ${w}% vs ${frozenFrom}%)`);
        }
        console.log(`dvr-thumb-still-chrome: ok (${widths.length} samples over 60 s, max step ${maxStep.toFixed(3)}%)`);
    } finally {
        await browser.close();
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
