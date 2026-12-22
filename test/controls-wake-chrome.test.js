'use strict';
// The owner, 12-21: "It's too easy to accidentally seek unintentionally or jump around the VOD or go back on a live
// stream when the controls aren't visible and haven't been faded in; you can accidentally tap or click in that area and
// jump around even tho you didn't even see the controls yet, so you need to make it wait". Live's real player overlay
// (style.css: hidden until hover, a 0.3 s fade) and the real guard from stream-player.js, in real Chromium: a tap or a
// click on the hidden seek bar only shows the controls and seeks nothing; once they are shown, the same press seeks; a
// drag that starts on the hidden bar moves nothing; a mouse that has hovered long enough seeks on its first click.
//   node test/controls-wake-chrome.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_DVR_BROWSER === '1') { console.error('controls-wake-chrome: required Chrome did not run'); process.exit(1); }
    console.log('controls-wake-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const sp = fs.readFileSync(path.join(root, 'public/js/stream-player.js'), 'utf8');
const start = sp.indexOf('(function ovControlsWake()');
assert.notEqual(start, -1, 'the guard is in stream-player.js');
const guard = sp.slice(start, sp.indexOf('})();', start) + 5);
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/theme-loader.css"><link rel="stylesheet" href="/style.css"><style>body{margin:0;background:#0b0f19}#video-container{position:relative;width:100%;height:360px;background:#000}
#dvr-progress-wrap{height:40px}#dvr-progress-bar{height:6px;margin:17px 12px;background:#555}
.video-overlay{transition:opacity 2s linear!important}</style></head><body>
<div class="video-container" id="video-container">
  <div class="video-overlay" id="video-overlay"><div class="dvr-progress-wrap" id="dvr-progress-wrap"><div class="dvr-progress-bar" id="dvr-progress-bar"></div></div>
  <div class="video-controls" style="height:44px"><button id="ctl" type="button" style="width:44px;height:44px">Play</button></div></div>
</div>
<script>
window.seeks = 0; window.drags = 0; window.plays = 0;
document.getElementById('ctl').addEventListener('click', () => { window.plays++; });
const wrap = document.getElementById('dvr-progress-wrap');
wrap.addEventListener('click', () => { window.seeks++; });
wrap.addEventListener('mousedown', () => { window.drags++; });
wrap.addEventListener('touchstart', () => { window.drags++; }, { passive: true });
${guard}
</script></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/theme-loader.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'node_modules/openvibe-shared/theme-loader.css'))); }
    if (req.url.split('?')[0] === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-controls-wake-')) });
    // (the review of #1683, round 3: a clean Chromium started with the pointer over the player, so the controls were
    // already shown; each start is now made and read, not assumed)
    const opacity = (p) => p.evaluate("parseFloat(getComputedStyle(document.getElementById('video-overlay')).opacity)");
    const until = async (p, test, what, ms = 8000) => {
        const end = Date.now() + ms;
        for (;;) { const v = await opacity(p); if (test(v)) return v; if (Date.now() > end) throw new Error(`${what}: opacity stayed ${v}`); await wait(50); }
    };
    const away = (p) => p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 780 });   // below the player
    try {
        // a phone: taps
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
            await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
            await p.goto(base + '/');
            const pt = await p.evaluate("(() => { const r = document.getElementById('dvr-progress-bar').getBoundingClientRect(); return { x: r.left + r.width * 0.3, y: r.top + r.height / 2 }; })()");
            const touch = (type, at) => p.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [{ x: at.x, y: at.y }] : [] });
            const tap = async (at = pt) => { await touch('touchStart', at); await touch('touchEnd'); };
            const hide = async () => { await away(p); await tap({ x: 20, y: 780 }); return until(p, (v) => v < 0.02, 'hidden before the press'); };
            await hide();
            assert.ok((await opacity(p)) < 0.02, 'hidden at the moment of the press');
            await tap();
            await wait(150);
            assert.deepEqual(await p.evaluate('[seeks, drags]'), [0, 0], 'a tap on the hidden bar seeks nothing and starts no drag');
            await until(p, (v) => v > 0.98, 'the tap shows the controls');
            await tap();
            await wait(120);
            assert.equal(await p.evaluate('seeks'), 1, 'a fresh tap on the shown bar seeks');

            // a press on the hidden bar that is cancelled: nothing, and the next tap on the shown bar seeks
            await hide();
            const was = await p.evaluate('[seeks, drags]');
            assert.ok((await opacity(p)) < 0.02, 'hidden at the moment of the press');
            await touch('touchStart', pt);
            await touch('touchCancel');
            await wait(150);
            { const sd = await p.evaluate('[seeks, drags]'); assert.deepEqual(sd, was, 'a cancelled press on the hidden bar does nothing: ' + JSON.stringify(sd)); }
            await until(p, (v) => v > 0.98, 'the press shows the controls');
            await tap();
            await wait(120);
            assert.equal(await p.evaluate('seeks'), 2, 'after a cancel, a fresh tap on the shown bar seeks');

            // only that gesture is dropped: Enter on a control right after a rejected tap works
            await hide();
            assert.ok((await opacity(p)) < 0.02, 'hidden at the moment of the press');
            await tap();
            await p.evaluate("document.getElementById('ctl').focus()");
            await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
            await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
            await wait(60);
            assert.equal(await p.evaluate('plays'), 1, 'Enter on a control right after a rejected tap works');
        }
        // a desktop: the mouse
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 800 });
            await p.goto(base + '/');
            const pt = await p.evaluate("(() => { const r = document.getElementById('dvr-progress-bar').getBoundingClientRect(); return { x: r.left + r.width * 0.3, y: r.top + r.height / 2 }; })()");
            const click = async () => {
                await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1 });
                await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 });
            };
            await away(p);
            await until(p, (v) => v < 0.02, 'hidden with the pointer away');
            // the pointer comes to the bar and presses while the controls are still fading in
            await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
            await wait(100);
            const at = await opacity(p);
            assert.ok(at > 0 && at < 0.98, `still fading in at the moment of the press (opacity ${at})`);
            await click();
            await wait(80);
            assert.deepEqual(await p.evaluate('[seeks, drags]'), [0, 0], 'a click while the controls fade in seeks nothing');
            // the same pointer once the controls are whole: a fresh click seeks and a drag can start
            await until(p, (v) => v > 0.98, 'the controls finish fading in');
            await click();
            await wait(80);
            assert.equal(await p.evaluate('seeks'), 1, 'shown: a fresh click seeks');
            assert.equal(await p.evaluate('drags'), 1, 'and a drag can start');

            // Motion Off reveals the controls before the first press reaches the guard.
            await away(p);
            await p.evaluate("document.documentElement.dataset.ovMotion = 'off'; window.addEventListener('pointerdown', (e) => { window.offPress = { onBar: wrap.contains(e.target), opacity: +getComputedStyle(document.getElementById('video-overlay')).opacity }; }, { capture: true, once: true });");
            await until(p, (v) => v < 0.02, 'hidden with Motion Off');
            await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
            await p.evaluate('new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))');
            await click();
            const offPress = await p.evaluate('window.offPress');
            assert.equal(offPress.onBar, true, 'the real instant press reached the bar');
            assert.ok(offPress.opacity > 0.98, 'the instant press alone would pass an opacity-only guard');
            assert.deepEqual(await p.evaluate('[seeks, drags]'), [1, 1], 'new hover with Motion Off only wakes controls');
            await wait(125);
            await click();
            assert.deepEqual(await p.evaluate('[seeks, drags]'), [2, 2], 'fresh visible press still works with Motion Off');
        }
        console.log('controls-wake-chrome: a press on hidden or fading controls only shows them; cancel, Enter and fresh presses work (phone and mouse)');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e && e.stack ? e.stack.split('\n').slice(0, 2).join(' | ') : e); process.exit(1); });
