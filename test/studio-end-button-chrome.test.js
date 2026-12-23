'use strict';
/**
 * The live studio's End control (plan new 70, "Keep live Studio controls usable around the picture", 12-22).
 * The owner's End rule: End stays identifiable and reachable, but it does not dominate the picture or sit as a
 * second solid red pill beside the red LIVE pill. Real Chrome at 390×844 and sideways 844×390 (touch) mounts the
 * real broadcast.css and broadcast-studio.js with a canvas camera, then checks the dark pill, its red stop mark,
 * readable text, geometry clear of the other controls, and that a tap opens the confirm sheet rather than ending.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('studio-end-button-chrome: skipped (no Chrome)'); process.exit(0); }

const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'public/css/features/broadcast.css'), 'utf8');
const js = fs.readFileSync(path.join(root, 'public/js/broadcast-studio.js'), 'utf8');
const rows = Array.from({ length: 12 }, (_, i) => `<div class="chat-msg">viewer_${i}: hello ${i}</div>`).join('');
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>*,*::before,*::after{box-sizing:border-box}body{margin:0;background:#0b1220;color:#fff;font:14px sans-serif}i.fa-solid{display:inline-block;width:1em}</style>
<link rel="stylesheet" href="/broadcast.css">
<span id="bc-uptime" hidden>0:42</span><span id="bc-viewer-count" hidden>128</span>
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
    return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
  const end = document.getElementById('bcs-end');
  const es = getComputedStyle(end), mark = getComputedStyle(end, '::before');
  const live = document.getElementById('bcs-live');
  const others = {};
  for (const b of document.querySelectorAll('.bcs-top button, .bcs-rail .bcs-btn')) {
    if (b.id === 'bcs-end') continue;
    const x = box(b); if (x) others[b.dataset.act || b.id] = x;
  }
  return { vw: innerWidth, vh: innerHeight, sw: document.documentElement.scrollWidth,
    end: box(end), live: box(live), others, chat: box(document.getElementById('bc-chat-sidebar')),
    text: end.textContent.trim(), bg: es.backgroundColor, color: es.color, liveBg: getComputedStyle(live).backgroundColor, radius: es.borderRadius,
    markContent: mark.content, markBg: mark.backgroundColor, markW: parseFloat(mark.width), markH: parseFloat(mark.height) };
})()`;
const OVERLAP = "(a, b) => a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5";
function rgba(s) {
    const m = /rgba?\(([^)]+)\)/.exec(s || '');
    if (!m) return null;
    const p = m[1].split(/[\s,\/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
}
function lum([r, g, b]) {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
const contrast = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-studio-end-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        for (const [w, hgt, touch] of [[390, 844, true], [844, 390, true]]) {
            const at = `${w}×${hgt}`;
            const ctx = await browser.newContext();
            const p = await h.openPage(browser, ctx, { width: w, height: hgt });
            if (touch) {
                await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
                await p.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
            }
            await p.goto(base, { maxMs: 6000 });
            await h.eventually(async () => assert.ok(await p.evaluate("!!document.getElementById('bcs-end')"), `${at}: the studio is up`));
            const m = await p.evaluate(MEASURE);
            assert.ok(m.end, `${at}: End is on the picture`);
            assert.strictEqual(m.text, 'End', `${at}: End is identifiable by its label`);
            assert.ok(m.sw <= m.vw, `${at}: no sideways scroll (${m.sw})`);
            assert.ok(m.end.l >= 0 && m.end.t >= 0 && m.end.r <= m.vw && m.end.b <= m.vh, `${at}: End is inside the screen ${JSON.stringify(m.end)}`);
            assert.ok(!eval(OVERLAP)(m.end, m.chat), `${at}: End does not cover the chat`);

            // Dark neutral pill, not a second solid red pill beside LIVE.
            const bg = rgba(m.bg), liveBg = rgba(m.liveBg);
            assert.ok(bg, `${at}: End background parses (${m.bg})`);
            assert.ok(Math.max(bg[0], bg[1], bg[2]) <= 80, `${at}: End is a dark pill (${m.bg})`);
            assert.notDeepStrictEqual(bg.slice(0, 3), liveBg.slice(0, 3), `${at}: End is not the LIVE pill's solid red`);
            assert.ok(bg[3] >= 0.6, `${at}: End stays legible over the picture (alpha ${bg[3]})`);
            const fg = rgba(m.color);
            assert.ok(fg && contrast(fg, bg) >= 4.5, `${at}: End text has readable contrast (${m.color} on ${m.bg})`);
            assert.ok(/^999px$|^[0-9.]+px$/.test(m.radius), `${at}: End keeps its pill shape`);

            // Red stop mark, distinguishable from the LIVE dot and visible without filling the pill.
            assert.notStrictEqual(m.markContent, 'none', `${at}: End carries a visible stop mark`);
            assert.ok(m.markW >= 6 && m.markH >= 6 && m.markW <= 12 && m.markH <= 12, `${at}: stop mark is a small square (${m.markW}×${m.markH})`);
            const mark = rgba(m.markBg);
            assert.ok(mark && mark[0] >= 180 && mark[1] <= 140 && mark[2] <= 160, `${at}: stop mark is red (${m.markBg})`);
            assert.ok(m.end.w <= m.live.w, `${at}: End is no wider than the LIVE pill (${Math.round(m.end.w)} vs ${Math.round(m.live.w)})`);
            assert.ok(!eval(OVERLAP)(m.end, m.live), `${at}: End does not overlap LIVE`);
            for (const [id, box] of Object.entries(m.others)) assert.ok(!eval(OVERLAP)(m.end, box), `${at}: End does not overlap ${id}`);

            // Owner's End rule: the tap opens the confirmation rather than ending the stream immediately.
            await p.evaluate("document.getElementById('bcs-end').click()");
            const confirm = await p.evaluate("(() => { const b = document.querySelector('.bcs-confirm'); return b ? { title: b.querySelector('h3')?.textContent, buttons: [...b.querySelectorAll('button')].map((x) => x.textContent.trim()), keeping: !!b.querySelector('.bcs-chip') } : null; })()");
            assert.ok(confirm, `${at}: tapping End opens the confirmation`);
            assert.strictEqual(confirm.title, 'End your stream?', `${at}: confirmation asks first`);
            assert.deepStrictEqual(confirm.buttons, ['Keep streaming', 'End stream'], `${at}: keep and end are named choices`);
            assert.strictEqual(await p.evaluate("(() => { document.querySelector('.bcs-chip').click(); return !!document.querySelector('.bcs-confirm'); })()"), false, `${at}: Keep streaming closes the confirmation`);
            assert.ok(await p.evaluate("!!document.getElementById('bcs-end') && !document.querySelector('.bcs-confirm')"), `${at}: the studio stays live after keeping`);
            await p.close();
        }
        console.log('studio-end-button-chrome: upright/sideways phone dark End pill with a red stop mark, clear of LIVE/controls/chat, and a confirmed End action');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
