'use strict';
/**
 * The clip dialog's AI title button (clip-editor.js `_buildClipTrimModal`), in real Chrome at 1280 and 390 px:
 *  - the sparkle sits inside the title field as a >=44 px target at both widths;
 *  - clicking it shows the busy mark while the assist runs, then the improved title lands editable;
 *  - Escape restores the person's own words; a second Escape closes the dialog;
 *  - a refused assist (503) leaves the typed title untouched and toasts the server's reason;
 *  - it asks as the account that pressed Clip (X-OV-Expected-Account, like Save): under another account it sends
 *    nothing, and an account switch while it runs closes the dialog and drops the reply.
 * Assist and Save responses are held in the page: no network writes or AI calls.
 *
 *   node test/clip-title-assist-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('clip-title-assist-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Clip trim</title>'
    + '<link rel="stylesheet" href="/css/style.css"></head><body>'
    + '<script>var currentUser = { id: 7 }; var _clipTrimHandlers = {};</script>'
    + '<script src="/js/clip-editor.js"></script></body></html>';
const files = {
    '/css/style.css': 'public/css/style.css',
    '/js/clip-editor.js': 'public/js/clip-editor.js',
};
const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html); }
    if (u === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (files[u]) {
        res.writeHead(200, { 'content-type': u.endsWith('.css') ? 'text/css' : 'application/javascript', 'cache-control': 'no-store' });
        return fs.createReadStream(path.join(root, files[u])).pipe(res);
    }
    res.writeHead(404); res.end();
});

const STUB = `(() => {
    window.__toasts = [];
    window.toast = (m) => { window.__toasts.push(String(m)); };
    window.__assist = { mode: 'hold', calls: [], release: null };
    window.__save = { calls: 0, release: null };
    const resp = (ok, status, body) => ({ ok, status, json: async () => body });
    window.fetch = (url, opts = {}) => {
        if (String(url).endsWith('/trim')) {
            window.__save.calls++;
            return new Promise((resolve) => { window.__save.release = () => resolve(resp(false, 422, { error: 'Save refused' })); });
        }
        if (!String(url).includes('/title-assist')) return Promise.resolve(resp(false, 404, {}));
        window.__assist.calls.push({ url: String(url), body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers || {} });
        if (window.__assist.mode === 'hold' || window.__assist.mode === 'hold-err') return new Promise((resolve) => {
            window.__assist.release = () => resolve(window.__assist.mode === 'hold-err'
                ? resp(false, 503, { error: 'The AI is resting.' })
                : resp(true, 200, { title: 'Desk Cat Chaos' }));
        });
        if (window.__assist.mode === 'err') return Promise.resolve(resp(false, 503, { error: 'The AI is resting.' }));
        return Promise.resolve(resp(true, 200, { title: 'Desk Cat Chaos' }));
    };
})()`;

const until = async (p, expr, what) => {
    for (let i = 0; i < 100; i++) {
        if (await p.evaluate(expr)) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(what);
};

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-clip-ai-')) });
    try {
        for (const width of [1280, 390]) for (const theme of ['dark', 'light']) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
            await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
            const palette = BUILTIN_THEMES.find((t) => t.mode === theme).variables;
            await p.evaluate('(() => { const el = document.documentElement; el.dataset.themeMode = ' + JSON.stringify(theme) +
                '; for (const [k,v] of Object.entries(' + JSON.stringify(palette) + ')) el.style.setProperty(k, v); })()');
            await p.evaluate(STUB);
            await p.evaluate(`localStorage.setItem('token', 'tok-123')`);
            await p.evaluate(`_buildClipTrimModal(42, 60, '', '7')`);
            await p.evaluate(`document.getElementById('clip-trim-title').value = 'my rough clip'`);

            const geo = await p.evaluate(`(() => {
                const btn = document.getElementById('clip-trim-ai').getBoundingClientRect();
                const input = document.getElementById('clip-trim-title').getBoundingClientRect();
                return { bw: btn.width, bh: btn.height, btnRight: btn.right, btnLeft: btn.left, inRight: input.right, inLeft: input.left, overflow: document.documentElement.scrollWidth - innerWidth, bg: getComputedStyle(document.documentElement).getPropertyValue('--bg-card').trim() };
            })()`);
            assert.strictEqual(geo.bg, palette['--bg-card']);
            assert.ok(geo.overflow <= 0, width + ':' + theme + ': no sideways scroll');
            assert.ok(geo.bw >= 44 && geo.bh >= 44, `${width}: AI button is a ${geo.bw}x${geo.bh} target`);
            assert.ok(geo.btnRight <= geo.inRight + 1 && geo.btnLeft >= geo.inLeft, `${width}: AI button sits inside the title field`);

            await p.evaluate(`document.getElementById('clip-trim-ai').click()`);
            await until(p, `document.getElementById('clip-trim-ai').disabled === true`, `${width}: button disables while busy`);
            assert.ok(await p.evaluate(`document.getElementById('clip-trim-ai').innerHTML.includes('ov-mark')`), `${width}: busy mark shows`);
            const sent = await p.evaluate(`window.__assist.calls[0]`);
            assert.strictEqual(sent.url, '/api/clips/42/title-assist');
            assert.strictEqual(sent.body.title, 'my rough clip', `${width}: the typed draft is sent`);
            assert.strictEqual(typeof sent.body.start, 'number');
            assert.strictEqual(sent.headers.Authorization, 'Bearer tok-123', `${width}: the assist sends the bearer like preview/save`);
            assert.strictEqual(sent.headers['X-OV-Expected-Account'], '7', `${width}: the assist names the account that pressed Clip`);
            await p.evaluate(`window.__assist.release()`);
            await until(p, `document.getElementById('clip-trim-title').value === 'Desk Cat Chaos'`, `${width}: improved title lands`);
            // (the late-reply guard has its own pass below, on a fresh dialog)
            assert.strictEqual(await p.evaluate(`document.getElementById('clip-trim-ai').disabled`), false, `${width}: button re-enables`);

            await p.evaluate(`document.getElementById('clip-trim-title').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
            assert.strictEqual(await p.evaluate(`document.getElementById('clip-trim-title').value`), 'my rough clip', `${width}: Escape restores the draft`);
            await p.evaluate(`document.getElementById('clip-trim-title').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
            assert.strictEqual(await p.evaluate(`!!document.getElementById('clip-trim-title')`), false, `${width}: second Escape closes the dialog`);

            // A late reply never overwrites words typed while it was in flight.
            await p.evaluate(`window.__assist.mode = 'hold'`);
            await p.evaluate(`_buildClipTrimModal(42, 60, '', '7')`);
            await p.evaluate(`document.getElementById('clip-trim-title').value = 'first draft'`);
            await p.evaluate(`document.getElementById('clip-trim-ai').click()`);
            await p.evaluate(`document.getElementById('clip-trim-title').value = 'changed my mind'`);
            await p.evaluate(`window.__assist.release()`);
            await until(p, `document.getElementById('clip-trim-ai').disabled === false`, `${width}: late reply settles`);
            assert.strictEqual(await p.evaluate(`document.getElementById('clip-trim-title').value`), 'changed my mind', `${width}: a late reply does not overwrite manual words`);
            // Escape on the Assist button itself closes (no snapshot to restore here).
            await p.evaluate(`document.getElementById('clip-trim-ai').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
            assert.strictEqual(await p.evaluate(`!!document.getElementById('clip-trim-title')`), false, `${width}: Escape on the Assist button closes`);

            await p.evaluate(`window.__assist.mode = 'err'`);
            await p.evaluate(`_buildClipTrimModal(42, 60, '', '7')`);
            await p.evaluate(`document.getElementById('clip-trim-title').value = 'keep mine'`);
            await p.evaluate(`document.getElementById('clip-trim-ai').click()`);
            await until(p, `window.__toasts.includes('The AI is resting.')`, `${width}: refusal toasts the server reason`);
            assert.strictEqual(await p.evaluate(`document.getElementById('clip-trim-title').value`), 'keep mine', `${width}: refused assist keeps the draft`);

            // Escape while the assist is busy still closes (the disabled button gets no keydown).
            await p.evaluate(`document.getElementById('clip-trim-title').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
            assert.strictEqual(await p.evaluate(`!!document.getElementById('clip-trim-title')`), false, `${width}: dialog closed before the busy pass`);
            await p.evaluate(`window.__assist.mode = 'hold'`);
            await p.evaluate(`_buildClipTrimModal(42, 60, '', '7')`);
            await p.evaluate(`document.getElementById('clip-trim-title').value = 'busy draft'`);
            await p.evaluate(`document.getElementById('clip-trim-ai').click()`);
            await until(p, `document.getElementById('clip-trim-ai').disabled === true`, `${width}: assist busy`);
            await p.evaluate(`document.getElementById('clip-trim-ai').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
            assert.strictEqual(await p.evaluate(`!!document.getElementById('clip-trim-title')`), false, `${width}: Escape while busy closes`);

            // An error reply for a draft the person has since edited never toasts.
            await p.evaluate(`window.__toasts.length = 0; window.__assist.mode = 'hold-err'`);
            await p.evaluate(`_buildClipTrimModal(42, 60, '', '7')`);
            await p.evaluate(`document.getElementById('clip-trim-title').value = 'draft one'`);
            await p.evaluate(`document.getElementById('clip-trim-ai').click()`);
            await p.evaluate(`document.getElementById('clip-trim-title').value = 'edited since'`);
            await p.evaluate(`window.__assist.release()`);
            await until(p, `document.getElementById('clip-trim-ai').disabled === false`, `${width}: refused assist settles`);
            assert.ok(!(await p.evaluate(`window.__toasts.join(' | ')`)).includes('resting'), `${width}: obsolete error toast suppressed after editing`);
            assert.strictEqual(await p.evaluate(`document.getElementById('clip-trim-title').value`), 'edited since');

            // Save invalidates the old assist, blocks new sends while pending, then (refused: the clip is unchanged, so
            // the dialog stays, clip-editor.js _clipOutcome) allows a deliberate new request even if the old transport ignores abort.
            await p.evaluate("window.__assist.mode = 'hold'; document.getElementById('clip-trim-title').value = 'draft two'");
            await p.evaluate("document.getElementById('clip-trim-ai').click(); window.__oldAssist = window.__assist.release");
            const before = await p.evaluate('window.__assist.calls.length');
            await p.evaluate("document.getElementById('clip-trim-save').click(); document.getElementById('clip-trim-ai').click()");
            assert.strictEqual(await p.evaluate('window.__assist.calls.length'), before, 'no assist can be sent during save');
            await p.evaluate(`document.getElementById('clip-trim-title').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
            assert.strictEqual(await p.evaluate('window.__save.calls'), 1, 'Enter cannot submit a second save while the first is pending');
            await p.evaluate('window.__save.release()');
            await until(p, "document.getElementById('clip-trim-save').disabled === false", width + ': failed save settles');
            await p.evaluate("document.getElementById('clip-trim-title').value = 'draft after failed save'; document.getElementById('clip-trim-ai').click()");
            assert.strictEqual(await p.evaluate('window.__assist.calls.length'), before + 1, 'a fresh assist can start');
            await p.evaluate('window.__oldAssist()');
            assert.strictEqual(await p.evaluate("document.getElementById('clip-trim-title').value"), 'draft after failed save');
            assert.strictEqual(await p.evaluate("document.getElementById('clip-trim-ai').disabled"), true, 'old completion cannot unlock the new request');
            await p.evaluate('window.__assist.release()');
            await until(p, "document.getElementById('clip-trim-title').value === 'Desk Cat Chaos'", width + ':' + theme + ': fresh suggestion applies');
            await p.evaluate(`document.getElementById('clip-trim-skip').click()`);

            // Another account than the one that pressed Clip: the sparkle sends nothing and the dialog goes.
            await p.evaluate(`window.__assist.mode = 'hold'; window.__assist.calls.length = 0; window.__toasts.length = 0`);
            await p.evaluate(`_buildClipTrimModal(42, 60, '', '7')`);
            await p.evaluate(`document.getElementById('clip-trim-title').value = 'switch draft'; currentUser = { id: 8 }`);
            await p.evaluate(`document.getElementById('clip-trim-ai').click()`);
            assert.strictEqual(await p.evaluate('window.__assist.calls.length'), 0, `${width}: no assist for another account`);
            assert.strictEqual(await p.evaluate(`!!document.getElementById('clip-trim-title')`), false, `${width}: the dialog closes for another account`);
            // An account switch while the assist runs closes the dialog, and its reply lands nowhere and toasts nothing.
            await p.evaluate(`currentUser = { id: 7 }`);
            await p.evaluate(`_buildClipTrimModal(42, 60, '', '7')`);
            await p.evaluate(`document.getElementById('clip-trim-title').value = 'switch draft'; document.getElementById('clip-trim-ai').click()`);
            assert.strictEqual(await p.evaluate('window.__assist.calls.length'), 1, `${width}: the initiator's assist is sent`);
            await p.evaluate(`currentUser = { id: 8 }; window.dispatchEvent(new CustomEvent('openvibe-auth-changed'))`);
            assert.strictEqual(await p.evaluate(`!!document.getElementById('clip-trim-title')`), false, `${width}: an account switch closes the dialog`);
            await p.evaluate('window.__assist.release()');
            await p.evaluate('new Promise((r) => requestAnimationFrame(() => r()))');
            assert.deepStrictEqual(await p.evaluate('window.__toasts'), [], `${width}: the dropped reply says nothing`);
            await p.evaluate(`currentUser = { id: 7 }`);
            await p.close();
        }
        console.log('clip-title-assist-chrome: 44px inside-field button, busy-improved, Escape restores then closes, failed save allows fresh assist, initiator only (1280 + 390, dark + light)');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
