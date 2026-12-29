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
 * hybrid-touch-and-landscape (12-22 review): a laptop with a touch screen says its main pointer is a fine one (the
 * touchpad) and has a coarse one too, so `pointer: coarse` missed it while a finger can still press the bar. In Paper
 * and Vibe, upright-narrow (390) and wide (1280, the studio asked for by Full screen, then its controls shown), the four
 * top-bar controls (the count, Full screen, health, End) are 44 px targets in one row; a desktop with only a mouse keeps
 * the bar as it was (30 px pills, a 34 px End).
 * 12-22 review: the pointers are set, not read from the host. Headless Chrome reports the machine's own input devices,
 * and a CI runner has none (`pointer: none`), so "a mouse-only desktop" is a browser told so (Blink's pointer settings:
 * 1 none | 2 coarse | 4 fine; hover 1 none | 2 hover), and the touch-screen laptop is one too.
 *
 *   node test/studio-controls-fit-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('studio-controls-fit-chrome: skipped (no Chrome)'); process.exit(0); }

const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'public/css/features/broadcast.css'), 'utf8');
const js = fs.readFileSync(path.join(root, 'public/js/broadcast-studio.js'), 'utf8');
const rows = Array.from({ length: 12 }, (_, i) => `<div class="chat-msg">viewer_${i}: hello ${i}</div>`).join('');
// Font Awesome is not loaded here: an icon takes the 1em it takes on the site.
const themeCss = fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/theme-loader')), 'theme-loader.css'), 'utf8');
const themes = Object.fromEntries(BUILTIN_THEMES.filter((t) => t.id === 'paper' || t.id === 'vibe').map((t) => [t.id, t]));
assert.deepStrictEqual(Object.keys(themes).sort(), ['paper', 'vibe'], 'Paper and Vibe are built-in themes');
// A theme is painted the way theme-loader.js paints it (its stylesheet, data-theme, the palette on <html>), with no
// request to openvibe.network.
const themed = (t) => !t ? '' : `<link rel="stylesheet" href="/theme-loader.css"><script>(() => { const d = document.documentElement;
  d.setAttribute('data-theme', ${JSON.stringify(t.id)}); d.setAttribute('data-theme-mode', ${JSON.stringify(t.mode)});
  for (const [k, v] of Object.entries(${JSON.stringify(t.variables)})) d.style.setProperty(k, v); })();</script>`;
const page = (t) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>*,*::before,*::after{box-sizing:border-box}body{margin:0;background:#0b1220;color:#fff;font:14px sans-serif}i.fa-solid{display:inline-block;width:1em}</style>
${themed(t)}<link rel="stylesheet" href="/broadcast.css">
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
    if (req.url === '/theme-loader.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(themeCss); }
    const theme = themes[new URL(req.url, 'http://x').searchParams.get('theme')];
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page(theme));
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
    healthLabel: health.getAttribute('aria-label') || '', barTop: parseFloat(getComputedStyle(document.querySelector('.bcs-top')).paddingTop),
    theme: document.documentElement.getAttribute('data-theme') || '',
    media: ['(pointer: coarse)', '(pointer: fine)', '(any-pointer: coarse)'].map((q) => matchMedia(q).matches) };
})()`;
const overlap = (a, b) => a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5;
const TOP = ['bcs-viewers', 'bcs-focus', 'bcs-health', 'bcs-end'];
// A mouse and nothing else, and a touch-screen laptop (a fine main pointer that hovers, a coarse one beside it).
const MOUSE_ONLY = '--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2';
const TOUCH_LAPTOP = '--blink-settings=primaryPointerType=4,availablePointerTypes=6,primaryHoverType=2,availableHoverTypes=2';

/** The studio up in a window of w×hgt with no touch emulation (the pointers the browser was launched with), in a theme. From 761 px
 *  the studio is the one Full screen asks for, its controls then shown again (as a tap on "Controls" does). */
async function desktopStudio(browser, base, w, hgt, theme) {
    const at = `${w}×${hgt} ${theme}`;
    const ctx = await browser.newContext();
    const p = await h.openPage(browser, ctx, { width: 1280, height: 800 });   // 1280: the harness adds no touch screen
    await p.send('Emulation.setDeviceMetricsOverride', { width: w, height: hgt, deviceScaleFactor: 1, mobile: false });
    await p.goto(`${base}?theme=${theme}`, { maxMs: 6000 });
    if (w > 760) {
        await h.eventually(async () => assert.ok(await p.evaluate("typeof window.bcStudio?.fullscreen === 'function'"), `${at}: the studio script is up`));
        await p.evaluate('window.bcStudio.fullscreen()');
        await h.eventually(async () => assert.ok(await p.evaluate("!!document.getElementById('bcs-focus')"), `${at}: Full screen opened the studio`));
        await p.evaluate("document.getElementById('bcs-focus').click()");
        await h.eventually(async () => assert.ok(await p.evaluate("!document.body.classList.contains('bcs-clean')"), `${at}: the controls are shown`));
    }
    await h.eventually(async () => assert.ok(await p.evaluate("document.getElementById('bcs-time')?.textContent === '1:23:45'"), `${at}: the studio is up, a long stream`));
    const m = await p.evaluate(MEASURE);
    assert.strictEqual(m.theme, theme, `${at}: painted in ${theme}`);
    await p.close(); await ctx.dispose();
    return { at, m };
}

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
    } finally { await browser.close(); fs.rmSync(tmp, { recursive: true, force: true }); }

    // A mouse and nothing else: the top bar as it was.
    const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-studio-fit-'));
    const mouse = await h.launch({ tmpDir: tmp1, args: [MOUSE_ONLY] });
    try {
        for (const [w, hgt] of [[390, 844], [1280, 800]]) for (const theme of ['paper', 'vibe']) {
            const { at, m } = await desktopStudio(mouse, base, w, hgt, theme);
            assert.deepStrictEqual(m.media, [false, true, false], `${at}: a mouse-only desktop`);
            for (const id of TOP) assert.ok(m.controls[id], `${at}: ${id} is on the picture`);
            assert.deepStrictEqual(TOP.map((id) => Math.round(m.controls[id].h)), [30, 30, 30, 34], `${at}: a mouse keeps the 30 px pills and the 34 px End`);
            assert.strictEqual(m.barTop, 10, `${at}: the bar keeps its 10 px top`);
        }
        console.log('studio-controls-fit-chrome: a mouse-only desktop at 390 and 1280, Paper and Vibe: the top bar unchanged');
    } finally { await mouse.close(); fs.rmSync(tmp1, { recursive: true, force: true }); }

    // hybrid-touch-and-landscape: a touch-screen laptop. Its main pointer is fine and it hovers; a coarse pointer (the
    // screen) is there as well.
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-studio-fit-'));
    const hybrid = await h.launch({ tmpDir: tmp2, args: [TOUCH_LAPTOP] });
    try {
        for (const [w, hgt] of [[390, 844], [1280, 800]]) for (const theme of ['paper', 'vibe']) {
            const { at, m } = await desktopStudio(hybrid, base, w, hgt, theme);
            assert.deepStrictEqual(m.media, [false, true, true], `${at}: a fine main pointer with a touch screen beside it`);
            assert.ok(m.sw <= m.vw, `${at}: no sideways scroll (${m.sw})`);
            const top = TOP.map((id) => { assert.ok(m.controls[id], `${at}: ${id} is on the picture`); return [id, m.controls[id]]; });
            for (const [id, b] of top) {
                assert.ok(b.w >= 44 && b.h >= 44, `${at}: ${id} is a 44 px target on a touch screen (${Math.round(b.w)}×${Math.round(b.h)})`);
                assert.ok(b.l >= 0 && b.t >= 0 && b.r <= m.vw && b.b <= 56, `${at}: ${id} is in the one top row, inside the screen ${JSON.stringify(b)}`);
            }
            for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) {
                assert.ok(!overlap(top[i][1], top[j][1]), `${at}: ${top[i][0]} and ${top[j][0]} do not overlap`);
            }
            for (const id of ['bcs-viewers', 'bcs-focus', 'bcs-health']) {
                assert.ok(m.controls[id].inner <= 32, `${at}: ${id} keeps its 30 px pill look (${m.controls[id].inner})`);
            }
            assert.ok(/^Connection: Connecting\./.test(m.healthLabel), `${at}: the health pill keeps its words as its label`);
        }
        console.log('studio-controls-fit-chrome: a touch-screen laptop at 390 and 1280, Paper and Vibe: four 44 px top-bar controls in one row');
    } finally { await hybrid.close(); server.close(); fs.rmSync(tmp2, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
