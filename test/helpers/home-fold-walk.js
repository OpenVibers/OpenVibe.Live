'use strict';
// The browser part of the home fold tests (test/home-fold-chrome.test.js, test/home-fold-768-chrome.test.js,
// test/home-fold-1280-chrome.test.js): the real home, served by Live, in Chrome at one width. Each width is a file of its
// own: the three in one ran 95 to 120 s on GitHub and met the runner's 120 s limit (main d607eca8, 12-31).
// Where the walk waits, it waits for what it is about to check: the old page gone, the home's reads answered, a block
// within a screen open. It used to sleep 300 ms, 1.5 s or 1 s at each step, whatever the machine.
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const crawl = require('../security-crawl');
const { gotoReady, localChromeArgs } = require('./chrome-ready');

// Whether one walk down moved nothing: every block that was still folded once the page had settled was measured as it
// opened, each within 3 px. A visit with nothing left folded measured nothing, and that says nothing: it is not still.
function quiet(late, shifts) {
    const mine = shifts.filter(([name]) => late.includes(name));
    const measured = new Set(mine.map(([name]) => name));
    return { still: late.length > 0 && measured.size === late.length && mine.every(([, d]) => Math.abs(d) <= 3), late, shifts: mine };
}
// The first walk, then a new visit and walk while it is not still, `tries` more at most.
async function settled(first, again, tries = 2) {
    let moved = await first();
    for (let i = 0; i < tries && !moved.still; i++) moved = await again();
    return moved;
}

const skipped = () => process.env.OV_SKIP_BROWSER === '1' || !h.findChrome();

// The first frame that has the home's blocks, after the head's own frame callback: a ResizeObserver reports once layout
// is done, before the paint.
function recordFirstFrame() {
    // Two parts of the last block change by themselves from visit to visit: the About text folds up once it was read (1,752 or
    // 467 px at 1280), the tour is there as soon as its file is (960 px, at once from the cache). Held still here: this is
    // about the place the fold keeps, not about what is in it.
    const still = new CSSStyleSheet();
    still.replaceSync('#home-tour-mount, #home-cta-banner .home-about-body { display: none !important; }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, still];
    const record = () => {
        window.firstFrame = { fold: document.documentElement.hasAttribute('data-home-fold'), ih: innerHeight,
            blocks: [...document.querySelectorAll('#page-home [data-fold]')].map((b) => { const r = b.getBoundingClientRect(); return { name: b.dataset.fold, open: b.hasAttribute('data-open'),
                top: r.top, h: r.height, inner: b.firstElementChild ? getComputedStyle(b.firstElementChild).display : '' }; }) };
    };
    const tick = () => {
        if (!document.querySelector('#page-home [data-fold="updates"]')) return requestAnimationFrame(tick);
        const ro = new ResizeObserver(() => { ro.disconnect(); record(); });
        ro.observe(document.documentElement);
    };
    requestAnimationFrame(tick);
    // The first frame has the whole hero: painted while the page was still being read, it grew under the reader.
    requestAnimationFrame(() => { window.heroWhole = !!document.getElementById('live-count'); });
    // How much the page below moves as each block opens (its fills drawn): the place it kept should be the place it takes.
    window.foldShifts = [];
    const set = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
        if (name === 'data-open' && this.dataset && this.dataset.fold && !this.hasAttribute('data-open') && window.OVHomeFold) {
            // From what is just before the block to the footer: what grows above it (a tour drawn as it is passed) moves both.
            const b = this, inFlow = (el) => el.getClientRects().length && !/^(fixed|absolute)$/.test(getComputedStyle(el).position);
            const end = () => {
                let p = null;
                for (let el = b; el && el !== document.body && !p; el = el.parentElement) { p = el.previousElementSibling; while (p && !inFlow(p)) p = p.previousElementSibling; }
                const foot = document.getElementById('ov-footer');
                return Math.round((foot ? foot.getBoundingClientRect().top : document.documentElement.scrollHeight - scrollY) - (p ? p.getBoundingClientRect().bottom : -scrollY));
            };
            const was = end();
            // Measured in the next frame, before it is drawn: what fills it once its data is let through has come.
            b.addEventListener('ov-home-fold-open', () => requestAnimationFrame(() => window.foldShifts.push([b.dataset.fold, end() - was])), { once: true });
        }
        return set.call(this, name, value);
    };
    window.foldOrder = [];
    new MutationObserver((ms) => ms.forEach((m) => { if (m.target.hasAttribute && m.target.hasAttribute('data-open') && m.target.dataset.fold) window.foldOrder.push(m.target.dataset.fold); }))
        .observe(document, { subtree: true, attributes: true, attributeFilter: ['data-open'] });
}

const STATE = `(() => ({ fold: document.documentElement.hasAttribute('data-home-fold'), y: scrollY, ih: innerHeight, page: document.getElementById('page-home').getBoundingClientRect().height,
    blocks: [...document.querySelectorAll('#page-home [data-fold]')].map((b) => { const r = b.getBoundingClientRect(); return { name: b.dataset.fold, open: b.hasAttribute('data-open'),
        top: r.top + scrollY, h: r.height, shown: [...b.children].some((c) => getComputedStyle(c).display !== 'none') }; }),
    spinner: !!document.querySelector('#home-changelog .loading-spinner'),
    tagged: document.querySelectorAll('#page-home [data-fold]:not([data-open]) .hfx-reveal').length,
    sideways: document.documentElement.scrollWidth > innerWidth }))()`;
const FRAMES = 'new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))';
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
// What the walk asks until it holds (a page loaded, a block open, the reads back) has a minute: on a busy machine 15 s
// was not always enough for a page to reach DOMContentLoaded.
const SOON = 60000;
const block = (s, name) => s.blocks.find((b) => b.name === name);
// The home's own reads (/api/…, what fills its blocks) of the page showing, still out. The page is read once one was
// made and all are back, two frames later. Not the whole network going quiet (page.settle): a worker's blob: script is
// never reported done, pictures and the next routes' scripts load for seconds after, and the home opens everything by
// itself once it has been still for 10 s.
function trackReads(page) {
    const reads = { out: new Map(), seen: 0 };
    page.on('Network.requestWillBeSent', (p) => {
        let api = false;
        try { api = new URL(p.request.url).pathname.startsWith('/api/'); } catch { /* not a URL */ }
        if (api && p.type !== 'EventSource') { reads.out.set(p.requestId, p.request.url); reads.seen++; }
    });
    page.on('Network.loadingFinished', (p) => reads.out.delete(p.requestId));
    page.on('Network.loadingFailed', (p) => reads.out.delete(p.requestId));
    return reads;
}
async function readsBack(page, reads) {
    await h.eventually(async () => {
        assert.ok(reads.seen > 0, 'the home made its reads');
        assert.deepEqual([...reads.out.values()], [], 'the home\'s reads are back');
    }, { timeout: SOON, every: 25 });
    await page.evaluate(FRAMES);
}

/** The walk at one width ([width, height, touch]); withoutScripts adds the visits without home-fold.js and without scripts. */
async function walkHome([width, height, touch], { withoutScripts = false } = {}) {
    const tmp = crawl.tempEnv('home-fold');
    let browser;
    try {
        browser = await h.launch({ args: localChromeArgs });
        const srv = await crawl.boot(tmp);
        const home = srv.base + '/';
        // The old page is gone (its pagehide kept the heights) before the next is asked for.
        const blank = async (page) => {
            await page.send('Page.navigate', { url: 'about:blank' });
            await h.eventually(async () => assert.equal(await page.evaluate('location.href + document.readyState'), 'about:blankcomplete'), { timeout: SOON, every: 25 });
            // What the old page had out went with it, though the browser does not always say so.
            Object.assign(page.reads, { seen: 0 }).out.clear();
        };
        const visit = async (page, url = home) => {
            await blank(page);
            if (!url.includes('#')) await gotoReady(page, url, { timeout: SOON });
            else {   // the response's address has no #anchor, which gotoReady compares
                await page.send('Page.navigate', { url });
                await h.eventually(async () => assert.equal(await page.evaluate('location.href + document.readyState'), url + 'complete'), { timeout: SOON });
            }
            await readsBack(page, page.reads);
            return page.evaluate(STATE);
        };
        const allOpen = (s) => s.blocks.every((b) => b.open);
        // Down a screen at a time to the end: what is within a screen is open and drawn; with `strict`, what is more than
        // two screens below is still folded.
        const walk = async (page, label, strict) => {
            let before = null;
            for (let y = 0; ; y += 600) {
                await page.evaluate(`scrollTo({ top: ${y}, behavior: 'instant' })`);
                await sleep(strict ? 600 : 250);   // a reader's pace: a fling looks further ahead
                // What is within a screen opens and is drawn: asked until it is (the observer reports a frame or more later).
                const now = await h.eventually(async () => {
                    await page.evaluate(FRAMES);
                    const at = await page.evaluate(STATE);
                    for (const b of at.blocks.filter((x) => x.h > 0)) {
                        if (b.top < at.y + at.ih * 2 - 1) assert.ok(b.open && b.shown, `${label}: ${b.name} is within a screen at ${at.y} and open`);
                    }
                    return at;
                }, { timeout: SOON });
                for (const b of now.blocks.filter((x) => x.h > 0)) {
                    const was = before && block(before, b.name);
                    if (strict && was && !was.open && was.top > now.y + now.ih * 3) assert.ok(!b.open, `${label}: ${b.name} is far below ${now.y} and folded`);
                }
                before = now;
                if (allOpen(now)) {
                    await h.eventually(async () => assert.ok(!(await page.evaluate(STATE)).spinner, `${label}: open, the changelog is filled`), { timeout: SOON });
                    break;
                }
                assert.ok(y < 30000, `${label}: everything opened on the way down`);
            }
            await readsBack(page, page.reads);   // what the opened blocks asked for has come and is drawn
        };
        const label = `${width} px`;
        {
            const ctx = await browser.newContext();
            const page = await h.openPage(browser, ctx, { width, height });
            page.reads = trackReads(page);
            if (touch) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await page.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + recordFirstFrame + ')()' });

            // The first frame, and the page left alone.
            await visit(page);
            const first = await page.evaluate('window.firstFrame');
            assert.ok(first && first.fold, `${label}: the head's attribute folds the home from the first frame: ${JSON.stringify(first)}`);
            assert.strictEqual(await page.evaluate('window.heroWhole'), true, `${label}: the first frame has the whole hero`);
            for (const b of first.blocks) {
                if (b.h > 0 && b.top < first.ih) assert.ok(b.open, `${label}: ${b.name} is on the first screen and is never folded: ${JSON.stringify(first.blocks)}`);
                if (b.top > first.ih * 2) assert.ok(!b.open && b.inner === 'none', `${label}: ${b.name}, far down, is folded at the first frame: ${JSON.stringify(b)}`);
            }
            // What the reads filled moved the blocks, and the observer reports a frame or more later: asked until it holds.
            const s = await h.eventually(async () => {
                const at = await page.evaluate(STATE);
                assert.ok(at.blocks.filter((b) => b.top + b.h > 0 && b.top < at.ih * 2 && b.h > 0).every((b) => b.open), `${label}: what is within a screen is open`);
                return at;
            }, { timeout: SOON, every: 50 });
            const far = s.blocks.filter((b) => b.top > s.ih * 2.2 && b.h > 0);
            assert.ok(far.length && far.every((b) => !b.open && !b.shown), `${label}: what is more than two screens down stays folded: ${JSON.stringify(s.blocks)}`);
            assert.ok(far.every((b) => b.h >= 100), `${label}: a folded block keeps a place`);
            assert.ok(!block(s, 'updates').open && s.spinner, `${label}: the changelog is not written while it is folded`);
            assert.equal(s.tagged, 0, `${label}: the reveal tags nothing inside a folded block`);
            assert.ok(!s.sideways, `${label}: no sideways scroll`);

            // Scrolled a screen at a time, each block opens as it comes within a screen. On this first visit a folded block
            // has a guessed place; once open, it is drawn and filled.
            await walk(page, label, false);

            // The next visit keeps the place each block took as it opened. A fling to the end never shows a folded block for
            // more than two frames; walked down again, what is far stays folded until it comes near; opening moves nothing.
            const kept = await visit(page);
            assert.ok(kept.blocks.some((b) => !b.open), `${label}: the next visit is folded too`);
            await page.evaluate(`(() => { window.emptyFrames = 0; window.stopWatch = false; (function f() {
                for (const b of document.querySelectorAll('#page-home [data-fold]:not([data-open])')) {
                    const r = b.getBoundingClientRect(); if (r.height && r.top < innerHeight && r.bottom > 0) { window.emptyFrames++; break; }
                }
                if (!window.stopWatch) requestAnimationFrame(f); })(); })()`);
            await page.send('Input.synthesizeScrollGesture', { x: Math.round(width / 2), y: 400, yDistance: -Math.round(kept.page * 0.6), speed: 6000, gestureSourceType: touch ? 'touch' : 'mouse' });
            const flung = await page.evaluate('window.stopWatch = true, window.emptyFrames');
            assert.ok(flung <= 2, `${label}: a fling showed a folded block for ${flung} frames`);
            await page.evaluate("scrollTo({ top: 0, behavior: 'instant' })");
            await walk(page, label, true);
            // Only what was still folded once the page had settled: a block opened while the page loads has no screen between
            // it and the reader, and opens as its data comes or not.
            // On a busy machine two blocks can open in one frame, and each then counts the other's growth as its own (openvibe +288,
            // updates -374, seen on CI): then the same walk on a new visit says it. Three visits at most, and one has to be still.
            // A new visit on which everything was open already measured nothing: it is not still, and the next one is tried.
            const moves = async (at) => quiet(at.blocks.filter((b) => !b.open).map((b) => b.name), await page.evaluate('window.foldShifts'));
            const moved = await settled(() => moves(kept), async () => { const at = await visit(page); await walk(page, label, true); return moves(at); });
            assert.ok(moved.still, `${label}: opening a block moves nothing below it: folded ${JSON.stringify(moved.late)}, measured ${JSON.stringify(moved.shifts)}`);

            // An anchor inside the page, a link to one, and Tab open everything.
            await visit(page);
            await page.evaluate("location.hash = '#home-network'");
            await h.eventually(async () => assert.ok(allOpen(await page.evaluate(STATE)), `${label}: a jump to an anchor opens everything`), { timeout: SOON });
            // The page goes to it (the tour above it, drawn as it is passed, can still push it on: it does without the fold).
            await h.eventually(async () => assert.ok(await page.evaluate('scrollY') > s.ih, `${label}: the page went down to the anchor`), { timeout: SOON });
            await visit(page);
            await page.evaluate("document.querySelector('.hero-philosophy-btn').click()");
            assert.ok(allOpen(await page.evaluate(STATE)), `${label}: What is OpenVibe? (#home-cta-banner) opens everything`);
            assert.ok(!(await visit(page)).blocks.every((b) => b.open), `${label}: folded again`);
            await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
            await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
            assert.ok(allOpen(await page.evaluate(STATE)), `${label}: Tab opens everything`);
            const anchored = await visit(page, home + '#home-network');
            assert.ok(!anchored.fold && anchored.blocks.every((b) => b.shown || b.h === 0), `${label}: a visit opened on an anchor is not folded`);

            // Printed, everything shows.
            const printed = await visit(page);
            assert.ok(printed.blocks.some((b) => !b.open), `${label}: folded before printing`);
            await page.send('Emulation.setEmulatedMedia', { media: 'print' });
            assert.ok((await page.evaluate(STATE)).blocks.every((b) => b.shown || b.h === 0), `${label}: printed, every block shows`);
            await page.send('Emulation.setEmulatedMedia', { media: '' });

            // Still for 10 s after load: everything opens, in order, one at a time.
            if (width === 390) {
                await visit(page);
                const before = await page.evaluate('window.foldOrder.length');
                await h.eventually(async () => assert.ok(allOpen(await page.evaluate(STATE)), `${label}: still for 10 s, everything opens`), { timeout: SOON });
                const order = (await page.evaluate('window.foldOrder')).slice(before), names = (await page.evaluate(STATE)).blocks.map((b) => b.name);
                assert.ok(order.length >= 2, `${label}: the idle moments opened what was folded: ${order}`);
                assert.deepEqual(order, [...order].sort((a, b) => names.indexOf(a) - names.indexOf(b)), `${label}: in the page's order`);
            }
            await ctx.dispose();
        }

        if (withoutScripts) {
            // Without scripts, and when home-fold.js never comes, nothing is folded.
            const ctx = await browser.newContext();
            const page = await h.openPage(browser, ctx, { width: 390, height: 844 });
            page.reads = trackReads(page);
            await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/js/home-fold.js*' }] });
            page.on('Fetch.requestPaused', ({ requestId }) => { page.send('Fetch.failRequest', { requestId, errorReason: 'ConnectionRefused' }).catch(() => {}); });
            const lost = await (async () => { await gotoReady(page, home, { timeout: SOON }); await readsBack(page, page.reads); return page.evaluate(STATE); })();
            assert.ok(!lost.fold && lost.blocks.every((b) => b.shown || b.h === 0), '390 px: without home-fold.js every block shows');
            await page.send('Fetch.disable');
            await page.send('Emulation.setScriptExecutionDisabled', { value: true });
            // The page without scripts, read once it has loaded (nothing of it runs that could change it after).
            await gotoReady(page, home, { timeout: SOON });
            await h.eventually(async () => assert.equal((await page.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true })).result.value, 'complete'), { timeout: SOON });
            const none = await page.send('Runtime.evaluate', { expression: STATE, returnByValue: true });
            const plain = none.result.value;
            assert.ok(!plain.fold && plain.blocks.length === 8 && plain.blocks.every((b) => b.shown || b.h === 0), '390 px: without scripts every block shows: ' + JSON.stringify(plain.blocks));
            await ctx.dispose();
        }
    } finally {
        await browser?.close();
        tmp.cleanup();
    }
}

module.exports = { quiet, settled, skipped, walkHome };
