'use strict';
/**
 * M2-1220-B follow-up (after Live#1636): the measured browser checks behind the static
 * live-polish-standalone assertions, in real Chrome at 390 and 1280 px, so CI catches a
 * regression the CSS text alone would miss (a winning override, a layout-viewport expansion):
 *  - /banned at 390 and 1280: innerWidth/scrollWidth recorded from BEFORE navigation
 *    (a script-to-evaluate-on-new-document sampler) through settle — the stamp's slam-in
 *    must never expand the layout viewport or overflow sideways on any frame — and EVERY
 *    story and reason label measures >= 12px;
 *  - legal pages (dmca/tos/privacy) at both widths, dark only (the pages ship one dark
 *    scheme and ignore data-theme-mode; there is no light variant to check): the topbar brand and
 *    every expected footer link is present, visible and measures >= 44px (exact height,
 *    no rounding).
 * The pages are served from disk by a local static server (the two /shared/ scripts the
 * pages reference, allowlisted by name); no database, network or running site is involved.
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
// Only the scripts the legal pages actually reference may be served from /shared/.
const SHARED_OK = new Set(['ov-glyphs.js', 'ov-mark.js']);
const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (PAGES[u]) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return fs.createReadStream(path.join(root, PAGES[u])).pipe(res);
    }
    if (u.startsWith('/shared/') && SHARED_OK.has(u.slice('/shared/'.length))) {
        const file = path.join(root, 'node_modules/openvibe-shared', u.slice('/shared/'.length));
        if (fs.existsSync(file) && fs.statSync(file).isFile()) {
            res.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'no-store' });
            return fs.createReadStream(file).pipe(res);
        }
    }
    if (u === '/favicon.ico') { res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
});
const EXPECTED_LINKS = {
    dmca: ['OpenVibe.Live', 'Terms of Service', 'DMCA Policy', 'Open Source', 'Discord'],
    tos: ['OpenVibe.Live', 'Terms of Service', 'DMCA Policy', 'Open Source', 'Discord'],
    privacy: ['OpenVibe.Live', 'Terms of Service', 'Privacy Policy', 'DMCA Policy', 'Open Source', 'Discord'],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-polish-')) });
    try {
        // /banned: record the layout viewport from BEFORE navigation through settle, at
        // both widths. The stamp's slam-in once expanded the layout viewport to 669px on
        // its first frame (and the expansion persists); a sampler that starts after load
        // misses a first-frame-only growth, and a settled scrollWidth sample misses it
        // entirely under overflow:hidden — innerWidth gives it away at any sample.
        for (const width of [390, 1280]) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
            await p.send('Page.addScriptToEvaluateOnNewDocument', {
                source: 'window.__ovWidths = [];'
                    + 'const __rec = () => { try { window.__ovWidths.push([window.innerWidth, document.documentElement.scrollWidth]); } catch (e) {} };'
                    + '__rec();'
                    + 'for (let i = 1; i <= 96; i++) setTimeout(__rec, i * 25);'
                    + 'addEventListener("resize", __rec);',
            });
            await p.goto(`${base}/banned`, { maxMs: 8000 });
            await sleep(2600);
            const samples = await p.evaluate(`window.__ovWidths || []`);
            assert.ok(samples.length >= 40, `banned @${width}: viewport recorded from before navigation (${samples.length} samples)`);
            for (const [iw, sw] of samples) {
                assert.strictEqual(iw, width, `banned @${width}: layout viewport never leaves ${width} (saw innerWidth ${iw})`);
                assert.ok(sw <= width, `banned @${width}: no sideways overflow at any sample (scrollWidth ${sw})`);
            }
            const labels = await p.evaluate(`[...document.querySelectorAll('.msg small, .reason small')]
                .map((el) => ({ text: el.textContent.trim(), fs: parseFloat(getComputedStyle(el).fontSize) }))`);
            assert.ok(labels.length >= 6, `banned @${width}: every story/reason label present (got ${labels.length})`);
            for (const l of labels) {
                assert.ok(l.fs >= 12, `banned @${width}: label "${l.text}" >= 12px (got ${l.fs})`);
            }
            await p.close();
        }
        // Legal pages: brand and expected footer links are present, visible and exact-44px
        // targets at both widths in both themes (no rounding: 43.594px must fail).
        for (const width of [390, 1280]) {
            {
                for (const page of ['dmca', 'tos', 'privacy']) {
                    const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
                    await p.goto(`${base}/${page}`, { maxMs: 8000 });
                    await sleep(300);
                    const m = await p.evaluate(`(() => {
                        const vis = (el) => { const cs = getComputedStyle(el); return el.getClientRects().length > 0 && cs.display !== 'none' && cs.visibility !== 'hidden'; };
                        const brand = document.querySelector('.topbar-brand');
                        const links = [...document.querySelectorAll('.page-footer a')].map((a) => ({
                            text: a.textContent.replace(/\\s+/g, ' ').trim(),
                            h: a.getBoundingClientRect().height,
                            visible: vis(a),
                        }));
                        return { brandH: brand ? brand.getBoundingClientRect().height : 0, brandVisible: brand ? vis(brand) : false, links };
                    })()`);
                    const at = `${page} @${width} dark-only`;
                    assert.ok(m.brandVisible && m.brandH >= 44, `${at}: topbar brand visible and >=44px (got ${m.brandH})`);
                    for (const want of EXPECTED_LINKS[page]) {
                        const link = m.links.find((l) => l.text === want);
                        assert.ok(link, `${at}: footer link "${want}" present (got ${m.links.map((l) => l.text).join(' | ')})`);
                        assert.ok(link.visible, `${at}: footer link "${want}" is visible`);
                        assert.ok(link.h >= 44, `${at}: footer link "${want}" >=44px (got ${link.h})`);
                    }
                    for (const l of m.links) {
                        if (l.visible) assert.ok(l.h >= 44, `${at}: visible footer link "${l.text}" >=44px (got ${l.h})`);
                    }
                    await p.close();
                }
            }
        }
        console.log('live-polish-browser: banned viewport stable from first frame through settle at 390 + 1280 with all labels >=12px; legal brand/expected footer links visible >=44px (exact, dark-only) at 390 + 1280');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
