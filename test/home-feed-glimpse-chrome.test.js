'use strict';
// 12-18 H1: the home feed glimpse renders 3 cards on a phone and 6 in two columns on a computer from a fixture feed,
// newest first, from the feed's own pages and sites, with Open the feed as the last item. Nothing is fetched until
// the section comes near.
//   node test/home-feed-glimpse-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('home-feed-glimpse-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'public/js/app-home.js'), 'utf8');
const start = source.indexOf('let _feedGlimpseOn = false;');
const end = source.indexOf('/* ── Community pulse', start);
assert.ok(start >= 0 && end > start, 'the glimpse code is in app-home.js');
const slice = source.slice(start, end);
const html = fs.readFileSync(path.join(root, 'public/fragments/home.html'), 'utf8');
const section = (html.match(/<section class="home-feed-glimpse" id="home-feed-glimpse"[\s\S]*?<\/section>/) || [''])[0];
assert.ok(section.includes('On OpenVibe now'), 'the real home section markup is used');

const now = Date.now();
const at = (min) => new Date(now - min * 60000).toISOString();
const pages = {
    '': { items: [
        { id: 'z', site: 'ghost', site_name: 'OpenVibe.Ghost', kind: 'post', title: 'Blank link', url: '   ', at: at(1) },
        { id: 'a', site: 'deals', site_name: 'OpenVibe.Deals', kind: 'deal', title: 'Deal drop', text: 'A deal worth a look.', url: 'https://openvibe.deals/d1', at: at(10), media: { thumb: '   ' } },
        { id: 'b', site: 'wiki', site_name: 'OpenVibe.Wiki', kind: 'wiki', title: 'Wiki page', url: 'https://openvibe.wiki/w/b', at: at(70) },
        { id: 'c', site: 'media', site_name: 'OpenVibe.Media', kind: 'video', title: 'Media clip', url: 'https://openvibe.media/v/c', at: at(40) },
        { id: 'd', site: 'chat', site_name: 'OpenVibe.Chat', kind: 'chat', title: 'Chat room', url: 'https://openvibe.chat/c/d', at: at(20) },
    ], next_cursor: 'p2' },
    'p2': { items: [
        { id: 'e', site: 'blog', site_name: 'OpenVibe.Blog', kind: 'post', title: 'Blog post', url: 'https://openvibe.blog/p/e', at: at(80) },
        { id: 'f', site: 'tips', site_name: 'OpenVibe.Tips', kind: 'post', title: 'Tips list', url: 'https://openvibe.tips/t/f', at: at(90) },
        { id: 'g', site: 'codes', site_name: 'OpenVibe.Codes', kind: 'post', title: 'Codes build', url: 'https://openvibe.codes/c/g', at: at(100) },
        { id: 'h', site: 'deals', site_name: 'OpenVibe.Deals', kind: 'deal', title: 'Second deal', url: 'https://openvibe.deals/d2', at: at(110) },
    ], next_cursor: null },
};
const fixture = JSON.stringify(pages);

const pageHtml = `<!doctype html><html data-theme-mode="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/home.css"></head>
<body><div id="page-home" class="page active" style="display:block"><div class="container">${section}</div></div>
<script>
window.__fetches = [];
window.__io = null; window.__ioOpts = null;
class IO { constructor(cb, opts) { this.cb = cb; window.__ioOpts = opts; window.__io = this; } observe() {} disconnect() { window.__ioDisconnected = true; } }
window.IntersectionObserver = IO;
window.matchMedia = window.matchMedia || (() => ({ matches: false }));
</script>
<script>${slice}\nwindow.loadHomeFeedGlimpse = loadHomeFeedGlimpse; window.openHomeFeed = openHomeFeed;</script>
<script>
window.fetch = async (url) => {
    const u = String(url);
    window.__fetches.push(u);
    const cursor = /[?&]cursor=([^&]*)/.exec(u);
    const key = cursor ? decodeURIComponent(cursor[1]) : '';
    const body = ${fixture}[key] || { items: [], next_cursor: null };
    return { ok: true, status: 200, json: async () => body };
};
loadHomeFeedGlimpse();
</script></body></html>`;

const hungHtml = `<!doctype html><html data-theme-mode="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/home.css"></head><body><div id="page-home" class="page active" style="display:block"><div class="container">${section}</div></div>
<script>
window.__io = null;
class IO { constructor(cb) { this.cb = cb; window.__io = this; } observe() {} disconnect() {} }
window.IntersectionObserver = IO;
const _st = window.setTimeout.bind(window);
window.setTimeout = (fn, ms, ...args) => _st(fn, ms > 200 ? 40 : ms, ...args);
window.fetch = () => new Promise(() => {});
</script>
<script>${slice}\nwindow.loadHomeFeedGlimpse = loadHomeFeedGlimpse;</script>
<script>loadHomeFeedGlimpse();</script></body></html>`;
const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    if (p === '/home.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/features/home.css'))); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(p === '/hung' ? hungHtml : pageHtml);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-glimpse-h1-')) });
    try {
        const expect = {
            390: { titles: ['Deal drop', 'Chat room', 'Media clip'], cols: 1, pages: 1 },
            1280: { titles: ['Deal drop', 'Chat room', 'Media clip', 'Wiki page', 'Blog post', 'Tips list'], cols: 2, pages: 2 },
        };
        for (const width of [390, 1280]) {
            const page = await h.openPage(browser, await browser.newContext(), { width, height: width === 390 ? 900 : 900 });
            await page.goto(base, { maxMs: 5000 });
            const before = JSON.parse(await page.evaluate(`JSON.stringify({ cards: document.querySelectorAll('.home-fg-card').length, fetches: window.__fetches.length, margin: window.__ioOpts && window.__ioOpts.rootMargin })`));
            assert.strictEqual(before.cards, 0, `${width}: no card before the section comes near`);
            assert.strictEqual(before.fetches, 0, `${width}: no feed request before the section comes near`);
            assert.strictEqual(before.margin, '800px 0px', `${width}: loads 800 px before the section`);
            await page.evaluate(`window.__io.cb([{ isIntersecting: true }])`);
            await page.evaluate(`new Promise((resolve, reject) => { const t0 = Date.now(); const tick = () => { if (document.querySelectorAll('.home-fg-card').length) return resolve(true); if (Date.now() - t0 > 8000) return reject(new Error('glimpse never rendered')); setTimeout(tick, 40); }; tick(); })`);
            const got = JSON.parse(await page.evaluate(`JSON.stringify((() => {
                const list = document.getElementById('home-feed-glimpse-list');
                const cards = [...list.querySelectorAll('.home-fg-card')];
                const grid = list.querySelector('.home-fg-list');
                return {
                    titles: cards.map((c) => c.querySelector('.home-fg-title').textContent),
                    sites: cards.map((c) => c.querySelector('.home-fg-site-name').textContent),
                    cols: getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length,
                    top: cards.map((c) => Math.round(c.getBoundingClientRect().top)),
                    lastClass: list.lastElementChild && list.lastElementChild.className,
                    lastText: list.lastElementChild && list.lastElementChild.textContent,
                    overflow: document.documentElement.scrollWidth - innerWidth,
                    fetches: window.__fetches.length,
                    imgs: list.querySelectorAll('img').length,
                };
            })())`));
            const want = expect[width];
            assert.deepStrictEqual(got.titles, want.titles, `${width}: newest cards in order`);
            assert.strictEqual(new Set(got.sites).size, want.titles.length, `${width}: cards come from different sites in the fixture feed`);
            assert.strictEqual(got.cols, want.cols, `${width}: ${want.cols} column(s)`);
            if (want.cols === 2) assert.strictEqual(got.top[0], got.top[1], '1280: the first two cards share the first row');
            if (width === 390) assert.ok(got.top[0] < got.top[1] && got.top[1] < got.top[2], '390: cards stack in one column');
            assert.strictEqual(got.fetches, want.pages, `${width}: follows ${want.pages} feed page(s)`);
            assert.strictEqual(got.lastClass, 'home-fg-more', `${width}: Open the feed is the last item`);
            assert.strictEqual(got.lastText, 'Open the feed');
            assert.ok(got.overflow <= 0, `${width}: no horizontal overflow (${got.overflow})`);
            assert.strictEqual(got.imgs, 0, `${width}: a blank thumbnail never loads the Network homepage as an image`);
            await page.close();
        }
        // A viewport change updates the card count live: 3 on a phone, 6 (2 columns) on a computer, and back.
        const resizing = await h.openPage(browser, await browser.newContext(), { width: 390, height: 900 });
        await resizing.goto(base, { maxMs: 5000 });
        await resizing.evaluate(`window.__io.cb([{ isIntersecting: true }])`);
        await resizing.evaluate(`new Promise((resolve, reject) => { const t0 = Date.now(); const tick = () => { if (document.querySelectorAll('.home-fg-card').length === 3) return resolve(true); if (Date.now() - t0 > 8000) return reject(new Error('no 3-card phone view')); setTimeout(tick, 30); }; tick(); })`);
        await resizing.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
        await resizing.evaluate(`new Promise((resolve, reject) => { const t0 = Date.now(); const tick = () => { if (document.querySelectorAll('.home-fg-card').length === 6) return resolve(true); if (Date.now() - t0 > 8000) return reject(new Error('card count did not grow to 6')); setTimeout(tick, 30); }; tick(); })`);
        const grown = JSON.parse(await resizing.evaluate(`JSON.stringify({ n: document.querySelectorAll('.home-fg-card').length, cols: getComputedStyle(document.querySelector('.home-fg-list')).gridTemplateColumns.split(' ').filter(Boolean).length, fetches: window.__fetches.length })`));
        assert.deepStrictEqual([grown.n, grown.cols, grown.fetches], [6, 2, 2], 'widening from 390 to 1280 fetches the next feed page and shows 6 in two columns');
        await resizing.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
        await resizing.evaluate(`new Promise((resolve, reject) => { const t0 = Date.now(); const tick = () => { const list = document.getElementById('home-feed-glimpse-list'); const cards = list && list.querySelectorAll('.home-fg-card'); if (cards && cards.length === 3 && innerWidth <= 500) return resolve(true); if (Date.now() - t0 > 8000) return reject(new Error('card count did not shrink to 3')); setTimeout(tick, 30); }; tick(); })`);
        const narrowed = JSON.parse(await resizing.evaluate(`JSON.stringify({ n: document.querySelectorAll('.home-fg-card').length, cols: getComputedStyle(document.querySelector('.home-fg-list')).gridTemplateColumns.split(' ').filter(Boolean).length })`));
        assert.deepStrictEqual([narrowed.n, narrowed.cols], [3, 1], 'narrowing back to 390 shows 3 in one column');
        await resizing.close();
        // A feed that hangs times out and takes the skeleton away (timeouts shortened in the page).
        const hung = await h.openPage(browser, await browser.newContext(), { width: 390, height: 900 });
        await hung.goto(base + '/hung', { maxMs: 5000 });
        await hung.evaluate(`window.__io.cb([{ isIntersecting: true }])`);
        const cleared = await hung.evaluate(`new Promise((resolve, reject) => { const t0 = Date.now(); const tick = () => { const s = document.getElementById('home-feed-glimpse'); if (s && s.hidden) return resolve(true); if (Date.now() - t0 > 3000) return reject(new Error('skeleton stranded')); setTimeout(tick, 20); }; tick(); })`);
        assert.strictEqual(cleared, true, 'a hung feed page cannot leave the home skeleton up');
        await hung.close();
        console.log('home-feed-glimpse-chrome: 3 cards at 390 (1 col) and 6 at 1280 (2 cols), live viewport count, blank URLs rejected, hung fetch times out, Open the feed last');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
