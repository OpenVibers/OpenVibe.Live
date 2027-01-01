'use strict';
// The stream that never drops in the Restream tab (public/js/restream-hold.js) in real Chrome, at 390 (touch) and 1280,
// dark and light: nothing is drawn while nothing is held; while OBS is away one line above the places says for how many
// more minutes the places show "Back in a moment", with End now beside it, which ends it once and takes the line away.
// Inside the screen, no sideways scroll, 44 px targets on touch.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const harness = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) { console.log('restream-hold-chrome: skipped (no Chrome)'); process.exit(0); }

const ROOT = path.join(__dirname, '..');
const page = (theme) => `<!doctype html><html lang="en" data-theme="${theme}" data-theme-mode="${theme}" class="${theme === 'light' ? 'theme-light' : ''}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/broadcast.css"><title>Hold</title>${theme === 'light' ? '<style>:root{--bg-primary:#f6f7fb;--bg-card:#fff;--text-primary:#14161c;--text-secondary:#4a5060;--text-muted:#5f6675;color-scheme:light}body{background:#f6f7fb!important;color:#14161c}</style>' : ''}</head><body style="padding:16px">
<div style="max-width:640px"><div id="a"><p class="bc-ws-restream-places">You have 10 places.</p><div id="list-a"></div></div><div id="b"><div id="list-b"></div></div>
<details id="fold"><summary>Restreams</summary><div id="c"><div id="list-c"></div></div></details></div>
<script>
window.calls = [];
window.held = { held: true, minutes_left: 4, since: new Date().toISOString() };
window.held3 = { held: false };   // slot 3: nothing held when the panel opens, OBS lost later
window.endAnswer = { ok: true, ended: true };
window.api = async (p, o) => {
    calls.push(((o && o.method) || 'GET') + ' ' + p + (o && o.body ? ' ' + JSON.stringify(o.body) : ''));
    if (p.includes('managed_stream_id=2')) return { held: false };
    if (p.includes('managed_stream_id=3')) return JSON.parse(JSON.stringify(held3));
    if (o && o.method === 'POST') { held = { held: false }; return endAnswer; }
    return JSON.parse(JSON.stringify(held));
};
window.toasts = [];
window.toast = (m, k) => toasts.push(k + ': ' + m);
// Resolves once the selector is drawn (or false after ms): the page's own clock, no sleeps in the test.
window.drawn = (sel, ms) => new Promise((resolve) => {
    if (document.querySelector(sel)) return resolve(true);
    const mo = new MutationObserver(() => { if (document.querySelector(sel)) { mo.disconnect(); resolve(true); } });
    mo.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => { mo.disconnect(); resolve(!!document.querySelector(sel)); }, ms);
});
// Resolves once fn() is true (or false after ms), looked at on every change of the page.
window.until = (fn, ms) => new Promise((resolve) => {
    if (fn()) return resolve(true);
    const mo = new MutationObserver(() => { if (fn()) { mo.disconnect(); resolve(true); } });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    setTimeout(() => { mo.disconnect(); resolve(fn()); }, ms);
});
</script>
<script src="/js/restream-hold.js"></script></body></html>`;

const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u.startsWith('/page-')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page(u.slice(6))); }
    const f = path.join(ROOT, 'public', u);
    if (f.startsWith(path.join(ROOT, 'public')) && fs.existsSync(f) && fs.statSync(f).isFile()) {
        res.writeHead(200, { 'content-type': f.endsWith('.css') ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(f));
    }
    res.writeHead(404); res.end();
});
const sink = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
sink.on('connect', (_req, socket) => socket.destroy());
const listen = (s) => new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await Promise.all([listen(server), listen(sink)]);
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await harness.launch({ args: ['--proxy-server=http://127.0.0.1:' + sink.address().port] });
    try {
        for (const [w, theme, touch] of [[390, 'dark', true], [390, 'light', true], [1280, 'dark', false], [1280, 'light', false]]) {
            const ctx = await browser.newContext();
            const p = await harness.openPage(browser, ctx, { width: w, height: 900 });
            if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await p.goto(`${base}/page-${theme}`, { maxMs: 8000 });
            const at = `${w}/${theme}`;
            await p.evaluate(`Promise.all([ovRestreamHold.show(document.getElementById('list-b'), 2, {}), ovRestreamHold.show(document.getElementById('list-a'), 1, {})])`);
            const row = JSON.parse(await p.evaluate(`JSON.stringify((() => {
                const r = document.querySelector('#a .rs-hold'), b = r && r.querySelector('.btn');
                const rects = [r, b].map((e) => e.getBoundingClientRect());
                return { none: document.querySelectorAll('#b .rs-hold').length, first: document.querySelector('#a').firstElementChild.className,
                    text: r.querySelector('.rs-hold-text').textContent, button: b.textContent, sw: document.documentElement.scrollWidth,
                    out: rects.filter((x) => x.right > innerWidth + 0.5 || x.left < -0.5).length, h: rects[1].height, coarse: matchMedia('(pointer: coarse)').matches,
                    fg: getComputedStyle(r).color, bg: getComputedStyle(document.body).backgroundColor };
            })())`));
            assert.strictEqual(row.none, 0, `${at}: nothing drawn while nothing is held`);
            assert.strictEqual(row.first, 'rs-hold', `${at}: the line is above the places`);
            assert.strictEqual(row.text, 'Your places show "Back in a moment" for up to 4 more minutes');
            assert.strictEqual(row.button, 'End now');
            assert.ok(row.sw <= w && row.out === 0, `${at}: inside the screen (${row.sw})`);
            assert.ok(row.h >= (row.coarse ? 44 : 24) - 0.5, `${at}: End now is ${row.h}px (coarse=${row.coarse})`);
            assert.notStrictEqual(row.fg, row.bg, `${at}: the words are not the page's colour`);

            await p.evaluate(`document.querySelector('#a .rs-hold .btn').click()`);
            await sleep(80);
            const after = JSON.parse(await p.evaluate(`JSON.stringify({ n: document.querySelectorAll('.rs-hold').length, calls })`));
            assert.strictEqual(after.n, 0, `${at}: the line goes`);
            assert.strictEqual(after.calls.filter((c) => c.startsWith('POST')).join(), 'POST /restream/hold/end {"managed_stream_id":1}', `${at}: ended once`);
            assert.deepStrictEqual(JSON.parse(await p.evaluate('JSON.stringify(toasts)')), ['success: Ended on your places.'], `${at}: says it ended`);
            await p.close();
            await ctx.dispose();
        }
        // loss-after-open: the panel read "not held"; OBS is lost later: opening the Restreams fold asks again and draws
        // the line; while it stays open it is asked again (shortened here) and no loss draws no row.
        {
            const ctx = await browser.newContext();
            const p = await harness.openPage(browser, ctx, { width: 1280, height: 900 });
            await p.goto(`${base}/page-dark`, { maxMs: 8000 });
            await p.evaluate(`ovRestreamHold.POLL_MS = 40; ovRestreamHold.show(document.getElementById('list-c'), 3, {})`);
            assert.strictEqual(await p.evaluate(`drawn('#c .rs-hold', 200)`), false, 'no loss: no row, also after polls');
            const polled = await p.evaluate(`calls.filter((c) => c.includes('managed_stream_id=3')).length`);
            assert.strictEqual(polled, 1, 'the fold is closed: not asked again while out of view');
            // The next look a minute away, so only the fold's opening can ask now.
            await p.evaluate(`ovRestreamHold.POLL_MS = 60000; ovRestreamHold.show(document.getElementById('list-c'), 3, {})`);
            await p.evaluate(`held3 = { held: true, minutes_left: 5, since: new Date().toISOString() }; document.getElementById('fold').open = true`);
            assert.strictEqual(await p.evaluate(`drawn('#c .rs-hold .btn', 2000)`), true, 'opened after the loss: the line and End now, at once');
            await p.evaluate(`held3 = { held: false }; ovRestreamHold.POLL_MS = 40; document.getElementById('fold').open = false; document.getElementById('fold').open = true`);
            assert.strictEqual(await p.evaluate(`until(() => !document.querySelector('#c .rs-hold'), 2000)`), true, 'opened again, back: the line goes');
            await p.evaluate(`held3 = { held: true, minutes_left: 2, since: new Date().toISOString() }`);
            assert.strictEqual(await p.evaluate(`until(() => /2 more/.test((document.querySelector('#c .rs-hold-text') || {}).textContent || ''), 3000)`), true,
                'open and not held, then lost: the poll draws the line without a reload');
            // End now on a line whose stream came back meanwhile: ended false is no "Ended" toast.
            await p.evaluate(`endAnswer = { ok: true, ended: false }; held3 = { held: false }; document.querySelector('#c .rs-hold .btn').click()`);
            await p.evaluate(`until(() => toasts.length > 0 && !document.querySelector('#c .rs-hold'), 2000)`);
            const toasts = JSON.parse(await p.evaluate('JSON.stringify(toasts)'));
            assert.ok(!toasts.some((t) => t.startsWith('success')), `ended false: no success toast (${toasts})`);
            assert.ok(toasts.some((t) => t.startsWith('info: Nothing was held')), 'it says nothing was held any more');
            assert.strictEqual(await p.evaluate(`document.querySelectorAll('#c .rs-hold').length`), 0, 'and the line goes');
            await p.close();
            await ctx.dispose();
        }
        console.log('restream-hold-chrome: a loss after the panel opened gets its line (fold opened, or the poll); ended false is no success; one line above the places with End now while held, none otherwise; End now ends it once; 390/1280 dark/light inside the screen, 44 px on touch');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        sink.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
