'use strict';
// An offline channel on a phone does not jump as it finishes loading (12-15, S38 22; real-user numbers: every phone visit
// to an offline channel shifted twice). In Chrome at 390 px with Live's style.css and channel.css:
//   - the app bar arriving (html.ov-has-appbar, --ovnav-appbar-h: 58px, about 0.8 s after the first paint) leaves the
//     closed chat sheet where it was: no frame shows any of it (a `bottom` change moved it up at once while its
//     transform slid it back down over 0.32 s, a 0.088 shift); open, the sheet still ends on the bar's top edge;
//   - the game badge, which comes from its own request, joins the end of the chips' row: the row keeps its height and the
//     page does not grow sideways (it wrapped to a second row and pushed the page down 42 px).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('channel-offline-no-jump-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/channel.css"></head>
<body><section id="page-channel" class="page active"><div class="ch-offline-header" id="ch-offline-header">
<div class="ch-avatar ch-avatar-lg">?</div>
<div class="ch-offline-header-info"><h1>moosely</h1><p class="ch-username">@moosely</p>
<div class="ch-meta" id="meta"><span class="ch-follower-count">3 followers</span>
<a class="ch-alert-chip" href="#"><i aria-hidden="true"></i><span>Get an alert</span></a>
<a class="ch-game-badge" id="game" href="#" hidden></a>
<span class="ch-category-badge">Streams from a computer</span></div></div></div>
<main style="height:1600px"></main>
<div class="offline-global-chat chat-sidebar" id="sheet"><div class="chat-header">Stream chat</div></div>
</section></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    if (req.url === '/channel.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/features/channel.css'))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(html);
});
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-offline-jump-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const context = await browser.newContext();
        const p = await h.openPage(browser, context, { width: 390, height: 844 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 5000 });
        const facts = JSON.parse(await p.evaluate(`new Promise((done) => {
            const sheet = document.getElementById('sheet');
            const meta = document.getElementById('meta');
            const before = { meta: meta.getBoundingClientRect().height, sheet: sheet.getBoundingClientRect().top };
            // The app bar arrives: the class and its height, as Shared's navbar sets them.
            document.documentElement.classList.add('ov-has-appbar');
            document.documentElement.style.setProperty('--ovnav-appbar-h', '58px');
            // The game badge arrives.
            const g = document.getElementById('game'); g.textContent = 'Scraplandia · Lv 6 · 3 achievements · 2 h'; g.hidden = false;
            let minTop = Infinity; const t0 = performance.now();
            const tick = () => {
                minTop = Math.min(minTop, sheet.getBoundingClientRect().top);
                if (performance.now() - t0 < 600) return requestAnimationFrame(tick);
                const after = { meta: meta.getBoundingClientRect().height, sw: document.documentElement.scrollWidth, scrolls: meta.scrollWidth > meta.clientWidth };
                sheet.classList.add('mobile-chat-open');
                setTimeout(() => {
                    const r = sheet.getBoundingClientRect();
                    done(JSON.stringify({ before, after, minTop, ih: innerHeight, open: { top: r.top, bottom: r.bottom } }));
                }, 700);
            };
            requestAnimationFrame(tick);
        })`));
        assert.ok(facts.before.sheet >= facts.ih - 1, `closed, the sheet starts below the screen: ${facts.before.sheet}`);
        assert.ok(facts.minTop >= facts.ih - 1, `no frame shows any of the closed sheet when the app bar arrives: top went to ${facts.minTop} of ${facts.ih}`);
        assert.ok(Math.abs(facts.open.bottom - (facts.ih - 58)) <= 1, `open, it ends on the bar's top edge: bottom ${facts.open.bottom}, bar from ${facts.ih - 58}`);
        assert.ok(facts.open.top > 0 && facts.open.top < facts.ih / 2, `open, it rises to its height: top ${facts.open.top}`);
        assert.strictEqual(facts.after.meta, facts.before.meta, `the chips' row keeps its height when the game badge arrives (${facts.before.meta} -> ${facts.after.meta})`);
        assert.ok(facts.after.scrolls, 'the badge joins the end of the row, which scrolls sideways');
        assert.strictEqual(facts.after.sw, 390, 'the page does not grow sideways');
        console.log('channel-offline-no-jump-chrome: the app bar and the game badge arrive and nothing on the page moves');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
