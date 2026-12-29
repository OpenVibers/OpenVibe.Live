'use strict';
/**
 * TV mode (plan 178) on the home page's first screen: in a 1080p TV browser the text is half again as large, the
 * hero's too (its brand line, AI line, Go live button, the ways to go live and the note under them were fixed in px,
 * so they stayed desk-sized while the page around them grew). Display text size reaches them the same way, and the
 * ways to go live then wrap instead of clipping their names on a phone. Phones and desktops at the default size see
 * the same pixel sizes and five ways across as before.
 *
 * Real files: public/fragments/home.html, css/features/home.css, css/tv.css and Shared's theme-loader.css.
 *
 *   node test/home-hero-tv-text-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-hero-tv-text-chrome: skipped (no Chrome)'); process.exit(0); }

const PUB = path.join(__dirname, '..', 'public');
const FILES = {
    '/home.css': path.join(PUB, 'css', 'features', 'home.css'),
    '/tv.css': path.join(PUB, 'css', 'tv.css'),
    '/theme-loader.css': path.join(path.dirname(require.resolve('openvibe-shared/browser-harness')), 'theme-loader.css'),
};
const fragment = fs.readFileSync(path.join(PUB, 'fragments', 'home.html'), 'utf8').replace(/<script[\s\S]*?<\/script>/gi, '');
const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<link rel="stylesheet" href="/theme-loader.css"><link rel="stylesheet" href="/home.css"><link rel="stylesheet" href="/tv.css">
<style>body { margin: 0; font-family: sans-serif; }</style>
<section id="page-home" class="page active"><div class="container">${fragment}</div></section>`;

// The hero's text, each with its size at the default text size (px) on a desktop and on a phone.
const TEXT = {
    '.hero-brand .hb-name': [14, 14],   // a phone keeps the brand line for screen readers only
    '.hero-say': [15, 15],
    '.hb-stream': [18, 18],
    '.hb-stream small': [13, 13],
    '.hero-methods a': [14, 13],
    '.hero-methods small': [12, 12],
    '.hero-golive-note': [13, 13],
};

const server = http.createServer((req, res) => {
    const file = FILES[req.url.split('?')[0]];
    if (file) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(file)); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});

/** Font sizes, the rows of the ways to go live, the clipped ones and what leaves the screen, with TV mode and text scale set. */
function measure({ tv = false, scale = 1 } = {}) {
    return `(async () => {
        const root = document.documentElement;
        root.classList.toggle('ov-tv', ${tv});
        if (${scale} === 1) { root.style.removeProperty('--ov-text-scale'); root.removeAttribute('data-ov-text'); }
        else { root.style.setProperty('--ov-text-scale', '${scale}'); root.setAttribute('data-ov-text', '${Math.round(scale * 100)}'); }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const sizes = {};
        for (const sel of ${JSON.stringify(Object.keys(TEXT))}) {
            const el = document.querySelector('#page-home ' + sel);
            sizes[sel] = el && el.getBoundingClientRect().width > 1 ? parseFloat(getComputedStyle(el).fontSize) : null;
        }
        const ways = [...document.querySelectorAll('#page-home .hero-methods a')];
        const clipped = ways.filter((a) => [a, ...a.querySelectorAll('*')].some((e) => e.scrollWidth > e.clientWidth + 1))
            .map((a) => a.textContent.trim().replace(/\\s+/g, ' '));
        return { root: parseFloat(getComputedStyle(root).fontSize), sizes, ways: ways.length,
            rows: new Set(ways.map((a) => Math.round(a.getBoundingClientRect().top))).size, clipped,
            // The hero's own blocks stay on the screen (the page's sideways scroll is checked with the whole site's CSS
            // by test/browser/smoke.js; here the edge-to-edge app row has no style.css to hold it).
            outside: [...document.querySelectorAll('#page-home :is(.hero-say, .hb-stream, .hero-methods, .hero-methods a, .hero-golive-note)')]
                .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 1 && (r.left < -0.5 || r.right > root.clientWidth + 0.5); })
                .map((e) => e.className) };
    })()`;
}

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-hero-tv-'));
    const browser = await h.launch({ tmpDir: tmp });
    let passed = 0;
    try {
        const ctx = await browser.newContext();
        const open = async (width, height) => {
            const p = await h.openPage(browser, ctx, { width, height });
            await p.goto(url, { maxMs: 6000 });
            await h.eventually(async () => assert.ok(await p.evaluate("document.querySelectorAll('#page-home .hero-methods a').length === 5")));
            return p;
        };

        const tvPage = await open(1920, 1080);
        const desk = await tvPage.evaluate(measure());
        const tv = await tvPage.evaluate(measure({ tv: true }));
        assert.strictEqual(tv.root, 24, 'a 1080p TV: text half again as large');
        for (const sel of Object.keys(TEXT)) {
            assert.strictEqual(desk.sizes[sel], TEXT[sel][0], `${sel}: unchanged on a desktop`);
            assert.ok(tv.sizes[sel] >= desk.sizes[sel] * 1.5 - 0.01, `${sel}: ${tv.sizes[sel]}px on a TV, was ${desk.sizes[sel]}px; it must grow with the page`);
        }
        assert.deepStrictEqual([tv.rows, tv.clipped, tv.outside], [1, [], []], 'the five ways to go live: one row on a TV, none clipped');
        console.log('  ✓ on a 1080p TV the hero\'s text is half again as large, like the rest of the page');
        passed++;

        assert.deepStrictEqual([desk.rows, desk.clipped], [1, []], 'desktop: five across, as before');
        const phonePage = await open(390, 844);
        const phone = await phonePage.evaluate(measure());
        for (const sel of Object.keys(TEXT)) assert.strictEqual(phone.sizes[sel], TEXT[sel][1], `${sel}: unchanged on a phone`);
        assert.deepStrictEqual([phone.rows, phone.clipped, phone.outside], [1, [], []], 'phone: five across, as before');
        console.log('  ✓ a phone and a desktop at the default text size: the same sizes and five ways across');
        passed++;

        for (const scale of [1.25, 1.5, 2]) {
            const big = await phonePage.evaluate(measure({ scale }));
            assert.ok(big.sizes['.hero-say'] >= 15 * scale - 0.01, `Display text size ${scale}: the AI line grows (${big.sizes['.hero-say']}px)`);
            assert.deepStrictEqual(big.clipped, [], `Display text size ${scale} at 390 px: no way to go live is cut off`);
            assert.deepStrictEqual(big.outside, [], `Display text size ${scale} at 390 px: the hero stays on the screen`);
        }
        console.log('  ✓ Display text size reaches the hero, and the ways to go live wrap on a phone instead of clipping');
        passed++;
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
    console.log(`home-hero-tv-text-chrome: ${passed} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
