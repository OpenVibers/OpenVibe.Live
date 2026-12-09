'use strict';
// The channel's chat button sits above the phone's app bar, never under it (Codex's UI note #268, 12-09: at 390 px the
// bar covered the button and its SVG took the tap, so a channel's chat and Rewards could not be opened). In Chrome at
// 390 px with Live's style.css and an app bar 58 px high: the button's bottom edge is above the bar, and the element at
// its centre is the button itself.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('chat-button-app-bar-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const html = `<!doctype html><html class="ov-has-appbar"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><style>:root{--ovnav-appbar-h:58px}
#bar{position:fixed;left:0;right:0;bottom:0;height:58px;z-index:9999;background:#111}</style></head>
<body><main style="height:2000px"></main>
<button class="mobile-chat-toggle" id="mobile-chat-toggle" title="Toggle Chat"><svg width="20" height="20"></svg></button>
<nav id="bar"></nav></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(html);
});
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chat-fab-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const context = await browser.newContext();
        const p = await h.openPage(browser, context, { width: 390, height: 844 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 5000 });
        const facts = JSON.parse(await p.evaluate(`JSON.stringify((() => {
            const b = document.getElementById('mobile-chat-toggle').getBoundingClientRect();
            const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
            return { shown: getComputedStyle(document.getElementById('mobile-chat-toggle')).display !== 'none', bottom: b.bottom, height: innerHeight, hit: top ? top.closest('#mobile-chat-toggle') !== null : false };
        })())`));
        assert.ok(facts.shown, 'the button shows on a phone');
        assert.ok(facts.bottom <= facts.height - 58, `the button ends above the app bar: bottom ${facts.bottom}, bar from ${facts.height - 58}`);
        assert.ok(facts.hit, 'a tap at its centre reaches the button, not the bar');
        console.log('chat-button-app-bar-chrome: above the app bar at 390 px, and its tap reaches it');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
