'use strict';
// Render the actual banned page at 390 and 1280 px in Chrome. Install the
// per-frame sampler before page scripts or paint and leave it on through settle;
// a one-frame stamp can overflow even when a timer or settled layout looks fine.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const { gotoReady, localChromeArgs } = require('./helpers/chrome-ready');
const { recordBannedWidths, assertBannedWidths } = require('./helpers/live-polish-probes');

const server = http.createServer((req, res) => {
    if (req.url !== '/banned') {
        res.writeHead(404); return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    fs.createReadStream(path.join(__dirname, '../public/banned.html')).pipe(res);
});

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
        console.log('live-polish-browser: skipped (no Chrome)');
        return;
    }
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    let browser;
    try {
        browser = await h.launch({ args: localChromeArgs });
        for (const width of [390, 1280]) {
            const at = `banned @${width}`;
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 900 });
            try {
                await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${recordBannedWidths})(2600)` });
                await gotoReady(p, `http://127.0.0.1:${server.address().port}/banned`);
                let result;
                await h.eventually(async () => {
                    result = await p.evaluate('window.__ovBannedWidths');
                    assert.ok(result?.done, `${at}: render-frame sampler completed`);
                }, { timeout: 8000 });
                assertBannedWidths(at, width, result);

                const labels = await p.evaluate(`[...document.querySelectorAll('.msg small, .reason small')]
                    .map((el) => ({ text: el.textContent.trim(), size: parseFloat(getComputedStyle(el).fontSize) }))`);
                assert.ok(labels.length >= 6, `${at}: every story/reason label present (got ${labels.length})`);
                for (const { text, size } of labels) {
                    assert.ok(size >= 12, `${at}: label "${text}" >=12px (got ${size}px)`);
                }
            } finally {
                await p.close();
                await context.dispose();
            }
        }
        console.log('live-polish-browser: banned viewport and overflow from navigation to settle, labels >=12px at 390 + 1280');
    } finally {
        if (browser) await browser.close();
        server.close();
    }
})().catch((error) => { console.error(error); process.exitCode = 1; });
