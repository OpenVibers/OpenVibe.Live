'use strict';
// Task CJ: the VOD delete dialog's two buttons keep their labels centred at 390 and 1280 px (within 1 px),
// and the red Delete button is the same height as Keep it. The base .btn centres its content so every
// btn-danger (icon + label or plain text) centres its label, even when flex stretches it on a phone.
//   node test/vod-delete-centers-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('vod-delete-centers-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const page = `<!doctype html><html data-theme="vibe"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/vod-delete.css">
<style>
:root{--danger:#e74c3c;--bg-card:#131c2e;--bg-secondary:#1b2740;--bg-tertiary:#243352;--border:#26344d;--border-light:#3a4d6c;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#8192ac;--accent:#3b82f6;--radius:10px}
html,body{margin:0;background:#0a0f1c;color:#e6edf7;font-family:Inter,system-ui,sans-serif}body{padding:20px}
</style></head><body><div id="out"></div>
<script>window.api = () => Promise.resolve({ title: 'yo', clips: { yours: 1, others: 0 }, moments: 1, pastes: 0 });</script>
<script src="/vod-delete.js"></script>
<script>window.VodDelete.ask(7, { title: 'yo' });</script></body></html>`;
const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    if (p === '/vod-delete.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/features/vod-delete.css'))); }
    if (p === '/vod-delete.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(path.join(root, 'public/js/vod-delete.js'))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-vod-center-')) });
    try {
        for (const width of [1280, 390]) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: width === 390 ? 844 : 800 });
            await p.goto(base, { maxMs: 6000 });
            const measure = `(() => [...document.querySelectorAll('dialog.vod-del .vod-del-actions .btn')].map((btn) => {
                const r = btn.getBoundingClientRect(), range = document.createRange();
                range.selectNodeContents(btn);
                const t = range.getBoundingClientRect();
                return { text: btn.textContent, cls: btn.className, height: r.height, dx: (t.left + t.right) / 2 - (r.left + r.right) / 2, dy: (t.top + t.bottom) / 2 - (r.top + r.bottom) / 2 };
            }))()`;
            let rows = [];
            for (let i = 0; i < 80; i++) {
                rows = await p.evaluate(measure);
                if (rows.length === 2 && rows.every((x) => x.height > 0)) break;
                await new Promise((r) => setTimeout(r, 50));
            }
            assert.strictEqual(rows.length, 2, `${width}: both dialog buttons are present`);
            assert.deepStrictEqual(rows.map((x) => x.text), ['Keep it', 'Delete']);
            for (const x of rows) {
                assert.ok(Math.abs(x.dx) <= 1, `${width}: ${x.text} label is horizontally centred (dx ${x.dx.toFixed(2)} px)`);
                assert.ok(Math.abs(x.dy) <= 1, `${width}: ${x.text} label is vertically centred (dy ${x.dy.toFixed(2)} px)`);
            }
            assert.ok(Math.abs(rows[0].height - rows[1].height) <= 0.5, `${width}: Keep it and Delete have the same height (${rows[0].height} vs ${rows[1].height})`);
            await p.close();
        }
        console.log('vod-delete-centers-chrome: Keep it and Delete labels are centred within 1 px at 1280 and 390');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
