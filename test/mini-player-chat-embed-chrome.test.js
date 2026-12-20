'use strict';
/* The mini player's chat is OpenVibe.Chat's channel embed (M8-PIPCHAT), never Live's /popout page in a
 * frame: a viewer walks away from a live channel, the picture follows into the mini player, and its Chat
 * button opens Chat's embeddable room for that channel (/channel/:username), signed in silently
 * with the token this site already holds, while the very same <video> keeps playing. In real Chrome with
 * a stand-in Chat on another origin answering the embed hello like embed-app.js.
 *
 *   node test/mini-player-chat-embed-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('mini-player-chat-embed-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
let hostPort = 0, chatPort = 0;
// Stand-in Chat: /embed/app says hello, echoes what it is sent, then opens the path asked.
const chat = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const host = `http://127.0.0.1:${hostPort}`;
    res.writeHead(200, { 'content-type': 'text/html' });
    if (u.pathname === '/embed/app') {
        return res.end(`<!doctype html><script>
window.addEventListener('message', (e) => { parent.postMessage({ type: 'echo', got: e.data, origin: e.origin }, '${host}'); if (e.data && e.data.type === 'ov-chat-token') setTimeout(() => location.replace(${JSON.stringify(u.searchParams.get('path') || '/')}), 50); });
parent.postMessage({ type: 'ov-chat-hello', path: '/embed/app' }, '${host}');
</script>`);
    }
    return res.end(`<!doctype html><body style="background:transparent"><button id="room-signin" type="button">Sign in</button><script>parent.postMessage({ type: 'ov-chat-hello', path: location.pathname }, '${host}');document.getElementById('room-signin').addEventListener('click', () => parent.postMessage({ type: 'ov-chat-signin' }, '${host}'));setTimeout(() => document.getElementById('room-signin').click(), 800);</script>`);
});
const host = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/ov-mini-player.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(path.join(root, 'public/js/ov-mini-player.js'))); }
    if (u === '/shared/ov-chat-embed.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        return res.end(fs.readFileSync(require.resolve('openvibe-shared/ov-chat-embed')));
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{color-scheme:dark}body{margin:0;background:#0b1220;color:#e6edf7;font-family:sans-serif}#video-container{width:640px;height:360px;background:#111}</style><body>
<div id="video-container"><video id="video-element" muted playsinline></video></div><span id="ch-display-name">bob</span>
<a id="openvibe-login-btn" href="https://openvibe.network/login">Sign in</a>
<script>window.__echo = []; window.__loginClicks = 0; document.getElementById('openvibe-login-btn').addEventListener('click', (e) => { e.preventDefault(); window.__loginClicks++; }); window.OpenVibeChatBase = 'http://127.0.0.1:${chatPort}';
function getStoredAuthToken() { return 'tok.test'; }
window.addEventListener('message', (e) => { if (e.data && e.data.type === 'echo') window.__echo.push(e.data); });</script>
<script src="/ov-mini-player.js"></script>
<script>
// A playing picture, deterministically: a real MediaStream from a canvas, played.
(async () => {
    const cv = document.createElement('canvas'); cv.width = 64; cv.height = 36;
    cv.getContext('2d').fillRect(0, 0, 64, 36);
    const v = document.getElementById('video-element');
    v.srcObject = cv.captureStream(10);
    try { await v.play(); } catch (e) { window.__playErr = String(e); }
    window.__kept = window.OVMiniPlayer.keepAlive('/watch');
})();</script>`);
});
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

(async () => {
    await new Promise((ok) => chat.listen(0, '127.0.0.1', ok));
    await new Promise((ok) => host.listen(0, '127.0.0.1', ok));
    chatPort = chat.address().port; hostPort = host.address().port;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-chat-'));
    const browser = await h.launch({ tmpDir });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        const errors = [];
        p.on && p.on('pageerror', (e) => errors.push(String(e && e.message || e)));
        await p.goto(`http://127.0.0.1:${hostPort}/@bob`, { maxMs: 8000 });
        const until = async (expr) => { const end = Date.now() + 10000; while (Date.now() < end) { if (await p.evaluate(expr).catch(() => false)) return true; await pause(150); } return false; };
        assert.ok(await until(`!!document.querySelector('[data-mp="chat"]')`), 'the mini player follows the viewer off the channel page');
        const kept = await p.evaluate(`window.__kept`);
        assert.strictEqual(kept, true, 'keepAlive kept the player');
        await p.evaluate(`document.querySelector('[data-mp="chat"]').click()`);
        assert.ok(await until(`!!document.querySelector('.ov-mp-chat iframe')`), 'the chat side opens');
        await pause(900);
        const r = await p.evaluate(`(() => { const c = document.querySelector('.ov-mp-chat');
            const frames = [...c.querySelectorAll('iframe')].map((f) => f.src);
            const videoMoved = !!document.querySelector('#ov-mini-player #video-element');
            return { frames, videoMoved, token: (window.__echo.find((x) => x.got.type === 'ov-chat-token') || {}).got }; })()`);
        assert.ok(r.frames.some((src) => src.startsWith(`http://127.0.0.1:${chatPort}/embed/app?path=`) && decodeURIComponent(src).includes('/channel/bob')),
            `the chat frames Chat's channel room (${JSON.stringify(r.frames)})`);
        assert.ok(!r.frames.some((src) => src.includes('/popout/')), 'Live\u2019s popout page is never framed');
        assert.deepStrictEqual(r.token, { type: 'ov-chat-token', token: 'tok.test' }, 'signed in silently with the site\u2019s token');
        assert.ok(r.videoMoved, 'the same <video> rides in the mini player while chat is open');
        assert.ok(await until(`window.__loginClicks === 1`), 'the frame’s Sign in clicks the host login button');
        await p.evaluate(`document.querySelector('.ov-mp-chat-h button').click()`);
        await pause(500);
        assert.strictEqual(await p.evaluate(`document.querySelectorAll('.ov-mp-chat .ov-chat-embed').length`), 0, 'closing the chat destroys the embed');
        await p.close();
        assert.deepStrictEqual(errors, []);
        console.log('mini-player-chat-embed-chrome: mini-player chat frames Chat\u2019s channel room with the site token, picture rides along, popout never framed');
    } finally { await browser.close(); host.close(); chat.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); }
})().catch((err) => { console.error(err); process.exit(1); });
