'use strict';
/**
 * "How it works" under the go-live button is a 44 px place to tap (UI note #690, #1325's follow-up). Its words are 19.5 px
 * tall and its ::before reaches past them. With 12 px each way that was 43.5 px, under the 44 px every touch target needs;
 * 13 px each way (45.5 px) covered 1 px of two ways to go live above it, and the row of apps' track below it took the last
 * 3-4 px, so a tap there missed: about 41 px really worked. Now 12 px up (exactly the gap to the chips) and 13 px down, with
 * the link above the row's empty track edge: 44.5 px, every row of it lands on the link, and it lies over nothing else to
 * tap. Measured by hit testing in a real Chrome at the link's left edge, middle and right edge, with the full stylesheets
 * and with the first-paint subsets the home blocks on (style.core.css + home.core.css), at 390 and 1280 px, dark and light.
 *
 * Real files: public/fragments/home.html, css/style.css and css/features/home.css (or the two first-paint subsets the
 * server builds from them), Shared's theme-loader.css.
 *
 *   node test/home-golive-note-target-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const critical = require('../server/web/critical-css');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-golive-note-target-chrome: skipped (no Chrome)'); process.exit(0); }

const PUB = path.join(__dirname, '..', 'public');
const SHARED = require('openvibe-shared/files').dir;
const THEME = path.join(path.dirname(require.resolve('openvibe-shared/browser-harness')), 'theme-loader.css');
const CSS = {
    '/style.css': () => fs.readFileSync(path.join(PUB, 'css', 'style.css'), 'utf8'),
    '/style.core.css': () => critical.subset('/css/style.core.css').css,
    '/home.css': () => fs.readFileSync(path.join(PUB, 'css', 'features', 'home.css'), 'utf8'),
    '/home.core.css': () => critical.subset('/css/features/home.core.css').css,
    '/theme-loader.css': () => fs.readFileSync(THEME, 'utf8'),
    // home.core.css carries these two whole; beside the full home.css they are their own files.
    '/ov-icons.css': () => fs.readFileSync(path.join(SHARED, 'ov-icons.css'), 'utf8'),
    '/ov-app-row.css': () => fs.readFileSync(path.join(SHARED, 'ov-app-row.css'), 'utf8'),
};
// The page as the server sends "/": the home fragment with the row of apps below the note drawn in.
const fragment = require('../server/web/home-app-row').fill(fs.readFileSync(path.join(PUB, 'fragments', 'home.html'), 'utf8'))
    .replace(/<script[\s\S]*?<\/script>/gi, '');
const page = (sheet, theme) => `<!doctype html><html lang="en" data-theme="${theme}"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<link rel="stylesheet" href="/theme-loader.css"><link rel="stylesheet" href="${sheet === '/home.core.css' ? '/style.core.css' : '/style.css'}"><link rel="stylesheet" href="${sheet}">${sheet === '/home.css' ? '<link rel="stylesheet" href="/ov-icons.css"><link rel="stylesheet" href="/ov-app-row.css">' : ''}
<style>body { margin: 0; }</style>
<section id="page-home" class="page active"><div class="container">${fragment}</div></section>`;

const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (CSS[url.pathname]) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(CSS[url.pathname]()); }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(page(url.searchParams.get('sheet') || '/home.css', url.searchParams.get('theme') || 'dark'));
});

// The tap area: the link's ::before box as drawn (its used height, fractions kept), the share of it where a tap at the
// link's left edge, middle and right edge really lands on the link, and every other link or button it lies over.
const MEASURE = `(() => {
    const a = document.querySelector('#page-home .hero-golive-note a');
    const r = a.getBoundingClientRect();
    const b = getComputedStyle(a, '::before');
    const area = { top: r.top + parseFloat(b.top), height: parseFloat(b.height), left: r.left, right: r.right };
    area.bottom = area.top + area.height;
    let rows = Infinity;
    for (const x of [r.left + 1, r.left + r.width / 2, r.right - 1]) {
        let n = 0;
        for (let y = Math.ceil(area.top); y < area.bottom; y++) { const hit = document.elementFromPoint(x, y); if (hit && a.contains(hit)) n++; }
        rows = Math.min(rows, n);
    }
    const over = [...document.querySelectorAll('#page-home :is(a, button, [tabindex])')].filter((e) => e !== a && !a.contains(e))
        .map((e) => [e, e.getBoundingClientRect()]).filter(([, o]) => o.width > 0 && o.height > 0
            && o.top < area.bottom - 0.01 && o.bottom > area.top + 0.01 && o.left < area.right - 0.01 && o.right > area.left + 0.01)
        .map(([e, o]) => (e.textContent.trim().replace(/\\s+/g, ' ').slice(0, 30) || e.className) + ' by ' + (Math.min(o.bottom, area.bottom) - Math.max(o.top, area.top)).toFixed(1) + ' px');
    return { height: area.height, text: r.height, rows, over, sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth };
})()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-golive-note-'));
    const browser = await h.launch({ tmpDir: tmp });
    let checked = 0;
    try {
        const ctx = await browser.newContext();
        for (const width of [390, 1280]) {
            const p = await h.openPage(browser, ctx, { width, height: 844 });
            for (const sheet of ['/home.css', '/home.core.css']) {
                for (const theme of ['dark', 'light']) {
                    await p.goto(`${base}?sheet=${encodeURIComponent(sheet)}&theme=${theme}`, { maxMs: 6000 });
                    await h.eventually(async () => assert.ok(await p.evaluate("!!document.querySelector('#page-home .hero-golive-note a')")));
                    const m = await p.evaluate(MEASURE);
                    const where = `${width} px, ${sheet}, ${theme}`;
                    assert.ok(m.height >= 44, `${where}: "How it works" is ${m.height} px tall to tap (its words ${m.text} px); it must be at least 44 px`);
                    assert.ok(m.rows >= 44, `${where}: a tap lands on "How it works" in ${m.rows} px of rows, not the whole area`);
                    assert.deepStrictEqual(m.over, [], `${where}: the tap area lies over nothing else to tap`);
                    assert.strictEqual(m.sideways, false, `${where}: no sideways scroll`);
                    checked++;
                }
            }
        }
        console.log(`home-golive-note-target-chrome: "How it works" is at least 44 px to tap in ${checked} views (390/1280 px, full and first-paint CSS, dark and light)`);
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
