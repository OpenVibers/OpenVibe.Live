'use strict';
/**
 * The studio's full screen (12-13, Maticus streaming from his robot's phone: "please make this not suck. one tap for full
 * screen with chat/userlist or just chat and viewer count and you can go look at guest list or something... and no
 * massive red bar there"). Real Chrome, the real broadcast.css and broadcast-studio.js, a canvas for the camera (no
 * microphone, like the robot's phone):
 *   - sideways on a phone the studio's top bar has Full screen; one tap hides the rail, the health pill and End, keeps the
 *     live pill, the count and the chat column; the count then opens who is watching (the Viewers list) in that column;
 *     a tap on the picture brings the controls back;
 *   - "No microphone" says it for a few seconds, then leaves the picture (the Mic button keeps "No mic");
 *   - on a computer the full page's Full screen opens the studio anyway, the chat as a column beside the picture.
 *
 *   node test/studio-full-screen-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('studio-full-screen-chrome: skipped (no Chrome)'); process.exit(0); }

const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'public/css/features/broadcast.css'), 'utf8');
const js = fs.readFileSync(path.join(root, 'public/js/broadcast-studio.js'), 'utf8');
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;background:#0b1220;color:#fff;font:14px sans-serif}</style><link rel="stylesheet" href="/broadcast.css">
<section id="page-broadcast" class="active"><div id="bc-browser-broadcast" style="display:block">
  <div id="bc-video-container" class="bc-video-container"><video id="bc-video-preview" muted playsinline autoplay></video>
    <div class="bc-stats-overlay" id="bc-stats-overlay" style="display:none"></div></div>
  <div id="bc-live-section"><button id="bc-btn-fullscreen" onclick="bcStudio.fullscreen()">Full screen</button></div>
</div></section>
<aside id="bc-chat-sidebar" class="chat-sidebar"><div id="bc-chat-messages" class="chat-messages"><div class="chat-msg">hi from chat</div></div>
  <div class="chat-users-panel"><div class="chat-users-row">viewer_one</div></div></aside>
<script>
  const cv = document.createElement('canvas'); cv.width = 640; cv.height = 360;
  const g = cv.getContext('2d'); setInterval(() => { g.fillStyle = '#356'; g.fillRect(0, 0, 640, 360); g.fillStyle = '#fc6'; g.fillRect((Date.now() / 10) % 600, 150, 40, 40); }, 50);
  const camera = cv.captureStream(15);
  document.getElementById('bc-video-preview').srcObject = camera;
  var broadcastState = { activeStreamId: 1 };
  var __live = true;
  function getActiveStreamState() { return __live ? { localStream: camera } : null; }
</script><script src="/broadcast-studio.js"></script>`;
const server = http.createServer((req, res) => {
    if (req.url === '/broadcast.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); }
    if (req.url === '/broadcast-studio.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(js); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});
const shown = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; const s = getComputedStyle(e); const r = e.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0; })()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-studio-full-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        // ── A phone on its side (the robot's phone) ──
        const ctx = await browser.newContext();
        const p = await h.openPage(browser, ctx, { width: 844, height: 390 });
        await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
        await p.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
        const errors = [];
        p.on && p.on('pageerror', (e) => errors.push(String(e)));
        await p.goto(base, { maxMs: 6000 });
        await h.eventually(async () => assert.ok(await p.evaluate("!!document.getElementById('bc-studio')"), 'the studio is up sideways'));
        assert.ok(await p.evaluate(shown('#bcs-focus')), 'the top bar has Full screen');
        assert.ok(await p.evaluate(shown('.bcs-rail')), 'the controls show first');
        assert.ok(/No microphone/.test(await p.evaluate("document.getElementById('bcs-flags').textContent")), 'no microphone is said when it starts');

        await p.evaluate("document.getElementById('bcs-focus').click()");
        assert.ok(await p.evaluate("document.body.classList.contains('bcs-clean')"), 'one tap: full screen');
        for (const gone of ['.bcs-rail', '.bcs-health', '.bcs-end']) assert.ok(!(await p.evaluate(shown(gone))), `${gone} goes`);
        for (const kept of ['.bcs-live', '#bcs-viewers', '#bcs-focus', '#bc-chat-sidebar']) assert.ok(await p.evaluate(shown(kept)), `${kept} stays`);
        const col = await p.evaluate("(() => { const r = document.getElementById('bc-chat-sidebar').getBoundingClientRect(); return { right: Math.round(r.right), width: Math.round(r.width) }; })()");
        assert.ok(col.right >= 843 && col.width <= 320, `the chat is a column on the right: ${JSON.stringify(col)}`);

        await p.evaluate("document.getElementById('bcs-viewers').click()");
        assert.ok(await p.evaluate("document.body.classList.contains('bcs-side-viewers')"), 'the count opens who is watching');
        assert.ok(await p.evaluate(shown('#bc-chat-sidebar .chat-users-panel.open')), 'the Viewers list shows in the column');
        await p.evaluate("document.getElementById('bcs-viewers').click()");
        assert.ok(!(await p.evaluate("document.body.classList.contains('bcs-side-viewers')")), 'and again goes back to the chat');

        // A tap on the picture brings the controls back (after the double-tap window).
        await p.evaluate("document.getElementById('bc-video-preview').dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 300, clientY: 200 }))");
        await h.eventually(async () => assert.ok(!(await p.evaluate("document.body.classList.contains('bcs-clean')")), 'a tap on the picture: the controls again'));
        assert.ok(await p.evaluate(shown('.bcs-rail')), 'the rail is back');

        // "No microphone" leaves the picture after a few seconds; the Mic button keeps saying it.
        await p.evaluate('bcStudio._state.noMicSince = Date.now() - 9000');
        await h.eventually(async () => assert.ok(!/No microphone/.test(await p.evaluate("document.getElementById('bcs-flags').textContent")), 'no red pill all stream'));
        assert.ok(/No mic/.test(await p.evaluate("document.querySelector('[data-act=\"mic\"]').textContent")), 'the Mic button says it');
        assert.deepStrictEqual(errors, [], 'no page errors');
        await p.close();

        // ── A computer: the full page's Full screen opens the studio anyway ──
        const ctx2 = await browser.newContext();
        const d = await h.openPage(browser, ctx2, { width: 1280, height: 800 });
        await d.goto(base, { maxMs: 6000 });
        await new Promise((r) => setTimeout(r, 1300));
        assert.ok(!(await d.evaluate("!!document.getElementById('bc-studio')")), 'a computer keeps the full page');
        await d.evaluate("document.getElementById('bc-btn-fullscreen').click()");
        await h.eventually(async () => assert.ok(await d.evaluate("!!document.getElementById('bc-studio')"), 'one tap: the studio'));
        assert.ok(await d.evaluate("document.body.classList.contains('bcs-clean') && document.body.classList.contains('bcs-columns')"), 'full screen, the chat as a column');
        const col2 = await d.evaluate("(() => { const r = document.getElementById('bc-chat-sidebar').getBoundingClientRect(); return { right: Math.round(r.right), width: Math.round(r.width) }; })()");
        assert.ok(col2.right >= 1279 && col2.width <= 320, `beside the picture: ${JSON.stringify(col2)}`);
        await new Promise((r) => setTimeout(r, 1300));
        assert.ok(await d.evaluate("!!document.getElementById('bc-studio')"), 'it stays while live');
        await d.evaluate('__live = false');
        await h.eventually(async () => assert.ok(!(await d.evaluate("!!document.getElementById('bc-studio')")), 'the stream ends: the page again'));
        await d.close();
        console.log('studio-full-screen-chrome: one tap full screen (chat column, who is watching, a tap back), no lasting no-mic pill, Full screen from a computer');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
