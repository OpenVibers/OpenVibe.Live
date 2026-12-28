'use strict';
// The footer the server prints (server/web/site-footer.js) is the one the script takes over, in real Chrome on the real
// server, at 390 and 1280 px, on the home, a channel and the videos page:
//   - with scripts off the footer is there and dressed (footer.css), every site of the directory linked;
//   - OpenVibeFooter.init() draws over it without moving anything: the footer keeps its place and, at 1280, every link
//     its box; on a phone the network's groups then fold (openvibe-shared's foldOnPhones), and what stands above the
//     first fold stays where it was;
//   - no layout shift comes from the footer, and the page does not scroll sideways;
//   - warm-frame-takeover: the same with the network's Frame cached in the browser, ranked so that Chat comes before
//     Community (the review of #2032: they traded places when the script drew); its ranking shows from the next page on.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');
const { afterPaint, gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('footer-ssr-chrome: skipped (no Chrome)'); process.exit(0); }

const SITES = JSON.parse(fs.readFileSync(path.join(require('openvibe-shared/files').dir, 'crawl-sites.json'), 'utf8')).sites;
const SEED = `(async () => {
    const db = require('./server/db/database');
    await db.initDb();
    await db.createUser({ username: 'goosely', display_name: 'Goosely', stream_key: 'goosely'.padEnd(32, '0') });
    const u = await db.get('SELECT id FROM users WHERE username = ?', ['goosely']);
    await db.ensureChannel(u.id);
})()`;

// A Frame this browser has cached (openvibe-shared's ov_frame_v2, the shape Network's /api/frame answers): the directory
// ranked by use, here Chat before Community, the other way round from the order the server prints.
const RANKED = (() => {
    const nav = SITES.map((s) => ({ id: s.id, name: s.name, url: s.url, icon: s.id, tagline: '', group: s.group }));
    const a = nav.findIndex((s) => s.id === 'chat'), b = nav.findIndex((s) => s.id === 'community');
    [nav[a], nav[b]] = [nav[b], nav[a]];
    return { nav, groups: [], soon: [], footer: { blurb: '', discover: [], popular: [], legal: null }, cards: [], next: null, discover_ids: [], menu: null };
})();
const warmFrame = (data) => `try { localStorage.setItem('ov_frame_v2', JSON.stringify({ at: Date.now(), host: location.hostname, data: ${JSON.stringify(data)} })); } catch (e) { /* */ }`;
const siteOrder = `JSON.stringify([...document.querySelectorAll('#ov-footer [data-ovf-site]')].map((a) => a.getAttribute('data-ovf-site')))`;

// Before any page script: hold the shared footer's init and read the footer just before and just after it draws.
function watchFooter() {
    window.__ovfShifts = 0;
    try {
        new PerformanceObserver((list) => {
            for (const e of list.getEntries()) for (const s of e.sources || []) {
                const el = s.node && (s.node.nodeType === 1 ? s.node : s.node.parentElement);
                if (el && el.closest && el.closest('#ov-footer')) window.__ovfShifts += e.value;
            }
        }).observe({ type: 'layout-shift', buffered: true });
    } catch (e) { /* */ }
    const read = () => {
        const f = document.getElementById('ov-footer');
        if (!f) return null;
        const top = f.getBoundingClientRect().top;
        const firstFold = f.querySelector('details.ovf-fold');
        const links = [...f.querySelectorAll('a[href]')].map((a) => {
            const r = a.getBoundingClientRect();
            const beforeFold = !firstFold || !!(firstFold.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_PRECEDING);
            // "Report a problem" names the page it is on once a script runs (and again on click): the same link.
            const href = a.hasAttribute('data-ov-report') ? a.getAttribute('href').split('?')[0] : a.getAttribute('href');
            return { href, beforeFold, box: [r.left, r.top - top, r.width, r.height].map((n) => Math.round(n)) };
        });
        return { top: Math.round(top + scrollY), links };
    };
    let api;
    Object.defineProperty(window, 'OpenVibeFooter', {
        configurable: true,
        get() { return api; },
        set(v) {
            api = v;
            if (!v || typeof v.init !== 'function' || v.__ovfWatched) return;
            const init = v.init;
            v.__ovfWatched = true;
            v.init = function (...args) {
                const before = read();
                const out = init.apply(this, args);
                window.__ovfTakeover = { before, after: read() };
                return out;
            };
        },
    });
}

(async () => {
    const tmp = crawl.tempEnv('footer-ssr');
    let browser;
    try {
        await crawl.seed(tmp, SEED);
        browser = await h.launch({ args: localChromeArgs });
        const srv = await crawl.boot(tmp);
        const norm = (u) => String(u).replace(/\/+$/, '');

        // Scripts off: the footer is the server's, dressed, with every site.
        {
            const ctx = await browser.newContext();
            const page = await h.openPage(browser, ctx, { width: 1280, height: 800, js: false });
            await page.goto(srv.base + '/', { maxMs: 15000 });
            const got = JSON.parse(await page.evaluate(`JSON.stringify((() => {
                const f = document.getElementById('ov-footer');
                const inner = f && f.querySelector('.ovf-inner');
                return { hrefs: f ? [...f.querySelectorAll('a[href]')].map((a) => a.href) : [], height: f ? f.getBoundingClientRect().height : 0,
                    dressed: !!inner && getComputedStyle(inner).maxWidth !== 'none' };
            })())`));
            for (const s of SITES) assert.ok(got.hrefs.some((x) => norm(x) === norm(s.url)), `no script: ${s.id} linked`);
            assert.ok(got.height > 200, 'no script: the footer takes its room: ' + got.height);
            assert.ok(got.dressed, 'no script: footer.css applies');
            await page.close();
            await ctx.dispose();
        }

        for (const [width, height] of [[390, 844], [1280, 800]]) {
            for (const [route, warm] of [['/', false], ['/@goosely', false], ['/vods', false], ['/', true], ['/@goosely', true]]) {
                const label = `${width}px ${route}${warm ? ' warm-frame-takeover' : ''}`;
                console.log('footer-ssr-chrome:', label);
                const ctx = await browser.newContext();
                const page = await h.openPage(browser, ctx, { width, height });
                if (warm) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: warmFrame(RANKED) });
                await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${watchFooter.toString()})()` });
                // The videos page writes its filter into the address once it runs (/vods → /content?…): no fixed final URL.
                if (route === '/vods') await page.goto(srv.base + route, { maxMs: 30000 }); else await gotoReady(page, srv.base + route, { timeout: 30000 });
                await h.eventually(async () => assert.ok(await page.evaluate('!!window.__ovfTakeover'), label + ': the script took the footer over'), { timeout: 20000 });
                await afterPaint(page);
                const t = JSON.parse(await page.evaluate('JSON.stringify(window.__ovfTakeover)'));
                assert.ok(t.before && t.before.links.length > SITES.length, `${label}: the footer was there before its script (${t.before && t.before.links.length} links)`);
                assert.deepStrictEqual(t.after.links.map((l) => l.href), t.before.links.map((l) => l.href), `${label}: the same links`);
                assert.strictEqual(t.after.top, t.before.top, `${label}: the footer stays where it was`);
                const kept = (s) => s.links.filter((l) => width > 560 || l.beforeFold).map((l) => [l.href, l.box]);
                assert.deepStrictEqual(kept(t.after), kept(t.before), `${label}: no link moves when the script draws`);
                const end = JSON.parse(await page.evaluate('JSON.stringify({ shifts: window.__ovfShifts, sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })'));
                assert.strictEqual(end.shifts, 0, `${label}: no layout shift from the footer`);
                assert.ok(end.sw <= end.cw, `${label}: no sideways scroll (${end.sw} > ${end.cw})`);
                if (warm) {
                    const drawn = JSON.parse(await page.evaluate(siteOrder));
                    assert.ok(drawn.indexOf('community') < drawn.indexOf('chat'), `${label}: the first draw keeps the server's order`);
                    // The next page: the Frame's ranking, now that the page above is new.
                    await page.evaluate(`navigate(${JSON.stringify(route === '/' ? '/vods' : '/')})`);
                    await h.eventually(async () => {
                        const ranked = JSON.parse(await page.evaluate(siteOrder));
                        assert.ok(ranked.indexOf('chat') >= 0 && ranked.indexOf('chat') < ranked.indexOf('community'), `${label}: the Frame ranks the sites on the next page`);
                    }, { timeout: 10000 });
                }
                await page.close();
                await ctx.dispose();
            }
        }
        console.log('footer-ssr-chrome: the server\'s footer is the one the script draws, at 390 and 1280, with a Frame cached too');
    } finally {
        if (browser) await browser.close().catch(() => {});
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
