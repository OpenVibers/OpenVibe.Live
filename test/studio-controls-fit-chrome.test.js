'use strict';
/**
 * The live phone studio's controls around the picture (plan 70, "Keep live Studio controls usable around the picture";
 * 12-21). Real Chrome on a touch screen, the real broadcast.css and broadcast-studio.js, a canvas for the camera, a long
 * stream (1:23:45), 128 watching and the connection still "Connecting", the widest the top bar gets:
 *   - upright at 320, 360 and 390 and sideways at 844×390, every control on the picture (LIVE, the count, Full screen,
 *     health, End and the rail) is a 44 px touch target, inside the screen, and no two of them overlap; the chat does
 *     not sit under the rail or the top bar;
 *   - the top bar stays one row, above the notes under it (56 px), and its pills keep their 30 px look;
 *   - the health pill keeps its words as its label when an upright phone shows only its dot.
 *
 *   node test/studio-controls-fit-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('studio-controls-fit-chrome: skipped (no Chrome)'); process.exit(0); }

const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'public/css/features/broadcast.css'), 'utf8');
const js = fs.readFileSync(path.join(root, 'public/js/broadcast-studio.js'), 'utf8');
const rows = Array.from({ length: 12 }, (_, i) => `<div class="chat-msg">viewer_${i}: hello ${i}</div>`).join('');
// Font Awesome is not loaded here: an icon takes the 1em it takes on the site.
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>*,*::before,*::after{box-sizing:border-box}body{margin:0;background:#0b1220;color:#fff;font:14px sans-serif}i.fa-solid{display:inline-block;width:1em}</style>
<link rel="stylesheet" href="/broadcast.css">
<span id="bc-uptime" hidden>1:23:45</span><span id="bc-viewer-count" hidden>128</span>
<section id="page-broadcast" class="active"><div id="bc-browser-broadcast" style="display:block">
  <div id="bc-video-container" class="bc-video-container"><video id="bc-video-preview" muted playsinline autoplay></video>
    <div class="bc-stats-overlay" id="bc-stats-overlay" style="display:none"></div></div>
</div></section>
<aside id="bc-chat-sidebar" class="chat-sidebar"><div id="bc-chat-messages" class="chat-messages">${rows}</div>
  <div class="chat-users-panel"><div class="chat-users-row">viewer_one</div></div></aside>
<script>
  const cv = document.createElement('canvas'); cv.width = 640; cv.height = 360;
  const g = cv.getContext('2d'); setInterval(() => { g.fillStyle = '#356'; g.fillRect(0, 0, 640, 360); }, 50);
  const camera = cv.captureStream(15);
  const ac = new AudioContext(); camera.addTrack(ac.createMediaStreamDestination().stream.getAudioTracks()[0]);
  document.getElementById('bc-video-preview').srcObject = camera;
  var broadcastState = { activeStreamId: 1, settings: {} };
  function getActiveStreamState() { return { localStream: camera }; }
</script><script src="/broadcast-studio.js"></script>`;
const server = http.createServer((req, res) => {
    if (req.url === '/broadcast.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); }
    if (req.url === '/broadcast-studio.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(js); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});

const MEASURE = `(() => {
  const box = (e) => { if (!e) return null; const s = getComputedStyle(e); const r = e.getBoundingClientRect();
    if (s.display === 'none' || s.visibility === 'hidden' || r.width === 0) return null;
    return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height, inner: e.clientHeight }; };
  const controls = {};
  for (const b of document.querySelectorAll('.bcs-top button, .bcs-rail .bcs-btn')) { const x = box(b); if (x) controls[b.dataset.act || b.id] = x; }
  const health = document.getElementById('bcs-health');
  return { vw: innerWidth, vh: innerHeight, sw: document.documentElement.scrollWidth, controls,
    live: box(document.getElementById('bcs-live')), chat: box(document.getElementById('bc-chat-sidebar')),
    healthLabel: health.getAttribute('aria-label') || '' };
})()`;
const overlap = (a, b) => a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-studio-fit-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        for (const [w, hgt] of [[320, 640], [360, 740], [390, 844], [844, 390]]) {
            const at = `${w}×${hgt}`;
            const ctx = await browser.newContext();
            const p = await h.openPage(browser, ctx, { width: w, height: hgt });
            await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await p.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
            await p.goto(base, { maxMs: 6000 });
            await h.eventually(async () => assert.ok(await p.evaluate("document.getElementById('bcs-time')?.textContent === '1:23:45'"), `${at}: the studio is up, a long stream`));
            const m = await p.evaluate(MEASURE);
            assert.ok(m.sw <= m.vw, `${at}: no sideways scroll (${m.sw})`);
            for (const id of ['bcs-viewers', 'bcs-focus', 'bcs-health', 'bcs-end', 'flip', 'mic', 'cam', 'chat', 'clip', 'more']) {
                assert.ok(m.controls[id], `${at}: ${id} is on the picture`);
            }
            const all = Object.entries(m.controls).concat([['live', m.live]]);
            for (const [id, b] of Object.entries(m.controls)) {
                assert.ok(b.w >= 44 && b.h >= 44, `${at}: ${id} is a 44 px target (${Math.round(b.w)}×${Math.round(b.h)})`);
            }
            for (const [id, b] of all) {
                assert.ok(b.l >= 0 && b.t >= 0 && b.r <= m.vw && b.b <= m.vh, `${at}: ${id} is inside the screen ${JSON.stringify(b)}`);
                assert.ok(!overlap(b, m.chat) || id === 'live', `${at}: ${id} is clear of the chat`);
            }
            for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
                assert.ok(!overlap(all[i][1], all[j][1]), `${at}: ${all[i][0]} and ${all[j][0]} do not overlap`);
            }
            for (const id of ['bcs-viewers', 'bcs-focus', 'bcs-health', 'bcs-end']) {
                assert.ok(m.controls[id].b <= 56, `${at}: ${id} stays in the one top row, above the notes (bottom ${Math.round(m.controls[id].b)})`);
            }
            for (const id of ['bcs-viewers', 'bcs-focus', 'bcs-health']) {
                assert.ok(m.controls[id].inner <= 32, `${at}: ${id} keeps its 30 px pill look (${m.controls[id].inner})`);
            }
            assert.ok(/^Connection: Connecting\./.test(m.healthLabel), `${at}: the health pill keeps its words as its label`);
            await p.close();
        }
        console.log('studio-controls-fit-chrome: the live phone studio at 320, 360, 390 and sideways: 44 px controls, one top row, nothing overlaps');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
