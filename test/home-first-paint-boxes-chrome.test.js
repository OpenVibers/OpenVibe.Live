'use strict';
// Ask 23 (the owner's film of the home at 390 px, 12-23): the first paint and the finished page have the same layout.
// The five ways to go live painted without their icons and grew 4 px when ov-glyphs.js drew them, and the Shipped card
// (openvibe-shared shipped.js, after the first paint) pushed everything under it down. Here the home loads in Chrome at
// 390 px (touch, Paper) and 1280 px (mouse, Vibe), with the Network's changelog answering a two-line title, a short one,
// or failing, and the hero's boxes in the very first frame are the boxes 3 s later.
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');
const { gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

// Runs in the page before anything else: the boxes of the first frame Chrome renders (rAF does not run while the
// blocking stylesheets are still coming), measured from the top of the Go live row, so the headline above may change.
function recordFirstFrame() {
    window.heroBoxes = () => {
        const cta = document.querySelector('.hero-cta'), card = document.getElementById('hero-latest');
        const stats = document.getElementById('hero-stats');
        if (!cta || !card || !stats) return null;
        const top = cta.getBoundingClientRect().top;
        const box = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.top - top), Math.round(r.height)]; };
        const ways = [document.querySelector('.hb-stream'), ...document.querySelectorAll('.hero-methods a')];
        return {
            cta: box(cta)[1],
            ways: ways.map((a) => [...box(a), Math.round(a.querySelector('i')?.getBoundingClientRect().height || 0)]),
            drawn: ways.filter((a) => a.querySelector('i > svg')).length,
            card: box(card), under: box(stats)[0],
        };
    };
    const first = () => { const b = window.heroBoxes(); if (b) window.firstBoxes = b; else requestAnimationFrame(first); };
    requestAnimationFrame(first);
}

const ago = new Date(Date.now() - 5 * 60000).toISOString();
const feeds = {
    long: { entries: [{ service: 'live', kind: 'new', deployed_at: ago, subject: 'Home: the first paint and the finished page are the same layout, every box in its place (#1900)' }] },
    short: { entries: [{ service: 'live', kind: 'fixed', deployed_at: ago, subject: 'Chat: names line up' }] },
    down: null,
};

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) return console.log('home-first-paint-boxes: skipped (no Chrome)');
    const tmp = crawl.tempEnv('home-first-paint-boxes');
    let browser;
    try {
        browser = await h.launch({ args: localChromeArgs });
        const srv = await crawl.boot(tmp);
        for (const [width, height, touch, theme] of [[390, 844, true, 'paper'], [1280, 800, false, 'vibe']]) {
            for (const [name, feed] of Object.entries(feeds)) {
                const label = `${width}px, ${name} feed`;
                const ctx = await browser.newContext();
                const page = await h.openPage(browser, ctx, { width, height });
                if (touch) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
                await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ov_theme', JSON.stringify({ id: ${JSON.stringify(theme)} }));` });
                await page.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + recordFirstFrame + ')()' });
                let asked = 0;
                page.on('Fetch.requestPaused', ({ requestId }) => {
                    asked++;
                    const answer = feed ? page.send('Fetch.fulfillRequest', { requestId, responseCode: 200,
                        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }],
                        body: Buffer.from(JSON.stringify(feed)).toString('base64') })
                        : page.send('Fetch.failRequest', { requestId, errorReason: 'ConnectionRefused' });
                    answer.catch(() => {});
                });
                await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://openvibe.network/api/v1/changelog*' }] });
                await gotoReady(page, srv.base + '/');
                // shipped.js has drawn the card, or hidden it for a feed that failed.
                await h.eventually(async () => assert.ok(await page.evaluate(
                    "(() => { const c = document.getElementById('hero-latest'); return c.classList.contains('ov-shipped-latest') || c.hidden; })()"),
                label + ': the card came or was given up'), { timeout: 20000 });
                assert.ok(asked > 0, label + ': the page asked for the newest change');
                await new Promise((resolve) => setTimeout(resolve, 3000));
                await page.evaluate('document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))');
                const first = await page.evaluate('window.firstBoxes'), last = await page.evaluate('window.heroBoxes()');
                assert.ok(first, label + ': the first frame was measured');
                assert.equal(first.ways.length, 6, label + ': Go live and its five ways');
                assert.equal(first.drawn, 6, label + ': every icon is in the first paint');
                assert.ok(first.ways.every((w) => w[2] >= 18), label + ': icons at their size from the start: ' + JSON.stringify(first.ways));
                assert.equal(await page.evaluate("document.getElementById('hero-latest').classList.contains('ov-shipped-latest')"), Boolean(feed));
                assert.ok(first.card[1] >= 44, label + ': the card keeps its place before it comes: ' + first.card);
                // Every number within 1 px (a box's edge can round either way).
                const flat = (b) => [b.cta, ...b.ways.flat(), b.drawn, ...b.card, b.under];
                const near = (a, b) => flat(a).every((v, i) => Math.abs(v - flat(b)[i]) <= 1);
                assert.ok(near(first, last), `${label}: the same boxes at first paint and after 3 s\n first ${JSON.stringify(first)}\n later ${JSON.stringify(last)}`);
                assert.ok(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), label + ': no sideways scroll');
                // "transition: all" on What is OpenVibe? let a style worked out before home.core.css came slide its size into
                // place on the first paint (16 px → 12.8 px, the row 5 px taller for .2 s): only its hover's colours and lift move.
                const moves = (await page.evaluate("getComputedStyle(document.querySelector('.hero-philosophy-btn')).transitionProperty")).split(/,\s*/);
                assert.ok(!moves.some((p) => /^(all|font|font-size|padding|gap|line-height|min-height|height)$/.test(p)), label + ': the philosophy button\'s size does not animate: ' + moves);
                await ctx.dispose();
            }
        }
        // The feed fails before the full home.css has come (an ad blocker or a Network that is down answers at once;
        // home.css does not block the first paint): the place is kept by the first-paint subset alone. At 1280 px and on
        // a touch tablet it was not (12-23: the card went to 0 and the stats rose 68 px, then fell back with home.css).
        const late = `(() => { const c = document.getElementById('hero-latest'), s = document.getElementById('hero-stats'), t = document.querySelector('.hero-cta');
            if (!c || !s || !t) return null; const top = t.getBoundingClientRect().top, r = c.getBoundingClientRect();
            return { hidden: c.hidden, card: [Math.round(r.top - top), Math.round(r.height)], under: Math.round(s.getBoundingClientRect().top - top),
                full: [...document.styleSheets].some((x) => /\\/css\\/features\\/home\\.css/.test(x.href || '') && x.media.mediaText !== 'print') }; })()`;
        for (const [width, height, touch] of [[1280, 800, false], [820, 1180, true], [390, 844, true]]) {
            const label = `${width}px, feed down before home.css`;
            const ctx = await browser.newContext();
            const page = await h.openPage(browser, ctx, { width, height });
            if (touch) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            const held = [];
            page.on('Fetch.requestPaused', ({ requestId, request }) => {
                if (/\/css\/features\/home\.css/.test(request.url)) { held.push(requestId); return; }
                page.send('Fetch.failRequest', { requestId, errorReason: 'ConnectionRefused' }).catch(() => {});
            });
            await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/css/features/home.css*' }, { urlPattern: 'https://openvibe.network/api/v1/changelog*' }] });
            page.send('Page.navigate', { url: srv.base + '/' }).catch(() => {});
            await h.eventually(async () => assert.ok((await page.evaluate(late))?.hidden, label + ': shipped.js gave the card up'), { timeout: 20000 });
            await page.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
            const before = await page.evaluate(late);
            assert.ok(held.length > 0 && !before.full, label + ': the full home.css has not come yet');
            for (const id of held) await page.send('Fetch.continueRequest', { requestId: id }).catch(() => {});
            await h.eventually(async () => assert.ok((await page.evaluate(late)).full, label + ': home.css came'), { timeout: 20000 });
            await page.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
            const after = await page.evaluate(late);
            assert.ok(before.card[1] >= 44, `${label}: the card's place is kept before home.css: ${JSON.stringify(before)}`);
            assert.ok(Math.abs(before.under - after.under) <= 1 && Math.abs(before.card[1] - after.card[1]) <= 1,
                `${label}: nothing moves when home.css comes\n before ${JSON.stringify(before)}\n after ${JSON.stringify(after)}`);
            await ctx.dispose();
        }
    } finally {
        await browser?.close();
        tmp.cleanup();
    }
    console.log('home-first-paint-boxes: the Go live row\'s icons and the Shipped card keep their boxes from the first paint (390 and 1280 px; card, short card, feed down; feed down before home.css at 1280, 820 and 390 px)');
})().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
