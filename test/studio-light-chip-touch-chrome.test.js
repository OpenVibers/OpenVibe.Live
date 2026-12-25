'use strict';
/**
 * The studio's light note on a touch screen (recheck of #1626, 12-22). The note became a compact chip under the studio's
 * bar: its words open the tip, and × puts it away. On a phone both were smaller than a finger (the chip 38 px tall, the ×
 * 36×38), so a thumb meant for × opened the tip instead. Real Chrome on a touch screen, the real broadcast.css (base and
 * feature), broadcast-studio.js and the note's own code from broadcast.js (_showBroadcastLightNote):
 *   - upright at 320 and 390 and sideways at 844×390, a black camera, a black screen share (the longest words) and a very
 *     dark picture, with and without the "Mic off" flag above it: the chip and × are 44 px targets on one row (at 320
 *     the × dropped under the chip), inside the screen, under the bar's controls, never over the flag, and the page
 *     does not scroll sideways;
 *   - a tap on × puts the note away.
 *
 *   node test/studio-light-chip-touch-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('studio-light-chip-touch-chrome: skipped (no Chrome)'); process.exit(0); }

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const css = read('public/css/broadcast.css') + '\n' + read('public/css/features/broadcast.css');
const studio = read('public/js/broadcast-studio.js');
const bc = read('public/js/broadcast.js');
const from = bc.indexOf('function _bcNotes(make)');
const to = bc.indexOf('function _bcLightOpen(', from);
const end = bc.indexOf('\n}\n', to);
assert.ok(from > 0 && to > from && end > to, 'broadcast.js has the note code: _bcNotes … _bcLightOpen');
const noteCode = bc.slice(from, end + 3);
const rows = Array.from({ length: 12 }, (_, i) => `<div class="chat-msg">viewer_${i}: hello ${i}</div>`).join('');
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>*,*::before,*::after{box-sizing:border-box}body{margin:0;background:#0b1220;color:#fff;font:14px sans-serif}i.fa-solid{display:inline-block;width:1em}</style>
<link rel="stylesheet" href="/broadcast.css">
<span id="bc-uptime" hidden>1:23:45</span><span id="bc-viewer-count" hidden>128</span>
<section id="page-broadcast" class="active"><div id="bc-browser-broadcast" style="display:block">
  <div id="bc-video-container" class="bc-video-container"><video id="bc-video-preview" muted playsinline autoplay></video>
    <div class="bc-stats-overlay" id="bc-stats-overlay" style="display:none"></div></div>
</div></section>
<aside id="bc-chat-sidebar" class="chat-sidebar"><div id="bc-chat-messages" class="chat-messages">${rows}</div></aside>
<script>
  const cv = document.createElement('canvas'); cv.width = 640; cv.height = 360;
  const g = cv.getContext('2d'); setInterval(() => { g.fillStyle = '#356'; g.fillRect(0, 0, 640, 360); }, 50);
  const camera = cv.captureStream(15);
  const ac = new AudioContext(); camera.addTrack(ac.createMediaStreamDestination().stream.getAudioTracks()[0]);
  document.getElementById('bc-video-preview').srcObject = camera;
  var broadcastState = { activeStreamId: 1, settings: {} };
  const streamState = { localStream: camera };   // one object for the stream, as the page keeps it: its Mic choice lives there
  function getActiveStreamState() { return streamState; }
  ${noteCode}
</script><script src="/broadcast-studio.js"></script>`;
const server = http.createServer((req, res) => {
    if (req.url === '/broadcast.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); }
    if (req.url === '/broadcast-studio.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(studio); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});

const MEASURE = `(() => {
  const box = (e) => { if (!e) return null; const s = getComputedStyle(e); const r = e.getBoundingClientRect();
    if (s.display === 'none' || s.visibility === 'hidden' || r.width === 0) return null;
    return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
  return { vw: innerWidth, vh: innerHeight, sw: document.documentElement.scrollWidth,
    chip: box(document.querySelector('#bc-light-note .bc-light-chip')), x: box(document.querySelector('#bc-light-note .bc-light-x')),
    flag: box(document.querySelector('#bcs-flags .bcs-flag')),
    top: [...document.querySelectorAll('.bcs-top button')].map(box).filter(Boolean) };
})()`;
const overlap = (a, b) => a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-light-chip-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        for (const [w, hgt] of [[320, 640], [390, 844], [844, 390]]) {
            const ctx = await browser.newContext();
            const p = await h.openPage(browser, ctx, { width: w, height: hgt });
            await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await p.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
            await p.goto(base, { maxMs: 6000 });
            await h.eventually(async () => assert.ok(await p.evaluate("document.getElementById('bcs-time')?.textContent === '1:23:45'"), `${w}×${hgt}: the studio is up`));
            assert.ok(await p.evaluate("matchMedia('(any-pointer: coarse)').matches"), `${w}×${hgt}: a touch screen`);
            for (const micOff of [false, true]) {
                if (micOff) {
                    await p.evaluate('bcStudio.toggleMic()');
                    await h.eventually(async () => assert.ok(await p.evaluate("!!document.querySelector('#bcs-flags .bcs-flag')"), `${w}×${hgt}: the Mic off flag shows`));
                }
                for (const [state, screen] of [['black', false], ['black', true], ['dark', false]]) {
                    const at = `${w}×${hgt} ${state}${screen ? ' screen share' : ''}${micOff ? ' under the Mic off flag' : ''}`;
                    await p.evaluate(`_showBroadcastLightNote(${JSON.stringify(state)}, ${screen})`);
                    await wait(350);   // the note's entrance
                    const m = await p.evaluate(MEASURE);
                    assert.ok(m.chip && m.x, `${at}: the chip and its × show`);
                    assert.ok(m.sw <= m.vw, `${at}: no sideways scroll (${m.sw})`);
                    for (const [id, b] of [['chip', m.chip], ['×', m.x]]) {
                        assert.ok(b.w >= 44 && b.h >= 44, `${at}: the ${id} is a 44 px target (${Math.round(b.w)}×${Math.round(b.h)})`);
                        assert.ok(b.l >= 0 && b.t >= 0 && b.r <= m.vw && b.b <= m.vh, `${at}: the ${id} is inside the screen ${JSON.stringify(b)}`);
                        for (const t of m.top) assert.ok(!overlap(b, t), `${at}: the ${id} is clear of the bar's controls`);
                        if (micOff) assert.ok(m.flag && !overlap(b, m.flag), `${at}: the ${id} is under the flag, not over it`);
                    }
                    assert.ok(Math.abs(m.chip.t - m.x.t) < 1 && m.x.l >= m.chip.r - 0.5, `${at}: the chip and × share one row`);
                    // Folded (after 6 s, or a tap on the chip): still one row of two 44 px targets.
                    await p.evaluate("_bcLightOpen(document.getElementById('bc-light-note'), false)");
                    const f = await p.evaluate(MEASURE);
                    assert.ok(f.chip.h >= 44 && f.x.w >= 44 && f.x.h >= 44 && Math.abs(f.chip.t - f.x.t) < 1 && f.x.r <= f.vw, `${at}: folded, the chip and × are one row of 44 px targets`);
                    await p.evaluate("_showBroadcastLightNote('ok')");
                }
            }
            // The × puts the note away.
            await p.evaluate("_showBroadcastLightNote('black', false)");
            await wait(350);
            await p.evaluate("document.querySelector('#bc-light-note .bc-light-x').click()");
            assert.ok(await p.evaluate("!document.getElementById('bc-light-note')"), `${w}×${hgt}: × puts the note away`);
            await p.close(); await ctx.dispose();
        }
        console.log('studio-light-chip-touch-chrome: the light chip and its × are 44 px targets on one row at 320, 390 and sideways, under the bar and the flags');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
