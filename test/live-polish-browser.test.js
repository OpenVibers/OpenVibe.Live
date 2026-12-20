'use strict';
/**
 * M2-1220-B follow-up (after Live#1636): the measured browser checks behind the static
 * live-polish-standalone assertions, in real Chrome at 390 and 1280 px, so CI catches a
 * regression the CSS text alone would miss (a winning override, a layout-viewport expansion):
 *  - /banned at 390: no sideways overflow after the slam-in stamp settles (its first-frame
 *    scale once expanded the layout viewport to 669px), and the small labels measure >= 12px;
 *  - legal pages (dmca/tos/privacy) at both widths: the topbar brand and every footer link
 *    measure >= 44px tall.
 * The pages are served from disk by a local static server (shared assets from node_modules);
 * no database, network or running site is involved.
 *
 *   node test/live-polish-browser.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('live-polish-browser: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const PAGES = {
    '/banned': 'public/banned.html',
    '/dmca': 'public/dmca.html',
    '/tos': 'public/tos.html',
    '/privacy': 'public/privacy.html',
};
const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (PAGES[u]) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return fs.createReadStream(path.join(root, PAGES[u])).pipe(res);
    }
    if (u.startsWith('/shared/')) {
        const file = path.join(root, 'node_modules/openvibe-shared', u.slice('/shared/'.length));
        if (fs.existsSync(file) && fs.statSync(file).isFile()) {
            res.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'no-store' });
            return fs.createReadStream(file).pipe(res);
        }
    }
    if (u === '/favicon.ico') { res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-polish-')) });
    try {
        // /banned at phone width: let the slam finish, then measure the settled layout.
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
            await p.goto(`${base}/banned`, { maxMs: 8000 });
            await sleep(1200);
            const m = await p.evaluate(`(() => {
                const fsOf = (sel) => { const el = document.querySelector(sel); return el ? parseFloat(getComputedStyle(el).fontSize) : 0; };
                return {
                    scrollWidth: document.documentElement.scrollWidth,
                    innerWidth: window.innerWidth,
                    msgSmall: fsOf('.msg small'),
                    reasonSmall: fsOf('.reason small'),
                };
            })()`);
            assert.ok(m.scrollWidth <= 390, `banned @390: no sideways overflow (scrollWidth ${m.scrollWidth}, innerWidth ${m.innerWidth})`);
            assert.ok(m.msgSmall >= 12, `banned @390: message labels >= 12px (got ${m.msgSmall})`);
            assert.ok(m.reasonSmall >= 12, `banned @390: reason label >= 12px (got ${m.reasonSmall})`);
            await p.close();
        }
        // Legal pages: brand and footer links are real 44px targets at both widths.
        for (const width of [390, 1280]) {
            for (const page of ['dmca', 'tos', 'privacy']) {
                const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
                await p.goto(`${base}/${page}`, { maxMs: 8000 });
                await sleep(300);
                const m = await p.evaluate(`(() => {
                    const brand = document.querySelector('.topbar-brand');
                    const links = [...document.querySelectorAll('.page-footer a')]
                        .filter((a) => a.getClientRects().length)
                        .map((a) => Math.round(a.getBoundingClientRect().height));
                    return { brand: brand ? Math.round(brand.getBoundingClientRect().height) : 0, links };
                })()`);
                assert.ok(m.brand >= 44, `${page} @${width}: topbar brand is a 44px target (got ${m.brand})`);
                assert.ok(m.links.length > 0, `${page} @${width}: footer links present`);
                assert.ok(m.links.every((x) => x >= 44), `${page} @${width}: footer links are 44px targets (got ${m.links.join(',')})`);
                await p.close();
            }
        }
        console.log('live-polish-browser: banned fits 390 with >=12px labels; legal brand/footer >=44px at 390 + 1280');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
