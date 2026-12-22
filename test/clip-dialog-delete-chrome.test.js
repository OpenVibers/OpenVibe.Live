'use strict';
/**
 * The dialog after making a clip has Delete (the owner: "add delete clip button with no warning"): one press sends one DELETE and
 * closes the dialog; no confirm; a refusal says why and leaves the dialog usable; Save cannot run beside it.
 *
 *   node test/clip-dialog-delete-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('clip-dialog-delete: skipped (no Chrome)'); process.exit(0); }

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'public/js/stream-player.js'), 'utf8');
const from = source.indexOf('function _buildClipTrimModal(');
const dialog = source.slice(from, source.indexOf('\n}\n', from) + 3);
assert.ok(from > 0 && dialog.includes('clip-trim-save'), 'the dialog is where it was');

const html = `<!doctype html><html data-theme-mode="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/style.css"><title>Clip</title></head><body><script>
window.calls = []; window.toasts = []; window.asked = 0; window.confirm = () => { window.asked++; return false; };
window.toast = (text, kind) => window.toasts.push([kind, text]);
window.api = (url, o = {}) => new Promise((ok, no) => { window.calls.push([o.method || 'GET', url]); window.answer = { ok, no }; });
const _clipTrimHandlers = {};
${dialog}
window.show = () => _buildClipTrimModal(42, 30, 'A good one');
</script></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html); }
    if (req.url === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    res.writeHead(404); return res.end();
});

const OPEN = '!!document.getElementById("clip-trim-overlay")';
const PRESS = 'document.getElementById("clip-trim-delete").click()';
const STATE = `(() => { const q = (id) => document.getElementById(id); return { open: ${OPEN}, calls, toasts, asked,
    del: q('clip-trim-delete')?.disabled, save: q('clip-trim-save')?.disabled }; })()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({});
    try {
        for (const width of [390, 1280]) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 800 });
            await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 5000 });
            await p.evaluate('show()');

            const box = await p.evaluate(`(() => { const r = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return { l: b.left, r: b.right, h: b.height, t: b.top }; };
                return { del: r('clip-trim-delete'), skip: r('clip-trim-skip'), save: r('clip-trim-save'), name: document.getElementById('clip-trim-delete').textContent.trim(),
                    wide: document.documentElement.scrollWidth <= innerWidth }; })()`);
            assert.equal(box.name, 'Delete');
            assert.ok(Math.min(box.del.h, box.skip.h, box.save.h) >= 44 && box.wide, `${width}: a full-size button, no sideways scroll: ${JSON.stringify(box)}`);
            assert.ok(box.del.r + 8 <= box.skip.l && box.skip.r <= box.save.l && Math.abs(box.del.t - box.save.t) < 4, `${width}: Delete stands apart from Save, on its line`);

            // refused: it says why, and everything works again
            await p.evaluate(`${PRESS}; ${PRESS}; document.getElementById('clip-trim-title').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))`);
            assert.deepEqual(await p.evaluate(STATE), { open: true, calls: [['DELETE', '/clips/42']], toasts: [], asked: 0, del: true, save: true }, `${width}: one press, one request, no Save beside it`);
            await p.evaluate('answer.no({ status: 403, message: "Not authorized to delete this clip" })');
            assert.deepEqual(await p.evaluate(STATE), {
                open: true, calls: [['DELETE', '/clips/42']], toasts: [['error', 'Not authorized to delete this clip']], asked: 0, del: false, save: false,
            }, `${width}: a refusal leaves the dialog as it was`);

            await p.evaluate(PRESS);
            await p.evaluate('answer.ok({ message: "Clip deleted" })');
            const done = await p.evaluate(STATE);
            assert.equal(done.open, false, `${width}: deleted: the dialog closes`);
            assert.deepEqual([done.calls.length, done.asked, done.toasts.at(-1)], [2, 0, ['success', 'Clip deleted']]);

            // already gone (deleted in another tab): the same end
            await p.evaluate(`show(); ${PRESS}`);
            await p.evaluate('answer.no({ status: 404, message: "Clip not found" })');
            assert.equal(await p.evaluate(OPEN), false, `${width}: a clip that is gone is deleted`);
            await p.close();
        }
        console.log('clip-dialog-delete: one press, one DELETE, no question; a refusal keeps the dialog');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
