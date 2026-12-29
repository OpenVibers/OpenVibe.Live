'use strict';
// home-fx.js forces no whole-page restyle (12-29). At 390 px with the processor slowed 4x, the home restyled for 3.8 s of
// its first 8 s; home-fx made the browser restyle and lay out the whole page then and there twice over: reading the hero's
// size right after putting the sparks' canvas in (410 ms), and reading every waiting element's place on each reveal sweep
// (the sweep timer, one 515 ms task). It now takes the hero's size from a ResizeObserver and the places from an
// IntersectionObserver's first report, both worked out with the browser's own next frame. In real Chrome, with the
// home's own styles and home-fx.js:
//   - the page loads, then someone flings down past a section (the reveal observer never sees it go by) while the page
//     changes under them, and the sweep runs: no restyle or layout in the trace was forced from home-fx.js, and the
//     whole-page restyles stay within their count;
//   - the sweep still shows what was passed and what is on the screen, and leaves what is below it for its reveal;
//   - an animated element in a section off the screen is paused, and runs once its section is in view.
//   node test/home-fx-no-forced-restyle-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-fx-no-forced-restyle-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');

// A clock the test moves: setTimeout runs only in __tick(ms), so the sweep runs at the very moment the page has changed.
const CLOCK = `<script>(() => {
    let now = 0, seq = 0;
    const q = new Map();
    window.setTimeout = (f, ms, ...args) => { q.set(++seq, { at: now + (Number(ms) || 0), f, args }); return seq; };
    window.clearTimeout = (id) => { q.delete(id); };
    window.__tick = (ms) => {
        const end = now + ms;
        for (;;) {
            let id = 0, t = null;
            for (const [k, v] of q) if (v.at <= end && (!t || v.at < t.at)) { id = k; t = v; }
            if (!t) break;
            q.delete(id); now = Math.max(now, t.at);
            t.f(...t.args);
        }
        now = end;
    };
})();</script>`;
const card = (i) => `<div class="stream-card" style="height:120px;margin:8px 0;background:var(--bg-card)">card ${i}</div>`;
const part = (id, kind, n) => `<div class="home-part" data-part="${kind}" id="${id}"><div class="section-header" id="sh-${id}"><h2>${id}</h2></div>${Array.from({ length: n }, (_, i) => card(i)).join('')}</div>`;
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{color-scheme:dark;--bg-primary:#0d1017;--bg-secondary:#121621;--bg-tertiary:#1b2030;--bg-card:#151923;--border:#343947;--text-primary:#f0f2f6;--text-secondary:#c3c8d4;--text-muted:#8b93a6;--accent:#2dd4bf}body{margin:0;background:var(--bg-primary);color:var(--text-primary);font:15px "DejaVu Sans",system-ui}</style>
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/home.css"><link rel="stylesheet" href="/css/home-fx.css"><link rel="stylesheet" href="/css/i18n-star.css">
${CLOCK}</head><body><section id="page-home" class="page active"><div class="container">
<div class="hero" data-fx-viewport style="min-height:520px">
  <div class="hero-content"><h1>OpenVibe.Live</h1><p class="hero-tagline">Go live from your browser.</p>
    <div class="hero-stats" id="hero-stats"><section class="hsd-now"><h3><span class="hsd-pulse" aria-hidden="true"></span>Right now</h3></section></div>
  </div>
</div>
<div class="section-header" id="sh-top"><h2>Live now</h2></div>
${part('pa', 'foryou', 12)}${part('pb', 'catchup', 12)}${part('pc', 'openvibe', 12)}
<div class="home-star-section" id="star" data-fx-viewport><div class="star-avatar-glow" style="width:40px;height:40px"></div></div>
</div></section>
<script src="/js/home-fx.js"></script></body></html>`;

const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html); }
    const file = { '/css/style.css': 1, '/css/features/home.css': 1, '/css/home-fx.css': 1, '/css/i18n-star.css': 1, '/js/home-fx.js': 1 }[url] && path.join(root, 'public', url);
    if (!file) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': url.endsWith('.css') ? 'text/css' : 'application/javascript' });
    res.end(fs.readFileSync(file));
});
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const FRAMES = 'new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))';
// How many whole-page restyles (most of the page's elements) the load, the fling and the sweep may take, home-fx forcing none.
const WHOLE_PAGE_RESTYLES = 3;

async function trace(page, run) {
    const events = [];
    let done;
    const complete = new Promise((ok) => { done = ok; });
    page.on('Tracing.dataCollected', (p) => events.push(...p.value));
    page.on('Tracing.tracingComplete', () => done());
    await page.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.stack', transferMode: 'ReportEvents' });
    await run();
    await page.send('Tracing.end');
    await complete;
    return events;
}

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-fx-forced-')) });
    try {
        const context = await browser.newContext();
        for (const width of [390, 1280]) {
            const page = await h.openPage(browser, context, { width, height: 844 });
            await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
            let total = 0, sweep = null;
            const events = await trace(page, async () => {
                await page.goto(base, { maxMs: 8000 });
                await page.evaluate(FRAMES);
                total = await page.evaluate('document.getElementsByTagName("*").length');
                // A fling past the first two sections, the page changing under it (a feed's tick), then the sweep.
                sweep = await page.evaluate(`(async () => {
                    const pc = document.getElementById('pc');
                    window.scrollTo({ top: pc.getBoundingClientRect().top + scrollY + 300, behavior: 'instant' });
                    document.getElementById('page-home').style.setProperty('--fx-test', String(Math.random()));
                    document.querySelector('#pc').insertAdjacentHTML('beforeend', '<div class="stream-card">new</div>');
                    __tick(1300);
                    await ${FRAMES}; await ${FRAMES};
                    const is = (id) => document.getElementById(id).classList.contains('is-in');
                    return { passed: is('sh-pa') && is('sh-pb'), here: is('sh-pc'), canvas: !!document.querySelector('#page-home .hero .hfx-sparks') };
                })()`);
            });
            const forced = events.filter((e) => (e.name === 'UpdateLayoutTree' || e.name === 'Layout') && JSON.stringify((e.args && e.args.beginData && e.args.beginData.stackTrace) || []).includes('home-fx.js'));
            const whole = events.filter((e) => e.name === 'UpdateLayoutTree' && e.args && (e.args.elementCount || 0) >= total * 0.5);
            assert.deepStrictEqual(forced.map((e) => `${e.name} ${e.args.elementCount || ''} ${e.args.beginData.stackTrace.slice(0, 3).map((f) => `${f.functionName}:${f.lineNumber}`).join(' < ')}`), [], `${width}: home-fx.js forces no restyle or layout`);
            assert.ok(whole.length <= WHOLE_PAGE_RESTYLES, `${width}: ${whole.length} whole-page restyles (at most ${WHOLE_PAGE_RESTYLES})`);
            assert.ok(sweep.canvas, `${width}: the sparks' canvas is in the hero`);
            assert.ok(sweep.passed, `${width}: the sweep shows the sections flung past`);
            assert.ok(sweep.here, `${width}: and the one on the screen`);

            // Below the screen nothing is shown yet; the star section is off the screen, so its glow holds still.
            const below = await page.evaluate(`(async () => {
                window.scrollTo({ top: 0, behavior: 'instant' }); await ${FRAMES}; await ${FRAMES};
                document.querySelectorAll('#pb .hfx-reveal, #pc .hfx-reveal').forEach((el) => el.classList.remove('is-in'));
                __tick(2100); await ${FRAMES}; await ${FRAMES};
                const glow = getComputedStyle(document.querySelector('#star .star-avatar-glow'));
                return { shown: document.querySelectorAll('#pc .hfx-reveal.is-in').length, glow: glow.animationPlayState, name: glow.animationName };
            })()`);
            assert.strictEqual(below.shown, 0, `${width}: the sweep leaves a section below the screen for its reveal`);
            assert.ok(below.name !== 'none' && below.glow === 'paused', `${width}: an effect in a section off the screen is paused (${below.name}: ${below.glow})`);
            const seen = await page.evaluate(`(async () => {
                document.getElementById('star').scrollIntoView({ behavior: 'instant' }); await ${FRAMES}; await ${FRAMES}; await ${FRAMES};
                return getComputedStyle(document.querySelector('#star .star-avatar-glow')).animationPlayState;
            })()`);
            assert.strictEqual(seen, 'running', `${width}: and runs once its section is in view`);
            console.log(`  ${width}: ${forced.length} forced by home-fx, ${whole.length} whole-page restyles of ${total} elements`);
            await page.close();
        }
    } finally {
        await browser.close();
        server.close();
    }
    console.log('home-fx-no-forced-restyle-chrome: home-fx forces no whole-page restyle, the sweep still shows what it should');
})().catch((e) => { console.error(e); process.exit(1); });
