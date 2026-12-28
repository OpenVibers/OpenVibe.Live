'use strict';
// The home's first frame has the same boxes as the settled page even when features/home.core.css (the home's blocking
// first-paint subset) lands after the hero was first styled without it. Chrome may compute an element's style before
// a blocking stylesheet arrives (a script or the browser reading it while the file is still on its way); style.css's
// "What is OpenVibe?" pill has `transition: all`, so when the subset then made it a small link, its font size and
// padding eased from the pill's over the first frames: the first frame drew the Shipped card 4-18 px lower than 3 s
// later (home-first-paint-boxes-chrome.test.js, red on CI on 12-25 at 1280 px). Here home.core.css is held at the
// network, the hero's style is read while only style.core.css applies, the file is let through, and the first frame
// Chrome renders after it is compared with the page once its transitions are over.
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');
const { localChromeArgs } = require('./helpers/chrome-ready');

// The boxes home-first-paint-boxes-chrome.test.js compares, plus the link that moved them, measured from the top of
// the Go live row in the first frame Chrome renders.
function recordFirstFrame() {
    window.heroBoxes = () => {
        const cta = document.querySelector('.hero-cta'), card = document.getElementById('hero-latest');
        const stats = document.getElementById('hero-stats'), about = document.querySelector('.hero-philosophy-btn');
        if (!cta || !card || !stats || !about) return null;
        const top = cta.getBoundingClientRect().top;
        const box = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.top - top), Math.round(r.height)]; };
        const ways = [document.querySelector('.hb-stream'), ...document.querySelectorAll('.hero-methods a')];
        return { cta: box(cta)[1], ways: ways.map(box), about: box(about), card: box(card), under: box(stats)[0] };
    };
    const first = () => { const b = window.heroBoxes(); if (b) window.firstBoxes = b; else requestAnimationFrame(first); };
    requestAnimationFrame(first);
}

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) return console.log('home-first-paint-late-subset: skipped (no Chrome)');
    const tmp = crawl.tempEnv('home-first-paint-late-subset');
    let browser;
    try {
        browser = await h.launch({ args: localChromeArgs });
        const srv = await crawl.boot(tmp);
        for (const [width, height, touch, theme] of [[1280, 800, false, 'vibe'], [390, 844, true, 'paper']]) {
            const label = `${width}px`;
            const ctx = await browser.newContext();
            const page = await h.openPage(browser, ctx, { width, height });
            if (touch) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ov_theme', JSON.stringify({ id: ${JSON.stringify(theme)} }));` });
            await page.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + recordFirstFrame + ')()' });
            let release;
            const held = new Promise((resolve) => { release = resolve; });
            let paused = 0;
            page.on('Fetch.requestPaused', ({ requestId, request }) => {
                if (/\/css\/features\/home\.core\.css/.test(request.url)) paused++;
                held.then(() => page.send('Fetch.continueRequest', { requestId }).catch(() => {}));
            });
            // The full home.css is held with it: it does not block, and on a slow runner it came and was switched to
            // media=all before the check below, so the link was already home.css's small link (12.8px, 0px; CI, 12-27).
            await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/css/features/home.core.css*' }, { urlPattern: '*/css/features/home.css*' }] });
            const navigated = page.send('Page.navigate', { url: srv.base + '/' });
            try {
                await h.eventually(async () => assert.ok(paused > 0, label + ': the home asked for its first-paint subset'), { timeout: 15000, every: 20 });
                // The hero is parsed and styled while only style.core.css applies: the link is still style.css's pill.
                let early;
                await h.eventually(async () => {
                    early = await page.evaluate("(() => { const b = document.querySelector('.hero-philosophy-btn'); if (!b || !document.getElementById('hero-stats')" +
                        " || !document.querySelector('link[href^=\"/css/style.core.css\"]')?.sheet) return null;" +
                        " const s = getComputedStyle(b); return [s.fontSize, s.paddingTop, document.querySelector('link[href^=\"/css/features/home.core.css\"]')?.sheet ? 'loaded' : 'held']; })()");
                    assert.ok(early, label + ': the hero is in the document and style.core.css has applied');
                }, { timeout: 15000, every: 20 });
                assert.deepEqual(early.slice(1), ['7px', 'held'], label + ': styled before the subset: ' + early);
                assert.equal(await page.evaluate('window.firstBoxes || null'), null, label + ': nothing rendered while a blocking stylesheet was held');
            } finally {
                release();
            }
            assert.ok(!(await navigated).errorText, label + ': the home loaded');
            await h.eventually(async () => assert.ok(await page.evaluate('!!window.firstBoxes'), label + ': the first frame was measured'), { timeout: 15000, every: 25 });
            // Settled: the fonts are in and every transition in the hero has ended (no clock: finite transitions only).
            await page.evaluate("document.fonts.ready.then(() => Promise.all(document.querySelector('.hero-content').getAnimations({ subtree: true })" +
                ".filter((a) => typeof CSSTransition === 'function' && a instanceof CSSTransition).map((a) => a.finished.catch(() => {}))))" +
                ".then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))");
            const first = await page.evaluate('window.firstBoxes'), last = await page.evaluate('window.heroBoxes()');
            assert.equal(first.ways.length, 6, label + ': Go live and its five ways');
            const flat = (b) => [b.cta, ...b.ways.flat(), ...b.about, ...b.card, b.under];
            assert.ok(flat(first).every((v, i) => Math.abs(v - flat(last)[i]) <= 1),
                `${label}: the first frame after a late home.core.css has the settled boxes\n first ${JSON.stringify(first)}\n later ${JSON.stringify(last)}`);
            await ctx.dispose();
        }
    } finally {
        await browser?.close();
        tmp.cleanup();
    }
    console.log('home-first-paint-late-subset: a hero styled before home.core.css lands paints its first frame in the settled boxes (1280 and 390 px)');
})().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
