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
    console.log('controls-wake-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const sp = fs.readFileSync(path.join(root, 'public/js/stream-player.js'), 'utf8');
const start = sp.indexOf('(function ovControlsWake()');
assert.notEqual(start, -1, 'the guard is in stream-player.js');
const guard = sp.slice(start, sp.indexOf('})();', start) + 5);
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><style>body{margin:0;background:#0b0f19}#video-container{position:relative;width:100%;height:360px;background:#000}
#dvr-progress-wrap{height:40px}#dvr-progress-bar{height:6px;margin:17px 12px;background:#555}</style></head><body>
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
    if (req.url.split('?')[0] === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-controls-wake-')) });
    try {
        // a phone: taps
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
            await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
            await p.goto(base + '/');
            const pt = await p.evaluate("(() => { const r = document.getElementById('dvr-progress-bar').getBoundingClientRect(); return { x: r.left + r.width * 0.3, y: r.top + r.height / 2 }; })()");
            const tap = async () => {
                await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: pt.x, y: pt.y }] });
                await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            };
            assert.equal(await p.evaluate("getComputedStyle(document.getElementById('video-overlay')).opacity"), '0', 'the controls start hidden');
            await tap();
            await wait(120);
            assert.deepEqual(await p.evaluate('[seeks, drags]'), [0, 0], 'a tap on the hidden bar seeks nothing and starts no drag');
            await wait(500);
            assert.equal(await p.evaluate("getComputedStyle(document.getElementById('video-overlay')).opacity"), '1', 'it shows the controls');
            await tap();
            await wait(120);
            assert.equal(await p.evaluate('seeks'), 1, 'once shown, a tap on the bar seeks');
            // a tap elsewhere on the page (a phone keeps the last tapped element hovered), then 3.5 s with no touch
            await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 20, y: 700 }] });
            await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            await wait(4200);
            assert.equal(await p.evaluate("getComputedStyle(document.getElementById('video-overlay')).opacity"), '0', 'they hide again after 3.5 s without a touch');
            await tap();
            await wait(120);
            assert.equal(await p.evaluate('seeks'), 1, 'hidden again: the next tap only shows them');
            // (the review of #1683) only that gesture is dropped: Enter on a control right after it works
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
                await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
                await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
            };
            // a pointer that lands on the bar and clicks before the fade-in is done
            await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
            await wait(30);
            await click();
            await wait(80);
            assert.deepEqual(await p.evaluate('[seeks, drags]'), [0, 0], 'a click before the controls finished fading in seeks nothing');
            // the same pointer, after the controls are fully shown
            await wait(500);
            await click();
            await wait(80);
            assert.equal(await p.evaluate('seeks'), 1, 'shown: the click seeks');
            assert.equal(await p.evaluate('drags'), 1, 'and a drag can start');
        }
        console.log('controls-wake-chrome: a press on hidden controls only shows them; shown, it seeks (phone and mouse)');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e && e.message ? e.message : e); process.exit(1); });
