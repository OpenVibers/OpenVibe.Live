'use strict';
// "Where it runs" in the Restream tab (public/js/restream-where.js) in real Chrome, at 390 (touch) and 1280, dark and light:
// nothing is drawn when the server says the choice does not apply; the row is two choices over the places; My machine with
// no machine opens one sheet with the command and the download, and the machine shows up there by itself, then one press
// uses it; with a machine the row names it; at 10 places on OpenVibe's server one line says the own machine has no such
// number, with the button. Inside the screen, no sideways scroll, 44 px targets on touch.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const harness = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) { console.log('restream-where-chrome: skipped (no Chrome)'); process.exit(0); }
const { GET_LINK } = require('../server/openre/where');

const ROOT = path.join(__dirname, '..');
const page = (theme) => `<!doctype html><html lang="en" data-theme="${theme}" data-theme-mode="${theme}" class="${theme === 'light' ? 'theme-light' : ''}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/broadcast.css"><title>Where</title>${theme === 'light' ? '<style>:root{--bg-primary:#f6f7fb;--bg-card:#fff;--text-primary:#14161c;--text-secondary:#4a5060;--text-muted:#5f6675;color-scheme:light}body{background:#f6f7fb!important;color:#14161c}</style>' : ''}</head><body style="padding:16px">
<div style="max-width:640px"><div id="a"><p class="bc-ws-restream-places">You have 10 places.</p><div id="list-a"></div></div><div id="b"><div id="list-b"></div></div></div>
<script>
window.calls = [];
window.state = { available: true, where: 'server', machines: [], get_link: ${JSON.stringify(GET_LINK)} };
window.api = async (p, o) => {
    calls.push(((o && o.method) || 'GET') + ' ' + p + (o && o.body ? ' ' + JSON.stringify(o.body) : ''));
    if (p.includes('managed_stream_id=2')) return { available: false };
    if (o && o.method === 'PUT') { state.where = o.body.where; }
    return JSON.parse(JSON.stringify(state));
};
window.toast = () => {};
</script>
<script src="/js/restream-where.js"></script></body></html>`;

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
    const measure = (p, sel) => p.evaluate(`JSON.stringify((() => {
        const els = [...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.getClientRects().length);
        const r = els.map((e) => e.getBoundingClientRect());
        return { n: els.length, sw: document.documentElement.scrollWidth, out: r.filter((x) => x.right > innerWidth + 0.5 || x.left < -0.5).length,
            minH: Math.min(...r.map((x) => x.height)), coarse: matchMedia('(pointer: coarse)').matches };
    })())`).then(JSON.parse);
    try {
        for (const [w, theme, touch] of [[390, 'dark', true], [390, 'light', true], [1280, 'dark', false], [1280, 'light', false]]) {
            const ctx = await browser.newContext();
            const p = await harness.openPage(browser, ctx, { width: w, height: 900 });
            if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await p.goto(`${base}/page-${theme}`, { maxMs: 8000 });
            const at = `${w}/${theme}`;
            // Slot 2: the choice does not apply, nothing is drawn. Slot 1: 10 of 10 places on OpenVibe's server.
            await p.evaluate(`Promise.all([ovRestreamWhere.show(document.getElementById('list-b'), 2, {}), ovRestreamWhere.show(document.getElementById('list-a'), 1, { count: 10, limit: 10 })])`);
            const row = JSON.parse(await p.evaluate(`JSON.stringify({ b: document.querySelectorAll('#b .rs-where').length,
                first: document.querySelector('#a').firstElementChild.className, opts: [...document.querySelectorAll('#a .rs-where-opt')].map((b) => b.textContent + ':' + b.getAttribute('aria-pressed')),
                more: (document.querySelector('#a .rs-where-more') || {}).textContent || '' })`));
            assert.strictEqual(row.b, 0, `${at}: nothing drawn where it does not apply`);
            assert.strictEqual(row.first, 'rs-where', `${at}: the row is above the places`);
            assert.deepStrictEqual(row.opts, ['OpenVibe\'s server:true', 'My machine:false']);
            assert.ok(/takes 10 places\. Your own machine has no such number\.Use my machine$/.test(row.more), `${at}: the 10-place line (${row.more})`);
            let m = await measure(p, '#a .rs-where-opt, #a .rs-where .btn');
            assert.ok(m.sw <= w && m.out === 0, `${at}: inside the screen (${m.sw})`);
            assert.ok(m.minH >= (m.coarse ? 44 : 30) - 0.5, `${at}: targets ${m.minH}px (coarse=${m.coarse})`);

            // My machine, none yet: the sheet, with the command and the download; nothing written.
            await p.evaluate(`document.querySelector('#a .rs-where-more .btn').click()`);
            await sleep(50);
            const sheet = JSON.parse(await p.evaluate(`JSON.stringify((() => { const d = document.querySelector('dialog.rs-where-sheet');
                return { open: !!(d && d.open), code: d.querySelector('code').textContent, href: d.querySelector('a').href, wait: d.querySelector('.rs-where-wait').textContent }; })())`));
            assert.deepStrictEqual(sheet, { open: true, code: GET_LINK.command, href: GET_LINK.download, wait: 'Waiting for your machine…' }, `${at}: the sheet`);
            m = await measure(p, 'dialog.rs-where-sheet, dialog.rs-where-sheet .btn, dialog.rs-where-sheet a');
            assert.ok(m.sw <= w && m.out === 0, `${at}: the sheet is inside the screen`);
            assert.ok(m.minH >= (m.coarse ? 44 : 16) - 0.5, `${at}: sheet targets ${m.minH}px`);
            assert.ok(!(await p.evaluate('JSON.stringify(calls)')).includes('PUT'), `${at}: nothing written without a machine`);

            // The machine comes: the sheet shows it by itself (its next look, 5 s), and Use it moves the restreams there.
            await p.evaluate(`state.machines = [{ id: 'wrk_pc', name: 'Studio PC', carries: 0 }]`);
            let here = '';
            for (let i = 0; i < 30 && !/is here/.test(here); i++) { await sleep(250); here = await p.evaluate(`(document.querySelector('.rs-where-wait') || {}).textContent || ''`); }
            assert.ok(/^Studio PC is here\.Use it$/.test(here), `${at}: the machine shows up by itself (${here})`);
            await p.evaluate(`document.querySelector('.rs-where-wait .btn').click()`);
            await sleep(50);
            const after = JSON.parse(await p.evaluate(`JSON.stringify({ sheet: document.querySelectorAll('dialog').length, calls,
                opts: [...document.querySelectorAll('#a .rs-where-opt')].map((b) => b.getAttribute('aria-pressed')), note: document.querySelector('#a .rs-where-note').textContent })`));
            assert.strictEqual(after.sheet, 0, `${at}: the sheet closes`);
            assert.ok(after.calls.includes('PUT /restream/where {"managed_stream_id":1,"where":"own"}'), `${at}: written once`);
            assert.deepStrictEqual(after.opts, ['false', 'true']);
            assert.strictEqual(after.note, 'Studio PC: 0 places now', `${at}: the machine named`);

            // Back to OpenVibe's server in one press (a machine is there, so no sheet).
            await p.evaluate(`document.querySelector('#a .rs-where-opt').click()`);
            await sleep(50);
            assert.strictEqual(await p.evaluate(`document.querySelector('#a .rs-where-opt').getAttribute('aria-pressed')`), 'true', `${at}: back on the server`);
            await p.close();
            await ctx.dispose();
        }
        console.log('restream-where-chrome: row above the places, 10-place line, sheet with command and download, machine shows up by itself, one press each way; 390/1280 dark/light inside the screen, 44 px on touch');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        sink.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
