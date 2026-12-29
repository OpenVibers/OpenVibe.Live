'use strict';
// Task CM: the home pulse MOST DAYS LIVE card is compact — name row, number directly under it at a sensible size,
// a short caption beside it (12-22) and no gap over 16 px between its parts — while staying the same height as the cards beside it
// at 1280 and 390 px.
//   node test/home-pulse-most-days-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('home-pulse-most-days-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'public/js/app-home.js'), 'utf8');
const start = source.indexOf('function _renderHomePulse(');
const end = source.indexOf('/* ── "While you were away"', start);
assert.ok(start >= 0 && end > start, '_renderHomePulse is in app-home.js');
const slice = source.slice(start, end);
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/home.css">
<style>
:root{--bg-primary:#0a0f1c;--bg-secondary:#131c2e;--bg-card:#131c2e;--bg-hover:#1b2740;--bg-tertiary:#243352;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#8192ac;--border:#26344d;--accent:#3b82f6;--accent-light:#60a5fa;--ease-out:cubic-bezier(.2,.8,.2,1);--dur-1:.12s;--dur-2:.16s}
body{margin:0;background:var(--bg-primary);color:var(--text-primary);font-family:Inter,system-ui,sans-serif;padding:16px}#pulse-grid{max-width:1200px}
</style></head><body><section id="home-pulse-section"><div id="pulse-grid" class="pulse-grid"></div></section>
<script>${slice}\nwindow._renderHomePulse=_renderHomePulse;</script>
<script>
_renderHomePulse({
  longestStream:{username:'alex',display_name:'Alex',title:'A stream',seconds:3840},
  mostDaysLive:{username:'alex',display_name:'Alex',days:7},
  watchingNow:{count:7,busiest:{username:'alex',display_name:'Alex'}},
  risingChannel:{username:'alex',display_name:'Alex',follows:4},
  newPeople:{count:2,newest:{username:'alex',display_name:'Alex'},before:0},
});
</script></body></html>`;
const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    if (p === '/home.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/features/home.css'))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-pulse-most-days-')) });
    try {
        for (const width of [1280, 390]) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: width === 390 ? 844 : 800 });
            await p.goto(base, { maxMs: 5000 });
            const m = await p.evaluate(`(() => {
                const cards = [...document.querySelectorAll('.pulse-fact-card')];
                const card = cards.find((c) => c.querySelector('.pulse-kicker').textContent === 'MOST DAYS LIVE');
                if (!card) return null;
                const kids = [...card.children].map((x) => { const r = x.getBoundingClientRect(); return { cls: x.className, top: r.top, bottom: r.bottom, h: r.height }; });
                const gaps = [];
                for (let i = 1; i < kids.length; i++) gaps.push(kids[i].top - kids[i - 1].bottom);
                const ctx = card.querySelector('.pulse-fact-context');
                const range = document.createRange(); range.selectNodeContents(ctx);
                const num = card.querySelector('.pulse-fact-number');
                return {
                    height: card.getBoundingClientRect().height,
                    heights: cards.map((c) => c.getBoundingClientRect().height),
                    gaps, lines: range.getClientRects().length,
                    numberSize: parseFloat(getComputedStyle(num).fontSize),
                    text: num.textContent,
                };
            })()`);
            assert.ok(m, `${width}: the MOST DAYS LIVE card renders`);
            assert.strictEqual(m.text, '7 of 7');
            assert.ok(m.gaps.every((g) => g <= 16), `${width}: no gap over 16 px between the card's parts (${m.gaps.map((g) => g.toFixed(1)).join(', ')})`);
            assert.ok(m.lines <= 2, `${width}: the caption is at most two short lines beside the number (12-22), measured ${m.lines}`);
            assert.ok(m.numberSize <= 30, `${width}: the number has a sensible size (${m.numberSize.toFixed(1)} px)`);
            assert.ok(m.heights.every((x) => Math.abs(x - m.height) <= 1), `${width}: the card is the same height as its neighbours (${m.heights.map((x) => x.toFixed(1)).join(', ')})`);
            await p.close();
        }
        console.log('home-pulse-most-days-chrome: compact MOST DAYS LIVE card, no gap over 16 px, short caption, same height at 1280 and 390');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
