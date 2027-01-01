'use strict';
// Run Live's real homepage loader and fragment with the installed Shared renderer, CSS, navbar and marks.
// Only the public response bytes and the thumbnail image are fixture data. Nothing uses a live service.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createHash } = require('node:crypto');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { localChromeArgs, captureTimer } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('home-feed-glimpse-chrome: skipped (no Chrome)');
    process.exit(0);
}

const root = path.join(__dirname, '../public');
const read = (file) => fs.readFileSync(path.join(root, file));
const registry = JSON.parse(read('features.json'));
const feedScript = '/shared/ov-home.js';
const feedHash = createHash('sha256').update(fs.readFileSync(shared.path('ov-home.js'))).digest('hex').slice(0, 12);
const section = String(read('fragments/home.html')).match(/<section class="home-feed-glimpse" id="home-feed-glimpse"[\s\S]*?<\/section>/)?.[0];
assert.ok(section?.includes('On OpenVibe now'), 'real Live home section');
const now = Date.now();
function item(site, id, age, title, extra = {}) {
    return { id: 'f:' + site + ':post:' + id, site, kind: 'post', site_name: 'OpenVibe.' + site,
        title, text: title + ' body', url: 'https://openvibe.' + site + '/p/' + id,
        at: new Date(now - age * 60000).toISOString(), ...extra };
}
const primary = item('live', 'a', 10, 'A Live post', {
    actor: { name: 'Alex Example', handle: 'alex-example', level: 23 },
    media: { thumb: 'https://openvibe.media/fixture-feed.png' },
    counts: { views: 41, likes: 7, comments: 3 },
});
const pages = {
    '': { items: [
        item('chat', 'b', 20, 'Chat update'),
        primary,
        item('wiki', 'c', 30, 'Wiki page'),
        item('news', 'd', 40, 'News story'),
        item('tools', 'blank', 1, 'Blank link', { url: '   ' }),
    ], next_cursor: 'p2' },
    p2: { items: [
        primary, // one repeated ID across pages must never create a second card
        item('blog', 'e', 60, 'Blog story'),
        item('report', 'f', 50, 'Report post'),
        item('community', 'g', 90, 'Community post'),
    ], next_cursor: 'p3' },
    // Only a 4-column screen reads this far: 6 cards end the 390 and 1280 glimpses on page two.
    p3: { items: [item('games', 'h', 120, 'Games post')] },
};
const expectedTitles = ['A Live post', 'Chat update', 'Wiki page', 'News story', 'Report post', 'Blog story', 'Community post', 'Games post'];
// Whole rows only (the owner, 12-20: "no empty space"): 1 column of 3, 3 columns of 6, and from 1500 px 4 columns of 8.
const slice = (width) => (width === 390 ? 3 : width >= 1500 ? 8 : 6);
const fixtureScript = [
    'var currentUser = null;',
    'window.__feedRequests = []; window.__open = []; window.__shared = []; window.__auth = []; window.__signin = 0; window.__held = null; window.__hold = location.pathname === "/held"; window.__heldNext = null; window.__holdNext = location.pathname === "/held-next";',
    'window.__routeHome = document.getElementById("page-home");',
    'Object.defineProperty(navigator, "share", {value: async (data) => window.__shared.push(data)});',
    'document.getElementById("openvibe-login-btn").onclick = () => { window.__signin++; };',
    'const networkPages = ' + JSON.stringify(pages) + ';',
    'window.signInFixture = () => { currentUser = { id: 77, username:"fixture" }; OpenVibeNavbar.setToken("fixture-only"); window.dispatchEvent(new CustomEvent("openvibe-auth-changed")); };',
    'const plainFetch = window.fetch.bind(window);',
    'window.fetch = (input, init) => {',
    '  const u = new URL(input, location.href);',
    '  if (u.origin === location.origin) return plainFetch(input, init);',
    '  if (u.hostname !== "openvibe.network" || !u.pathname.startsWith("/api/frame/")) return Promise.reject(new Error("No external fixture transport"));',
    '  if (init?.headers?.Authorization) window.__auth.push([u.pathname, init.headers.Authorization]);',
    '  if (u.pathname === "/api/frame/comments/threads/cth_test/section-reactions") return Promise.resolve(Response.json({}));',
    '  if (u.pathname === "/api/frame/comments/resolve") return Promise.resolve(Response.json({ thread: { id: "cth_test" } }));',
    '  if (u.pathname === "/api/frame/comments/threads/cth_test") return Promise.resolve(Response.json({ thread: { comment_count: 3 }, comments: [{id:"comment_1", username:"guest", message:"A real fixture reply"}] }));',
    '  if (u.pathname === "/api/frame/feed/examples") return Promise.resolve(Response.json({ examples: [] }));',
    '  if (u.pathname === "/api/frame/feed/sites") return Promise.resolve(Response.json({ sites: {} }));',
    '  if (u.pathname !== "/api/frame/feed") return Promise.reject(new Error("Unexpected feed request " + u.pathname));',
    '  const key = u.searchParams.get("cursor") || ""; window.__feedRequests.push(key);',
    '  if (window.__hold && !key) return new Promise((resolve) => { window.__held = resolve; });',
    '  if (window.__holdNext && key === "p2") return new Promise((resolve) => { window.__heldNext = resolve; });',
    '  return Promise.resolve(Response.json(networkPages[key]));',
    '};',
    'window.endHold = () => { window.__hold = false; window.__held?.(Response.json({ items: [',
    '  {...networkPages[""].items[1], id:"f:live:post:outdated", title:"Detached stale result"}], next_cursor:null })); };',
    'window.endHoldNext = () => window.__heldNext?.(Response.json(networkPages.p2));',
    'window.OpenVibeNavbar.openSearch = (...args) => window.__open.push(args);',
    'window.leaveHome = () => { ov.nextRoute(); window.__routeHome.classList.remove("active"); };',
    'window.enterHome = () => { window.__routeHome.classList.add("active"); loadHomeFeedGlimpse(); };',
    'window.enterHome();',
].join('\n');
const head = [
    '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    '<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/shared/navbar.css">',
    '<link rel="stylesheet" href="/css/features/home.css"><meta name="ov-css-anchor">',
    '<script type="application/json" id="ov-assets">' + JSON.stringify({ v: { [feedScript]: feedHash }, features: registry.features, routes: [] }) + '</script>',
    '<script src="/shared/web-runtime.js"></script><script src="/js/ov-loader.js"></script>',
    '<script src="/shared/navbar.js"></script><script src="/shared/ov-mark.js"></script><script src="/js/app-home.js"></script>',
];
const markup = '<!doctype html><html data-theme-mode="dark"><head>' + head.join('') + '</head><body>' +
    '<main id="page-home" class="page active"><div class="container"><div style="height:2100px"></div>' +
    section + '</div></main><button id="openvibe-login-btn" hidden>Sign in</button><script src="/fixture.js"></script></body></html>';
const localAssets = new Set(['/css/style.css', '/css/features/home.css', '/js/ov-loader.js', '/js/app-home.js', '/js/home-feed-layout.js']);
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://test');
    const p = url.pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://openvibe.media data:; frame-src 'none'");
    if (p === '/' || p === '/held' || p === '/held-next') { res.setHeader('content-type', 'text/html'); return res.end(markup); }
    if (p === '/fixture.js') { res.setHeader('content-type', 'text/javascript'); return res.end(fixtureScript); }
    const s = p.startsWith('/shared/') && p.split('/').length === 3 ? path.basename(p) : null;
    if (localAssets.has(p) || (s && shared.isBrowserFile(s))) {
        res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : p.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
        return res.end(s ? fs.readFileSync(shared.path(s)) : read(p.slice(1)));
    }
    res.statusCode = 404; res.end();
});
const pixels = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC';
const count = (n) => 'document.querySelectorAll("#home-feed-glimpse-list .ovfd-list > article").length === ' + n;
async function scrollToGlimpse(page) {
    // Returning to Home restores its layout after a hidden route collapsed the scroll range.
    // Scroll the fixture into the viewport and wait for Chromium to report the intersection.
    await page.evaluate(`new Promise(resolve => {
        const section = document.getElementById('home-feed-glimpse');
        const observer = new IntersectionObserver(entries => {
            if (!entries.some(entry => entry.isIntersecting)) return;
            observer.disconnect();
            resolve();
        });
        observer.observe(section);
        section.scrollIntoView({ block: 'start', behavior: 'instant' });
    })`, 20000);
}
async function wait(page, js) {
    try {
        return await h.eventually(async () => {
            assert.ok(await page.evaluate(js), js);
        }, { timeout: 20000, every: 35 });   // 12-20: 5.5 s ran out on loaded CI runners; the counts stay exact
    } catch (error) {
        const state = await page.evaluate(`(() => {
            const box = document.getElementById('home-feed-glimpse-list');
            return { cards: box?.querySelectorAll('.ovfd-list > article').length, more: !!box?.querySelector('.ovfd-glimpse-more'),
                shared: !!window.OpenVibeHome?.glimpse, styles: !!document.getElementById('ovh-styles')?.sheet,
                hidden: document.getElementById('home-feed-glimpse')?.hidden, requests: window.__feedRequests,
                images: Array.from(box?.querySelectorAll('img') || [], img => [img.src, img.naturalWidth]),
                titles: box?.textContent.trim().slice(0, 300) };
        })()`).catch(() => null);
        // 12-20: the state went into error.message after the stack had been captured, and Node prints the stack, so the CI
        // log of the :116 flake (#1646, #1652, #1661) never showed it: a new error carries it into the printed line
        const shown = new Error(error.message + ' (browser state: ' + JSON.stringify(state) + '; errors: ' + JSON.stringify(page.state.errors) + ')');
        shown.cause = error;
        throw shown;
    }
}
async function imageFixture(page) {
    page.on('Fetch.requestPaused', ({ requestId }) => {
        page.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/png' }], body: pixels }).catch(() => {});
    });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://openvibe.media/fixture-feed.png', resourceType: 'Image' }] });
}
async function checkCard(page, width) {
    const info = await page.evaluate('(' + (() => {
        const root = document.getElementById('home-feed-glimpse-list');
        const list = root.querySelector('.ovfd-list');
        const posts = [...list.querySelectorAll(':scope > article')];
        const first = posts[0];
        const brand = first.querySelector('.ov-site-chip.is-badge');
        // Shared 4.504: a card's chip shows the site's short name beside its mark, at every width, and the whole name
        // (OpenVibe.Live) is its tooltip (Ask 44, ov-home.js brandOf).
        const label0 = brand.querySelector('.ovsc-name');
        const picture = first.querySelector('.ovfd-media img');
        const actions = first.querySelector('.ovfd-acts');
        const button = root.querySelector('.ovfd-glimpse-more');
        const box = list.getBoundingClientRect();
        const labelRange = document.createRange(); labelRange.selectNodeContents(label0);
        const label = labelRange.getBoundingClientRect();
        const header = first.querySelector('.ovfd-head').getBoundingClientRect();
        return {
            // Shared 4.473 moves a site-owned card's headline into its header, while person posts keep a body title.
            titles: posts.map(x => (x.querySelector('.ovfd-title') || x.querySelector('.ovfd-who > b')).textContent),
            rendered: posts.length,
            templated: !!first.querySelector('a.ovfd-card') && !root.querySelector('.home-fg-card'),
            sharedMounted: !!window.OpenVibeHome?.glimpse,
            columns: getComputedStyle(list).gridTemplateColumns.split(' ').length,
            visualBrand: label0.textContent, names: brand.querySelectorAll('.ovsc-name').length, brandTip: brand.title,
            longFits: label.width > 0 && label.right <= header.right + 1,
            actualMark: brand.querySelector('.ov-mark')?.dataset.variant,
            author: first.querySelector('.ovfd-name').textContent, level: first.querySelector('.ovfd-lvl').textContent,
            photo: picture.complete && picture.naturalWidth > 0,
            actions: [...actions.children].map(x => x.getAttribute('aria-label')),
            cta: button.textContent.trim(), ctaHeight: button.getBoundingClientRect().height,
            ctaBelow: button.getBoundingClientRect().top >= box.bottom - 1,
            clipped: list.scrollWidth > list.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth + 1,
        };
    }).toString() + ')()');
    // Settled state: exactly the slice for this width, titles in feed order.
    assert.equal(info.rendered, slice(width), width + 'px: settled glimpse renders exactly its slice');
    assert.deepEqual(info.titles, expectedTitles.slice(0, slice(width)));
    assert.ok(info.templated && info.sharedMounted && info.photo, 'the actual Shared card and loaded picture');
    // 12-20 (the owner: "make use of the full width available, no empty space"): three columns from 1100 px
    assert.equal(info.columns, width === 390 ? 1 : width >= 1500 ? 4 : 3);
    assert.equal(info.rendered % info.columns, 0, width + 'px: every row of the glimpse is full');
    assert.equal(info.actualMark, 'live', 'actual Shared OpenVibe.Live mark variant');
    assert.deepEqual([info.visualBrand, info.names, info.brandTip, info.longFits], ['Live', 1, 'OpenVibe.Live', true],
        width + 'px: one name beside the mark, the short one, inside the header; the whole name as its tooltip');
    assert.deepEqual([info.author, info.level], ['Alex Example', 'Lv 23']);
    assert.deepEqual(info.actions, ['41 views', '3 comments', 'Like, 7 likes', 'Share']);
    assert.ok(!info.clipped && info.ctaHeight >= 44 && info.ctaBelow, 'layout and touch target');
    assert.equal(info.cta, 'Open the feed');
}

(async () => {
    await new Promise(ok => server.listen(0, '127.0.0.1', ok));
    const base = 'http://127.0.0.1:' + server.address().port;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-home-shared-feed-'));
    let browser;
    try {
        browser = await h.launch({ tmpDir: tmp, args: [...localChromeArgs, '--disable-dev-shm-usage'] });
        for (const width of [390, 1280, 1600]) {
            const page = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
            await imageFixture(page);
            await page.goto(base + '/', { maxMs: 5500 });
            assert.deepEqual(await page.evaluate('[window.__feedRequests.length, !!window.OpenVibeHome]'), [0, false], 'below the first screen plus 800px, no requests or bundle');
            await scrollToGlimpse(page);
            const n = slice(width);
            await wait(page, count(n) + ' && !!document.getElementById("ovh-styles")?.sheet && !!document.querySelector(".ovfd-glimpse-more") && document.querySelector(".ovfd-media img")?.naturalWidth > 0');
            await checkCard(page, width);
            for (const { id, variables } of BUILTIN_THEMES.filter(theme => theme.id === 'paper' || theme.id === 'vibe')) {
                const result = await page.evaluate(`(() => {
                    for (const [name, value] of Object.entries(${JSON.stringify(variables)})) {
                        document.documentElement.style.setProperty(name, value);
                    }
                    const list = document.querySelector('#home-feed-glimpse-list .ovfd-list');
                    const card = list.querySelector('.ovfd-post');
                    card.style.maxWidth = '238px';
                    const chip = card.querySelector('.ov-site-chip.is-badge');
                    const long = chip.querySelector('.ovsc-name');
                    const range = document.createRange();
                    range.selectNodeContents(long);
                    const label = range.getBoundingClientRect();
                    const header = card.querySelector('.ovfd-head').getBoundingClientRect();
                    const targets = [...card.querySelectorAll('.ovfd-acts button')];
                    const info = { name: getComputedStyle(long).display === 'none' ? '' : long.textContent, tip: chip.title,
                        readable: label.width > 0 && label.right <= header.right + 1,
                        mark: chip.querySelector('.ov-mark').dataset.variant,
                        minTarget: Math.min(...targets.map(button => button.offsetHeight)) };
                    card.style.maxWidth = '';
                    return info;
                })()`);
                assert.deepEqual([result.name, result.tip, result.readable, result.mark], ['Live', 'OpenVibe.Live', true, 'live'],
                    width + 'px ' + id + ': narrow cards keep the full site name and mark');
                assert.ok(result.minTarget >= 44, width + 'px ' + id + ': Feed actions are at least 44px high');
            }
            assert.deepEqual(page.state.urls.filter(url => url.startsWith(base + feedScript)), [base + feedScript + '?v=' + feedHash], 'one hashed Shared script load');
            console.log('home-feed-glimpse-chrome: ' + width + 'px canonical cards and layout');
            assert.deepEqual(await page.evaluate('window.__feedRequests'), width === 390 ? [''] : width >= 1500 ? ['', 'p2', 'p3'] : ['', 'p2']);
            await page.evaluate("document.querySelector('.ovfd-glimpse-more').click()");
            assert.deepEqual(await page.evaluate('window.__open'), [['', 'feed']]);
            await page.evaluate("document.querySelector('.ovfd-like').click(); document.querySelector('[aria-label=Share]').click(); document.querySelector('.ovfd-reply').click();");
            await wait(page, 'document.querySelector(".ovfd-sheet-list")?.textContent.includes("A real fixture reply")');
            assert.deepEqual(await page.evaluate('[window.__signin, window.__shared]'), [1, [{ title: 'A Live post', url: 'https://openvibe.live/p/a' }]]);
            const before = await page.evaluate('window.__feedRequests.length');
            await page.evaluate('loadHomeFeedGlimpse(); leaveHome();');
            assert.equal(await page.evaluate('document.getElementById("home-feed-glimpse-list").children.length'), 0, 'navigate away releases the active mount');
            await wait(page, '!document.querySelector(".ovfd-sheet-wrap")');
            await page.evaluate('enterHome();');
            await scrollToGlimpse(page);
            await wait(page, count(n));
            assert.equal(await page.evaluate('window.__feedRequests.length'), before, 'same-width revisit reuses its one fresh Shared instance');
            if (width === 390) {
                await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
                await wait(page, count(6));
                assert.deepEqual(await page.evaluate('window.__feedRequests'), ['', '', 'p2']);
                await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: false });
                await wait(page, count(3));
                assert.deepEqual(await page.evaluate('window.__feedRequests'), ['', '', 'p2'], 'a resize back uses the original viewport cache');
                await page.evaluate('signInFixture()');
                await wait(page, count(3) + ' && window.__auth.length === 2');
                await page.evaluate("document.querySelector('.ovfd-like').click();");
                await wait(page, 'window.__auth.length === 4 && document.querySelector(".ovfd-like").getAttribute("aria-pressed") === "true"');
                assert.deepEqual(await page.evaluate('window.__auth'), [
                    ['/api/frame/feed/examples', 'Bearer fixture-only'], ['/api/frame/feed', 'Bearer fixture-only'],
                    ['/api/frame/comments/resolve', 'Bearer fixture-only'],
                    ['/api/frame/comments/threads/cth_test/section-reactions', 'Bearer fixture-only'],
                ], 'signed-in Shared action reads the real navbar token getter');
                assert.equal(await page.evaluate('document.querySelector(".ovfd-like").getAttribute("aria-label")'), 'Liked, 8 likes');
            }
            await page.close();
        }
        const held = await h.openPage(browser, await browser.newContext(), { width: 390, height: 900 });
        await imageFixture(held);
        await captureTimer(held, { kind: 'timeout', contains: 'finish(false)', period: 8000 });
        await held.goto(base + '/held', { maxMs: 5500 });
        await scrollToGlimpse(held);
        await wait(held, '!!window.__held');
        assert.equal(await held.evaluate('advanceFixtureTimer()'), true);
        await wait(held, 'document.getElementById("home-feed-glimpse").hidden');
        await held.evaluate('leaveHome(); endHold(); enterHome();');
        await scrollToGlimpse(held);
        await wait(held, count(3));
        assert.equal(await held.evaluate('document.getElementById("home-feed-glimpse-list").textContent.includes("Detached stale result")'), false);
        assert.deepEqual(await held.evaluate('window.__feedRequests'), ['', ''], 'retry after a real failure, not for ordinary revisits');
        await held.close();
        // The second page does not answer in 8 seconds: the first page's cards stay, with Open the feed,
        // and the second page answering after that changes nothing on the page.
        for (const theme of ['dark', 'light']) {
            const next = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
            await imageFixture(next);
            await captureTimer(next, { kind: 'timeout', contains: 'finish(false)', period: 8000 });
            await next.goto(base + '/held-next', { maxMs: 5500 });
            await next.evaluate(`document.documentElement.dataset.themeMode = ${JSON.stringify(theme)}`);
            await scrollToGlimpse(next);
            await wait(next, '!!window.__heldNext');
            assert.equal(await next.evaluate(count(0)), true, 'nothing is shown while the first glimpse is still filling');
            assert.equal(await next.evaluate('advanceFixtureTimer()'), true);
            await wait(next, count(3) + ' && !!document.querySelector("#home-feed-glimpse-list .ovfd-glimpse-more")');
            const shown = () => next.evaluate(`(() => {
                const section = document.getElementById('home-feed-glimpse'), box = document.getElementById('home-feed-glimpse-list');
                const buttons = [...box.querySelectorAll('.ovfd-glimpse-more')];
                return { hidden: section.hidden, ready: box.classList.contains('is-ready'),
                    titles: [...box.querySelectorAll('.ovfd-list > article')].map(x => (x.querySelector('.ovfd-title') || x.querySelector('.ovfd-who > b')).textContent),
                    skeletons: box.querySelectorAll('.ovfd-skel').length, buttons: buttons.map(b => b.textContent.trim()),
                    target: Math.min(...buttons.map(b => b.getBoundingClientRect().height)),
                    sideways: document.documentElement.scrollWidth > innerWidth + 1 };
            })()`);
            const first = await shown();
            const { target, sideways, ...rest } = first;
            assert.deepEqual(rest, { hidden: false, ready: true, titles: expectedTitles.slice(0, 3), skeletons: 0, buttons: ['Open the feed'] },
                theme + ': a whole row of the cards that came stays, with Open the feed');
            assert.ok(target >= 44 && !sideways, theme + ': 44 px target, no sideways scroll');
            await next.evaluate('endHoldNext()');
            await next.evaluate('new Promise(resolve => setTimeout(resolve, 500))');
            assert.deepEqual(await next.evaluate('window.__feedRequests'), ['', 'p2']);
            assert.deepEqual(await shown(), first, theme + ': a second page that answers late adds no card and no second button');
            await next.evaluate("document.querySelector('.ovfd-glimpse-more').click(); document.querySelector('.ovfd-like').click();");
            assert.deepEqual(await next.evaluate('[window.__open, window.__signin]'), [[['', 'feed']], 1], theme + ': the kept cards keep their actions');
            await next.close();
        }
        console.log('home-feed-glimpse-chrome: 390/1280/1600 Shared marks, level, picture, actions; 3/6/8 in full rows, lazy/paged, fresh SPA reuse, resize, timeout and stale result suppression, a held second page keeps the first');
    } finally {
        try { await browser?.close(); } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    }
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => server.close());
